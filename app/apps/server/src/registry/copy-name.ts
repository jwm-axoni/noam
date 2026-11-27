import { dirname, joinPath, basename } from "./tree-ops.js";

/**
 * The names a duplicate of a note tries, in order: "Leave copy.md", then
 * "Leave copy 2.md", "Leave copy 3.md" … in the SAME folder. A copy of a copy
 * counts on ("Leave copy 2", never "Leave copy copy"). Shared by the HTTP
 * duplicate route and MCP `duplicate_note`, so both name a copy the same way.
 */

/** How many names are tried before giving up. */
export const COPY_NAME_TRIES = 50;

/** A stem is cut so the suffix always fits a filename every filesystem takes. */
const MAX_COPY_STEM = 180;

const COPY_SUFFIX = /^(.*) copy(?: (\d{1,4}))?$/;

function splitName(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? { stem: name, ext: "" } : { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** The `n`-th name to try for a copy of `relPath` (n = 0 is the first). */
export function copyPath(relPath: string, n: number): string {
  const { stem, ext } = splitName(basename(relPath));
  const m = COPY_SUFFIX.exec(stem);
  const base = (m ? m[1] : stem).slice(0, MAX_COPY_STEM).trimEnd() || "Untitled";
  // A copy of "Leave copy 3" starts at "Leave copy 4"; of "Leave copy", at 2.
  const from = m ? (m[2] ? Number(m[2]) + 1 : 2) : 1;
  const k = from + n;
  const name = `${base} copy${k === 1 ? "" : ` ${k}`}${ext}`;
  return joinPath(dirname(relPath), name);
}
