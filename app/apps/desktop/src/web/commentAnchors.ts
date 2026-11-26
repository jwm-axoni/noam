// A comment thread's `rel`: Yjs relative positions for its two ends, stored
// opaque on the server. They follow the text through every edit, a
// teammate's included, which a quote search alone cannot (a quote that now
// appears twice, or that someone reworded inside). JSON, versioned.

import * as Y from "yjs";

interface RelJson {
  v: 1;
  s: unknown;
  e: unknown;
}

/** The `rel` for [from, to) of `text`: the start sticks right, the end left, so typing just outside never grows it. */
export function relFor(text: Y.Text, from: number, to: number): string {
  const s = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from, 0));
  const e = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, to, -1));
  return JSON.stringify({ v: 1, s, e } satisfies RelJson);
}

/** Where a stored `rel` points in `text` now, or null when it cannot be read (another doc, garbage, a deleted end). */
export function resolveRel(text: Y.Text, rel: string): { from: number; to: number } | null {
  const doc = text.doc;
  if (!doc) return null;
  try {
    const j = JSON.parse(rel) as Partial<RelJson>;
    if (j?.v !== 1 || !j.s || !j.e) return null;
    const s = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(j.s), doc);
    const e = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(j.e), doc);
    if (!s || !e || s.type !== text || e.type !== text) return null;
    return { from: s.index, to: e.index };
  } catch {
    return null;
  }
}
