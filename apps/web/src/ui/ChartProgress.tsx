import { useEffect, useRef, useState } from "react";

import { INGEST_STAGES } from "../model/ingest";
import type { IngestStage } from "../model/types";

/* A thin progress bar pinned bottom-center while a source is being charted.
   Driven by the ingest job's *real* stage (polled in ActionDock): each stage
   snaps the bar to a fixed milestone and shows its caption (see model/ingest.ts).
   When the job settles (stage → null) the bar completes to 100% and fades.
   The caption above the rail names the current step. */

const SETTLE_MS = 480; // hold at 100% before fading away


export function ChartProgress({ stage }: { stage: IngestStage | null }) {
  const [progress, setProgress] = useState(0);
  const [visible, setVisible] = useState(false);
  const [message, setMessage] = useState("Charting…");
  // Mirror `visible` so the falling edge (stage → null) sees the truth without
  // making it an effect dependency.
  const visibleRef = useRef(false);
  visibleRef.current = visible;

  useEffect(() => {
    if (stage) {
      const { label, percent } = INGEST_STAGES[stage];
      setVisible(true);
      setMessage(`${label}…`);
      setProgress(percent);
      return;
    }
    // Job settled. If the bar was up, finish it off; otherwise stay hidden.
    if (!visibleRef.current) return;
    setProgress(100);
    setMessage("Charted");
    const id = setTimeout(() => {
      setVisible(false);
      setProgress(0);
    }, SETTLE_MS);
    return () => clearTimeout(id);
  }, [stage]);

  return (
    <div
      aria-hidden={!visible}
      className="pointer-events-none absolute inset-x-0 bottom-6 z-50 flex justify-center transition-opacity duration-300"
      style={{ opacity: visible ? 1 : 0 }}
    >
      <div className="flex w-[min(420px,68vw)] flex-col items-center gap-1.5">
        {/* Caption above the rail — there's only ~1.5rem below it, too tight for text. */}
        <span
          key={message}
          aria-hidden
          className="animate-fade font-mono text-[0.7rem] text-vellum-dim"
        >
          {message}
        </span>

        <div
          role="progressbar"
          aria-label="Charting source"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
          className="h-px w-full bg-line"
        >
          <div
            className="h-full bg-brass-bright transition-[width] duration-300 ease-out"
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>
    </div>
  );
}
