/**
 * "What changed and who changed it" on a knowledge base draft: the published
 * text against the live draft, word by word, with each change credited to the
 * person whose saved version (or, for the newest edits, whose last edit) first
 * carried it.
 *
 * Pure. The caller hands over the published text, the saved versions written
 * since it was published (oldest first, `note_versions`) and the live text with
 * its last editor. The walk keeps, for every word of the current text, who put
 * it there; words of the published text carry their index instead, and a
 * published word that disappears records who removed it. The final text then
 * reads off directly as kept / added / removed runs, so the result always
 * rebuilds both texts exactly (`rebuild` in the tests).
 *
 * Credit is per saved version: a version holds whatever was typed since the
 * one before, and is credited to the person who saved it. Two people typing in
 * the same idle window share one author (the saver). That is the resolution
 * `note_versions` has.
 */

export interface Person {
  id: string;
  name: string | null;
}

export type ChangeOp =
  | { t: "="; text: string }
  | { t: "+"; text: string; by: Person | null; at: string | null }
  | { t: "-"; text: string; by: Person | null; at: string | null };

export interface Snapshot {
  text: string;
  by: Person | null;
  /** When it was saved (ISO), null for the live text's unsaved edits. */
  at?: string | null;
}

/** Word and whitespace tokens: every character lands in exactly one token. */
export function tokenize(text: string): string[] {
  return text.match(/\s+|[^\s]+/g) ?? [];
}

/** Past this many LCS cells the changed middle is treated as one replacement. */
const MAX_LCS_CELLS = 400_000;

type Step = { t: "=" | "+" | "-"; a: number; b: number };

/**
 * Edit script from `a` to `b`: common prefix and suffix first (most edits are
 * local), then an LCS over the middle while it is small enough.
 */
export function diffTokens(a: readonly string[], b: readonly string[]): Step[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const steps: Step[] = [];
  for (let i = 0; i < pre; i++) steps.push({ t: "=", a: i, b: i });
  const a0 = pre;
  const b0 = pre;
  const n = a.length - pre - suf;
  const m = b.length - pre - suf;
  if (n * m > MAX_LCS_CELLS || n === 0 || m === 0) {
    for (let i = 0; i < n; i++) steps.push({ t: "-", a: a0 + i, b: b0 });
    for (let j = 0; j < m; j++) steps.push({ t: "+", a: a0 + n, b: b0 + j });
  } else {
    const w = m + 1;
    const len = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        len[i * w + j] =
          a[a0 + i] === b[b0 + j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[a0 + i] === b[b0 + j]) {
        steps.push({ t: "=", a: a0 + i, b: b0 + j });
        i++;
        j++;
      } else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) {
        steps.push({ t: "-", a: a0 + i, b: b0 + j });
        i++;
      } else {
        steps.push({ t: "+", a: a0 + i, b: b0 + j });
        j++;
      }
    }
    for (; i < n; i++) steps.push({ t: "-", a: a0 + i, b: b0 + m });
    for (; j < m; j++) steps.push({ t: "+", a: a0 + n, b: b0 + j });
  }
  for (let k = 0; k < suf; k++) steps.push({ t: "=", a: a.length - suf + k, b: b.length - suf + k });
  return steps;
}

/** One token of the current text: from the published text (`origin`) or added by someone. */
type Blamed = { tok: string; origin: number | null; by: Person | null; at: string | null };
type Credit = { by: Person | null; at: string | null };

export function attributeChanges(published: string, snapshots: readonly Snapshot[]): ChangeOp[] {
  const base = tokenize(published);
  let current: Blamed[] = base.map((tok, i) => ({ tok, origin: i, by: null, at: null }));
  const removedBy = new Map<number, Credit>();
  for (const snap of snapshots) {
    const next = tokenize(snap.text);
    const steps = diffTokens(
      current.map((c) => c.tok),
      next,
    );
    const out: Blamed[] = [];
    for (const s of steps) {
      if (s.t === "=") out.push(current[s.a]);
      else if (s.t === "+") out.push({ tok: next[s.b], origin: null, by: snap.by, at: snap.at ?? null });
      else {
        const gone = current[s.a];
        if (gone.origin !== null) removedBy.set(gone.origin, { by: snap.by, at: snap.at ?? null });
      }
    }
    current = out;
  }

  // Read the result off: published words kept are "=", those not kept are "-"
  // (credited to who removed them), everything else is "+".
  const ops: ChangeOp[] = [];
  const push = (op: ChangeOp) => {
    const last = ops[ops.length - 1];
    if (last && last.t === op.t && (op.t === "=" || sameBy((last as { by: Person | null }).by, op.by))) {
      last.text += op.text;
      // A run one person typed over several saves is dated by the newest of them.
      if (last.t !== "=" && op.t !== "=" && op.at !== null && (last.at === null || op.at > last.at)) last.at = op.at;
    } else {
      ops.push({ ...op });
    }
  };
  let nextBase = 0;
  const flushRemoved = (upTo: number) => {
    for (; nextBase < upTo; nextBase++) {
      const credit = removedBy.get(nextBase);
      push({ t: "-", text: base[nextBase], by: credit?.by ?? null, at: credit?.at ?? null });
    }
  };
  for (const c of current) {
    if (c.origin !== null && c.origin >= nextBase) {
      flushRemoved(c.origin);
      push({ t: "=", text: c.tok });
      nextBase = c.origin + 1;
    } else {
      push({ t: "+", text: c.tok, by: c.by, at: c.at });
    }
  }
  flushRemoved(base.length);
  return ops;
}

function sameBy(a: Person | null, b: Person | null): boolean {
  return (a?.id ?? null) === (b?.id ?? null);
}

/** How many separate changes a reviewer sees: runs of +/- between kept text. */
export function countChanges(ops: readonly ChangeOp[]): number {
  let n = 0;
  let inChange = false;
  for (const op of ops) {
    if (op.t === "=") {
      // Whitespace alone between two edits does not split them.
      if (inChange && /^\s*$/.test(op.text) && op.text.length > 0) continue;
      inChange = false;
    } else if (!inChange) {
      n++;
      inChange = true;
    }
  }
  return n;
}

/** Everyone credited with a change, first appearance first. */
export function contributors(ops: readonly ChangeOp[]): Person[] {
  const seen = new Map<string, Person>();
  for (const op of ops) {
    if (op.t !== "=" && op.by && !seen.has(op.by.id)) seen.set(op.by.id, op.by);
  }
  return [...seen.values()];
}
