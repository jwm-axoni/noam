// Page info's pure decisions: how the outline is indented and how a linking
// note is labelled.

import type { OutlineHeading } from "../lib/editor/outline";

export interface OutlineRow extends OutlineHeading {
  /** Indent step, 0 for the shallowest level on the page. */
  depth: number;
}

/**
 * Indent each heading by its level, counted from the shallowest one on the
 * page, but never more than one step deeper than the heading before it, so
 * an H1 followed straight by an H3 reads as one level down, not two.
 */
export function outlineRows(headings: readonly OutlineHeading[]): OutlineRow[] {
  if (headings.length === 0) return [];
  const min = Math.min(...headings.map((h) => h.level));
  const out: OutlineRow[] = [];
  let prev = -1;
  for (const h of headings) {
    const depth = Math.max(0, Math.min(h.level - min, prev + 1));
    out.push({ ...h, depth });
    prev = depth;
  }
  return out;
}

/** The folder a linking note sits in (its nearest one), or "" at the vault root. */
export function backlinkFolder(path: string): string {
  const parts = path.split("/");
  return parts.length > 1 ? parts[parts.length - 2] : "";
}
