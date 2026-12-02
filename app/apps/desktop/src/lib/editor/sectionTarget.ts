// Where an Ask citation's section is on the page now (#204, picked option B):
// pure, over the page's text, so it runs the same in the live editor, the
// reading view and a knowledge base page's Published side. The block model is
// the shared one (`@noam/contracts/blocks`, the `^id` anchors agents and the
// page editor use); the passage text is compared as one plain line, the same
// way the server cut the excerpt (`@noam/contracts/excerpt`).
//
// Found by the block id first, then by the heading trail, else nothing (the
// page then simply opens at its top). The passage is lit only while its text
// is still on the page; a changed passage scrolls to its heading, unlit.

import { parseBlocks, type Block } from "@noam/contracts/blocks";
import { plainLine } from "@noam/contracts/excerpt";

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

/** The heading trail as the page draws it: the server's page title (the first segment) left out. */
export function headingTrail(headingPath: string): string[] {
  return headingPath
    .split(" › ")
    .slice(1)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

const norm = (s: string) => plainLine(s).toLowerCase();

/** The excerpt's opening words, as compared (the ellipsis of a cut one dropped). */
function probeOf(excerpt: string | null): string | null {
  if (!excerpt) return null;
  const p = norm(excerpt.replace(/…$/, "")).slice(0, 40).trim();
  return p.length >= 4 ? p : null;
}

function matches(block: Block, probe: string): boolean {
  const text = norm(block.text);
  return text.includes(probe) || (text.length >= 8 && probe.startsWith(text));
}

function litOf(block: Block | undefined): SectionSpot["lit"] {
  return block ? { from: block.startOffset, to: block.endOffset } : null;
}

/** The blocks of a heading's own section (up to the next heading of any level). */
function ownBlocks(blocks: readonly Block[], heading: Block): Block[] {
  const out: Block[] = [];
  for (let i = blocks.indexOf(heading) + 1; i < blocks.length && blocks[i].kind !== "heading"; i++) out.push(blocks[i]);
  return out;
}

/** The heading whose trail ends with `trail` (case and Markdown markers ignored), first one wins. */
function headingFor(blocks: readonly Block[], trail: readonly string[]): Block | null {
  const want = trail.map(norm);
  const stack: { level: number; text: string }[] = [];
  for (const b of blocks) {
    if (b.kind !== "heading") continue;
    const level = b.headingLevel ?? 1;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text: norm(b.text) });
    if (stack.length < want.length) continue;
    const tail = stack.slice(stack.length - want.length);
    if (tail.every((s, i) => s.text === want[i])) return b;
  }
  return null;
}

export function locateSection(text: string, target: SectionTarget): SectionSpot | null {
  const { blocks } = parseBlocks(text);
  const probe = probeOf(target.excerpt);
  const inSection = (heading: Block): SectionSpot => ({
    scrollTo: heading.startOffset,
    lit: probe ? litOf(ownBlocks(blocks, heading).find((b) => matches(b, probe))) : null,
  });

  if (target.blockId) {
    const b = blocks.find((x) => x.id === target.blockId);
    if (b?.kind === "heading") return inSection(b);
    if (b) return { scrollTo: b.startOffset, lit: !probe || matches(b, probe) ? litOf(b) : null };
  }
  const trail = headingTrail(target.headingPath);
  if (trail.length > 0) {
    const h = headingFor(blocks, trail);
    return h ? inSection(h) : null;
  }
  // The page's opening text (no heading above it): lit and scrolled to only when it is still there.
  if (!probe) return null;
  const opening = blocks.find((b) => b.kind !== "heading" && matches(b, probe));
  return opening ? { scrollTo: opening.startOffset, lit: litOf(opening) } : null;
}
