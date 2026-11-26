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

  // A published word someone replaced and a later save put back is not a
  // change: it came back as an addition (`origin: null`) while the original
  // still counts as removed. Re-anchor such words to the published word the
  // final text lines up with, when no kept word holds that place already.
  // A word is only re-anchored INSIDE the gap between the kept words around it
  // (its published place after every kept word before it and before every kept
  // word after it), so a section cut in one save and pasted elsewhere in a
  // later save stays the move it was and never pulls untouched words out of
  // order.
  if (snapshots.length > 1) {
    const kept = new Set(current.map((c) => c.origin).filter((o): o is number => o !== null));
    // Highest kept origin before each position, lowest kept origin after it.
    const before = new Array<number>(current.length);
    const after = new Array<number>(current.length);
    let hi = -1;
    for (let i = 0; i < current.length; i++) {
      before[i] = hi;
      const o = current[i].origin;
      if (o !== null && o > hi) hi = o;
    }
    let lo = base.length;
    for (let i = current.length - 1; i >= 0; i--) {
      after[i] = lo;
      const o = current[i].origin;
      if (o !== null && o < lo) lo = o;
    }
    const steps = diffTokens(
      base,
      current.map((c) => c.tok),
    );
    let lastAnchored = -1;
    for (const st of steps) {
      if (st.t !== "=") continue;
      const c = current[st.b];
      // Only a real word that a save removed: whitespace lines up everywhere.
      if (c.origin !== null || kept.has(st.a) || !removedBy.has(st.a) || !/\S/.test(c.tok)) continue;
      if (st.a <= Math.max(before[st.b], lastAnchored) || st.a >= after[st.b]) continue;
      current[st.b] = { tok: c.tok, origin: st.a, by: null, at: null };
      kept.add(st.a);
      removedBy.delete(st.a);
      lastAnchored = st.a;
    }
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

/**
 * Does kept text between two edits leave them ONE change? Only when it is at
 * most two words on the same line ("2 working days" -> "1 working day" is one
 * change, not two). A line break always splits. The web's `kbModel.ts
 * joinsChanges` is the same rule: the switch's count, the avatars and the
 * "Changes since published" cards must agree.
 */
export function joinsChanges(kept: string): boolean {
  if (kept.length === 0) return true;
  if (kept.includes("\n") || kept.length > 24) return false;
  return kept.trim().split(/\s+/).filter(Boolean).length <= 2;
}

/** How many separate changes a reviewer sees: one person's edits, split by more than `joinsChanges` keeps. */
export function countChanges(ops: readonly ChangeOp[]): number {
  // Kept text the joinsChanges rule allows, and edits that are only
  // whitespace, sit inside a change without splitting it and never start one.
  // The web's kbModel.ts changeGroups walks the ops the same way.
  let n = 0;
  let open: { by: Person | null } | null = null;
  let kept = "";
  for (const op of ops) {
    if (op.t === "=" || !/\S/.test(op.text)) {
      if (open) {
        kept += op.text;
        if (!joinsChanges(kept)) open = null;
      }
      continue;
    }
    kept = "";
    if (open && sameBy(open.by, op.by)) continue;
    open = { by: op.by };
    n++;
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
