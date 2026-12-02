// The slim bar's own pieces (picked option B "Top rows only, the rest in one menu",
// mockups + parity list in docs/design/sidebar-rail/): the name that shows beside an
// icon on hover or keyboard focus, and the ONE menu that holds every group below the
// top rows (Types, Starred, Automations, Agents, Sources). Decisions are in
// sidebarRail.ts; the top rows themselves are the sidebar's own (WebSidebar.tsx),
// drawn narrow by the stylesheet.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { nextRovingIndex } from "./drawer";
import { menuPosition } from "./rowMenuModel";
import { railTipPosition } from "./sidebarRail";
import { sidebarIconsClass, useSidebarIcons } from "./sidebarIcons";

type TipState = { text: string; anchor: DOMRect; side: "right" | "below" };

/**
 * Hover names for the sidebar. An element with `data-tip` always gets one; one with
 * `data-rail-tip` only while the sidebar is the slim bar (its name is on screen otherwise).
 * Every such element carries its own accessible name, so the tip itself is hidden from
 * screen readers. Spread `handlers` on the sidebar and render `tip` anywhere.
 */
export function useRailTips(rail: boolean) {
  const [tip, setTip] = useState<TipState | null>(null);
  const hide = useCallback(() => setTip(null), []);
  const show = useCallback(
    (from: EventTarget | null) => {
      const el = from instanceof Element ? from.closest<HTMLElement>(rail ? "[data-tip], [data-rail-tip]" : "[data-tip]") : null;
      const text = el ? (el.dataset.tip ?? el.dataset.railTip ?? "") : "";
      // An open menu already says what its icon is.
      if (!el || !text || el.getAttribute("aria-expanded") === "true") return setTip(null);
      setTip({ text, anchor: el.getBoundingClientRect(), side: el.dataset.tipSide === "below" ? "below" : "right" });
    },
    [rail],
  );
  // Leaving the slim bar (or opening it) never leaves a name floating.
  useEffect(() => setTip(null), [rail]);
  const handlers = {
    onMouseOver: (e: { target: EventTarget }) => show(e.target),
    onMouseLeave: hide,
    onFocus: (e: { target: EventTarget }) => {
      // A name on focus is for the keyboard: a click already had the pointer's.
      if (e.target instanceof Element && e.target.matches(":focus-visible")) show(e.target);
    },
    onBlur: hide,
    onPointerDown: hide,
    onScrollCapture: hide,
  };
  return { handlers, tip: tip ? <RailTip {...tip} /> : null };
}

function RailTip({ text, anchor, side }: TipState) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos(railTipPosition(anchor, side, { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [text, anchor, side]);
  return createPortal(
    <div
      ref={ref}
      className="web-rail-tip"
      aria-hidden="true"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
    >
      {text}
    </div>,
    document.body,
  );
}

export interface RailMenuRow {
  key: string;
  icon?: ReactNode;
  label: string;
  /** A quiet word after the name ("2 to review", "5m ago"). */
  note?: string | null;
  active?: boolean;
  /** No click: the row has no page of its own (an agent, a source). */
  onOpen?: () => void;
}

export interface RailMenuGroup {
  key: string;
  label: string;
  rows: readonly RailMenuRow[];
}

/**
 * Everything below the top rows as ONE icon in the slim bar. A click opens the groups beside it,
 * each under its name, so any type or starred page is two clicks away. The menu is portalled:
 * the bar scrolls and would cut it off.
 */
export function RailMenu({
  icon,
  label,
  groups,
  active = false,
}: {
  icon: ReactNode;
  label: string;
  groups: readonly RailMenuGroup[];
  /** A row inside is the open one (the bar shows where you are). */
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const iconsClass = sidebarIconsClass(useSidebarIcons());
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const rowCount = groups.reduce((n, g) => n + g.rows.length, 0);

  useLayoutEffect(() => {
    if (!open) return setPos(null);
    const b = buttonRef.current?.getBoundingClientRect();
    const m = menuRef.current?.getBoundingClientRect();
    if (!b || !m) return;
    // Just past the bar's edge, as drawn, so the menu never covers the icons.
    const edge = buttonRef.current?.closest("aside")?.getBoundingClientRect().right ?? b.right;
    setPos(menuPosition(edge + 6, b.top - 8, { width: m.width, height: m.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [open, rowCount]);

  // Focus goes in once the menu is placed (it is hidden, and so unfocusable, until then):
  // to the open row when there is one, else the first.
  const placed = pos !== null;
  useEffect(() => {
    if (!placed) return;
    const menu = menuRef.current;
    (menu?.querySelector<HTMLElement>('[role="menuitem"][aria-current="page"]') ?? menu?.querySelector<HTMLElement>('[role="menuitem"]'))?.focus();
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !buttonRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    const close = () => setOpen(false);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`web-side-nav-row web-rail-menu-btn${active ? " is-active" : ""}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-rail-tip={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {icon}
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className={`web-menu web-rail-flyout${iconsClass ? ` ${iconsClass}` : ""}`}
            role="menu"
            aria-label={label}
            style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
            onKeyDown={(e) => {
              if (e.key === "Tab") {
                // The menu is portalled to the end of <body>: Tab goes on from the icon, not off the page.
                buttonRef.current?.focus();
                return setOpen(false);
              }
              const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
              const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
              const next = nextRovingIndex(items.indexOf(document.activeElement as HTMLElement), items.length, key);
              if (next === null) return;
              e.preventDefault();
              items[next].focus();
            }}
          >
            {groups.map((g) => (
              <div key={g.key} className="web-rail-flyout-group" role="group" aria-label={g.label}>
                <div className="web-menu-note web-menu-group" role="presentation">
                  {g.label}
                </div>
                {g.rows.map((r) => {
                  const body = (
                    <>
                      {r.icon}
                      <span className="web-menu-label">{r.label}</span>
                      {r.note && <span className="web-menu-hint">{r.note}</span>}
                    </>
                  );
                  return r.onOpen ? (
                    <button
                      key={r.key}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className={`web-menu-item${r.active ? " is-current" : ""}`}
                      aria-current={r.active ? "page" : undefined}
                      onClick={() => {
                        setOpen(false);
                        buttonRef.current?.focus();
                        r.onOpen!();
                      }}
                    >
                      {body}
                    </button>
                  ) : (
                    // Read like the open sidebar's own static rows: there, but nothing to open.
                    <div key={r.key} role="menuitem" aria-disabled="true" tabIndex={-1} className="web-menu-item is-static">
                      {body}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
