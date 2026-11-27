import { Text } from "@codemirror/state";
import { findFrontmatter } from "../lib/editor/frontmatter";
import { parseFrontmatter, type PropEntry } from "../lib/frontmatter/parse";
import { PRESENTATION_KEYS } from "../lib/presentation/types";
import type { NoteListIcon } from "../lib/sidebarTypes";

// What the open page's own heading draws beside its name: its icon and its
// type, read from the frontmatter of the text in the editor (so a teammate's
// change, an agent's `set_page_icon` or the YAML source all redraw it). It
// reads what the server's list reads (`render/presentation.ts noteIcon`): an
// outline icon counts only under `noam_presentation_version: 1`.

export interface PageFace {
  icon: NoteListIcon | null;
  type: string | null;
}

const NO_FACE: PageFace = { icon: null, type: null };

function first(entries: readonly PropEntry[], key: string): string | null {
  const v = entries.find((e) => e.key === key)?.value;
  if (!v) return null;
  if (v.kind === "list") return v.value[0]?.trim() || null;
  return String(v.value).trim() || null;
}

export function readPageFace(doc: Text): PageFace {
  const fm = findFrontmatter(doc);
  if (!fm) return NO_FACE;
  const parsed = parseFrontmatter(doc, fm);
  if (!parsed.ok) return NO_FACE;
  const type = first(parsed.entries, "type");
  const raw = first(parsed.entries, PRESENTATION_KEYS.icon);
  const id = raw?.startsWith("lucide:") ? raw.slice("lucide:".length) : null;
  if (!id || first(parsed.entries, PRESENTATION_KEYS.version) !== "1") return { icon: null, type };
  return { icon: { kind: "lucide", id, color: first(parsed.entries, PRESENTATION_KEYS.iconColor) }, type };
}
