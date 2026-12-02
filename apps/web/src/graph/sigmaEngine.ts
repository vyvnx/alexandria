/* Phase 0 GraphEngine: Sigma.js v3 + graphology; positions come from the server layout.
   Carries the design to ~50k nodes (frontend-architecture §19, Phase 0).

   The load-bearing rule lives here: hover, selection, filtering and highlight
   are all imperative internal state applied through Sigma's node/edge reducers
   and a single `refresh()`. None of it round-trips through React, so pan / zoom
   / hover cause ZERO React renders. Phase 1 swaps this file for a cosmos.gl
   implementation of the same interface — no UI change. */

import Graph from "graphology";
import type { Attributes } from "graphology-types";
import Sigma from "sigma";
import type { Settings } from "sigma/settings";
import type { EdgeDisplayData, NodeDisplayData } from "sigma/types";

import type { FilterMask } from "../model/filters";
import type { GalaxyMap } from "../model/galaxies";
import { carryPositions } from "../model/graph";
import type { EdgeId, NodeId } from "../model/types";
import { centroid, convexHull, padHull, type Point } from "./hull";
import { drawHover } from "./labels";
import type {
  EngineEventHandler,
  EngineEventName,
  EngineEvents,
  GraphEngine,
  NodeVisualAttrs,
} from "./engine";

// Dimmed tints applied to everything outside the current focus set, so a
// selection reads as a lit constellation against a receded field.
const MUTED_NODE = "rgba(120, 124, 158, 0.22)";
const MUTED_EDGE = "rgba(80, 86, 120, 0.10)";
const FOCUS_EDGE = "rgba(127, 227, 214, 0.92)"; // starlight — selected neighborhood (§9)

// Galaxy-overlay geometry (fixed internal defaults — see plan §3). Tuned to
// read like a celestial atlas: faint, smooth, generously spaced boundaries.
const HULL_PAD = 30; // px each hull vertex is pushed outward from the centroid
const ZONE_DASH = [5, 7]; // delicate dashed-boundary pattern
const ZONE_STROKE_ALPHA = 0.3; // discreet, like constellation lines on a sky chart
const ZONE_LABEL_ALPHA = 0.6;
const ZONE_FONT = '400 12px "JetBrains Mono", ui-monospace, monospace';

// Above this many nodes, edges hide while the camera moves (render cost).
const HIDE_EDGES_ON_MOVE_AT = 10_000;

/** hex `#rrggbb` → `rgba(...)` so zone strokes/labels can carry an alpha. */
function withAlpha(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
}

/** Trace a smooth closed curve that PASSES THROUGH every point, via a uniform
    Catmull-Rom spline expressed as cubic Béziers. A midpoint-quadratic would cut
    corners (the curve bends toward but never reaches each vertex), which can
    leave the outermost member nodes *outside* the boundary when zoomed in. Going
    through the vertices keeps the padded hull — and thus all members — enclosed
    at any zoom. Assumes the path has been begun by the caller. */
function traceSmoothClosedPath(ctx: CanvasRenderingContext2D, pts: Point[]): void {
  const n = pts.length;
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    ctx.bezierCurveTo(
      p1.x + (p2.x - p0.x) / 6,
      p1.y + (p2.y - p0.y) / 6,
      p2.x - (p3.x - p1.x) / 6,
      p2.y - (p3.y - p1.y) / 6,
      p2.x,
      p2.y,
    );
  }
  ctx.closePath();
}

/** Per-galaxy boundary geometry cached in GRAPH space. Convex hulls and
    centroids are affine-invariant, so on pan/zoom we re-project these few points
    instead of re-deriving the hull from every member each frame. Rebuilt only
    when node positions move (layout running) or membership/filters/data change. */
interface HullCacheEntry {
  stroke: string; // rgba strings precomputed once, not per frame
  fill: string;
  name: string;
  /** true → `pts` is the convex-hull ring; false → `pts` is all members (the
      ≤2 / collinear circle fallback). */
  hull: boolean;
  pts: Point[];
  center: Point;
}

export class SigmaEngine implements GraphEngine {
  private sigma?: Sigma;
  private graph?: Graph;
  private container?: HTMLElement;
  private refreshFrame?: number;

  // imperative interaction state — the whole point of this class
  private hovered: NodeId | null = null;
  private selected: NodeId | null = null;
  private focusNodes = new Set<NodeId>();
  private focusEdges = new Set<EdgeId>();
  private filters: FilterMask | null = null;
  private allKindsOn = true; // fast path: skip per-edge endpoint lookups
  private sizeOverride: Record<NodeId, number> = {};
  private colorOverride: Record<NodeId, string> = {};

  // Galaxy boundaries are drawn on a dedicated overlay canvas above Sigma's own
  // layers — never through React (keeps pan/zoom at zero React renders).
  private galaxies: GalaxyMap | null = null;
  private overlay?: HTMLCanvasElement;
  // Boundary geometry cached in graph space; rebuilt only when it can change
  // (see HullCacheEntry). Pan/zoom reuse it — the per-frame win that keeps the
  // overlay off the hot path.
  private hullCache: HullCacheEntry[] = [];
  private galaxiesDirty = true;

  // Loosely typed internal store (string-keyed to avoid generic-index unions);
  // the public `on`/`emit` signatures stay strict, so callers keep full
  // type-safety at the boundary.
  private listeners: Record<string, Array<(payload: never) => void>> = {};

  init(container: HTMLElement): void {
    this.container = container;
    this.mount();
  }

  setData(graph: Graph): void {
    // updates nudge, never re-scramble: surviving stars keep their settled spots
    if (this.graph) carryPositions(this.graph, graph);
    this.graph = graph;
    this.mount();
  }

  /** Create the Sigma renderer once both a container and a graph exist; later
      data swaps reuse it (setGraph) so the WebGL contexts aren't rebuilt. */
  private mount(): void {
    if (!this.container || !this.graph) return;
    if (this.sigma) {
      // the user's pan/zoom survives a data refresh (same renderer, same camera)
      this.sigma.setGraph(this.graph);
    } else {
      this.sigma = new Sigma(this.graph, this.container, this.buildSettings());
      this.wireEvents();
      this.createOverlay();
      // Redraw zone boundaries after every Sigma render, so hulls track nodes
      // on zoom/pan without any React involvement.
      this.sigma.on("afterRender", () => this.drawGalaxies());
    }
    this.sigma.setSetting("hideEdgesOnMove", this.graph.order >= HIDE_EDGES_ON_MOVE_AT);
    this.galaxiesDirty = true; // fresh positions → recompute hulls
    this.sigma.scheduleRender(); // setGraph/new Sigma already processed it
  }

  private buildSettings(): Partial<Settings> {
    return {
      allowInvalidContainer: true,
      // Sigma draws on a transparent canvas; the void gradient shows through.
      defaultNodeColor: "#ece4d2",
      defaultEdgeColor: "#cba34c",
      labelColor: { color: "#ece4d2" },
      labelFont: '"JetBrains Mono", ui-monospace, monospace',
      labelSize: 11,
      labelWeight: "400",
      labelDensity: 0.7,
      labelGridCellSize: 70,
      // LOD label-thinning: only stars rendered above this px size get a name.
      labelRenderedSizeThreshold: 7,
      zIndex: true,
      minCameraRatio: 0.05,
      maxCameraRatio: 14,
      // Keep edges + labels visible while panning/zooming on small graphs; mount()
      // turns edge hiding on adaptively above HIDE_EDGES_ON_MOVE_AT nodes.
      hideEdgesOnMove: false,
      hideLabelsOnMove: false,
      // Ink-on-parchment hover tag instead of the default white-on-white box.
      defaultDrawNodeHover: drawHover,
      nodeReducer: (node, data) => this.nodeReducer(node, data),
      edgeReducer: (edge, data) => this.edgeReducer(edge, data),
    };
  }

  private nodeReducer(node: string, data: Attributes): Partial<NodeDisplayData> {
    const res: Partial<NodeDisplayData> = { ...data };
    const kind = (data as { kind?: string }).kind;

    if (this.filters && kind && !this.filters.kinds[kind as never]) {
      res.hidden = true;
      return res;
    }
    if (this.sizeOverride[node] != null) res.size = this.sizeOverride[node];
    if (this.colorOverride[node]) res.color = this.colorOverride[node];

    const focused = this.focusNodes.size > 0;
    if (node === this.hovered || node === this.selected) {
      res.highlighted = true;
      res.zIndex = 2;
    } else if (focused) {
      if (this.focusNodes.has(node)) {
        res.zIndex = 1;
      } else {
        res.color = MUTED_NODE;
        res.label = "";
        res.zIndex = 0;
      }
    }
    return res;
  }

  private edgeReducer(edge: string, data: Attributes): Partial<EdgeDisplayData> {
    const res: Partial<EdgeDisplayData> = { ...data };
    const g = this.graph;
    if (!g) return res;
    const etype = (data as { etype?: string }).etype;

    if (this.filters && etype && !this.filters.edgeTypes[etype as never]) {
      res.hidden = true;
      return res;
    }
    const [s, t] = g.extremities(edge);
    if (this.filters && !this.allKindsOn) {
      const ks = g.getNodeAttribute(s, "kind") as string;
      const kt = g.getNodeAttribute(t, "kind") as string;
      if (!this.filters.kinds[ks as never] || !this.filters.kinds[kt as never]) {
        res.hidden = true;
        return res;
      }
    }

    if (this.focusNodes.size > 0) {
      const inFocus =
        this.focusEdges.has(edge) || (this.focusNodes.has(s) && this.focusNodes.has(t));
      if (inFocus) {
        res.color = FOCUS_EDGE;
        res.size = (data.size ?? 1) * 1.6;
        res.zIndex = 1;
      } else {
        res.color = MUTED_EDGE;
        res.zIndex = 0;
      }
    }
    return res;
  }

  private wireEvents(): void {
    const s = this.sigma;
    if (!s) return;
    // hover only changes the hovered node's own display data: repaint just it
    s.on("enterNode", ({ node }) => {
      const prev = this.hovered;
      this.hovered = node;
      this.repaint(prev ? [prev, node] : [node], []);
      this.emit("hover", { id: node });
    });
    s.on("leaveNode", () => {
      const prev = this.hovered;
      this.hovered = null;
      if (prev) this.repaint([prev], []);
      this.emit("hover", { id: null });
    });
    s.on("clickNode", ({ node }) => {
      this.select(node);
      this.emit("click", { id: node });
    });
    s.on("clickStage", () => {
      this.select(null);
      this.emit("click", { id: null });
    });
    s.getCamera().on("updated", (state) => {
      this.emit("cameraChange", { ratio: state.ratio });
    });
  }

  setFilters(mask: FilterMask): void {
    this.filters = mask;
    this.allKindsOn = Object.values(mask.kinds).every(Boolean);
    this.galaxiesDirty = true; // filter changes which members a hull encloses
    this.requestRefresh();
  }

  setNodeAttributes(attrs: NodeVisualAttrs): void {
    if (attrs.size) this.sizeOverride = { ...this.sizeOverride, ...attrs.size };
    if (attrs.color) this.colorOverride = { ...this.colorOverride, ...attrs.color };
    this.requestRefresh();
  }

  setGalaxies(map: GalaxyMap): void {
    this.galaxies = map;
    this.galaxiesDirty = true;
    // overlay only: a render → afterRender → drawGalaxies, no Sigma re-process
    this.sigma?.scheduleRender();
  }

  /** A transparent canvas above Sigma's layers for the zone boundaries. It is
      pointer-events:none so it never intercepts hover/click — those pass through
      to Sigma's mouse layer below. Recreated on every (re)mount. */
  private createOverlay(): void {
    if (!this.container) return;
    this.removeOverlay();
    const cv = document.createElement("canvas");
    cv.setAttribute("aria-hidden", "true");
    Object.assign(cv.style, {
      position: "absolute",
      inset: "0",
      pointerEvents: "none",
      zIndex: "10",
    });
    this.container.appendChild(cv);
    this.overlay = cv;
  }

  private removeOverlay(): void {
    this.overlay?.remove();
    this.overlay = undefined;
  }

  /** Render each galaxy as a dashed convex hull (or a circle for ≤2 visible
      members) with a floating name. Recomputed from current node positions each
      frame; skips members hidden by the active kind filter and bails entirely
      when zones are toggled off. */
  private drawGalaxies(): void {
    const cv = this.overlay;
    const s = this.sigma;
    const g = this.graph;
    const container = this.container;
    if (!cv || !s || !g || !container) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    // Keep the backing store sized to the container at device-pixel resolution.
    const dpr = window.devicePixelRatio || 1;
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);

    const map = this.galaxies;
    if (!map || this.filters?.zones === false) return;

    // Rebuild the (graph-space) hull cache only when geometry can have changed:
    // after a layout position sync, or a membership/filter/data edit. Pan/zoom
    // skip this and go straight to re-projection — that's what keeps the
    // overlay off the per-frame hot path.
    if (this.galaxiesDirty) {
      this.buildHullCache();
      this.galaxiesDirty = false;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // then draw in CSS px (matches graphToViewport)

    ctx.lineWidth = 1.2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.font = ZONE_FONT;
    ctx.textAlign = "center";
    ctx.textBaseline = "top"; // names sit just below the zone

    for (const entry of this.hullCache) {
      // Cheap per frame: project only the cached ring/centroid, not every member.
      const center = s.graphToViewport(entry.center);
      const pts = entry.pts.map((p) => s.graphToViewport(p));

      ctx.strokeStyle = entry.stroke;
      ctx.setLineDash(ZONE_DASH);
      ctx.beginPath();

      let labelY: number;
      if (entry.hull) {
        const padded = padHull(pts, center, HULL_PAD);
        // A smooth closed curve through the hull (each vertex a control point,
        // the curve passing through edge midpoints) rounds the polygon into a
        // soft zone rather than a faceted outline.
        traceSmoothClosedPath(ctx, padded);
        labelY = Math.max(...padded.map((p) => p.y)) + 8;
      } else {
        // ≤2 members (or a degenerate collinear set) → a small circle that
        // still encloses the spread.
        let r = 0;
        for (const p of pts) r = Math.max(r, Math.hypot(p.x - center.x, p.y - center.y));
        r += HULL_PAD;
        ctx.arc(center.x, center.y, r, 0, Math.PI * 2);
        labelY = center.y + r + 8;
      }
      ctx.stroke();

      // The name floats above the zone, dim and solid (no dash on text).
      ctx.setLineDash([]);
      ctx.fillStyle = entry.fill;
      ctx.fillText(entry.name, center.x, labelY);
    }
  }

  /** Recompute each galaxy's boundary geometry in GRAPH space — the convex-hull
      ring + centroid, or all members for the ≤2/collinear circle fallback —
      honoring the kind filter. Affine-invariant, so the result re-projects
      correctly under any pan/zoom; expensive to derive, hence the cache. */
  private buildHullCache(): void {
    const g = this.graph;
    const map = this.galaxies;
    this.hullCache = [];
    if (!g || !map) return;

    for (const galaxy of map.byId) {
      const pts: Point[] = [];
      for (const id of galaxy.members) {
        if (!g.hasNode(id)) continue;
        const kind = g.getNodeAttribute(id, "kind") as string;
        if (this.filters && !this.filters.kinds[kind as never]) continue; // hidden by kind filter
        pts.push({
          x: g.getNodeAttribute(id, "x") as number,
          y: g.getNodeAttribute(id, "y") as number,
        });
      }
      if (pts.length === 0) continue;

      const center = centroid(pts);
      const hull = pts.length >= 3 ? convexHull(pts) : null;
      const stroke = withAlpha(galaxy.color, ZONE_STROKE_ALPHA);
      const fill = withAlpha(galaxy.color, ZONE_LABEL_ALPHA);
      this.hullCache.push(
        hull
          ? { stroke, fill, name: galaxy.name, hull: true, pts: hull, center }
          : { stroke, fill, name: galaxy.name, hull: false, pts, center },
      );
    }
  }

  select(id: NodeId | null): void {
    const before = this.focusSnapshot();
    this.selected = id;
    this.focusNodes = new Set();
    this.focusEdges = new Set();
    const g = this.graph;
    if (id && g?.hasNode(id)) {
      this.focusNodes.add(id);
      g.forEachNeighbor(id, (n) => this.focusNodes.add(n));
      g.forEachEdge(id, (edge) => this.focusEdges.add(edge));
    }
    this.repaintFocus(before);
  }

  highlight(ids: { nodes: NodeId[]; edges: EdgeId[] }): void {
    const before = this.focusSnapshot();
    this.focusNodes = new Set(ids.nodes);
    this.focusEdges = new Set(ids.edges);
    this.selected = ids.nodes[0] ?? null;
    this.repaintFocus(before);
  }

  private focusSnapshot() {
    return { nodes: this.focusNodes, edges: this.focusEdges, selected: this.selected };
  }

  /** Repaint only what a focus change touched. When focus turns on or off every
      node/edge changes tint; otherwise only the old and new neighborhoods do. */
  private repaintFocus(before: { nodes: Set<NodeId>; edges: Set<EdgeId>; selected: NodeId | null }) {
    const g = this.graph;
    if (!g) return;
    if ((before.nodes.size > 0) !== (this.focusNodes.size > 0)) {
      this.repaint(g.nodes(), g.edges());
      return;
    }
    const nodes = new Set<NodeId>([...before.nodes, ...this.focusNodes]);
    if (before.selected) nodes.add(before.selected);
    if (this.selected) nodes.add(this.selected);
    const edges = new Set<EdgeId>([...before.edges, ...this.focusEdges]);
    for (const n of nodes) if (g.hasNode(n)) g.forEachEdge(n, (e) => edges.add(e));
    this.repaint([...nodes].filter((n) => g.hasNode(n)), [...edges].filter((e) => g.hasEdge(e)));
  }

  /** Re-run the reducers for just these nodes/edges and repaint them in place —
      no re-indexation. zIndex isn't re-sorted this way; muted vs lit tints carry
      the focus. Falls back to a full refresh if Sigma can't repaint one (e.g. a
      node a filter keeps out of the programs). */
  private repaint(nodes: string[], edges: string[]): void {
    const s = this.sigma;
    if (!s) return;
    try {
      s.refresh({ partialGraph: { nodes, edges }, skipIndexation: true });
    } catch {
      s.refresh();
    }
  }

  focusNode(id: NodeId, opts?: { zoom?: number; durationMs?: number }): void {
    const s = this.sigma;
    if (!s) return;
    const pos = s.getNodeDisplayData(id);
    if (!pos) return;
    s.getCamera().animate(
      { x: pos.x, y: pos.y, ratio: opts?.zoom ?? 0.35 },
      { duration: opts?.durationMs ?? 600 },
    );
  }

  positionsChanged(): void {
    this.galaxiesDirty = true; // hulls follow the stars
    this.sigma?.scheduleRender(); // the attribute writes already re-processed
  }

  on<E extends EngineEventName>(event: E, cb: EngineEventHandler<E>): void {
    (this.listeners[event] ??= []).push(cb as (payload: never) => void);
  }

  private emit<E extends EngineEventName>(event: E, payload: EngineEvents[E]): void {
    for (const cb of this.listeners[event] ?? []) cb(payload as never);
  }

  /** Coalesce full refreshes to one per frame: load calls setData +
      setGalaxies + setFilters back to back, which used to cost three passes. */
  private requestRefresh(): void {
    if (this.refreshFrame != null) return;
    this.refreshFrame = requestAnimationFrame(() => {
      this.refreshFrame = undefined;
      this.sigma?.refresh();
    });
  }

  dispose(): void {
    if (this.refreshFrame != null) cancelAnimationFrame(this.refreshFrame);
    this.sigma?.kill();
    this.sigma = undefined;
    this.removeOverlay();
    this.listeners = {};
  }
}
