/**
 * A line diff for the Ask's "what changed since I last read it": the text a
 * person last read against the text now, as unified-style hunks the model can
 * read (`-` removed, `+` added, two spaces for one line of context).
 *
 * Common leading and trailing lines are trimmed first, then the middle is an
 * LCS over lines while it is small enough (`MAX_LCS_CELLS`); past that the
 * middle is shown as one block removed and one block added, which is still
 * correct, only coarser.
 */

const MAX_LCS_CELLS = 1_000_000;
const CONTEXT = 1;

/** `at`: the 0-based line of `after` the op sits at (a removal: where the line was). */
type Op = { t: " " | "-" | "+"; line: string; at: number };

function lcsOps(a: readonly string[], b: readonly string[], bStart: number): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line, j) => ({ t: "+", line, at: bStart + j }));
  if (m === 0) return a.map((line) => ({ t: "-", line, at: bStart }));
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...a.map((line): Op => ({ t: "-", line, at: bStart })),
      ...b.map((line, j): Op => ({ t: "+", line, at: bStart + j })),
    ];
  }
  // len[i][j] = LCS of a[i..] and b[j..], row-major in one array.
  const w = m + 1;
  const len = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    }
  }
  const out: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ t: " ", line: a[i], at: bStart + j });
      i++;
      j++;
    } else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) {
      out.push({ t: "-", line: a[i], at: bStart + j });
      i++;
    } else {
      out.push({ t: "+", line: b[j], at: bStart + j });
      j++;
    }
  }
  for (; i < n; i++) out.push({ t: "-", line: a[i], at: bStart + j });
  for (; j < m; j++) out.push({ t: "+", line: b[j], at: bStart + j });
  return out;
}

/**
 * The hunks that turn `before` into `after`, or "" when they are equal.
 * Each hunk starts `@@ line N @@`, N being its first line in `after` (1-based).
 */
export function lineDiff(before: string, after: string): string {
  if (before === after) return "";
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ops: Op[] = [
    ...a.slice(0, head).map((line, i): Op => ({ t: " ", line, at: i })),
    ...lcsOps(a.slice(head, a.length - tail), b.slice(head, b.length - tail), head),
    ...a.slice(a.length - tail).map((line, k): Op => ({ t: " ", line, at: b.length - tail + k })),
  ];
  // Which ops are shown: every change, plus CONTEXT unchanged lines either side.
  const show = new Uint8Array(ops.length);
  ops.forEach((op, k) => {
    if (op.t === " ") return;
    for (let d = -CONTEXT; d <= CONTEXT; d++) if (k + d >= 0 && k + d < ops.length) show[k + d] = 1;
  });
  const lines: string[] = [];
  let open = false;
  for (let k = 0; k < ops.length; k++) {
    if (!show[k]) {
      open = false;
      continue;
    }
    const op = ops[k];
    if (!open) {
      lines.push(`@@ line ${op.at + 1} @@`);
      open = true;
    }
    lines.push(`${op.t === " " ? " " : op.t} ${op.line}`);
  }
  return lines.join("\n");
}
