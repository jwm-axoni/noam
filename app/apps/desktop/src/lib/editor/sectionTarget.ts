// Where an Ask citation's section is on the page now (#204, picked option B):
// pure, over the page's text, so it runs the same in the live editor, the
// reading view and a knowledge base page's Published side. The block model is
// the shared one (`@noam/contracts/blocks`, the `^id` anchors agents and the
// page editor use), and a heading is named by the server chunker's own
// function, so the two sides agree on where a section is.
//
// Found by the block id first, then by the heading trail (of several headings
// with that trail, the one whose passage the excerpt quotes), else nothing
// (the page then simply opens at its top). What is lit is one of the page's
// passages as the server would cut them NOW: its own chunker over the page's
// text, and its own excerpt of each chunk. A passage is lit only when that
// excerpt is exactly the cited one, so the client never compares text the
// server would not have quoted (see `litIn`).

import { parseBlocks, type Block } from "@noam/contracts/blocks";
import { chunkMarkdown, type Chunk } from "@noam/contracts/chunks";
import { headingText, passageExcerpt } from "@noam/contracts/excerpt";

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

/**
 * The page's passages the excerpt was cut from, in page order: the chunks
 * whose `passageExcerpt` is the cited excerpt, character for character.
 *
 * The server cuts a citation's excerpt with `passageExcerpt(text)`, `text`
 * being the chunk's text as sent (`ask/service.ts citationsOf`). Equality is
 * therefore exact for every passage sent whole, and for one the budget
 * shortened as long as the cut left its first `EXCERPT_MAX_CHARS` plain
 * characters alone. Both ends are bounded by construction: the excerpt starts
 * where the chunk starts, and it ends where the server ended it (the whole
 * passage, or a cut the same function makes again), so `$60…` never lights
 * `$600` and `600 a year.` never lights `1600 a year.`. The texts compared are
 * the server's own, so thematic breaks, block joins and `plainLine`'s cap are
 * the same on both sides. Linear: each chunk's excerpt is read once.
 */
function passagesQuoting(text: string, excerpt: string | null): Chunk[] {
  return excerpt ? chunkMarkdown(text).chunks.filter((c) => passageExcerpt(c.text) === excerpt) : [];
}

/** The first of `hits` (in page order) that starts in [from, to), lit whole. */
function litIn(hits: readonly Chunk[], from: number, to: number): SectionSpot["lit"] {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hits[mid].startOffset < from) lo = mid + 1;
    else hi = mid;
  }
  const c = hits[lo];
  return c && c.startOffset < to ? { from: c.startOffset, to: c.endOffset } : null;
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
  const excerpt = target.excerpt || null;
  const hits = passagesQuoting(text, excerpt);
  /** The passage lit in the section block `i` is in: from its heading (the page's start) to the next heading. */
  const lightSection = (i: number): SectionSpot["lit"] => {
    let h = i;
    while (h >= 0 && blocks[h].kind !== "heading") h--;
    let next = i + 1;
    while (next < blocks.length && blocks[next].kind !== "heading") next++;
    return litIn(hits, h >= 0 ? blocks[h].startOffset : 0, next < blocks.length ? blocks[next].startOffset : text.length);
  };
  const atHeading = (h: number, lit: SectionSpot["lit"]): SectionSpot => ({ scrollTo: scrollFor(text, blocks[h].startOffset, lit), lit });

  if (target.blockId) {
    const i = blocks.findIndex((x) => x.id === target.blockId);
    if (i >= 0 && blocks[i].kind === "heading") return atHeading(i, lightSection(i));
    if (i >= 0) {
      if (!excerpt) return { scrollTo: blocks[i].startOffset, lit: { from: blocks[i].startOffset, to: blocks[i].endOffset } };
      // The id names a block of the passage, not always its first one: the passage is found in the block's section.
      const lit = lightSection(i);
      return { scrollTo: lit ? lit.from : blocks[i].startOffset, lit };
    }
  }
  const trail = headingTrail(target.headingPath);
  if (trail.length > 0) {
    const found = headingsFor(blocks, trail);
    if (found.length === 0) return null;
    // Two headings with the same trail: the one whose passage the excerpt quotes.
    for (const h of found) {
      const lit = lightSection(h);
      if (lit) return atHeading(h, lit);
    }
    return { scrollTo: blocks[found[0]].startOffset, lit: null };
  }
  // The page's opening text (no heading above it but the title): found only by its words.
  const lit = litIn(hits, 0, text.length);
  return lit ? { scrollTo: lit.from, lit } : null;
}
