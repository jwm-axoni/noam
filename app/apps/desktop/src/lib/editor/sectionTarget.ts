// Where an Ask citation's section is on the page now (#204, picked option B):
// pure, over the page's text, so it runs the same in the live editor, the
// reading view and a knowledge base page's Published side. The block model is
// the shared one (`@noam/contracts/blocks`, the `^id` anchors agents and the
// page editor use); a heading is named by the server chunker's own function
// and the passage compared as one plain line the way the server cut the
// excerpt (both from `@noam/contracts/excerpt`), so the two sides agree.
//
// Found by the block id first, then by the heading trail (of several headings
// with that trail, the one whose passage the excerpt quotes), else nothing
// (the page then simply opens at its top). The passage is lit only while the
// WHOLE excerpt is still its text; a changed passage scrolls to its heading,
// unlit. Matching is by whole tokens and over the whole section (see
// `quoteAt`).

import { parseBlocks, type Block } from "@noam/contracts/blocks";
import { excerptBody, headingText, plainLine } from "@noam/contracts/excerpt";

/** What a cited section says about itself (a citation's `passages` entry). */
export interface SectionTarget {
  /** "Page › Section › Sub", the first segment the server's page title. */
  headingPath: string;
  blockId: string | null;
  excerpt: string | null;
}

export interface SectionSpot {
  /** Scroll so this offset sits at the top. */
  scrollTo: number;
  /** The passage to light, when its text is still there. */
  lit: { from: number; to: number } | null;
}

/** The heading trail as the server named it, its first segment (the page title) left out. */
export function headingTrail(headingPath: string): string[] {
  return headingPath
    .split(" › ")
    .slice(1)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** Blocks up to the next heading of any level, from `start`. */
function runFrom(blocks: readonly Block[], start: number): Block[] {
  const out: Block[] = [];
  for (let i = start; i < blocks.length && blocks[i].kind !== "heading"; i++) out.push(blocks[i]);
  return out;
}

/** A letter or digit: a quote may not start or end in the middle of a run of them. */
const WORD_CHAR = /[\p{L}\p{N}]/u;
const inWord = (text: string, i: number) => i >= 0 && i < text.length && WORD_CHAR.test(text[i]);

/**
 * Where the quote is in `text`: the first place it occurs as whole tokens. A
 * quote that was not cut must END at a token boundary (`$60` never lights
 * `$600`); one the server cut (it ended in an ellipsis) must START at one.
 */
export function quoteAt(text: string, quote: { body: string; cut: boolean }): number {
  for (let at = text.indexOf(quote.body); at >= 0; at = text.indexOf(quote.body, at + 1)) {
    const ok = quote.cut ? !inWord(text, at - 1) : !inWord(text, at + quote.body.length);
    if (ok) return at;
  }
  return -1;
}

/** Each part's start in `parts` joined by single spaces, empty parts left out (-1). */
function joinParts(parts: readonly string[]): { text: string; starts: number[] } {
  let text = "";
  const starts = parts.map((p) => {
    if (!p) return -1;
    if (text) text += " ";
    const at = text.length;
    text += p;
    return at;
  });
  return { text, starts };
}

/** The indexes of the parts the span [at, end) touches. */
function partsTouched(starts: readonly number[], lengths: readonly number[], at: number, end: number): number[] {
  return starts.flatMap((s, i) => (s >= 0 && s < end && s + lengths[i] > at ? [i] : []));
}

/**
 * Where the whole quote is in a run of blocks, or null. The run's text is each
 * block as one plain line (`plainLine`, the same cleanup the server's excerpt
 * had), joined by a space: the shape `passageExcerpt` gives a passage that
 * spans a paragraph and a list. The whole run is searched. Inside one block of
 * several lines (a long list) only the lines the quote covers are lit.
 */
function litIn(run: readonly Block[], quote: { body: string; cut: boolean }): SectionSpot["lit"] {
  const plain = run.map((b) => plainLine(b.text));
  const { text, starts } = joinParts(plain);
  const at = quoteAt(text, quote);
  if (at < 0) return null;
  const end = at + quote.body.length;
  const touched = partsTouched(starts, plain.map((p) => p.length), at, end);
  if (touched.length === 0) return null;
  const first = run[touched[0]];
  const last = run[touched[touched.length - 1]];
  if (touched.length === 1 && first.text.includes("\n")) {
    // The lines of that block, each as plain text: when they join to the block's own text, narrow to them.
    const lines = first.text.split("\n");
    const lineParts = joinParts(lines.map((l) => plainLine(l)));
    if (lineParts.text === plain[touched[0]]) {
      const offset = at - starts[touched[0]];
      const hit = partsTouched(lineParts.starts, lines.map((l) => plainLine(l).length), offset, offset + quote.body.length);
      if (hit.length) {
        const lineStart = (k: number) => first.startOffset + lines.slice(0, k).reduce((n, l) => n + l.length + 1, 0);
        const lastLine = hit[hit.length - 1];
        return { from: lineStart(hit[0]), to: lineStart(lastLine) + lines[lastLine].length };
      }
    }
  }
  return { from: first.startOffset, to: last.endOffset };
}

/**
 * Lines below its heading past which a lit passage is scrolled to itself
 * instead (a passage deep in a long section, which the heading's place would
 * leave below the screen).
 */
export const SCROLL_TO_PASSAGE_LINES = 12;

/** Scroll to the heading, unless the lit passage is too far below it to show with it. */
function scrollFor(text: string, heading: number, lit: SectionSpot["lit"]): number {
  if (!lit) return heading;
  let lines = 0;
  for (let i = heading; i < lit.from && lines <= SCROLL_TO_PASSAGE_LINES; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines > SCROLL_TO_PASSAGE_LINES ? lit.from : heading;
}

/** Every heading whose trail ends with `trail` (letter case aside), in page order. */
function headingsFor(blocks: readonly Block[], trail: readonly string[]): number[] {
  const stack: { level: number; text: string }[] = [];
  const out: number[] = [];
  blocks.forEach((b, i) => {
    if (b.kind !== "heading") return;
    const level = b.headingLevel ?? 1;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text: headingText(b).toLowerCase() });
    if (stack.length < trail.length) return;
    const tail = stack.slice(stack.length - trail.length);
    if (tail.every((s, j) => s.text === trail[j].toLowerCase())) out.push(i);
  });
  return out;
}

export function locateSection(text: string, target: SectionTarget): SectionSpot | null {
  const { blocks } = parseBlocks(text);
  const body = excerptBody(target.excerpt);
  const quote = body ? { body, cut: (target.excerpt ?? "").trim().endsWith("\u2026") } : null;
  const lightRun = (start: number) => (quote ? litIn(runFrom(blocks, start), quote) : null);
  const atHeading = (h: number, lit: SectionSpot["lit"]): SectionSpot => ({ scrollTo: scrollFor(text, blocks[h].startOffset, lit), lit });

  if (target.blockId) {
    const i = blocks.findIndex((x) => x.id === target.blockId);
    if (i >= 0 && blocks[i].kind === "heading") return atHeading(i, lightRun(i + 1));
    if (i >= 0) {
      if (!quote) return { scrollTo: blocks[i].startOffset, lit: { from: blocks[i].startOffset, to: blocks[i].endOffset } };
      // The id names a block of the passage, not its first one: the server cuts the
      // excerpt from the passage's start, so search the whole section the block is in.
      let start = i;
      while (start > 0 && blocks[start - 1].kind !== "heading") start--;
      const lit = lightRun(start);
      return { scrollTo: lit ? lit.from : blocks[i].startOffset, lit };
    }
  }
  const trail = headingTrail(target.headingPath);
  if (trail.length > 0) {
    const found = headingsFor(blocks, trail);
    if (found.length === 0) return null;
    // Two headings with the same trail: the one whose passage the excerpt quotes.
    for (const h of found) {
      const lit = lightRun(h + 1);
      if (lit) return atHeading(h, lit);
    }
    return { scrollTo: blocks[found[0]].startOffset, lit: null };
  }
  // The page's opening text (no heading above it but the title): found only by its words.
  if (!quote) return null;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind === "heading" || (i > 0 && blocks[i - 1].kind !== "heading")) continue;
    const lit = lightRun(i);
    if (lit) return { scrollTo: lit.from, lit };
  }
  return null;
}
