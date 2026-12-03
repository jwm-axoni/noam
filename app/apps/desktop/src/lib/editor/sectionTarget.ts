// Where an Ask citation's section is on the page now (#204, picked option B):
// pure, over the page's text, so it runs the same in the live editor, the
// reading view and a knowledge base page's Published side. The block model is
// the shared one (`@noam/contracts/blocks`, the `^id` anchors agents and the
// page editor use), and a heading is named by the server chunker's own
// function, so the two sides agree on where a section is.
//
// Found by the block id first, then by the heading trail (of several headings
// with that trail, the one whose passage the excerpt quotes), else nothing
// (the page then simply opens at its top). The section is read the way the
// server reads a passage of it, from the same shared functions (the chunker's
// units, `plainLine`, the excerpt's cut), and the quote is lit only where the
// server could have cut that excerpt from it, bounded at both ends (see
// `quoteAt`). Only the candidate sections are read.

import { parseBlocks, type Block } from "@noam/contracts/blocks";
import { sectionUnits } from "@noam/contracts/chunks";
import { cutExcerpt, EXCERPT_MAX_CHARS, headingText, plainLine } from "@noam/contracts/excerpt";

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

/** A stretch of the page and its words as one plain line. */
interface Part {
  from: number;
  to: number;
  plain: string;
}

/**
 * The section heading `h` starts (-1: the page's opening text) as the server
 * reads a passage of it: each unit its chunks are packed from (`sectionUnits`:
 * blocks, or the pieces of an oversized one; thematic breaks left out) as one
 * plain line, joined by spaces, the way `passageExcerpt` reads a chunk's text.
 * A unit is one part, or each of its lines is when they read the same line by
 * line, so a quote lights only the lines it covers.
 */
function sectionParts(text: string, blocks: readonly Block[], h: number): Part[] {
  return sectionUnits(text, blocks, h).flatMap((u) => {
    const plain = plainLine(u.text);
    if (!plain) return [];
    const lines: Part[] = [];
    let at = u.start;
    for (const line of text.slice(u.start, u.end).split("\n")) {
      const p = plainLine(line);
      if (p) lines.push({ from: at, to: at + line.length, plain: p });
      at += line.length + 1;
    }
    return lines.map((l) => l.plain).join(" ") === plain ? lines : [{ from: u.start, to: u.end, plain }];
  });
}

/**
 * Where in a section's plain line the server could have cut `excerpt` from,
 * or -1. An excerpt is `cutExcerpt` of a passage's plain line, and a passage
 * starts where a unit or its overlap starts: the line's start or right after a
 * space. So the excerpt must start there, and either be the whole passage,
 * ending at the line's end or before a space (`600 a year.` never lights
 * `1600 a year.`, `$60` never `$600`), or be what the same cut makes of the
 * line from there (`…$60…` never lights `$600`). A passage the server sent
 * whole lights on an unchanged page; so does one its budget shortened, and one
 * a later edit grew. Linear: each place the quote occurs costs at most
 * `EXCERPT_MAX_CHARS`.
 */
function quoteAt(line: string, excerpt: string): number {
  const body = excerpt.replace(/…$/, "");
  for (let at = line.indexOf(body); at >= 0; at = line.indexOf(body, at + 1)) {
    if (at > 0 && line[at - 1] !== " ") continue;
    const end = at + excerpt.length;
    if (line.startsWith(excerpt, at) && (end === line.length || line[end] === " ")) return at;
    if (cutExcerpt(line.slice(at, at + EXCERPT_MAX_CHARS + 1)) === excerpt) return at;
  }
  return -1;
}

/** The parts the quote covers, from the line it starts on to the line it ends on, or null. */
function litIn(parts: readonly Part[], excerpt: string): SectionSpot["lit"] {
  const at = quoteAt(parts.map((p) => p.plain).join(" "), excerpt);
  if (at < 0) return null;
  const end = at + excerpt.replace(/…$/, "").length;
  let from = -1;
  let to = -1;
  let pos = 0;
  for (const p of parts) {
    if (pos < end && pos + p.plain.length > at) {
      if (from < 0) from = p.from;
      to = p.to;
    }
    pos += p.plain.length + 1;
  }
  return from < 0 ? null : { from, to };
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
  /** The quote lit in the section block `i` is in (from its heading, or the page's start, to the next heading). */
  const lightSection = (i: number): SectionSpot["lit"] => {
    if (!excerpt) return null;
    let h = i;
    while (h >= 0 && blocks[h].kind !== "heading") h--;
    return litIn(sectionParts(text, blocks, h), excerpt);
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
  // The page's opening text (no heading above it but the title): found only by its words, in any section.
  for (let h = -1; excerpt && h < blocks.length; h++) {
    if (h >= 0 && blocks[h].kind !== "heading") continue;
    const lit = lightSection(h);
    if (lit) return { scrollTo: lit.from, lit };
  }
  return null;
}
