import { Plus, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { api, ApiError } from "../api/client";
import { kindColor } from "../model/graph";
import { INGEST_STAGES } from "../model/ingest";
import {
  ABSTRACTION_LEVELS,
  type Abstraction,
  type IngestResult,
  type IngestStage,
  type SearchHit,
} from "../model/types";

const POLL_MS = 500;

/* Poll a running ingest to completion, reporting each stage as it arrives.
   Resolves with the result on success; throws a stage-aware ApiError on
   failure. */
async function pollIngest(
  jobId: string,
  onStage: (s: IngestStage) => void,
): Promise<IngestResult> {
  for (;;) {
    const job = await api.ingestStatus(jobId);
    onStage(job.stage);
    if (job.status === "done" && job.result) return job.result;
    if (job.status === "failed") {
      throw new ApiError(
        `Failed while ${INGEST_STAGES[job.stage].label.toLowerCase()} — see server logs.`,
        500,
      );
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

// Slider stops, least → most pulled. The tick names the current stop; the hint
// explains what this level does to the graph.
const ABSTRACTION_META: Record<Abstraction, { tick: string; hint: string }> = {
  abstract: {
    tick: "Notable",
    hint: "Only the few entities central to the source — skips the long tail of passing mentions.",
  },
  balanced: {
    tick: "Balanced",
    hint: "Notable entities and the key concepts, without the trivia.",
  },
  exhaustive: {
    tick: "Everything",
    hint: "Every entity and concept the source mentions.",
  },
};

// the add panel always opens at the most selective level; feeds keep the server default.
const DEFAULT_ABSTRACTION: Abstraction = "abstract";

/* The action cluster in the top bar: an always-visible search field
   (search-to-focus) and the add button (chart a source). One dropdown is open
   at a time, below the bar. */
type Mode = "none" | "search" | "add";

export function ActionDock({
  onPick,
  onIngested,
  onStage,
  onIngestError,
}: {
  onPick: (id: number) => void;
  onIngested: (r: IngestResult) => void;
  /** Reports the ingest's current stage as it's polled, null when idle —
      drives the page-level charting progress bar. */
  onStage?: (stage: IngestStage | null) => void;
  /** An ingest failed after the panel closed — surfaced as a page toast. */
  onIngestError?: (message: string) => void;
}) {
  const [mode, setMode] = useState<Mode>("none");

  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);

  const [url, setUrl] = useState("");
  const [abstraction, setAbstraction] =
    useState<Abstraction>(DEFAULT_ABSTRACTION);
  const [visual, setVisual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Mirror busy into a ref so the keyboard handler can block re-opening Add
  // mid-charting without re-binding the global listener.
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const dockRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);

  // Focus the relevant field when a panel opens; the Add panel also resets the
  // slider to Notable each time it opens.
  useEffect(() => {
    if (mode === "search") searchRef.current?.focus();
    if (mode === "add") {
      urlRef.current?.focus();
      setAbstraction(DEFAULT_ABSTRACTION);
      setVisual(false);
    }
  }, [mode]);

  // Global shortcuts (matching the kbd hints): "/" opens search, "N" opens add.
  // Suppressed while typing in a field, so links/queries can contain "n" or "/".
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.isContentEditable)
      )
        return;
      if (e.key === "/") {
        e.preventDefault();
        setMode("search");
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        if (!busyRef.current) setMode("add"); // can't start a second charting
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // Debounced search — never on every keystroke.
  useEffect(() => {
    const term = q.trim();
    if (!term) {
      setHits([]);
      return;
    }
    const id = setTimeout(async () => {
      try {
        const res = await api.search(term);
        setHits(res.slice(0, 12));
        setActive(0);
      } catch {
        setHits([]);
      }
    }, 180);
    return () => clearTimeout(id);
  }, [q]);

  // Collapse when clicking outside the dock.
  useEffect(() => {
    if (mode === "none") return;
    const onDoc = (e: MouseEvent) => {
      if (dockRef.current && !dockRef.current.contains(e.target as Node))
        setMode("none");
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [mode]);

  function pick(hit: SearchHit) {
    onPick(hit.id);
    setQ(hit.name);
    setMode("none");
  }

  function onSearchKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      setMode("none");
      searchRef.current?.blur();
      return;
    }
    if (!hits.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % hits.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(hits[active]);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim()) {
      setError("Add a link.");
      return;
    }
    setBusy(true);
    onStage?.("queued");
    setError(null);
    setMode("none"); // close immediately — the bottom bar now carries progress
    try {
      const { job_id } = await api.ingest({
        url: url.trim(),
        abstraction,
        visual,
      });
      const result = await pollIngest(job_id, (s) => onStage?.(s));
      onIngested(result);
      setUrl("");
      setAbstraction(DEFAULT_ABSTRACTION);
      setVisual(false);
    } catch (err) {
      // Panel is gone — surface the failure as a toast and keep the inputs so
      // reopening Add lets the user retry without retyping.
      onIngestError?.(
        err instanceof ApiError
          ? err.message
          : "Something went wrong. Try again.",
      );
    } finally {
      setBusy(false);
      onStage?.(null);
    }
  }

  return (
    <div
      ref={dockRef}
      onKeyDown={(e) => e.key === "Escape" && setMode("none")}
      className="pointer-events-auto relative flex items-center gap-2"
    >
      <label className="flex h-8 w-[min(280px,46vw)] items-center gap-2 border border-line bg-panel px-2.5 transition-colors focus-within:border-brass-bright [border-radius:var(--radius)]">
        <Search className="size-3.5 flex-none text-vellum-dim" strokeWidth={1.75} />
        <input
          ref={searchRef}
          type="search"
          aria-label="Search the atlas"
          placeholder="Search"
          value={q}
          onFocus={() => setMode("search")}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onSearchKey}
          className="min-w-0 flex-1 bg-transparent text-[0.84rem] text-vellum outline-none placeholder:text-vellum-dim"
        />
        <kbd className="font-mono text-[0.68rem] text-vellum-dim max-sm:hidden">/</kbd>
      </label>

      <button
        type="button"
        aria-label="Add a source"
        aria-pressed={mode === "add"}
        disabled={busy}
        onClick={() => setMode(mode === "add" ? "none" : "add")}
        className={`btn h-8 px-2.5 ${mode === "add" ? "btn-primary" : ""}`}
      >
        <Plus className="size-3.5" strokeWidth={1.75} />
        Add
        <kbd className="ml-1 font-mono text-[0.68rem] opacity-60 max-sm:hidden">N</kbd>
      </button>

      {/* Search results */}
      {mode === "search" && hits.length > 0 && (
        <ul
          role="listbox"
          className="panel animate-reveal thin-scrollbar absolute top-full left-0 mt-2 grid max-h-[50vh] w-[min(380px,90vw)] overflow-y-auto p-1"
        >
          {hits.map((h, i) => (
            <li
              key={h.id}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(h);
              }}
              className="flex cursor-pointer items-center gap-2.5 border-l-2 border-transparent px-2.5 py-1.5 text-[0.84rem] aria-selected:border-brass-bright aria-selected:bg-vellum/5"
            >
              <span className="swatch" style={{ background: kindColor(h.kind) }} />
              <span className="flex-1 truncate text-vellum">{h.name}</span>
              <span className="font-mono text-[0.68rem] text-vellum-dim">
                {h.score != null ? h.score.toFixed(2) : h.kind}
              </span>
            </li>
          ))}
        </ul>
      )}

      {/* Add panel */}
      {mode === "add" && (
        <form
          onSubmit={submit}
          className="panel animate-reveal absolute top-full left-0 mt-2 flex w-[min(340px,90vw)] flex-col gap-5 p-5"
        >
          <div className="flex items-center justify-between">
            <h2 className="font-display text-[1.05rem] font-medium">
              Add to the atlas
            </h2>
            <button
              type="button"
              aria-label="Close"
              onClick={() => setMode("none")}
              className="grid size-8 flex-none place-items-center text-vellum-dim transition-colors hover:text-vellum"
            >
              <X className="size-4" strokeWidth={1.5} />
            </button>
          </div>

          <label className="flex flex-col gap-1.5">
            <span className="eyebrow">Link</span>
            <input
              ref={urlRef}
              className="control"
              type="url"
              inputMode="url"
              placeholder="https://"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </label>

          {/* How much to pull from the source — least (left) to most (right). */}
          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between">
              <span className="eyebrow">How much to pull</span>
              <span className="font-mono text-[0.7rem] text-brass-bright">
                {ABSTRACTION_META[abstraction].tick}
              </span>
            </div>
            <input
              type="range"
              className="atlas-range"
              min={0}
              max={ABSTRACTION_LEVELS.length - 1}
              step={1}
              value={ABSTRACTION_LEVELS.indexOf(abstraction)}
              aria-label="How much to pull from this source"
              onChange={(e) =>
                setAbstraction(ABSTRACTION_LEVELS[Number(e.target.value)])
              }
            />
            {/* keyed so the caption gently re-fades each time the level changes */}
            <p
              key={abstraction}
              className="animate-fade text-[0.78rem] leading-snug text-vellum-dim"
            >
              {ABSTRACTION_META[abstraction].hint}
            </p>
          </div>

          {/* opt-in visual capture — screenshot + vlm reads tables/charts */}
          <label className="flex items-center justify-between gap-3 border-t border-line pt-4">
            <span className="flex flex-col gap-0.5">
              <span className="text-[0.84rem]">Capture visuals</span>
              <span className="text-[0.76rem] text-vellum-dim">
                Tables and charts join the graph. Slower.
              </span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={visual}
              aria-label="Capture visuals"
              onClick={() => setVisual((v) => !v)}
              className={`relative h-4 w-8 flex-none border transition-colors [border-radius:var(--radius)] ${
                visual ? "border-brass-bright bg-brass-bright" : "border-line bg-void"
              }`}
            >
              <span
                className={`absolute top-[2px] size-2.5 transition-all [border-radius:1px] ${
                  visual ? "left-[18px] bg-void" : "left-[2px] bg-vellum-dim"
                }`}
              />
            </button>
          </label>

          {error && (
            <p className="text-rose text-[0.82rem]" role="alert">
              {error}
            </p>
          )}

          <button type="submit" className="btn btn-primary h-8" disabled={busy}>
            {busy ? "Reading…" : "Chart it"}
          </button>
        </form>
      )}
    </div>
  );
}
