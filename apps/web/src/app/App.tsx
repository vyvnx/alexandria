import { AlertTriangle, Check, Moon, Sun } from "lucide-react";
import type Graph from "graphology";
import { useEffect, useRef, useState } from "react";

import { api } from "../api/client";
import { useGraphEngine } from "../hooks/useGraphEngine";
import { detectGalaxies } from "../model/galaxies";
import { applyDelta, buildGraph, edgeKey, recolor, sizeByWeight } from "../model/graph";
import { setPaletteTheme, type Theme } from "../model/theme";
import {
  countGraph,
  defaultMask,
  toggleEdgeType,
  toggleKind,
  toggleZones,
  type FilterMask,
  type GraphCounts,
} from "../model/filters";
import type {
  EdgeType,
  GraphResponse,
  Health,
  IngestResult,
  IngestStage,
  NodeDetail,
  NodeId,
  NodeKind,
  VizConfig,
  WireNode,
} from "../model/types";

// Viz tunables fall back to the plan's defaults if GET /config is unreachable,
// so the atlas still sizes stars and clusters galaxies sensibly offline.
const DEFAULT_CONFIG: VizConfig = {
  star_size_min: 4,
  star_size_max: 11,
  galaxy_resolution: 1.0,
  min_galaxy_size: 3,
  extraction_abstraction: "balanced",
};
// while the server has nodes left to lay out, ask for its positions this often
const LAYOUT_POLL_MS = 2000;
import { ActionDock } from "../ui/ActionDock";
import { AtlasMenu } from "../ui/AtlasMenu";
import { ChartProgress } from "../ui/ChartProgress";
import { NodeInspector } from "../ui/NodeInspector";
import { StatusBar } from "../ui/StatusBar";

// index.html sets data-theme before first paint; the canvas palette follows it
function initialTheme(): Theme {
  const t: Theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  setPaletteTheme(t);
  return t;
}

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [graphData, setGraphData] = useState<GraphResponse | null>(null);
  const [counts, setCounts] = useState<GraphCounts | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [config, setConfig] = useState<VizConfig>(DEFAULT_CONFIG);
  const [mask, setMask] = useState<FilterMask>(defaultMask);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [ingestStage, setIngestStage] = useState<IngestStage | null>(null);
  const [toast, setToast] = useState<{ msg: string; error: boolean } | null>(
    null,
  );

  const maskRef = useRef(mask);
  const pendingFocus = useRef<number | null>(null);
  // the live graph the engine renders, plus the wire rows it came from (for the
  // legend counts) — deltas and dismissals edit these in place, no full reload
  const graphRef = useRef<Graph | null>(null);
  const wireRef = useRef<GraphResponse | null>(null);
  const configRef = useRef(config);
  // node ids the server hasn't laid out yet; polled for until a delta places them
  const awaitingLayout = useRef(new Set<number>());
  const pollTimer = useRef<ReturnType<typeof setTimeout>>();
  // deltas apply one at a time (an ingest and a layout poll can overlap)
  const deltaChain = useRef<Promise<void>>(Promise.resolve());

  const { containerRef, engineRef, webgl2 } = useGraphEngine(
    (id: NodeId | null) => {
      setSelectedId(id == null ? null : Number(id));
    },
  );

  useEffect(() => {
    api
      .health()
      .then(setHealth)
      .catch(() => undefined);
    api
      .config()
      .then(setConfig)
      .catch(() => undefined); // keep DEFAULT_CONFIG on failure
    void loadGraph();
    return () => clearTimeout(pollTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Track which nodes still lack a server position and poll until none do. */
  function awaitLayout(nodes: WireNode[]) {
    for (const n of nodes)
      if (n.x == null) awaitingLayout.current.add(n.id);
      else awaitingLayout.current.delete(n.id);
    clearTimeout(pollTimer.current);
    if (awaitingLayout.current.size)
      pollTimer.current = setTimeout(() => void loadDelta(), LAYOUT_POLL_MS);
  }

  async function loadGraph() {
    try {
      const data = await api.graph();
      setGraphData(data);
      setCounts(countGraph(data));
      awaitingLayout.current.clear();
      awaitLayout(data.nodes);
    } catch (err) {
      setToast({
        msg: err instanceof Error ? err.message : "Couldn't load the atlas.",
        error: true,
      });
    }
  }

  // Rebuild the graphology model and hand it to the engine whenever data (or the
  // viz config, which may arrive after first paint) changes. Sizing + galaxy
  // membership are computed here, in the browser, so the hulls match the layout.
  useEffect(() => {
    if (!graphData) return;
    configRef.current = config;
    const g = buildGraph(graphData, config);
    graphRef.current = g;
    wireRef.current = graphData;
    engineRef.current?.setData(g);
    engineRef.current?.setFilters(maskRef.current);
    return refreshGalaxies(g);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphData, config]);

  /** Recluster + recount after the graph changed, then fly to a pending focus. */
  function refreshGalaxies(g: Graph) {
    const galaxies = detectGalaxies(g, configRef.current);
    engineRef.current?.setGalaxies(galaxies);
    if (wireRef.current)
      setCounts({ ...countGraph(wireRef.current), galaxies: galaxies.byId.length });
    if (pendingFocus.current != null) {
      const id = String(pendingFocus.current);
      pendingFocus.current = null;
      const timer = setTimeout(() => {
        engineRef.current?.focusNode(id, { zoom: 0.4 });
        engineRef.current?.select(id);
      }, 220);
      return () => clearTimeout(timer);
    }
    return undefined;
  }

  /** After an ingest or a layout poll: fetch only what was added (or moved by
      the server layout) and merge it into the live graph (falls back to a full
      load before the first one landed). */
  function loadDelta(): Promise<void> {
    deltaChain.current = deltaChain.current.then(applyNextDelta);
    return deltaChain.current;
  }

  async function applyNextDelta() {
    const g = graphRef.current;
    const wire = wireRef.current;
    if (!g || !wire?.cursor) return loadGraph();
    try {
      const delta = await api.graph({ after: wire.cursor });
      // the cursor is inclusive: count only rows the graph didn't already hold
      // and actually took (an edge to a dismissed node is skipped)
      const key = (e: { src: number; dst: number; type: string }) => edgeKey(e.src, e.dst, e.type);
      const newNodes = delta.nodes.filter((n) => !g.hasNode(String(n.id)));
      const newEdges = delta.edges.filter((e) => !g.hasEdge(key(e)));
      applyDelta(g, delta, configRef.current);
      wireRef.current = {
        nodes: [...wire.nodes, ...newNodes],
        edges: [...wire.edges, ...newEdges.filter((e) => g.hasEdge(key(e)))],
        cursor: delta.cursor,
      };
      engineRef.current?.positionsChanged();
      // positions alone don't change membership: no recluster
      if (newNodes.length || newEdges.length) refreshGalaxies(g);
      awaitLayout(delta.nodes);
    } catch (err) {
      console.error("graph delta failed; reloading the full graph", err);
      await loadGraph();
    }
  }

  // Filters are a visibility mask on the engine — never a data reload.
  useEffect(() => {
    maskRef.current = mask;
    engineRef.current?.setFilters(mask);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mask]);

  // Selection → fetch the dossier detail.
  useEffect(() => {
    if (selectedId == null) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    api
      .node(selectedId)
      .then((d) => !cancelled && setDetail(d))
      .catch(() => !cancelled && setDetail(null))
      .finally(() => !cancelled && setDetailLoading(false));
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  function toggleTheme() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch {
      // private mode: the switch still works for this visit
    }
    setPaletteTheme(next);
    setTheme(next);
    const g = graphRef.current;
    if (g) {
      recolor(g);
      refreshGalaxies(g); // galaxy colours come from the palette too
    }
    engineRef.current?.themeChanged();
  }

  function focusAndSelect(id: number) {
    setSelectedId(id);
    const sid = String(id);
    engineRef.current?.focusNode(sid, { zoom: 0.4 });
    engineRef.current?.select(sid);
  }

  async function handleIngested(r: IngestResult) {
    const lines = r.typed_edges_added + r.similar_edges_added;
    setToast({
      msg: `Charted “${r.title}”. +${r.nodes_added} nodes · ${r.nodes_reused} reused · +${lines} edges`,
      error: false,
    });
    pendingFocus.current = r.source_id;
    await loadDelta();
  }

  function closeDossier() {
    setSelectedId(null);
    engineRef.current?.select(null);
  }

  async function handleDismiss(id: number) {
    try {
      const { dismissed } = await api.dismissNode(id);
      closeDossier();
      setToast({
        msg: `“${dismissed}” dismissed — it won't be charted again.`,
        error: false,
      });
      // the server deleted the node and its edges; mirror that locally
      const g = graphRef.current;
      const wire = wireRef.current;
      const key = String(id);
      awaitingLayout.current.delete(id);
      if (g && wire && g.hasNode(key)) {
        g.dropNode(key);
        sizeByWeight(g, configRef.current);
        wireRef.current = {
          ...wire,
          nodes: wire.nodes.filter((n) => n.id !== id),
          edges: wire.edges.filter((e) => e.src !== id && e.dst !== id),
        };
        refreshGalaxies(g);
      } else {
        await loadGraph();
      }
    } catch (err) {
      setToast({
        msg: err instanceof Error ? err.message : "Couldn't dismiss the node.",
        error: true,
      });
    }
  }

  const isEmpty = !!graphData && counts?.nodes === 0;

  return (
    <div className="app-bg relative h-full w-full overflow-hidden">
      <div ref={containerRef} className="absolute inset-0 z-0" />

      <header className="pointer-events-none absolute inset-x-0 top-0 z-30 flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3">
        <h1 className="font-display text-[1.05rem] font-medium">
          {theme === "dark" ? "alexandria" : "Alexandria"}
        </h1>
        <ActionDock
          onPick={focusAndSelect}
          onIngested={handleIngested}
          onStage={setIngestStage}
          onIngestError={(msg) => setToast({ msg, error: true })}
        />
        <span className="flex-1" />
        <AtlasMenu
          mask={mask}
          counts={counts}
          onToggleKind={(k: NodeKind) => setMask((m) => toggleKind(m, k))}
          onToggleEdgeType={(t: EdgeType) => setMask((m) => toggleEdgeType(m, t))}
          onToggleZones={() => setMask((m) => toggleZones(m))}
        />
        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          title={theme === "dark" ? "Light theme" : "Dark theme"}
          className="pointer-events-auto grid size-8 place-items-center text-vellum-dim transition-colors hover:text-vellum"
        >
          {theme === "dark" ? <Sun className="size-4" strokeWidth={1.75} /> : <Moon className="size-4" strokeWidth={1.75} />}
        </button>
      </header>

      {isEmpty && (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center text-center">
          <div className="max-w-[30ch]">
            <h2 className="font-display text-[1.4rem] font-medium">
              Nothing charted yet
            </h2>
            <p className="mt-1.5 text-vellum-dim">
              Press N to add a source
            </p>
          </div>
        </div>
      )}

      <ChartProgress stage={ingestStage} />

      <NodeInspector
        detail={detail}
        loading={detailLoading}
        onClose={closeDossier}
        onPickNeighbor={focusAndSelect}
        onDismiss={handleDismiss}
      />

      {!webgl2 && (
        <Toast error>
          WebGL2 isn't available — the graph may not render. Try a current
          browser.
        </Toast>
      )}
      {toast && <Toast error={toast.error}>{toast.msg}</Toast>}

      <StatusBar counts={counts} health={health} />
    </div>
  );
}

function Toast({
  error,
  children,
}: {
  error?: boolean;
  children: React.ReactNode;
}) {
  const Icon = error ? AlertTriangle : Check;
  return (
    <div
      role={error ? "alert" : "status"}
      className={`panel animate-rise absolute bottom-[2.6rem] left-1/2 z-50 flex max-w-[80vw] -translate-x-1/2 items-center gap-2 px-3.5 py-2.5 text-[0.82rem] ${
        error ? "!border-rose/55" : ""
      }`}
    >
      <Icon
        className={`size-4 flex-none ${error ? "text-rose" : "text-vellum-dim"}`}
      />
      {children}
    </div>
  );
}
