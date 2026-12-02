/* The two themes' canvas colours. CSS tokens live in index.css; this is the
   same palette for what sigma draws, which never reads CSS. Dark is noir
   (silver on black), light is paper (ink on cream, one vermilion accent).
   Sigma's webgl canvas mis-composites translucent colours (dark ink at low
   alpha renders near-white), so every colour here is opaque: fades are
   pre-blended onto `bg`. */

import type { NodeKind } from "./types";

export type Theme = "dark" | "light";

export interface Palette {
  /** the page ground (--color-void); webgl colours are pre-blended onto it */
  bg: string;
  kind: Record<NodeKind, string>;
  typedEdge: string;
  semanticEdge: string;
  /** multiplies each edge's weight-based alpha — ink needs less than silver */
  edgeAlpha: number;
  mutedNode: string;
  mutedEdge: string;
  focusEdge: string;
  label: string;
  labelFont: string;
  hoverBg: string;
  hoverFg: string;
  hoverBorder: string;
  galaxy: string[];
}

const PALETTES: Record<Theme, Palette> = {
  dark: {
    bg: "#060606",
    kind: { source: "#f6f6f2", concept: "#b4b4af", entity: "#76766f" },
    typedEdge: "#8a8a86",
    semanticEdge: "#5c5c59",
    edgeAlpha: 0.8,
    mutedNode: "#1b1b1a",
    mutedEdge: "#0f0f0e",
    focusEdge: "#d2d2ce",
    label: "#9a9a96",
    labelFont: '"Martian Mono", ui-monospace, monospace',
    hoverBg: "#0b0b0a",
    hoverFg: "#f6f6f2",
    hoverBorder: "#cfcfcb",
    galaxy: ["#9a9a96", "#c4c4bf", "#7c7c78", "#b0b0ab", "#8e8e8a", "#d4d4cf", "#6e6e6a"],
  },
  light: {
    bg: "#f3f1ea",
    // split-complementary around the vermilion accent (hue ~20°): teal and
    // slate blue sit either side of its complement, and the three differ in
    // lightness too, so kinds stay apart without relying on hue alone.
    // vermilion goes to entities, usually the most revisited (biggest) stars
    kind: { source: "#0f766e", entity: "#c2410c", concept: "#5b6c9e" },
    typedEdge: "#1b1b19",
    semanticEdge: "#6b6a64",
    edgeAlpha: 0.3,
    mutedNode: "#d9d7d1",
    mutedEdge: "#ebe9e2",
    focusEdge: "#d1764f",
    label: "#5f5e58",
    labelFont: "Inter, system-ui, sans-serif",
    hoverBg: "#fbfaf6",
    hoverFg: "#1b1b19",
    hoverBorder: "#c2410c",
    galaxy: ["#3f8a83", "#7484b0", "#c06a3e", "#8a7a4a", "#8a6a8e", "#5f8a5a", "#a65a5a"],
  },
};

let current: Theme = "dark";

export const palette = (): Palette => PALETTES[current];
export const setPaletteTheme = (t: Theme): void => {
  current = t;
};

/** `hex` at `alpha` over the theme ground, as an opaque `#rrggbb`. */
export function blend(hex: string, alpha: number): string {
  const ch = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  const bg = palette().bg;
  return (
    "#" +
    [0, 1, 2]
      .map((i) => Math.round(ch(hex, i) * alpha + ch(bg, i) * (1 - alpha)).toString(16).padStart(2, "0"))
      .join("")
  );
}
