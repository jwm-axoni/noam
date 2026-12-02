// The sections an Ask source used (#204, picked option B): the rail's and the
// floating card's chips and Home's source cards stay as they were; hovering
// one, focusing it from the keyboard, or tapping it below 700 px shows the
// sections the answer used, and a section opens the page scrolled to it.
// Everything this draws is decided in the pure `./askCitationsModel`; the
// scroll and the light on the page are `lib/editor/sectionJump.ts`.

import { useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { requestSectionJump } from "../lib/editor/sectionJump";
import {
  SECTIONS_INLINE_QUERY,
  moveFocus,
  opensFromKey,
  popoverPosition,
  scrollToShow,
  sourceClick,
  tabBeside,
  type CitedSection,
  type SectionTarget,
  type SectionsMode,
} from "./askCitationsModel";
import { SHIELD_FILLED } from "./VerifiedShield";

function useSectionsMode(): SectionsMode {
  const read = () => (typeof window !== "undefined" && window.matchMedia?.(SECTIONS_INLINE_QUERY).matches ? "inline" : "popover");
  const [mode, setMode] = useState<SectionsMode>(read);
  useEffect(() => {
    const mq = window.matchMedia?.(SECTIONS_INLINE_QUERY);
    if (!mq) return;
    const on = () => setMode(mq.matches ? "inline" : "popover");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return mode;
}

/**
 * A source's sections popover is portalled to `<body>`. A surface that closes
 * on a press outside itself (the floating card, the box under a selection)
 * treats a press in the popover of one of ITS OWN sources as inside; another
 * surface's popover (the rail's, for the selection box) stays outside.
 * (Escape needs nothing: while a popover is open it takes Escape first.)
 */
export function inSourceSections(target: EventTarget | null, surface: Element | null | undefined): boolean {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const owner = el?.closest<HTMLElement>("[data-sections-for]")?.dataset.sectionsFor;
  if (!owner || !surface) return false;
  return [...surface.querySelectorAll<HTMLElement>("[data-sections-trigger]")].some((t) => t.dataset.sectionsTrigger === owner);
}

const TAB_STOPS = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The page's tab order, visible stops only, the sections popovers left out. */
function tabStops(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(TAB_STOPS)].filter(
    (el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && !el.closest(".web-ask-secs"),
  );
}

/** Open `docId` at `target`: the page (or the open one) lands on the section once its editor has the text. */
export function openAtSection(docId: string, target: SectionTarget, onOpenNote: ((docId: string) => void) | null): void {
  requestSectionJump(docId, target);
  onOpenNote?.(docId);
}

export interface SourceSectionsOptions {
  sections: readonly CitedSection[];
  head: { name: string; approved: boolean; aside: string | null };
  foot: string | null;
  /** Where the popover opens: above a chip, to the left of a Home card. */
  side: "above" | "left";
  /** What the list is, for screen readers ("Sections of Remote work"). */
  label: string;
  /** The source itself, at its top (a page cited whole, or a second tap on touch). Null: only closes. */
  onTop: (() => void) | null;
  onSection: (target: SectionTarget) => void;
  /** The top edge the popover must stay above (all the sources' rows, not only this chip's), when not the trigger's own. */
  anchorTop?: (trigger: HTMLElement) => number;
  /** The box the popover stays inside across (the rail, the card), when there is one. */
  within?: (trigger: HTMLElement) => { left: number; right: number } | null;
  /** The top of the box you type in under the sources, which a popover opening below must stay above. */
  floor?: (trigger: HTMLElement) => number | null;
}

/**
 * The trigger's handlers and the two places the sections can show: a
 * portalled popover (pointer) or `inline` under the source (touch, narrow).
 * A source with no sections gets only its click, exactly as before.
 */
export function useSourceSections(o: SourceSectionsOptions) {
  const mode = useSectionsMode();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number } | null>(null);
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [focusAt, setFocusAt] = useState<number | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const quietFocus = useRef(false);
  const count = o.sections.length;

  const cancelClose = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  const show = (focus?: number) => {
    cancelClose();
    if (focus !== undefined) setFocusAt(focus);
    setOpen(true);
  };
  const close = (refocus = false) => {
    cancelClose();
    setOpen(false);
    setPos(null);
    if (refocus) {
      // Focus goes back to the source without opening it again.
      quietFocus.current = true;
      triggerRef.current?.focus();
      quietFocus.current = false;
    }
  };
  const closeSoon = () => {
    cancelClose();
    closeTimer.current = setTimeout(() => close(), 180);
  };
  useEffect(() => cancelClose, []);

  // Placed once drawn (its size is known only then), hidden until placed. Measured
  // only while unplaced: a placed popover may be shortened, so its size is no longer natural.
  useLayoutEffect(() => {
    if (!open || mode !== "popover" || pos) return;
    const el = triggerRef.current;
    const r = el?.getBoundingClientRect();
    const p = popRef.current?.getBoundingClientRect();
    if (!el || !r || !p) return;
    const anchor = { left: r.left, right: r.right, top: Math.min(r.top, o.anchorTop?.(el) ?? r.top), bottom: r.bottom };
    const view = { width: window.innerWidth, height: window.innerHeight };
    setPos(popoverPosition(anchor, o.side, { width: p.width, height: p.height }, view, o.within?.(el) ?? undefined, o.floor?.(el) ?? undefined));
  }, [open, mode, o.side, count, pos === null]);

  // Focus moves in only when the keyboard asked for it, never on hover.
  useEffect(() => {
    if (!open || focusAt === null) return;
    if (mode === "popover" && !pos) return;
    showItem(focusAt);
    setFocusAt(null);
  }, [open, pos, mode, focusAt]);

  // While open, Escape belongs to the popover only when the key comes from its
  // own chip or from inside it: it closes it and gives focus back to the chip
  // before the card's or the selection box's own Escape can see the key. A
  // popover opened by hover, with focus elsewhere, never takes a key, and it
  // closes as soon as focus moves anywhere (another dialog or menu opening
  // takes focus too). Closed, Escape is left exactly as it was.
  useEffect(() => {
    if (!open) return;
    const ours = (n: EventTarget | null) => n instanceof Node && (!!triggerRef.current?.contains(n) || !!popRef.current?.contains(n));
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !ours(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    const onFocus = (e: FocusEvent | globalThis.FocusEvent) => {
      if (!ours(e.target)) close();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus, true);
    };
  }, [open]);

  // A press outside closes it; so does a scroll or a resize under a floating one (its place would be stale).
  useEffect(() => {
    if (!open) return;
    const inside = (n: EventTarget | null) => n instanceof Node && (!!triggerRef.current?.contains(n) || !!popRef.current?.contains(n));
    const down = (e: PointerEvent) => !inside(e.target) && close();
    const away = (e: Event) => mode === "popover" && !inside(e.target) && close();
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("scroll", away, true);
    window.addEventListener("resize", away);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("scroll", away, true);
      window.removeEventListener("resize", away);
    };
  }, [open, mode]);

  /** Focus a section, scrolling a tall list just enough to show it (never the page). */
  const showItem = (i: number) => {
    const el = items.current[i];
    if (!el) return;
    el.focus({ preventScroll: true });
    // A floating popover scrolls its own list; the list in place under a chip lives in its sheet, which scrolls instead.
    if (mode === "inline") {
      el.scrollIntoView({ block: "nearest" });
      return;
    }
    const list = listRef.current;
    if (list) list.scrollTop = scrollToShow({ top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight }, list.scrollTop, list.clientHeight);
  };
  const pick = (s: CitedSection) => {
    close();
    o.onSection(s.target);
  };
  const leaves = (e: FocusEvent) => {
    const next = e.relatedTarget;
    if (next instanceof Node && (triggerRef.current?.contains(next) || popRef.current?.contains(next))) return;
    // Focus went somewhere else (Tab to the next chip): only one popover at a time.
    if (mode === "popover") close();
  };

  const triggerProps =
    count === 0
      ? { onClick: () => o.onTop?.() }
      : {
          ref: (el: HTMLButtonElement | null) => {
            triggerRef.current = el;
          },
          "data-sections-trigger": id,
          "aria-haspopup": "menu" as const,
          "aria-expanded": open,
          "aria-controls": open ? id : undefined,
          onMouseEnter: mode === "popover" ? () => show() : undefined,
          onMouseLeave: mode === "popover" ? closeSoon : undefined,
          onFocus: (e: FocusEvent<HTMLButtonElement>) => {
            if (mode === "popover" && !quietFocus.current && e.currentTarget.matches(":focus-visible")) show();
          },
          onBlur: leaves,
          onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
            if (opensFromKey(e.key)) {
              e.preventDefault();
              show(0);
            }
          },
          onClick: () => {
            const act = sourceClick({ mode, sections: count, open });
            if (act === "show") return show();
            close();
            if (act === "best") o.onSection(o.sections[0].target);
            else o.onTop?.();
          },
        };

  const list = (
    <div ref={listRef} className="web-ask-secs-list">
      {o.sections.map((s, i) => (
        <button
          key={s.key}
          ref={(el) => {
            items.current[i] = el;
          }}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="web-ask-sec"
          onClick={() => pick(s)}
          onKeyDown={(e) => {
            const next = moveFocus(i, count, e.key);
            if (next !== null) {
              e.preventDefault();
              showItem(next);
            } else if (e.key === "Tab") {
              // The popover sits at the end of the page: Tab goes on from the source's own place.
              e.preventDefault();
              const stops = tabStops();
              const to = tabBeside(stops.length, stops.indexOf(triggerRef.current as HTMLElement), e.shiftKey);
              close();
              if (to !== null) stops[to].focus();
            }
          }}
        >
          <span className="web-ask-sec-name" title={s.label}>
            <span className="web-ask-sec-hash" aria-hidden="true">
              #
            </span>
            <span className="web-ask-sec-label">{s.label}</span>
          </span>
          {s.quote && <span className="web-ask-sec-quote">{s.quote}</span>}
        </button>
      ))}
    </div>
  );

  const popover: ReactNode =
    open && mode === "popover" && count > 0
      ? createPortal(
          <div
            ref={popRef}
            id={id}
            className="web-ask-secs is-pop"
            data-sections-for={id}
            role="menu"
            aria-label={o.label}
            style={pos ? { left: pos.left, top: pos.top, maxHeight: pos.maxHeight } : { left: 0, top: 0, visibility: "hidden" }}
            onMouseEnter={cancelClose}
            onMouseLeave={closeSoon}
            onBlur={leaves}
          >
            <div className="web-ask-secs-head">
              <span className="web-ask-secs-name">{o.head.name}</span>
              {o.head.approved && <span className="web-ask-secs-verified">{SHIELD_FILLED}</span>}
              {o.head.aside && <span className="web-ask-secs-aside">{o.head.aside}</span>}
            </div>
            {list}
            {o.foot && <p className="web-ask-secs-foot">{o.foot}</p>}
          </div>,
          document.body,
        )
      : null;

  const inline: ReactNode =
    open && mode === "inline" && count > 0 ? (
      <div ref={popRef} id={id} className="web-ask-secs is-inline" data-sections-for={id} role="menu" aria-label={o.label} onBlur={leaves}>
        {list}
      </div>
    ) : null;

  return { mode, open: open && count > 0, triggerProps, popover, inline };
}
