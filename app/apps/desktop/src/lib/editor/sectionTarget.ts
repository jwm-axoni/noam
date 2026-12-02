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
// unlit.

import { parseBlocks, type Block } from "@noam/contracts/blocks";
import { EXCERPT_SCAN_CHARS, excerptBody, headingText, plainLine } from "@noam/contracts/excerpt";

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

/**
 * Where the whole excerpt is in a run of blocks, as the blocks it covers, or
 * null. The run's text is each block as one plain line (cut to
 * `EXCERPT_SCAN_CHARS`), joined by a space: the shape `passageExcerpt` gives a
 * passage that spans a paragraph and a list.
 */
function litIn(run: readonly Block[], body: string): SectionSpot["lit"] {
  let joined = "";
  const starts: number[] = [];
  for (const b of run) {
    const plain = plainLine(b.text.slice(0, EXCERPT_SCAN_CHARS));
    if (!plain) {
      starts.push(-1);
      continue;
    }
    if (joined) joined += " ";
    starts.push(joined.length);
    joined += plain;
  }
  const at = joined.indexOf(body);
  if (at < 0) return null;
  const end = at + body.length;
  let first = -1;
  let last = -1;
  run.forEach((_, i) => {
    if (starts[i] < 0) return;
    const next = starts.slice(i + 1).find((s) => s >= 0) ?? Infinity;
    if (starts[i] < end && next > at) {
      if (first < 0) first = i;
      last = i;
    }
  });
  return first < 0 ? null : { from: run[first].startOffset, to: run[last].endOffset };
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
  const lightRun = (start: number) => (body ? litIn(runFrom(blocks, start), body) : null);

  if (target.blockId) {
    const i = blocks.findIndex((x) => x.id === target.blockId);
    if (i >= 0 && blocks[i].kind === "heading") return { scrollTo: blocks[i].startOffset, lit: lightRun(i + 1) };
    if (i >= 0) return { scrollTo: blocks[i].startOffset, lit: body ? lightRun(i) : { from: blocks[i].startOffset, to: blocks[i].endOffset } };
  }
  const trail = headingTrail(target.headingPath);
  if (trail.length > 0) {
    const found = headingsFor(blocks, trail);
    if (found.length === 0) return null;
    // Two headings with the same trail: the one whose passage the excerpt quotes.
    for (const h of found) {
      const lit = lightRun(h + 1);
      if (lit) return { scrollTo: blocks[h].startOffset, lit };
    }
    return { scrollTo: blocks[found[0]].startOffset, lit: null };
  }
  // The page's opening text (no heading above it but the title): found only by its words.
  if (!body) return null;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind === "heading" || (i > 0 && blocks[i - 1].kind !== "heading")) continue;
    const lit = lightRun(i);
    if (lit) return { scrollTo: lit.from, lit };
  }
  return null;
}
