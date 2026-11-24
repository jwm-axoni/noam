/**
 * Line-based three-way merge for GitHub vault sync.
 *
 * Both sides edited a note since the last sync: `base` is the version at that
 * sync, `ours` is the file on disk, `theirs` is the file on GitHub. The classic
 * diff3 walk: lines of `base` that survive unchanged on BOTH sides are stable
 * anchors; between two anchors each side either left the base hunk alone, or
 * changed it. One side changed → take that side. Both made the same change →
 * take it once. Both changed it differently → a real collision, and the merge
 * gives up (null) so the caller keeps both versions instead of guessing.
 *
 * Line diffs come from diff-match-patch (already the bridge's diff engine) in
 * its line mode, so a paragraph each side touched merges cleanly and a
 * character-level fuzzy patch never lands in the wrong place.
 */
import DiffMatchPatch from "diff-match-patch";

/** Split keeping each line's terminator, so a join is byte-exact. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/**
 * For every line of `a` that diff-match-patch keeps equal in `b`, the index of
 * its partner in `b`. Monotonic by construction.
 */
function matchLines(a: string[], b: string[]): Map<number, number> {
  // Encode each distinct line as one char (the linesToChars trick, done by hand
  // so lines are exactly our splitLines lines).
  const ids = new Map<string, number>();
  const enc = (lines: string[]) =>
    lines
      .map((l) => {
        let id = ids.get(l);
        if (id === undefined) {
          id = ids.size + 1;
          ids.set(l, id);
        }
        return String.fromCharCode(id);
      })
      .join("");
  const ea = enc(a);
  const eb = enc(b);
  const dmp = new DiffMatchPatch();
  dmp.Diff_Timeout = 0; // exact, no deadline: notes are small
  const diffs = dmp.diff_main(ea, eb, false);
  const m = new Map<number, number>();
  let ia = 0;
  let ib = 0;
  for (const [op, text] of diffs) {
    const n = text.length;
    if (op === 0) {
      for (let k = 0; k < n; k++) m.set(ia + k, ib + k);
      ia += n;
      ib += n;
    } else if (op === -1) {
      ia += n;
    } else {
      ib += n;
    }
  }
  return m;
}

const same = (x: string[], y: string[]) =>
  x.length === y.length && x.every((l, i) => l === y[i]);

/** Merged text, or null when both sides changed the same lines differently. */
export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs) return ours;
  if (base === ours) return theirs;
  if (base === theirs) return ours;
  // More distinct lines than a UTF-16 code unit can name: don't pretend.
  const b = splitLines(base);
  const o = splitLines(ours);
  const t = splitLines(theirs);
  if (b.length + o.length + t.length > 60000) return null;

  const mo = matchLines(b, o);
  const mt = matchLines(b, t);
  const out: string[] = [];
  let ib = 0;
  let io = 0;
  let it = 0;
  while (ib < b.length || io < o.length || it < t.length) {
    // Stable line: base line ib sits exactly at both cursors.
    if (ib < b.length && mo.get(ib) === io && mt.get(ib) === it) {
      out.push(b[ib]);
      ib++;
      io++;
      it++;
      continue;
    }
    // Unstable chunk up to the next base line both sides kept.
    let k = ib;
    while (k < b.length && !(mo.has(k) && mt.has(k))) k++;
    const eo = k < b.length ? mo.get(k)! : o.length;
    const et = k < b.length ? mt.get(k)! : t.length;
    const cb = b.slice(ib, k);
    const co = o.slice(io, eo);
    const ct = t.slice(it, et);
    if (same(co, cb)) out.push(...ct);
    else if (same(ct, cb)) out.push(...co);
    else if (same(co, ct)) out.push(...co);
    else return null;
    ib = k;
    io = eo;
    it = et;
  }
  return out.join("");
}
