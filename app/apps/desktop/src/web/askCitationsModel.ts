// Ask citations that jump to their section (#204, picked option B, mockups +
// parity list in `docs/design/ask-citations/`). Sources stay one chip (rail,
// floating card) or one card (Home) per page, exactly as before; reaching for
// one (hover, keyboard focus, or a tap below 700 px) shows the sections the
// answer used, each with a short quote, and a section opens the page scrolled
// to it with the passage lit once. Every decision is here, pure: which
// sections a citation has and how each reads, what the popover's head and
// foot say, where the popover goes, how the arrows walk it, and what a click
// or a tap on the source does. Where the section is on the page is
// `lib/editor/sectionTarget.ts`; the scroll and the light are
// `lib/editor/sectionJump.ts`.

import { plainLine } from "@noam/contracts/excerpt";
import { noteLabel } from "../lib/notePath";
import { headingTrail, type SectionTarget } from "../lib/editor/sectionTarget";
import type { AskCitation } from "./askModel";

export type { SectionTarget };

/** One cited section of a page, as the popover lists it. */
export interface CitedSection {
  key: string;
  /** The heading trail without the page's title ("Equipment", "Leave › Parental"). */
  label: string;
  /** The passage's first words, quoted, or null when the server sent none. */
  quote: string | null;
  target: SectionTarget;
}

/** What a section with no heading above it (the page's opening text) is called. */
export const OPENING_SECTION = "Start of the page";

/**
 * The sections a citation used, best first, each once (two same-named
 * sections with different quotes are two sections). A page cited whole
 * (an older server, the open note sent whole, a fact from its properties)
 * has none: its source behaves exactly as before.
 */
export function citedSections(c: Pick<AskCitation, "passages">): CitedSection[] {
  const out: CitedSection[] = [];
  const seen = new Set<string>();
  for (const p of Array.isArray(c.passages) ? c.passages : []) {
    if (!p || typeof p.headingPath !== "string") continue;
    const blockId = typeof p.blockId === "string" && p.blockId ? p.blockId : null;
    const excerpt = typeof p.excerpt === "string" && p.excerpt.trim() ? p.excerpt.trim() : null;
    const key = `${p.headingPath}\n${blockId ?? ""}\n${excerpt ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      label: headingTrail(p.headingPath).map(plainLine).filter(Boolean).join(" › ") || OPENING_SECTION,
      quote: excerpt ? `“${excerpt}”` : null,
      target: { headingPath: p.headingPath, blockId, excerpt },
    });
  }
  return out;
}

/** The folders a page sits in ("HR · Policies"), or null at the root. */
export function placeOf(path: string | undefined): string | null {
  const folders = (path ?? "").split("/").slice(0, -1).filter((s) => s !== "");
  return folders.length ? folders.join(" · ") : null;
}

/** A source's page name in the popover's head: the filename stem, as everywhere; the server's title only without a path. */
export function sourceName(c: Pick<AskCitation, "title" | "relPath">): string {
  return noteLabel(c.relPath ?? "") || c.title || "A page";
}

/**
 * Where a source is drawn: a chip (rail, card), a card on Home, or a name in
 * the quiet drawer's folded sources list (Serenity), which names the page but
 * not whether its text was approved.
 */
export type SourceShape = "chip" | "card" | "name";

/** The popover's head: the page (a chip) or "Sections used" with the page beside it (a card or a name, which already show it). */
export function sectionsHead(
  where: SourceShape,
  c: Pick<AskCitation, "title" | "relPath" | "approved">,
): { name: string; approved: boolean; aside: string | null } {
  if (where !== "chip") return { name: "Sections used", approved: false, aside: sourceName(c) };
  return { name: sourceName(c), approved: c.approved, aside: placeOf(c.relPath) };
}

/** The popover's foot line, or null (Home's cards already say whether the text was approved). */
export function sectionsFoot(where: SourceShape, approved: boolean): string | null {
  if (where === "card") return null;
  return approved ? "Approved version · click a section to jump there" : "Click a section to jump there";
}

/** How a source shows its sections: a floating popover, or in place under it (touch, below 700 px). */
export type SectionsMode = "popover" | "inline";

export const SECTIONS_INLINE_QUERY = "(max-width: 700px), (hover: none)";

/**
 * What a click (or a tap) on the source itself does. With a pointer it goes
 * to the best section (the server's first passage), or the page's top for a
 * page cited whole. On touch the first tap shows the sections in place and a
 * second tap on the source opens the page at its top.
 */
export function sourceClick(input: {
  mode: SectionsMode;
  sections: number;
  open: boolean;
}): "best" | "top" | "show" {
  if (input.sections === 0) return "top";
  if (input.mode === "popover") return "best";
  return input.open ? "top" : "show";
}

/** Keys on the source itself: these open the sections and move focus into them. */
export function opensFromKey(key: string): boolean {
  return key === "Enter" || key === " " || key === "ArrowDown";
}

/** The section focused after `key` (arrows wrap; Home / End jump), or null for a key the list ignores. */
export function moveFocus(index: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * Where Tab (or Shift+Tab) goes from inside a source's sections: the next (or
 * previous) stop after the SOURCE in the page's own order, since the popover
 * itself sits at the end of the page. `stops` is the page's tab order without
 * the popover; null when there is none that way.
 */
export function tabBeside(stops: number, source: number, back: boolean): number | null {
  if (source < 0) return null;
  const next = back ? source - 1 : source + 1;
  return next >= 0 && next < stops ? next : null;
}

/** The scroll offset that brings an item (top/bottom within the list's content) into a list of `height` scrolled to `scroll`. */
export function scrollToShow(item: { top: number; bottom: number }, scroll: number, height: number): number {
  if (item.top < scroll) return item.top;
  if (item.bottom > scroll + height) return item.bottom - height;
  return scroll;
}

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Where the popover goes, in window pixels. Chips open it ABOVE the chip,
 * over the answer and never over the other chips (below only when there is
 * no room above); Home's cards and the quiet drawer's source names open it to
 * their LEFT (above, then below, when the window is too narrow for that).
 * Always inside the window by 8 px, across inside `bounds` (the rail or the
 * card the chip is in) when it fits there, and with its foot above `floor`
 * (the box you type in). With no room it is shortened with a `maxHeight` (its
 * sections scroll), and it never covers its own chip.
 */
export function popoverPosition(
  anchor: Rect,
  side: "above" | "left",
  pop: { width: number; height: number },
  view: { width: number; height: number },
  bounds: { left: number; right: number } = { left: 0, right: view.width },
  floor: number = view.height,
): { left: number; top: number; maxHeight?: number } {
  const m = 8;
  const gap = 6;
  const inside = bounds.right - bounds.left - 2 * m >= pop.width ? bounds : { left: 0, right: view.width };
  const lo = Math.max(m, inside.left + m);
  const hi = Math.min(view.width, inside.right) - pop.width - m;
  const clampX = (x: number) => Math.round(Math.max(lo, Math.min(x, hi)));
  if (side === "left" && anchor.left - gap - pop.width >= m) {
    // Beside the source, its foot above `floor` too: pulled up to fit, else shortened from the top.
    const leftOf = Math.round(anchor.left - gap - pop.width);
    const lowest = Math.min(floor - gap, view.height - m);
    if (pop.height > lowest - m) return { left: leftOf, top: m, maxHeight: Math.max(0, Math.floor(lowest - m)) };
    return { left: leftOf, top: Math.round(Math.max(m, Math.min(anchor.top, lowest - pop.height))) };
  }
  const left = clampX(anchor.left);
  // Above the chips, else below them but above the box you type in (`floor`); with room for neither,
  // the side with more room, the popover shortened to fit (its sections scroll), never over its chip.
  const roomAbove = anchor.top - gap - m;
  const below = anchor.bottom + gap;
  const roomBelow = Math.min(floor - gap, view.height - m) - below;
  if (pop.height <= roomAbove) return { left, top: Math.round(anchor.top - gap - pop.height) };
  if (pop.height <= roomBelow) return { left, top: Math.round(below) };
  if (roomAbove >= roomBelow) return { left, top: m, maxHeight: Math.max(0, Math.floor(roomAbove)) };
  return { left, top: Math.round(below), maxHeight: Math.max(0, Math.floor(roomBelow)) };
}
