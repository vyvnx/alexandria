import functools
import json
import sqlite3
import struct
import threading
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from importlib import resources
from pathlib import Path

import numpy as np

from .models import Node, Edge, KIND_SOURCE, SYMMETRIC_EDGES

try:
    import sqlite_vec
except ImportError:  # pragma: no cover
    sqlite_vec = None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _locked(fn=None, *, topology=True):
    # writes serialize on the store lock so a request's commit can never land
    # inside (and commit half of) an open ingest transaction. every write also
    # bumps the version counters that key the /graph etag and computed caches.
    def deco(fn):
        @functools.wraps(fn)
        def wrapper(self, *a, **k):
            with self.lock:
                try:
                    return fn(self, *a, **k)
                finally:
                    self.version += 1
                    if topology:
                        self.topology_version += 1
        return wrapper
    return deco(fn) if fn else deco


class _Matrix:
    """In-memory copy of vec_nodes as one int8 matrix (as stored) plus each
    row's inverse norm: knn is a chunked matmul (~12ms at 50k rows) instead of
    a sqlite-vec scan per query (~100ms); row score * inv norm is the cosine
    sqlite-vec reports. Grows by doubling; a removal swaps the last row into
    the hole. shortcut: the whole matrix lives in ram (1KB/node at 1024 dims,
    ~51MB at 50k); move to an ann index once that hurts."""

    def __init__(self, ids: list[int], vecs: np.ndarray):
        n, dim = vecs.shape if len(ids) else (0, 0)
        self.dim = dim
        self.n = n
        self.m = np.zeros((max(n, 1024), dim or 1), dtype=np.int8)
        self.inv = np.zeros(self.m.shape[0], dtype=np.float32)
        if n:
            self.m[:n] = vecs
            self.inv[:n] = _inv_norm(vecs)
        self.ids = np.zeros(self.m.shape[0], dtype=np.int64)
        self.ids[:n] = ids
        self.pos = {int(i): k for k, i in enumerate(ids)}

    def put(self, node_id: int, vec: np.ndarray) -> None:
        if not self.dim:
            self.dim = vec.shape[0]
            self.m = np.zeros((self.m.shape[0], self.dim), dtype=np.int8)
        k = self.pos.get(node_id)
        if k is None:
            if self.n == self.m.shape[0]:
                self.m = np.concatenate([self.m, np.zeros_like(self.m)])
                self.inv = np.concatenate([self.inv, np.zeros_like(self.inv)])
                self.ids = np.concatenate([self.ids, np.zeros_like(self.ids)])
            k = self.n
            self.n += 1
            self.pos[node_id] = k
            self.ids[k] = node_id
        self.m[k] = _i8(vec)
        self.inv[k] = _inv_norm(self.m[k])

    def row(self, k: int) -> list[float]:
        return (self.m[k] * self.inv[k]).tolist()

    def drop(self, node_id: int) -> None:
        k = self.pos.pop(node_id, None)
        if k is None:
            return
        last = self.n - 1
        if k != last:
            self.m[k] = self.m[last]
            self.inv[k] = self.inv[last]
            self.ids[k] = self.ids[last]
            self.pos[int(self.ids[k])] = k
        self.n = last

    def knn(self, vec: np.ndarray, k: int) -> list[tuple[int, float]]:
        if not self.n:
            return []
        q = _unit(vec).astype(np.float32)
        # int8 @ float would upcast the whole matrix per query; 4096-row chunks cap that at 16MB
        scores = np.concatenate([self.m[i:min(i + 4096, self.n)].astype(np.float32) @ q
                                 for i in range(0, self.n, 4096)]) * self.inv[:self.n]
        k = min(k, self.n)
        top = np.argpartition(-scores, k - 1)[:k]
        top = top[np.argsort(-scores[top], kind="stable")]
        return [(int(self.ids[i]), float(scores[i])) for i in top]


def _unit(v: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.where(norm == 0, 1, norm)


def _i8(v) -> np.ndarray:
    # symmetric per-vector scale (max |component| -> 127): cosine ignores the
    # scale, so it is not stored. max cosine error ~0.0013 on the bench dbs.
    v = np.asarray(v, dtype=np.float32)
    m = np.abs(v).max(axis=-1, keepdims=True)
    return np.round(v * (127 / np.where(m == 0, 1, m))).astype(np.int8)


def _inv_norm(v: np.ndarray) -> np.ndarray:
    norm = np.linalg.norm(v.astype(np.float32), axis=-1)
    return 1 / np.where(norm == 0, 1, norm)


class GraphStore:
    def __init__(self, db_path: str):
        if db_path != ":memory:":
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        # check_same_thread=False: FastAPI runs sync endpoints in a worker thread.
        # This is a single-user local app, so access is effectively serialized.
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")
        self.conn.execute("PRAGMA busy_timeout = 5000")
        if db_path != ":memory:":
            self.conn.execute("PRAGMA journal_mode = WAL")
            self.conn.execute("PRAGMA synchronous = NORMAL")
        self.lock = threading.RLock()
        self._tx = 0
        # version: any write (keys the /graph etag); topology_version: writes
        # that change nodes/edges, not just layout positions (keys memo())
        self.version = 0
        self.topology_version = 0
        self._memo: dict[str, tuple[int, object]] = {}
        self._mat: _Matrix | None = None  # see warm_vectors()
        self._vec_writes = 0
        self.vec_available = self._load_vec()

    def _commit(self) -> None:
        if not self._tx:  # inside transaction() the outermost exit commits
            self.conn.commit()

    @contextmanager
    def transaction(self):
        """All-or-nothing writes: one commit at the end, rollback on error.
        Holds the store lock throughout, so other writers wait."""
        with self.lock:
            self._tx += 1
            try:
                yield self
            except BaseException:
                self._tx -= 1
                if not self._tx:
                    self.conn.rollback()
                    self._mat = None  # may hold rolled-back rows; rewarm lazily
                    self._vec_writes += 1  # and void a warm load that read them
                    self.version += 1
                    self.topology_version += 1
                raise
            self._tx -= 1
            if not self._tx:
                self.conn.commit()

    def memo(self, key: str, compute):
        """Value of compute() cached until the graph topology next changes."""
        v = self.topology_version
        hit = self._memo.get(key)
        if hit is not None and hit[0] == v:
            return hit[1]
        value = compute()
        self._memo[key] = (v, value)
        return value

    def memo_peek(self, key: str):
        """(value, fresh) of a memo entry without computing; value None if absent."""
        hit = self._memo.get(key)
        if hit is None:
            return None, False
        return hit[1], hit[0] == self.topology_version

    def _load_vec(self) -> bool:
        if sqlite_vec is None or not hasattr(self.conn, "enable_load_extension"):
            return False
        try:
            self.conn.enable_load_extension(True)
            sqlite_vec.load(self.conn)
            self.conn.enable_load_extension(False)
            return True
        except (AttributeError, sqlite3.OperationalError):  # pragma: no cover
            return False

    @_locked
    def init_schema(self) -> None:
        # lazy migration: dbs created before the dedup column need it added
        # before schema.sql's index on it can be created
        cols = [r[1] for r in self.conn.execute("PRAGMA table_info(sources)")]
        if cols and "content_hash" not in cols:
            self.conn.execute("ALTER TABLE sources ADD COLUMN content_hash TEXT")
        # lazy migration: settled layout positions (server-side positions spec)
        node_cols = [r[1] for r in self.conn.execute("PRAGMA table_info(nodes)")]
        if node_cols and "x" not in node_cols:
            self.conn.execute("ALTER TABLE nodes ADD COLUMN x REAL")
            self.conn.execute("ALTER TABLE nodes ADD COLUMN y REAL")
        if node_cols and "laid" not in node_cols:
            self.conn.execute("ALTER TABLE nodes ADD COLUMN laid INTEGER")
        sql = (resources.files("alexandria_core.graph") / "schema.sql").read_text()
        self.conn.executescript(sql)
        if self.vec_available:
            # lazy migration (one-way, lossy): float32 vectors -> int8, see _i8()
            old = self.conn.execute(
                "SELECT sql FROM sqlite_master WHERE name='vec_nodes'").fetchone()
            rows = []
            if old and "FLOAT[" in old[0].upper():
                # the float32 vectors are lost after this: keep a full copy next to the db first
                path = self.conn.execute("PRAGMA database_list").fetchone()[2]
                if path:
                    self._commit()
                    self.conn.execute("VACUUM INTO ?", (path + ".pre-int8.bak",))
                rows =self.conn.execute("SELECT node_id, embedding FROM vec_nodes").fetchall()
                self.conn.execute("BEGIN")  # drop + refill commit together below
                self.conn.execute("DROP TABLE vec_nodes")
            self.conn.execute(
                "CREATE VIRTUAL TABLE IF NOT EXISTS vec_nodes USING vec0("
                "node_id INTEGER PRIMARY KEY, embedding INT8[1024] distance_metric=cosine)"
            )
            self.conn.executemany(
                "INSERT INTO vec_nodes(node_id, embedding) VALUES (?, vec_int8(?))",
                [(r[0], _i8(np.frombuffer(r[1], np.float32)).tobytes()) for r in rows])
        self._commit()

    # ---- nodes ----
    @_locked
    def add_node(self, kind: str, name: str, data: dict | None = None) -> int:
        cur = self.conn.execute(
            "INSERT INTO nodes(id, kind, name, data, created_at) VALUES (?,?,?,?,?)",
            (self._next_id("nodes"), kind, name, json.dumps(data or {}), _now()),
        )
        self._commit()
        return cur.lastrowid

    def _next_id(self, table: str) -> int:
        # ids are never reused (see id_hw in schema.sql); caller holds the lock
        return self.conn.execute(
            "UPDATE id_hw SET max_id = max_id + 1 WHERE name=? RETURNING max_id", (table,)
        ).fetchone()[0]

    def _row_to_node(self, r: sqlite3.Row) -> Node:
        return Node(id=r["id"], kind=r["kind"], name=r["name"],
                    data=json.loads(r["data"] or "{}"), created_at=r["created_at"],
                    x=r["x"], y=r["y"])

    @_locked(topology=False)
    def set_positions(self, positions: dict[int, tuple[float, float]]) -> int:
        """Bulk-write settled layout positions, rounded to 2 decimals (keeps the
        graph wire light), stamped with a new layout generation so /graph deltas
        ship them. Unknown ids are ignored — a node can be dismissed between the
        layout's snapshot and this write."""
        gen = self.conn.execute(
            "UPDATE id_hw SET max_id = max_id + 1 WHERE name='layout' RETURNING max_id"
        ).fetchone()[0]
        cur = self.conn.executemany(
            "UPDATE nodes SET x=?, y=?, laid=? WHERE id=?",
            [(round(x, 2), round(y, 2), gen, nid) for nid, (x, y) in positions.items()],
        )
        self._commit()
        return cur.rowcount

    def layout_snapshot(self) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """(node ids, xy with nan = unplaced, edge src rows, edge dst rows) for the
        layout to work on outside the lock. Read under the lock so an open ingest
        transaction's rows never leak in."""
        cur = self.conn.cursor()
        cur.row_factory = None  # plain tuples: sqlite3.Row costs ~2x at 300k rows
        with self.lock:
            nodes = cur.execute("SELECT id, x, y FROM nodes ORDER BY id").fetchall()
            edges = cur.execute("SELECT src_id, dst_id FROM edges").fetchall()
        ids = np.array([n[0] for n in nodes], dtype=np.int64)
        xy = np.array([n[1:] for n in nodes], dtype=np.float64).reshape(-1, 2)
        e = np.array(edges, dtype=np.int64).reshape(-1, 2)
        return ids, xy, np.searchsorted(ids, e[:, 0]), np.searchsorted(ids, e[:, 1])

    def get_node(self, node_id: int) -> Node | None:
        r = self.conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
        return self._row_to_node(r) if r else None

    def find_node_by_name(self, name: str, kind: str) -> Node | None:
        r = self.conn.execute(
            "SELECT * FROM nodes WHERE name=? AND kind=? ORDER BY id LIMIT 1", (name, kind)
        ).fetchone()
        return self._row_to_node(r) if r else None

    def topic_nodes(self) -> list[tuple[int, str, str]]:
        """(id, kind, name) of every entity/concept node — no json, no dataclass."""
        return self.conn.execute(
            "SELECT id, kind, name FROM nodes WHERE kind IN ('entity', 'concept')").fetchall()

    def all_nodes(self) -> list[Node]:
        return [self._row_to_node(r) for r in self.conn.execute("SELECT * FROM nodes")]

    # ---- sources ----
    @_locked
    def add_source(self, node_id: int, *, url, author, published_at,
                   raw_text, my_note, summary, content_hash=None) -> None:
        self.conn.execute(
            "INSERT OR REPLACE INTO sources"
            "(node_id,url,author,published_at,raw_text,my_note,summary,ingested_at,"
            "content_hash) VALUES (?,?,?,?,?,?,?,?,?)",
            (node_id, url, author, published_at,
             # compressed on write (~3x smaller); older rows stay plain text
             zlib.compress(raw_text.encode()) if raw_text else raw_text,
             my_note, summary, _now(),
             content_hash),
        )
        self._commit()

    def get_source(self, node_id: int) -> dict | None:
        r = self.conn.execute("SELECT * FROM sources WHERE node_id=?", (node_id,)).fetchone()
        if not r:
            return None
        src = dict(r)
        if isinstance(src["raw_text"], bytes):
            src["raw_text"] = zlib.decompress(src["raw_text"]).decode()
        return src

    def find_source_by_url(self, url: str) -> int | None:
        r = self.conn.execute("SELECT node_id FROM sources WHERE url=? LIMIT 1",
                              (url,)).fetchone()
        return r["node_id"] if r else None

    def find_source_by_hash(self, content_hash: str) -> int | None:
        r = self.conn.execute("SELECT node_id FROM sources WHERE content_hash=? LIMIT 1",
                              (content_hash,)).fetchone()
        return r["node_id"] if r else None

    # ---- edges ----
    @_locked
    def add_edge(self, src_id: int, dst_id: int, type: str, *,
                 weight=None, evidence=None, from_source_id=None) -> int | None:
        if type in SYMMETRIC_EDGES and src_id > dst_id:
            src_id, dst_id = dst_id, src_id
        cur = self.conn.execute(
            "INSERT OR IGNORE INTO edges"
            "(id,src_id,dst_id,type,weight,evidence,from_source_id,created_at)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (self._next_id("edges"), src_id, dst_id, type, weight, evidence, from_source_id,
             _now()),
        )
        self._commit()
        return cur.lastrowid if cur.rowcount else None

    def _row_to_edge(self, r: sqlite3.Row) -> Edge:
        return Edge(id=r["id"], src_id=r["src_id"], dst_id=r["dst_id"], type=r["type"],
                    weight=r["weight"], evidence=r["evidence"],
                    from_source_id=r["from_source_id"], created_at=r["created_at"])

    def all_edges(self) -> list[Edge]:
        return [self._row_to_edge(r) for r in self.conn.execute("SELECT * FROM edges")]

    def edges_for(self, node_id: int) -> list[Edge]:
        rows = self.conn.execute(
            "SELECT * FROM edges WHERE src_id=? OR dst_id=?", (node_id, node_id))
        return [self._row_to_edge(r) for r in rows]

    def reach(self, start_id: int, k: int) -> list[int]:
        rows = self.conn.execute(
            """
            WITH RECURSIVE reach(id, depth) AS (
              SELECT ?, 0
              UNION
              SELECT CASE WHEN e.src_id = r.id THEN e.dst_id ELSE e.src_id END, depth + 1
              FROM edges e JOIN reach r ON e.src_id = r.id OR e.dst_id = r.id
              WHERE depth < ?
            ) SELECT DISTINCT id FROM reach
            """, (start_id, k)).fetchall()
        return [r[0] for r in rows]

    # ---- lean reads for the /graph wire (no json data, no dataclasses) ----
    def graph_rows(self, ids: list[int] | None = None,
                   bbox: tuple[float, float, float, float] | None = None,
                   ) -> tuple[list[tuple], list[tuple]]:
        """(nodes, edges) as plain tuples: nodes (id, kind, name, x, y), edges
        (src, dst, type, weight). `ids` limits both to that node set; `bbox`
        keeps placed nodes inside it plus every unplaced node."""
        where, args = [], []
        if ids is not None:
            where.append("id IN (SELECT value FROM json_each(?))")
            args.append(json.dumps(ids))
        if bbox is not None:
            where.append("(x IS NULL OR (x BETWEEN ? AND ? AND y BETWEEN ? AND ?))")
            args += [bbox[0], bbox[2], bbox[1], bbox[3]]
        sql = "SELECT id, kind, name, x, y FROM nodes"
        if where:
            sql += " WHERE " + " AND ".join(where) + " ORDER BY id"  # same order as a full scan
        nodes = self.conn.execute(sql, args).fetchall()
        if ids is None and bbox is None:
            edges = self.conn.execute("SELECT src_id, dst_id, type, weight FROM edges").fetchall()
        else:
            keep = json.dumps([n[0] for n in nodes])
            edges = self.conn.execute(
                "SELECT src_id, dst_id, type, weight FROM edges"
                " WHERE src_id IN (SELECT value FROM json_each(?))"
                " AND dst_id IN (SELECT value FROM json_each(?)) ORDER BY id",
                (keep, keep)).fetchall()
        return nodes, edges

    def graph_cursor(self) -> str:
        """Highest node and edge ids ever issued plus the layout generation, as
        "<node>:<edge>:<layout>" — the /graph delta cursor. Ids are never reused
        (id_hw), so "above the cursor" is exactly what was added since."""
        hw = dict(self.conn.execute("SELECT name, max_id FROM id_hw").fetchall())
        return f"{hw.get('nodes', 0)}:{hw.get('edges', 0)}:{hw.get('layout', 0)}"

    def graph_rows_after(self, node_id: int, edge_id: int,
                         laid: int) -> tuple[list[tuple], list[tuple]]:
        """Nodes and edges added after a cursor, plus nodes a layout moved since
        (ingest only ever appends; a dismiss is applied by the client that asked)."""
        nodes = self.conn.execute(
            "SELECT id, kind, name, x, y FROM nodes WHERE id > ? OR laid > ? ORDER BY id",
            (node_id, laid)).fetchall()
        edges = self.conn.execute(
            "SELECT src_id, dst_id, type, weight FROM edges WHERE id > ? ORDER BY id",
            (edge_id,)).fetchall()
        return nodes, edges

    def neighbors(self, node_id: int, limit: int) -> tuple[list[tuple], int]:
        """Up to `limit` (edge, neighbour-node) pairs in one join, plus the total."""
        total = self.conn.execute(
            "SELECT count(*) FROM edges WHERE src_id=? OR dst_id=?", (node_id, node_id)
        ).fetchone()[0]
        rows = self.conn.execute(
            "SELECT e.type, e.weight, e.evidence, n.id, n.kind, n.name, n.data"
            " FROM edges e JOIN nodes n"
            " ON n.id = CASE WHEN e.src_id = ? THEN e.dst_id ELSE e.src_id END"
            " WHERE e.src_id = ? OR e.dst_id = ? LIMIT ?",
            (node_id, node_id, node_id, limit)).fetchall()
        return rows, total

    # ---- vectors ----
    def warm_vectors(self) -> None:
        """Load vec_nodes into the in-memory matrix (seconds at 50k rows, so the
        api calls this off the request path). Until it is warm, knn falls back
        to sqlite-vec."""
        if not self.vec_available or self._mat is not None:
            return
        seen = self._vec_writes
        try:
            ids, vecs = self._read_vec_chunks()
        except (sqlite3.Error, ValueError, KeyError):
            ids, vecs = self._read_vec_rows()
        with self.lock:
            # a vector write landed while loading: skip, the next warm reloads
            if self._mat is None and not self._tx and self._vec_writes == seen:
                self._mat = _Matrix(ids, vecs)

    def _read_vec_rows(self) -> tuple[list[int], np.ndarray]:
        # the public path: one vec0 row lookup each, ~8s at 50k rows
        rows = self.conn.execute("SELECT node_id, embedding FROM vec_nodes").fetchall()
        vecs = (np.frombuffer(b"".join(r[1] for r in rows), dtype=np.int8)
                .reshape(len(rows), -1) if rows else np.zeros((0, 0), np.int8))
        return [r[0] for r in rows], vecs

    def _read_vec_chunks(self) -> tuple[list[int], np.ndarray]:
        """Fast path: read sqlite-vec's shadow tables (one blob per 1024-vector
        chunk) instead of one row at a time — ~50 reads at 50k rows. That layout
        is sqlite-vec internal (checked on 0.1.9), so the result is spot-checked
        against the public path and any mismatch raises -> caller falls back."""
        locs = self.conn.execute(
            "SELECT rowid, chunk_id, chunk_offset FROM vec_nodes_rowids"
            " WHERE chunk_id IS NOT NULL ORDER BY rowid").fetchall()
        if not locs:
            return [], np.zeros((0, 0), np.int8)
        chunks = {cid: np.frombuffer(blob, dtype=np.int8) for cid, blob in self.conn.execute(
            "SELECT rowid, vectors FROM vec_nodes_vector_chunks00")}
        size = self.conn.execute("SELECT size FROM vec_nodes_chunks LIMIT 1").fetchone()[0]
        dim = next(iter(chunks.values())).shape[0] // size
        ids = [r[0] for r in locs]
        vecs = np.empty((len(locs), dim), dtype=np.int8)
        for k, (_, cid, off) in enumerate(locs):
            vecs[k] = chunks[cid][off * dim:(off + 1) * dim]
        for k in (0, len(ids) // 2, len(ids) - 1):
            blob = self.conn.execute("SELECT embedding FROM vec_nodes WHERE node_id=?",
                                     (ids[k],)).fetchone()
            if blob is None or not np.array_equal(np.frombuffer(blob[0], np.int8), vecs[k]):
                raise ValueError("vec0 layout changed")
        return ids, vecs

    @_locked
    def add_embedding(self, node_id: int, vector: list[float]) -> None:
        if not self.vec_available:
            return
        self.conn.execute(
            "INSERT OR REPLACE INTO vec_nodes(node_id, embedding) VALUES (?, vec_int8(?))",
            (node_id, _i8(vector).tobytes()),
        )
        self._vec_writes += 1
        if self._mat is not None:
            self._mat.put(node_id, np.asarray(vector, dtype=np.float32))
        self._commit()

    def get_embedding(self, node_id: int) -> list[float] | None:
        if not self.vec_available:
            return None
        r = self.conn.execute(
            "SELECT embedding FROM vec_nodes WHERE node_id=?", (node_id,)).fetchone()
        if r is None:
            return None
        # int8 scale (|component| <= 127): callers only use the direction
        return np.frombuffer(r["embedding"], np.int8).astype(np.float32).tolist()

    def get_embeddings(self, node_ids: list[int]) -> dict[int, list[float]]:
        """Batch get_embedding; served from the in-memory matrix when warm."""
        if not self.vec_available or not node_ids:
            return {}
        with self.lock:
            if self._mat is not None:
                pos = self._mat.pos
                return {i: self._mat.row(pos[i]) for i in node_ids if i in pos}
        out = {}
        for i in node_ids:
            v = self.get_embedding(i)
            if v is not None:
                out[i] = v
        return out

    def knn(self, vector: list[float], k: int) -> list[tuple[int, float]]:
        if not self.vec_available:
            return []
        with self.lock:
            if self._mat is not None:
                return self._mat.knn(np.asarray(vector, dtype=np.float32), k)
        rows = self.conn.execute(
            "SELECT node_id, distance FROM vec_nodes "
            "WHERE embedding MATCH vec_int8(?) AND k = ? ORDER BY distance",
            (_i8(vector).tobytes(), k),
        ).fetchall()
        return [(r["node_id"], 1.0 - r["distance"]) for r in rows]  # cosine distance → score

    def interest_pool(self, *, half_life_days: float, min_weight: float,
                      ) -> list[tuple[str, float, list[float] | None]]:
        """Behaviorally-confirmed interests: entity/concept nodes referenced by
        mentions/about edges from distinct sources, each source's contribution
        exponentially decayed by ingest age. Returns (name, weight, embedding)
        sorted by weight descending, only nodes with weight >= min_weight."""
        now = datetime.now(timezone.utc)
        rows = self.conn.execute(
            "SELECT e.dst_id AS node_id, s.ingested_at AS ingested_at "
            "FROM edges e JOIN sources s ON s.node_id = e.src_id "
            "WHERE e.type IN ('mentions','about') "
            "GROUP BY e.dst_id, e.src_id",  # one vote per (source, node) pair
        ).fetchall()
        weights: dict[int, float] = {}
        for r in rows:
            age_days = (now - datetime.fromisoformat(r["ingested_at"])).total_seconds() / 86400
            weights[r["node_id"]] = weights.get(r["node_id"], 0.0) + 0.5 ** (age_days / half_life_days)
        keep = [nid for nid, w in weights.items() if w >= min_weight]
        names = dict(self.conn.execute(
            "SELECT id, name FROM nodes WHERE id IN (SELECT value FROM json_each(?))",
            (json.dumps(keep),)).fetchall())
        vecs = self.get_embeddings([nid for nid in keep if nid in names])
        out = [(names[nid], weights[nid], vecs.get(nid)) for nid in keep if nid in names]
        out.sort(key=lambda t: t[1], reverse=True)
        return out

    # ---- dismissed (the "not interested" feedback loop) ----
    @_locked
    def dismiss_node(self, node_id: int) -> str:
        """Delete a node and remember it so future ingests suppress the topic.
        Returns the dismissed name. Raises ValueError for missing or source nodes."""
        node = self.get_node(node_id)
        if node is None:
            raise ValueError(f"node {node_id} not found")
        if node.kind == KIND_SOURCE:
            raise ValueError("source nodes cannot be dismissed")
        vec = self.get_embedding(node_id)
        blob = struct.pack(f"{len(vec)}f", *vec) if vec is not None else None
        self.conn.execute(
            "INSERT INTO dismissed(name, kind, embedding, dismissed_at) VALUES (?,?,?,?)",
            (node.name, node.kind, blob, _now()),
        )
        self.conn.execute("DELETE FROM edges WHERE src_id=? OR dst_id=?", (node_id, node_id))
        if self.vec_available:
            self.conn.execute("DELETE FROM vec_nodes WHERE node_id=?", (node_id,))
            self._vec_writes += 1
            if self._mat is not None:
                self._mat.drop(node_id)
        self.conn.execute("DELETE FROM nodes WHERE id=?", (node_id,))
        self._commit()
        self.log("dismiss", f"node={node_id} {node.name!r}")
        return node.name

    def all_dismissed(self) -> list[tuple[str, list[float] | None]]:
        """(name, embedding) for every dismissed record; embedding may be None."""
        out: list[tuple[str, list[float] | None]] = []
        for r in self.conn.execute("SELECT name, embedding FROM dismissed"):
            blob = r["embedding"]
            vec = list(struct.unpack(f"{len(blob) // 4}f", blob)) if blob else None
            out.append((r["name"], vec))
        return out

    # ---- log ----
    @_locked
    def log(self, op: str, detail: str) -> None:
        self.conn.execute("INSERT INTO log(ts, op, detail) VALUES (?,?,?)", (_now(), op, detail))
        self._commit()

    def close(self) -> None:
        self.conn.close()
