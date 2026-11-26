// Built-in page covers: the one catalog the web app, the desktop app and the
// server's public page all draw from. A page stores `noam_cover: preset:<id>`
// (see the desktop's `lib/presentation/types.ts`); ids are stable and never
// reused. Every background is plain CSS drawn here, so no image file, licence
// or outside host is involved.
//
// `linen`, `graphite`, `moss` and `dusk` are the desktop's original four
// (`legacy`: pages already store them, and every client still draws them);
// the rest arrived with the web gallery, which offers only those.

/** @type {readonly import("./covers").CoverPreset[]} */
export const COVER_PRESETS = Object.freeze([
  // Colors
  { id: "mist", label: "Mist", group: "colors", background: "#e8eef4" },
  { id: "sage", label: "Sage", group: "colors", background: "#e7efe2" },
  { id: "cream", label: "Cream", group: "colors", background: "#f4ead9" },
  { id: "blush", label: "Blush", group: "colors", background: "#f3e3ec" },
  { id: "lilac", label: "Lilac", group: "colors", background: "#e6e4f6" },
  { id: "sky", label: "Sky", group: "colors", background: "#dceff4" },
  { id: "stone", label: "Stone", group: "colors", background: "#ecebe7" },
  { id: "ink", label: "Ink", group: "colors", background: "#2f3a40", dark: true },
  // Gradients
  { id: "sunrise", label: "Sunrise", group: "gradients", background: "linear-gradient(120deg, #f6d3b8, #c9c3e3)" },
  { id: "sea", label: "Sea", group: "gradients", background: "linear-gradient(120deg, #cfe3ea, #5b8fa3)" },
  { id: "meadow", label: "Meadow", group: "gradients", background: "linear-gradient(120deg, #e7efe2, #789c5b)" },
  { id: "sand", label: "Sand", group: "gradients", background: "linear-gradient(120deg, #f7efe1, #d8b98c)" },
  { id: "slate", label: "Slate", group: "gradients", background: "linear-gradient(120deg, #6a8695, #2f3a40)", dark: true },
  { id: "berry", label: "Berry", group: "gradients", background: "linear-gradient(120deg, #f3e3ec, #982f93)", dark: true },
  {
    id: "dusk",
    label: "Dusk",
    group: "gradients",
    background: "radial-gradient(circle at 72% 30%, #d8a68d, transparent 32%), linear-gradient(145deg, #53617b, #a17578)",
    dark: true,
    legacy: true,
  },
  {
    id: "moss",
    label: "Moss",
    group: "gradients",
    background: "radial-gradient(circle at 20% 20%, #9aaa7f, transparent 38%), linear-gradient(140deg, #354838, #718067)",
    dark: true,
    legacy: true,
  },
  { id: "graphite", label: "Graphite", group: "gradients", background: "linear-gradient(135deg, #20242a, #515963)", dark: true, legacy: true },
  // Patterns
  { id: "linen", label: "Linen", group: "patterns", background: "repeating-linear-gradient(96deg, #e8dfcf 0 2px, #f4eee3 2px 8px)", legacy: true },
  { id: "dots", label: "Dots", group: "patterns", background: "radial-gradient(#6a8695 1.2px, transparent 1.6px) 0 0 / 14px 14px, #eef2f5" },
  { id: "lines", label: "Lines", group: "patterns", background: "repeating-linear-gradient(135deg, #dfe7ec 0 6px, #f3f6f8 6px 12px)" },
  {
    id: "grid",
    label: "Grid",
    group: "patterns",
    background:
      "linear-gradient(#d9e1e6 1px, transparent 1px) 0 0 / 16px 16px, linear-gradient(90deg, #d9e1e6 1px, transparent 1px) 0 0 / 16px 16px, #f6f8f9",
  },
  { id: "rings", label: "Rings", group: "patterns", background: "repeating-radial-gradient(circle at 30% 120%, #e3d9ea 0 8px, #f5f0f8 8px 16px)" },
].map((p) => Object.freeze(p)));

const BY_ID = new Map(COVER_PRESETS.map((p) => [p.id, p]));

/** The preset a stored `preset:<id>` names, or null. */
export function coverPreset(id) {
  return typeof id === "string" ? (BY_ID.get(id) ?? null) : null;
}

/** `preset:<id>` → its preset, anything else → null. */
export function coverPresetFromValue(value) {
  return typeof value === "string" && value.startsWith("preset:") ? coverPreset(value.slice(7)) : null;
}
