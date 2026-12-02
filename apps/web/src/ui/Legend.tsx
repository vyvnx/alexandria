import { edgeColor, kindColor } from "../model/graph";
import { palette } from "../model/theme";
import type { FilterMask, GraphCounts } from "../model/filters";
import { NODE_KINDS, SEMANTIC_EDGE, TYPED_EDGES, type EdgeType, type NodeKind } from "../model/types";

/* The legend is the filter — the map-key tab of the atlas menu. Three lean
   sections (Nodes = node kinds, Edges = edge types, Zones = galaxy boundaries)
   as flat rows; toggling a row masks that kind /
   edge-type / the zones overlay without forcing scroll or stealing focus. */
export function Legend({
  mask,
  counts,
  onToggleKind,
  onToggleEdgeType,
  onToggleZones,
}: {
  mask: FilterMask;
  counts: GraphCounts | null;
  onToggleKind: (k: NodeKind) => void;
  onToggleEdgeType: (t: EdgeType) => void;
  onToggleZones: () => void;
}) {
  return (
    <div aria-label="Legend and filters" className="flex flex-col gap-2.5">
      <Section title="Nodes">
        {NODE_KINDS.map((k) => (
          <Chip key={k} on={mask.kinds[k]} count={counts?.kinds[k]} label={k} onClick={() => onToggleKind(k)}>
            <Swatch color={kindColor(k)} on={mask.kinds[k]} />
          </Chip>
        ))}
      </Section>
      <Section title="Edges">
        {TYPED_EDGES.map((t) => (
          <Chip key={t} on={mask.edgeTypes[t]} count={counts?.edgeTypes[t]} label={t} onClick={() => onToggleEdgeType(t)}>
            <span className="dash" style={{ color: edgeColor(t) }} />
          </Chip>
        ))}
        <Chip
          on={mask.edgeTypes[SEMANTIC_EDGE]}
          count={counts?.edgeTypes[SEMANTIC_EDGE]}
          label="similar-to"
          onClick={() => onToggleEdgeType(SEMANTIC_EDGE)}
        >
          <span className="dash dash-dotted" style={{ color: edgeColor(SEMANTIC_EDGE) }} />
        </Chip>
      </Section>
      <Section title="Zones">
        <Chip
          on={mask.zones}
          count={counts?.galaxies}
          label="galaxies"
          onClick={onToggleZones}
        >
          <span
            className="size-3 flex-none rounded-[3px]"
            style={{ border: `1.5px dashed ${palette().galaxy[0]}` }}
            aria-hidden
          />
        </Chip>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <span className="eyebrow">{title}</span>
      <div className="mt-1 flex flex-col">{children}</div>
    </div>
  );
}

/* Lit when its kind is shown; a hollow ring when filtered out. */
function Swatch({ color, on }: { color: string; on: boolean }) {
  return (
    <span
      className="swatch"
      style={on ? { background: color } : { background: "transparent", border: `1.5px solid ${color}` }}
    />
  );
}

function Chip({
  on,
  count,
  label,
  onClick,
  children,
}: {
  on: boolean;
  count?: number;
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`-mx-1.5 flex items-center justify-between gap-2 px-1.5 py-1 text-left text-[0.82rem] transition-colors [border-radius:var(--radius)] hover:bg-vellum/5 focus-visible:ring-2 focus-visible:ring-starlight focus-visible:outline-none ${
        on ? "text-vellum" : "text-vellum-dim/70 line-through decoration-vellum-dim/40"
      }`}
    >
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        {children}
        <span className="truncate">{label}</span>
      </span>
      {count != null && (
        <span className="flex-none font-mono text-[0.68rem] text-vellum-dim">
          {count}
        </span>
      )}
    </button>
  );
}
