import hashlib
from dataclasses import dataclass

from ..config import Settings
from ..graph.store import GraphStore
from ..graph.models import KIND_SOURCE, KIND_ENTITY, KIND_CONCEPT
from ..graph import similarity
from ..logging_config import get_logger
from ..providers.base import LLMProvider, EmbeddingProvider
from .loaders import load_url
from .pool import bg
from .render import screenshot as _screenshot
from .resolve import drop_dismissed, resolve
from .salience import rank_entities

log = get_logger("ingest")
VISION_PROMPT = (
    "You are reading screenshots of a web page. Transcribe any tables as markdown "
    "and describe charts, figures, and infographics in prose. Report only the page's "
    "content; ignore navigation, ads, and boilerplate. If there is no meaningful "
    "visual content, reply with nothing."
)


@dataclass
class IngestResult:
    source_id: int
    title: str
    summary: str
    nodes_added: int
    nodes_reused: int
    typed_edges_added: int
    similar_edges_added: int
    node_ids: list[int]
    deduped: bool = False   # true ⇒ content was already ingested; no-op run (A5)


def _dedup_result(store: GraphStore, source_id: int) -> IngestResult:
    node = store.get_node(source_id)
    src = store.get_source(source_id) or {}
    log.info("dedup: already ingested as source %d — no-op", source_id)
    return IngestResult(source_id=source_id, title=node.name if node else "",
                        summary=src.get("summary") or "", nodes_added=0, nodes_reused=0,
                        typed_edges_added=0, similar_edges_added=0,
                        node_ids=[source_id], deduped=True)


def ingest(store: GraphStore, llm: LLMProvider, embedder: EmbeddingProvider,
           settings: Settings, *, url=None, note=None, fetch=None,
           abstraction=None, visual: bool = False, vision=None,
           render_fn=None, on_stage=None, doc=None) -> IngestResult:
    level = abstraction or settings.extraction_abstraction
    report = on_stage or (lambda _s: None)  # stage progress callback; no-op if unset
    log.info("ingest start: url=%s note=%s abstraction=%s",
             url or "-", "yes" if note else "no", level)

    # dedup gate 1 (A5): a known url is a no-op before we even fetch — unless a
    # note came with it (a new note changes the content; gate 2 decides then)
    if url and not note:
        existing = store.find_source_by_url(url)
        if existing is not None:
            return _dedup_result(store, existing)

    # a preloaded doc (pdf upload, any future loader) skips the url fetch —
    # every loader normalizes to the same LoadedDoc shape (A2)
    if doc is None:
        if url:
            report("loading")
        doc = load_url(url, fetch=fetch) if url else None
    title = (doc.title if doc and doc.title else None) or (url or "Note")
    article = doc.text if doc else ""

    vlm_text = ""
    if visual and url and vision is not None:
        try:
            report("visuals")
            imgs = (render_fn or _screenshot)(url, settings=settings)
            vlm_text = vision.describe_image(imgs, VISION_PROMPT) if imgs else ""
        except Exception:
            log.warning("visual enrichment failed for %s — skipping", url)

    parts = []
    if article:
        parts.append("ARTICLE:\n" + article)
    if note:
        parts.append("MY TAKE:\n" + note)
    if vlm_text:
        parts.append("VISUAL CONTENT:\n" + vlm_text)
    combined = "\n\n".join(parts) or title

    # dedup gate 2 (A5): identical content (e.g. the same article syndicated at
    # another url) never reaches the llm twice
    content_hash = hashlib.sha256(combined.encode()).hexdigest()
    existing = store.find_source_by_hash(content_hash)
    if existing is not None:
        return _dedup_result(store, existing)

    # llm phase: nothing below writes to the store until the transaction at the
    # end, so a failure anywhere leaves no partial source behind (and the
    # content hash unsaved, so a retry is not mistaken for a duplicate).
    # summarize, extract and the source embed are independent — run them together.
    # merged mode folds summarize + extract + relate into one digest call; relate
    # is keyed on extracted (pre-resolve) names, so it can ride along.
    report("extracting")
    interests = store.interest_pool(half_life_days=settings.interest_half_life_days,
                                    min_weight=settings.interest_min_weight)
    dismissed_names = [name for name, _ in store.all_dismissed()]
    top_n = settings.interest_prompt_top_n
    ext_kw = dict(abstraction=level, interests=[name for name, _, _ in interests[:top_n]],
                  avoid=dismissed_names[-top_n:])
    merged = settings.ingest_llm_mode == "merged"
    f_summary = None if merged else bg(llm.summarize, combined)
    f_src_vec = bg(embedder.embed, [combined], kind="document")
    digest = llm.digest(combined, **ext_kw) if merged else None
    if merged and digest is None:
        log.warning("merged ingest call failed validation for %r — falling back to "
                    "separate calls", title)
        f_summary = bg(llm.summarize, combined)
    extraction = digest.extraction if digest else llm.extract(combined, **ext_kw)
    entities = list(extraction.entities)
    concepts = list(extraction.concepts)
    log.info("extracted %d entities, %d concepts from %r",
             len(entities), len(concepts), title)
    log.debug("raw entities: %r", entities)
    log.debug("raw concepts: %r", concepts)

    # 5. Embed (source + each extracted node — name + description), one batch
    report("embedding")
    ent_texts = [f"{n.name}. {n.description}".strip() for n in entities]
    con_texts = [f"{n.name}. {n.description}".strip() for n in concepts]
    log.debug("texts to embed: %r", ent_texts + con_texts)
    vecs = embedder.embed(ent_texts + con_texts, kind="document") if ent_texts + con_texts else []
    ent_vecs, con_vecs = vecs[:len(ent_texts)], vecs[len(ent_texts):]
    src_vec = f_src_vec.result()[0]
    summary = digest.summary if digest else f_summary.result()
    log.debug("summarized (%d chars in, %d chars out)", len(combined), len(summary))

    # 5b. suppress dismissed topics — user said "not interested", permanently.
    #     runs before the salience cap so suppressed entities don't eat cap slots.
    #     confirmed interests can rescue a near-dismissed vector (knn score).
    entities, ent_vecs = drop_dismissed(store, entities, ent_vecs, settings, positives=interests)
    concepts, con_vecs = drop_dismissed(store, concepts, con_vecs, settings, positives=interests)

    # 5a. Abstraction cap — keep only the most salient entities for this level.
    #     Concepts are left uncapped; the dial throttles the entity flood.
    cap = settings.entity_cap(level)
    n_before = len(entities)
    entities, ent_vecs = rank_entities(entities, ent_vecs, src_vec, combined, cap)
    if len(entities) < n_before:
        log.info("salience cap (%s): kept %d of %d entities", level, len(entities), n_before)

    extracted = entities + concepts
    node_vecs = ent_vecs + con_vecs
    log.debug("embedded source + %d nodes", len(node_vecs))
    if not extracted:
        log.warning("no entities or concepts extracted from %r — graph unchanged", title)

    # 6. Resolve extracted nodes against the store and within this batch, while
    #    relate (keyed only on the extracted names) runs alongside.
    #    Uses merge/ambiguous/fuzzy knobs; the LLM is consulted only for the gray band.
    report("resolving")
    names = list(dict.fromkeys(n.name for n in extracted))
    f_rels = bg(llm.relate, names, combined) if names and not digest else None
    resolutions = resolve(store, extracted, node_vecs, settings=settings, llm=llm)
    # merged relations may name nodes dropped above; the write loop skips those
    relations = digest.relations if digest else (f_rels.result() if f_rels else [])

    # write phase: one transaction, under the store lock
    report("relating")
    with store.transaction():
        # source node first (always new)
        source_id = store.add_node(KIND_SOURCE, title, {"description": summary})
        store.add_source(source_id, url=url, author=(doc.author if doc else None),
                         published_at=(doc.published_at if doc else None),
                         raw_text=article, my_note=note, summary=summary,
                         content_hash=content_hash)
        store.add_embedding(source_id, src_vec)

        # 9a. Persist new nodes (or reuse) — build name -> id map
        name_to_id: dict[str, int] = {}
        nodes_added = nodes_reused = 0
        new_node_ids: list[int] = []
        kept = []
        for r in resolutions:
            if r.existing_id is not None:
                if store.get_node(r.existing_id) is None:
                    # dismissed while the llm phase ran: honour the dismissal
                    log.info("skipped %r: its match was dismissed mid-ingest", r.extracted.name)
                    continue
                nid = r.existing_id
                nodes_reused += 1
            elif r.batch_canonical is not None:
                nid = name_to_id.get(resolutions[r.batch_canonical].extracted.name)
                if nid is None:
                    continue
            else:
                kind = KIND_ENTITY if r.extracted.kind == "entity" else KIND_CONCEPT
                data = {"description": r.extracted.description}
                if r.extracted.type:
                    data["type"] = r.extracted.type
                nid = store.add_node(kind, r.extracted.name, data)
                store.add_embedding(nid, r.vector)
                nodes_added += 1
                new_node_ids.append(nid)
            name_to_id[r.extracted.name] = nid
            kept.append(r)

        touched_ids = list(dict.fromkeys([source_id, *name_to_id.values()]))

        # 7. Relate — source -> node (mentions/about) + node <-> node typed edges
        typed_edges = 0
        for r in kept:
            nid = name_to_id[r.extracted.name]
            etype = "about" if r.extracted.kind == "concept" else "mentions"
            if store.add_edge(source_id, nid, etype, evidence="extracted from source",
                              from_source_id=source_id) is not None:
                typed_edges += 1
        for rel in relations:
            if rel.src_name in name_to_id and rel.dst_name in name_to_id:
                if store.add_edge(name_to_id[rel.src_name], name_to_id[rel.dst_name], rel.type,
                                  evidence=rel.evidence, from_source_id=source_id) is not None:
                    typed_edges += 1

        # 8. Similar — top-k per newly added node
        report("linking")
        similar_edges = 0
        vec_of = {name_to_id[r.extracted.name]: r.vector for r in kept}
        for nid in new_node_ids:
            for other_id, score in similarity.top_k_similar(
                    store, nid, vec_of[nid], settings.similar_top_k, settings.similar_threshold):
                if store.add_edge(nid, other_id, "similar-to", weight=round(score, 4),
                                  from_source_id=source_id) is not None:
                    similar_edges += 1

        store.log("ingest", f"source={source_id} +{nodes_added} nodes "
                            f"({nodes_reused} reused) +{typed_edges} typed +{similar_edges} similar")

    # 10. Log + return
    log.info("nodes: +%d new, %d reused", nodes_added, nodes_reused)
    log.info("edges: +%d typed, +%d similar", typed_edges, similar_edges)
    log.info("ingest done: source=%s %r (%d nodes touched)",
             source_id, title, len(touched_ids))
    return IngestResult(source_id=source_id, title=title, summary=summary,
                        nodes_added=nodes_added, nodes_reused=nodes_reused,
                        typed_edges_added=typed_edges, similar_edges_added=similar_edges,
                        node_ids=touched_ids)
