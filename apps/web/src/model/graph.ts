/* The one in-memory graph model. `GET /graph` is adapted into a single
   graphology instance that the engine renders and (later) the WASM algo core
   reads. The wire shape is known *only* here (frontend-architecture §8). */

import Graph from "graphology";

import {
  isSemantic,
  type EdgeType,
  type GraphResponse,
  type NodeId,
  type WireEdge,
  type WireNode,
  type NodeKind,
  type VizConfig,
} from "./types";
import { blend, palette } from "./theme";

/** Just the two sizing knobs from VizConfig; defaulted so callers/tests stay
    simple. The full config is threaded through from `GET /config` at runtime. */
export type SizeConfig = Pick<VizConfig, "star_size_min" | "star_size_max">;
const DEFAULT_SIZE: SizeConfig = { star_size_min: 4, star_size_max: 11 };

export const kindColor = (kind: NodeKind): string =>
  palette().kind[kind] ?? palette().kind.concept;
export const edgeColor = (type: EdgeType): string =>
  isSemantic(type) ? palette().semanticEdge : palette().typedEdge;

// alpha scaled by weight so weak similar-to links recede (§9)
function edgeDisplayColor(type: string, weight: number | null | undefined): string {
  const semantic = isSemantic(type);
  const alpha = (semantic ? 0.35 + 0.45 * (weight ?? 0.5) : 0.7) * palette().edgeAlpha;
  return blend(edgeColor(type as EdgeType), alpha);
}

/** Repaint every node and edge with the current palette, in place (a theme
    switch) — a rebuild from wire data would drop deltas merged since load. */
export function recolor(graph: Graph): void {
  graph.updateEachNodeAttributes((_, a) => ({ ...a, color: kindColor(a.kind) }));
  graph.updateEachEdgeAttributes((_, a) => ({ ...a, color: edgeDisplayColor(a.etype, a.weight) }));
}

/** Edge key is deterministic so highlight()/picking can reference edges by id. */
export const edgeKey = (src: number, dst: number, type: string): EdgeId_ =>
  `${src}-${dst}-${type}`;
type EdgeId_ = string;

// Deterministic spread on a disc so first paint isn't a single dot; the
// force layout then takes over. Deterministic (not random) keeps reloads stable.
function seedPosition(index: number, total: number): { x: number; y: number } {
  const golden = Math.PI * (3 - Math.sqrt(5)); // golden-angle spiral
  const r = Math.sqrt(index + 0.5) / Math.sqrt(total || 1);
  const a = index * golden;
  return { x: Math.cos(a) * r * 10, y: Math.sin(a) * r * 10 };
}

export interface BuildResult {
  graph: Graph;
}

/** Adapt the API payload into a graphology graph ready for the engine. */
export function buildGraph(
  data: GraphResponse,
  cfg: SizeConfig = DEFAULT_SIZE,
): Graph {
  const graph = new Graph({ multi: true, type: "undirected" });
  const total = data.nodes.length;

  data.nodes.forEach((n, i) => {
    // server-settled position wins; spiral seed only until the server lays it out
    addWireNode(graph, n, seedPosition(i, total));
  });
  for (const e of data.edges) addWireEdge(graph, e);

  sizeByWeight(graph, cfg);
  return graph;
}

function addWireNode(
  graph: Graph,
  n: WireNode,
  seed: { x: number; y: number },
  extra: { size?: number; weight?: number } = {},
): void {
  const placed = n.x != null && n.y != null;
  const pos = placed ? { x: n.x!, y: n.y! } : seed;
  graph.addNode(String(n.id), {
    label: n.name,
    kind: n.kind,
    color: kindColor(n.kind),
    x: pos.x,
    y: pos.y,
    placed,
    size: 4, // refined by revisit-weight below
    ...extra,
  });
}

function addWireEdge(graph: Graph, e: WireEdge): void {
  const src = String(e.src);
  const dst = String(e.dst);
  if (!graph.hasNode(src) || !graph.hasNode(dst)) return;
  const key = edgeKey(e.src, e.dst, e.type);
  if (graph.hasEdge(key)) return;
  const semantic = isSemantic(e.type);
  graph.addEdgeWithKey(key, src, dst, {
    etype: e.type,
    weight: e.weight,
    color: edgeDisplayColor(e.type, e.weight),
    size: semantic ? 0.6 : 1,
  });
}

/** Merge a `GET /graph?after=` delta into the live graph in place (no rebuild).
    Written for a graph Sigma is already rendering, where every attribute write
    is a renderer event: newcomers are added once with their final position and
    size, and only existing stars whose weight changed are touched. Newcomers
    start at the mean of their already-placed neighbours, so the pinned layout
    only nudges them into place. Returns the ids actually added. */
export function applyDelta(
  graph: Graph,
  delta: GraphResponse,
  cfg: SizeConfig = DEFAULT_SIZE,
): string[] {
  const fresh = new Map<string, WireNode>();
  const moved = new Map<string, WireNode>(); // known nodes the server layout placed
  for (const n of delta.nodes) {
    const id = String(n.id);
    if (!graph.hasNode(id)) fresh.set(id, n);
    else if (n.x != null && n.y != null) moved.set(id, n);
  }
  // before the newcomers are added, so their centroid seeds use the new spots
  if (moved.size)
    graph.updateEachNodeAttributes((id, a) => {
      const n = moved.get(id);
      if (n) Object.assign(a, { x: n.x, y: n.y, placed: true });
      return a;
    });
  const kindOf = (id: string) =>
    fresh.get(id)?.kind ?? (graph.hasNode(id) ? graph.getNodeAttribute(id, "kind") : undefined);
  const edges = delta.edges.filter((e) => {
    const s = String(e.src), t = String(e.dst);
    return kindOf(s) && kindOf(t) && !graph.hasEdge(edgeKey(e.src, e.dst, e.type));
  });

  // revisit-weight increments (same rule as sizeByWeight) and placed-neighbour sums
  const inc = new Map<string, number>();
  const pull = new Map<string, { x: number; y: number; k: number }>();
  for (const e of edges) {
    const ends = [String(e.src), String(e.dst)];
    if (e.type === "mentions" || e.type === "about")
      for (const end of ends) if (kindOf(end) !== "source") inc.set(end, (inc.get(end) ?? 0) + 1);
    for (const [a, b] of [ends, [ends[1], ends[0]]]) {
      if (!fresh.has(a) || !graph.hasNode(b) || !graph.getNodeAttribute(b, "placed")) continue;
      const p = pull.get(a) ?? { x: 0, y: 0, k: 0 };
      p.x += graph.getNodeAttribute(b, "x") as number;
      p.y += graph.getNodeAttribute(b, "y") as number;
      p.k++;
      pull.set(a, p);
    }
  }
  let maxOld = 0;
  graph.forEachNode((_n, a) => {
    if (a.kind !== "source") maxOld = Math.max(maxOld, (a.weight as number) ?? 0);
  });
  let maxNew = maxOld;
  for (const [id, d] of inc) {
    const base = fresh.has(id) ? 0 : ((graph.getNodeAttribute(id, "weight") as number) ?? 0);
    maxNew = Math.max(maxNew, base + d);
  }
  const sizeFor = (kind: string, w: number) => {
    if (kind === "source") return cfg.star_size_min;
    const t = maxNew > 0 ? Math.sqrt(w / maxNew) : 0;
    return cfg.star_size_min + t * (cfg.star_size_max - cfg.star_size_min);
  };

  for (const [id, n] of fresh) {
    const p = pull.get(id);
    // small deterministic offset so siblings of one hub don't stack exactly
    const jitter = ((Number(id) % 17) / 17) * 6.28;
    const seed = p
      ? { x: p.x / p.k + Math.cos(jitter), y: p.y / p.k + Math.sin(jitter) }
      : seedPosition(graph.order, graph.order + 1);
    const w = inc.get(id) ?? 0;
    addWireNode(graph, n, seed, { weight: w, size: sizeFor(n.kind, w) });
  }
  for (const e of edges) addWireEdge(graph, e);

  if (maxNew !== maxOld) {
    sizeByWeight(graph, cfg); // the scale moved: every star resizes
  } else {
    for (const [id, d] of inc) {
      if (fresh.has(id)) continue;
      const w = ((graph.getNodeAttribute(id, "weight") as number) ?? 0) + d;
      graph.mergeNodeAttributes(id, { weight: w, size: sizeFor(kindOf(id) as string, w) });
    }
  }
  return [...fresh.keys()];
}

/* Star magnitude ∝ *revisit-weight*: how many distinct sources mention a topic
   (its incident `mentions`/`about` edges), NOT raw degree. Degree conflates the
   revisit signal with `similar-to` (a machine guess), so a once-read concept
   near many others would wrongly outshine a topic read across five sources.
   Sources are excluded from weighting and pinned to the floor — luminance is
   carried by their colour, not size (plan §4). A stand-in until PageRank lands
   in the WASM core. */
export function sizeByWeight(
  graph: Graph,
  cfg: SizeConfig = DEFAULT_SIZE,
): void {
  const { star_size_min: min, star_size_max: max } = cfg;

  // tally in a plain map, then write once: the graph may already be rendered,
  // and every single-attribute write would be a renderer event
  const weight = new Map<string, number>();
  graph.forEachEdge((_edge, attrs, s, t) => {
    const etype = (attrs as { etype?: string }).etype;
    if (etype !== "mentions" && etype !== "about") return;
    for (const end of [s, t]) {
      if (graph.getNodeAttribute(end, "kind") === "source") continue;
      weight.set(end, (weight.get(end) ?? 0) + 1);
    }
  });

  let maxW = 0;
  graph.forEachNode((node, attrs) => {
    if (attrs.kind !== "source") maxW = Math.max(maxW, weight.get(node) ?? 0);
  });

  graph.updateEachNodeAttributes(
    (node, attrs) => {
      const w = weight.get(node) ?? 0;
      attrs.weight = w;
      if (attrs.kind === "source") {
        attrs.size = min; // fixed-small; weighted by colour
      } else {
        const t = maxW > 0 ? Math.sqrt(w / maxW) : 0; // sqrt compresses the long tail
        attrs.size = min + t * (max - min);
      }
      return attrs;
    },
    // no `attributes` hint on purpose: with one, Sigma repaints in place and
    // throws for nodes added since its last process (applyDelta's newcomers)
  );
}

/** Copy x/y from a previous graph onto every surviving node the server hasn't
    placed yet, so a data refresh nudges the layout instead of re-scrambling it
    (seed positions are index-based and shift when the node list changes).
    Server positions always win. Carried nodes count as `placed`; new nodes
    keep their seed. */
export function carryPositions(prev: Graph, next: Graph): void {
  next.forEachNode((node, attrs) => {
    if (attrs.placed || !prev.hasNode(node)) return;
    next.setNodeAttribute(node, "x", prev.getNodeAttribute(node, "x"));
    next.setNodeAttribute(node, "y", prev.getNodeAttribute(node, "y"));
    next.setNodeAttribute(node, "placed", true);
  });
}

export type { NodeId };
