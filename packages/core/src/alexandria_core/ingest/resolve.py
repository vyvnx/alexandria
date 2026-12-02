import functools
import re
from dataclasses import dataclass

import numpy as np
from rapidfuzz import fuzz, process

from ..config import Settings
from ..graph.store import GraphStore
from ..graph.models import KIND_ENTITY, KIND_CONCEPT
from ..logging_config import get_logger
from .pool import bg
from ..providers.base import ExtractedNode, LLMProvider, Vector

log = get_logger("ingest")

_KIND = {"entity": KIND_ENTITY, "concept": KIND_CONCEPT}
_ARTICLES = {"the", "a", "an"}
_KNN_K = 5


@dataclass
class Resolution:
    extracted: ExtractedNode
    vector: Vector
    existing_id: int | None = None      # matched an existing stored node
    batch_canonical: int | None = None  # matched an earlier item in this same batch (index)


@functools.lru_cache(maxsize=200_000)  # names recur across ingests
def canonical_name(name: str) -> str:
    """Order-independent identity key: lowercase, strip possessives + punctuation,
    fold light plurals, drop articles, sort tokens. Possessives, plurals, word order
    and articles all collapse to the same key."""
    s = name.lower()
    s = re.sub(r"'s\b", "", s)         # possessive: dijkstra's -> dijkstra
    s = re.sub(r"s'\b", "s", s)        # plural possessive: algorithms' -> algorithms
    s = re.sub(r"[^\w\s]", " ", s)     # strip remaining punctuation
    tokens = []
    for tok in s.split():
        if tok in _ARTICLES:
            continue
        if len(tok) > 3 and tok.endswith("s"):
            tok = tok[:-1]             # light singular/plural fold
        tokens.append(tok)
    return " ".join(sorted(tokens))


def _cosine(a: Vector, b: Vector) -> float:
    a, b = np.asarray(a, dtype=np.float64), np.asarray(b, dtype=np.float64)
    na, nb = np.linalg.norm(a), np.linalg.norm(b)
    return float(a @ b / (na * nb)) if na and nb else 0.0


def _unit_rows(vecs: list[Vector]) -> np.ndarray | None:
    if not vecs:
        return None
    m = np.asarray(vecs, dtype=np.float64)
    n = np.linalg.norm(m, axis=1, keepdims=True)
    return m / np.where(n == 0, 1, n)


def drop_dismissed(store: GraphStore, extracted: list[ExtractedNode], vectors: list[Vector],
                   settings: Settings,
                   positives: list[tuple[str, float, Vector | None]] | None = None,
                   ) -> tuple[list[ExtractedNode], list[Vector]]:
    """Suppress topics the user dismissed as "not interested": drop any extracted
    node matching a dismissed record by canonical name, or by embedding cosine
    >= merge_threshold — unless it sits even closer to a behaviorally-confirmed
    interest (`positives`, from GraphStore.interest_pool), in which case it is
    kept. Only proximity to the negative pool can suppress; distance from the
    positive pool never does, so novel topics always pass through."""
    dismissed = store.all_dismissed()
    if not dismissed:
        return list(extracted), list(vectors)
    canon_dismissed = {canonical_name(name): name for name, _ in dismissed}
    neg = [(name, dvec) for name, dvec in dismissed if dvec is not None]
    pos = [(name, pvec) for name, _w, pvec in (positives or []) if pvec is not None]
    # one matmul per pool instead of a python cosine per (node, record) pair
    neg_m = _unit_rows([v for _, v in neg])
    pos_m = _unit_rows([v for _, v in pos])
    kept_nodes: list[ExtractedNode] = []
    kept_vecs: list[Vector] = []
    for node, vec in zip(extracted, vectors):
        # an exact canonical-name match is a hard drop — the user named it.
        match = canon_dismissed.get(canonical_name(node.name))
        if match is None and neg_m is not None:
            q = _unit_rows([vec])[0]
            scores = neg_m @ q
            j = int(np.argmax(scores))
            neg_cos, neg_name = float(scores[j]), neg[j][0]
            if neg_cos >= settings.merge_threshold:
                # knn score: recurring behaviour outvotes a nearby dismissal.
                pos_cos, pos_name = 0.0, None
                if pos_m is not None:
                    pscores = pos_m @ q
                    k = int(np.argmax(pscores))
                    pos_cos, pos_name = float(pscores[k]), pos[k][0]
                if pos_cos > neg_cos:
                    log.info("kept %r: interest %r (%.3f) outscores dismissed %r (%.3f)",
                             node.name, pos_name, pos_cos, neg_name, neg_cos)
                else:
                    match = neg_name
        if match is not None:
            log.info("suppressed dismissed topic: %r (matches %r)", node.name, match)
            continue
        kept_nodes.append(node)
        kept_vecs.append(vec)
    return kept_nodes, kept_vecs


@dataclass
class _Cand:
    cosine: float
    name: str
    existing_id: int | None = None     # a stored node
    batch_index: int | None = None     # an earlier item in this batch


def resolve(store: GraphStore, extracted: list[ExtractedNode], vectors: list[Vector],
            *, settings: Settings, llm: LLMProvider | None = None) -> list[Resolution]:
    """Resolve each extracted node against a unified pool (store + earlier batch items)
    via a cheapest→costliest cascade: canonical name → fuzzy/embedding → LLM gray zone."""
    merge_t = settings.merge_threshold
    amb_t = settings.ambiguous_threshold
    fuzzy_r = settings.fuzzy_ratio

    # Stage 1 index: {canonical name -> node id}, built once over store entity/concept
    # nodes; the per-kind canon lists feed the stage-2 fuzzy scan.
    canon_to_store: dict[str, int] = {}
    by_kind: dict[str, _KindIndex] = {}
    for nid, nkind, name in store.topic_nodes():
        canon = canonical_name(name)
        canon_to_store.setdefault(canon, nid)
        ki = by_kind.setdefault(nkind, _KindIndex())
        ki.ids.append(nid)
        ki.names.append(name)
        ki.canons.append(canon)
        ki.pos[nid] = len(ki.ids) - 1

    out: list[Resolution] = []
    gray: list = []                         # (resolution, candidate, future verdict)
    batch: list[dict] = []                  # earlier resolved items (in-memory half of the pool)
    batch_by_canon: dict[str, int] = {}     # canonical -> earliest batch index

    for i, (node, vec) in enumerate(zip(extracted, vectors)):
        kind = _KIND.get(node.kind, KIND_CONCEPT)
        canon = canonical_name(node.name)
        res = Resolution(extracted=node, vector=vec)

        # ---- Stage 1: exact canonical match (kind-agnostic, free) ----
        store_hit = canon_to_store.get(canon)
        if store_hit is not None:
            res.existing_id = store_hit
        elif canon in batch_by_canon:
            res.batch_canonical = batch_by_canon[canon]
        else:
            # ---- Stage 2 + 3: fuzzy/embedding propose; embedding or LLM decides ----
            cand = _best_candidate(store, by_kind.get(kind), kind, canon, vec, fuzzy_r, amb_t, batch)
            if cand is not None:
                if cand.cosine >= merge_t:
                    _apply(res, cand)                      # auto-merge
                elif cand.cosine >= amb_t and llm is not None:
                    # gray zone — ask the LLM; verdicts don't feed later items,
                    # so all of this batch's questions run concurrently below
                    gray.append((res, cand, bg(llm.same_topic, node.name, cand.name)))

        out.append(res)
        batch.append({"canon": canon, "name": node.name, "kind": kind, "vec": vec, "index": i})
        batch_by_canon.setdefault(canon, i)
    for res, cand, verdict in gray:
        if verdict.result().same_topic:
            _apply(res, cand)                              # gray zone — LLM said same
    return out


def _apply(res: Resolution, cand: _Cand) -> None:
    if cand.existing_id is not None:
        res.existing_id = cand.existing_id
    else:
        res.batch_canonical = cand.batch_index


@dataclass
class _KindIndex:
    ids: list = None
    names: list = None
    canons: list = None
    pos: dict = None

    def __post_init__(self):
        self.ids, self.names, self.canons, self.pos = [], [], [], {}


def _best_candidate(store: GraphStore, index: _KindIndex | None, kind: str, canon: str, vec: Vector,
                    fuzzy_r: int, amb_t: float, batch: list[dict]) -> _Cand | None:
    cands: list[_Cand] = []

    # Embedding neighbours from the store (cosine comes straight from knn).
    # Stage 3 is kind-aware; cross-kind only via Stage 1.
    if index is not None:
        knn_cos = {nid: cos for nid, cos in store.knn(vec, _KNN_K) if nid in index.pos}
        # Stage 2: fuzzy name proposes candidates knn didn't surface; score them directly.
        fuzzy = [index.ids[i] for _, _, i in process.extract(
            canon, index.canons, scorer=fuzz.token_set_ratio, score_cutoff=fuzzy_r, limit=None)
            if index.ids[i] not in knn_cos]
        embs = store.get_embeddings(fuzzy)
        for nid, emb in embs.items():
            knn_cos[nid] = _cosine(vec, emb)
        for nid, cos in knn_cos.items():
            cands.append(_Cand(cosine=cos, name=index.names[index.pos[nid]], existing_id=nid))

    # Earlier items in this same batch (the in-memory half of the unified pool).
    for b in batch:
        if b["kind"] != kind:
            continue
        cos = _cosine(vec, b["vec"])
        if cos >= amb_t or fuzz.token_set_ratio(canon, b["canon"]) >= fuzzy_r:
            cands.append(_Cand(cosine=cos, name=b["name"], batch_index=b["index"]))

    if not cands:
        return None
    return max(cands, key=lambda c: c.cosine)   # one decision, on the strongest candidate
