// The page editor's block model (S2b), pure: no DOM, no CodeMirror view.
//
// A "block" here is exactly S2a's top-level block (`@noam/contracts/blocks`,
// the one parser the server's MCP block tools use), so a handle in the gutter
// and an agent's `edit_block` agree on what a block is. A heading's unit is its
// SECTION (heading → next heading of the same or higher level), as S2a defines.
//
// Everything that changes the note is planned here as plain `{from, to,
// insert}` changes in the ORIGINAL document's coordinates, so the caller
// dispatches them as ONE editor transaction (one Yjs transaction, one undo
// step) and a teammate's concurrent edit elsewhere merges instead of being
// overwritten. A move is a delete plus an insert of the same bytes: the block's
// `^id` travels with it byte for byte.

import { parseBlocks, type Block } from "@noam/contracts/blocks";

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** The first and last block index of the unit that starts at `index`. */
export function unitRange(blocks: readonly Block[], index: number): [number, number] {
  const b = blocks[index];
  if (!b) return [index, index];
  if (b.kind !== "heading" || b.sectionEndOffset === undefined) return [index, index];
  let last = index;
  while (last + 1 < blocks.length && blocks[last + 1].endOffset <= b.sectionEndOffset) last++;
  return [index, last];
}

/** Index of the block whose span holds `pos` (inclusive of its end), else -1. */
export function blockIndexAt(blocks: readonly Block[], pos: number): number {
  for (let i = 0; i < blocks.length; i++) {
    if (pos >= blocks[i].startOffset && pos <= blocks[i].endOffset) return i;
    if (blocks[i].startOffset > pos) return -1;
  }
  return -1;
}

export interface MovePlan {
  changes: TextChange[];
  /** Where the moved unit's first block starts in the NEW document. */
  movedFrom: number;
  /** Length of the moved unit's text (block start → unit end). */
  movedLength: number;
}

const sameBlock = (a: Block, b: Block) => a.text === b.text && a.id === b.id && a.kind === b.kind;

function applyChanges(text: string, changes: readonly TextChange[]): string {
  let out = text;
  for (const c of [...changes].sort((a, b) => b.from - a.from)) {
    out = out.slice(0, c.from) + c.insert + out.slice(c.to);
  }
  return out;
}

/**
 * Move the unit that starts at block `fromIndex` so it lands before block
 * `toIndex` (`toIndex === blocks.length` = the end of the note). Returns null
 * for a no-op (dropping a unit onto itself) or a move the re-parse refuses.
 *
 * The plan is checked the way S2a checks `edit_block`: re-parse the result and
 * refuse unless it is the same blocks in the new order, every one unchanged
 * (text, kind and id) — so a move can never merge two paragraphs, let a list
 * swallow its neighbour, or lose an id.
 */
export function planBlockMove(text: string, fromIndex: number, toIndex: number): MovePlan | null {
  const { blocks } = parseBlocks(text);
  if (fromIndex < 0 || fromIndex >= blocks.length) return null;
  if (toIndex < 0 || toIndex > blocks.length) return null;
  const [i, j] = unitRange(blocks, fromIndex);
  if (toIndex >= i && toIndex <= j + 1) return null;

  const start = blocks[i].startOffset;
  const end = blocks[j].endOffset;
  const unitText = text.slice(start, end);
  const hasNext = j + 1 < blocks.length;
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";

  const attempt = (normalize: boolean): MovePlan | null => {
    let delFrom: number;
    let delTo: number;
    let chunk: string;
    let offsetInChunk: number;
    let insAt: number;
    if (hasNext) {
      const gapAfter = normalize ? eol + eol : text.slice(end, blocks[j + 1].startOffset);
      delFrom = start;
      delTo = blocks[j + 1].startOffset;
      if (toIndex === blocks.length) {
        insAt = blocks[blocks.length - 1].endOffset;
        chunk = gapAfter + unitText;
        offsetInChunk = gapAfter.length;
      } else {
        insAt = blocks[toIndex].startOffset;
        chunk = unitText + gapAfter;
        offsetInChunk = 0;
      }
    } else {
      // The last unit has no gap after it: take the one before it along.
      const prevEnd = blocks[i - 1].endOffset;
      const gapBefore = normalize ? eol + eol : text.slice(prevEnd, start);
      delFrom = prevEnd;
      delTo = end;
      insAt = blocks[toIndex].startOffset;
      chunk = unitText + gapBefore;
      offsetInChunk = 0;
    }
    const changes: TextChange[] = [
      { from: delFrom, to: delTo, insert: "" },
      { from: insAt, to: insAt, insert: chunk },
    ];
    const next = parseBlocks(applyChanges(text, changes)).blocks;
    const moved = blocks.slice(i, j + 1);
    const rest = [...blocks.slice(0, i), ...blocks.slice(j + 1)];
    const at = toIndex > j ? toIndex - moved.length : toIndex;
    const expected = [...rest.slice(0, at), ...moved, ...rest.slice(at)];
    if (next.length !== expected.length || next.some((b, k) => !sameBlock(b, expected[k]))) return null;
    const removed = delTo - delFrom;
    const movedFrom = (insAt < delFrom ? insAt : insAt - removed) + offsetInChunk;
    return { changes, movedFrom, movedLength: unitText.length };
  };

  return attempt(false) ?? attempt(true);
}

/**
 * The drop boundary a keyboard "move up" / "move down" sends the unit at
 * `index` to, or null at the edge of the note.
 *
 *   up    plain block → above the block before it.
 *         heading     → above the previous section of the SAME level when one
 *                       directly precedes it, subsections included (sections
 *                       swap), else above the block before it.
 *   down  plain block → below the block after it (only that heading's line
 *                       when the next block is a heading).
 *         heading     → below the next section of the same level (sections
 *                       swap), else below the block after it.
 */
export function moveTarget(blocks: readonly Block[], index: number, dir: "up" | "down"): number | null {
  const [i, j] = unitRange(blocks, index);
  const b = blocks[i];
  if (!b) return null;
  if (dir === "up") {
    if (i === 0) return null;
    if (b.kind === "heading") {
      for (let h = i - 1; h >= 0; h--) {
        const o = blocks[h];
        if (o.kind !== "heading") continue;
        // A deeper heading belongs to the previous sibling's section: keep
        // looking for that sibling instead of dropping inside its subsection.
        if ((o.headingLevel ?? 0) > (b.headingLevel ?? 0)) continue;
        if ((o.headingLevel ?? 0) === b.headingLevel && unitRange(blocks, h)[1] === i - 1) return h;
        break;
      }
    }
    return i - 1;
  }
  const n = j + 1;
  if (n >= blocks.length) return null;
  if (b.kind === "heading" && blocks[n].kind === "heading" && blocks[n].headingLevel === b.headingLevel) {
    return unitRange(blocks, n)[1] + 1;
  }
  return n + 1;
}

/** Plan a keyboard move of the block holding `pos`. */
export function planKeyboardMove(text: string, pos: number, dir: "up" | "down"): MovePlan | null {
  const { blocks } = parseBlocks(text);
  const index = blockIndexAt(blocks, pos);
  if (index < 0) return null;
  const to = moveTarget(blocks, index, dir);
  return to === null ? null : planBlockMove(text, index, to);
}

// ── `^id` anchors in live preview ───────────────────────────────────────────

export interface AnchorRange {
  /** Hide from here (the space before an inline `^id`, or the `^` of an id line). */
  from: number;
  to: number;
  /** The line the anchor sits on; the anchor reveals while it is active. */
  lineFrom: number;
}

/**
 * Where each block's trailing `^id` sits, as S2a reads it: inline at the end of
 * a paragraph / heading / image / embed's last line, or alone on the line that
 * closes a list, quote, table, fence etc. Only a BLOCK's id: an id at the end
 * of a list item names that item (the board's `^t-…`) and is left alone, and a
 * `^word` inside code is code.
 */
export function anchorRanges(text: string): AnchorRange[] {
  const out: AnchorRange[] = [];
  for (const b of parseBlocks(text).blocks) {
    if (!b.id) continue;
    const token = `^${b.id}`;
    const at = b.text.lastIndexOf(token);
    if (at < 0) continue;
    const lineStart = b.text.lastIndexOf("\n", at) + 1;
    let from = b.startOffset + at;
    // Inline: swallow the whitespace between the text and the caret.
    while (from > b.startOffset + lineStart && /[ \t]/.test(text[from - 1])) from--;
    const to = b.startOffset + at + token.length;
    out.push({ from, to, lineFrom: b.startOffset + lineStart });
  }
  return out;
}

/**
 * The anchors to hide right now: every block anchor except those on a line the
 * selection is on (`isActiveLine`, the LINE scope of ./reveal.ts).
 */
export function hiddenAnchors(
  text: string,
  isActiveLine: (from: number, to: number) => boolean,
): AnchorRange[] {
  return anchorRanges(text).filter((a) => !isActiveLine(a.lineFrom, a.to));
}

// ── a drag in progress, held by document offsets ───────────────────────────

/**
 * A drag held by OFFSETS and CONTENT, not by block index, so it survives a
 * teammate's edit landing mid-drag. `source`/`sourceEnd` are the dragged
 * block's span and `sourceText` its exact bytes when it was picked up;
 * `target` is the start of the block it would drop before (or `"end"`). The
 * offsets are mapped through every change while the drag is live
 * (`mapDragRef`), and the drop is planned against the document as it is at
 * drop time (`resolveDrop`).
 *
 * Why the span AND the bytes: an edit often arrives as a trimmed span (MCP
 * `update_note` and disk ingest keep the shared prefix and suffix), so
 * inserting `Risks\n\n## ` just after the `## ` of `## Goals` leaves the start
 * offset where it was while a NEW block (`## Risks`) now begins there. Only
 * the block that still spans exactly [source, sourceEnd] with the same bytes
 * is the one that was picked up; anything else cancels the drag.
 */
export interface DragRef {
  source: number;
  sourceEnd: number;
  sourceText: string;
  target: number | "end" | null;
}

/** The drag of block `index` in `text`, before any target is chosen. */
export function dragRefFor(text: string, blocks: readonly Block[], index: number): DragRef {
  const b = blocks[index];
  return { source: b.startOffset, sourceEnd: b.endOffset, sourceText: text.slice(b.startOffset, b.endOffset), target: null };
}

/**
 * Map a drag through a change; `mapPos(pos, assoc)` is CodeMirror's
 * `ChangeDesc.mapPos`. The span is mapped INWARD (start assoc 1, end assoc
 * -1), so text inserted at either edge falls outside it and `dragSourceIndex`
 * tells whether it is still the same block. A deleted TARGET maps onto the
 * same place in the text — the next block's start — which is the same drop
 * boundary on screen.
 */
export function mapDragRef(ref: DragRef, mapPos: (pos: number, assoc: number) => number): DragRef {
  return {
    source: mapPos(ref.source, 1),
    sourceEnd: mapPos(ref.sourceEnd, -1),
    sourceText: ref.sourceText,
    target: typeof ref.target === "number" ? mapPos(ref.target, 1) : ref.target,
  };
}

/** The drag target for boundary `to` (insert-before index, `blocks.length` = end). */
export function dragTarget(blocks: readonly Block[], to: number | null): DragRef["target"] {
  if (to === null) return null;
  return to >= blocks.length ? "end" : blocks[to].startOffset;
}

/**
 * The index of the dragged block in `text`, or -1 when it is not there as it
 * was picked up: no block spans exactly the mapped [source, sourceEnd], or its
 * bytes changed (deleted, merged, split, edited, or a new block now starts at
 * its old offset). -1 cancels the drag; it is never redirected.
 */
export function dragSourceIndex(text: string, blocks: readonly Block[], ref: DragRef): number {
  const i = blocks.findIndex((b) => b.startOffset === ref.source);
  if (i < 0) return -1;
  const b = blocks[i];
  if (b.endOffset !== ref.sourceEnd || text.slice(b.startOffset, b.endOffset) !== ref.sourceText) return -1;
  return i;
}

/**
 * Plan the drop of `ref` against `text` as it is NOW. Null when the dragged
 * block or the target block no longer starts where the mapped offsets say (a
 * teammate deleted or merged it): the drop is cancelled, never redirected.
 */
export function resolveDrop(text: string, ref: DragRef): MovePlan | null {
  if (ref.target === null) return null;
  const { blocks } = parseBlocks(text);
  const from = dragSourceIndex(text, blocks, ref);
  if (from < 0) return null;
  const to = ref.target === "end" ? blocks.length : blocks.findIndex((b) => b.startOffset === ref.target);
  if (to < 0) return null;
  return planBlockMove(text, from, to);
}
