import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { FileText, PanelLeftClose, Table2 } from "lucide-react";
import { Avatar } from "../components/Avatar";
import { containSettingsBackground } from "../components/settings/focusContainment";
import { nextRovingIndex, trapTabTarget } from "./drawer";
import { breadcrumbFor, matchNotes, SEARCH_MIN_CHARS, searchShortcutLabel, snippetParts, textHits, vaultMonogram } from "./shell";
import type { VaultSearchItem } from "../lib/api";
import { noteLabel } from "../lib/notePath";
import type { WebVault } from "./routes";
import { railButtonLabel, railShortcutLabel } from "./sidebarRail";
import type { WebTreeNote } from "./tree";
import { cardCount, moreLabel, spaceMenu, switcherSub, teamsLabel, type Space } from "./spacesModel";

// The browser shell's chrome: the sidebar's vault switcher, New note and
// Search, the slim bar over the note (breadcrumb and the ⋯ menu), and the
// jump-to-note dialog. Icons are plain strokes drawn here.

const stroke = (d: ReactNode, width = 1.6) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={width}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {d}
  </svg>
);

export const ICON = {
  width: stroke(<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4" />),
  search: stroke(
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </>,
  ),
  plus: stroke(<path d="M12 5v14M5 12h14" />),
  caret: stroke(<path d="m6 9 6 6 6-6" />, 1.8),
  chevron: stroke(<path d="m9 6 6 6-6 6" />, 1.8),
  more: stroke(
    <>
      <circle cx="5" cy="12" r="1.2" />
      <circle cx="12" cy="12" r="1.2" />
      <circle cx="19" cy="12" r="1.2" />
    </>,
  ),
  menu: stroke(<path d="M4 7h16M4 12h16M4 17h16" />),
  close: stroke(<path d="M6 6l12 12M18 6 6 18" />),
  check: stroke(<path d="M5 12l5 5 9-10" />, 2),
  home: stroke(<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6h-6v6H5a1 1 0 0 1-1-1z" />),
  pencil: stroke(<path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" />),
  sliders: stroke(<path d="M4 7h10M18 7h2M4 17h4M12 17h8M14 5v4M8 15v4" />),
  shield: stroke(<path d="M12 3.5 18.5 6v5.5c0 4-2.8 7-6.5 8.5-3.7-1.5-6.5-4.5-6.5-8.5V6z" />),
  file: stroke(<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20zM14 3.5V8h4M9.5 12.5h5M9.5 16h5" />),
  sparkle: stroke(<path d="M12 4c.6 3.9 2.1 5.4 6 6-3.9.6-5.4 2.1-6 6-.6-3.9-2.1-5.4-6-6 3.9-.6 5.4-2.1 6-6z" />),
  project: stroke(<path d="M4 6.5h16v12H4zM4 10h16M9 6.5V4.5h6v2" />),
  decision: stroke(<path d="M12 20V11M12 11 7 6M12 11l5-5M5 6h4M15 6h4" />),
  calendar: stroke(<path d="M4.5 6.5h15v13h-15zM4.5 10.5h15M8.5 4v4M15.5 4v4" />),
  person: stroke(
    <>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5" />
    </>,
  ),
  folder: stroke(<path d="M3.5 7a1 1 0 0 1 1-1h4.2l2 2h8.8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />),
  lock: stroke(<path d="M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v9h-13z" />),
  agent: stroke(
    <>
      <path d="M6 9.5h12v9H6zM12 9.5V6.5M10 6.5h4" />
      <circle cx="9.5" cy="14" r="1" />
      <circle cx="14.5" cy="14" r="1" />
    </>,
  ),
  source: stroke(<path d="M5 12a7 7 0 0 1 12-4.9M19 12a7 7 0 0 1-12 4.9M17 4v3.5h-3.5M7 20v-3.5h3.5" />),
  gear: stroke(
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8" />
    </>,
  ),
  users: stroke(
    <>
      <circle cx="9" cy="9" r="3" />
      <path d="M3.5 19c.6-3 2.7-4.6 5.5-4.6s4.9 1.6 5.5 4.6M15 6.3a3 3 0 0 1 0 5.4M17 14.6c1.8.5 3 2 3.5 4.4" />
    </>,
  ),
  grid: stroke(<path d="M4.5 4.5h6v6h-6zM13.5 4.5h6v6h-6zM4.5 13.5h6v6h-6zM13.5 13.5h6v6h-6z" />),
  mail: stroke(<path d="M3.5 6.5h17v11h-17zM3.5 7l8.5 6 8.5-6" />),
  key: stroke(
    <>
      <circle cx="8" cy="15" r="3.5" />
      <path d="M10.5 12.5 19 4M16 7l2.5 2.5M14 9l2 2" />
    </>,
  ),
  globe: stroke(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5s1.2-6.2 3.6-8.5z" />
    </>,
  ),
  star: stroke(<path d="m12 4 2.4 5 5.4.6-4 3.7 1.1 5.3L12 16l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6z" />),
  starFilled: (
    <svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" aria-hidden="true">
      <path d="m12 4 2.4 5 5.4.6-4 3.7 1.1 5.3L12 16l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6z" />
    </svg>
  ),
  copy: stroke(<path d="M8.5 8.5h11v11h-11zM15.5 8.5v-4h-11v11h4" />),
  folderLock: stroke(
    <>
      <path d="M3.5 7a1 1 0 0 1 1-1h4.2l2 2h8.8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />
      <path d="M10.5 13.5v-1a1.5 1.5 0 0 1 3 0v1M9.8 13.5h4.4v3H9.8z" />
    </>,
  ),
  card: stroke(<path d="M3.5 6.5h17v11h-17zM3.5 10h17M7 14.5h3" />),
  link: stroke(<path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11.5 6.8M14 10a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7l1.3-1.3" />),
  plug: stroke(<path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4" />),
  info: stroke(
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8v.01" />
    </>,
  ),
  reset: stroke(<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9M4.5 4.5V9H9" />),
  eye: stroke(
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.75" />
    </>,
  ),
};

/** A team row's fold: "5 teams ›", opening the teams inside it in place. */
export type RowFold = { label: string; open: boolean; onToggle: () => void } | null;

export interface MenuItem {
  key: string;
  label: string;
  /** Shown checked (a radio or a toggle); `undefined` is a plain action. */
  checked?: boolean;
  disabled?: boolean;
  /** A short secondary line or hint at the end of the row. */
  hint?: string;
  /** A second line under the name ("Stays on this Mac, nothing is uploaded"). */
  sub?: string;
  /** An icon ahead of the name, in the check's place (a plain action only). */
  icon?: ReactNode;
  /** Drawn as a space card (picked B1): a monogram, a second line and a count pill. */
  card?: { mono: ReactNode; sub: string; count?: string | null };
  /**
   * Drawn as a team row (the team tree's "Teams under you" / "Teams above
   * yours"): a monogram, indented by depth, with a count pill or a fold
   * ("5 teams ›") that opens the teams inside it in place.
   */
  row?: {
    mono: ReactNode;
    depth: number;
    count?: string | null;
    fold?: RowFold;
  };
  /** Selecting it does not close the menu ("Show 1 more team"). */
  keepOpen?: boolean;
  onSelect: () => void;
}

/** A line in a menu that is read, not chosen: a group label or a hint. */
export interface MenuNote {
  key: string;
  note: ReactNode;
  className?: string;
}

export type MenuEntry = MenuItem | MenuNote | "separator";

function isNote(entry: MenuEntry): entry is MenuNote {
  return typeof entry === "object" && "note" in entry;
}

/**
 * A button with a small menu under it (WAI-ARIA menu button): Enter, Space or
 * Down opens it on the first item; the arrows move, Esc and Tab close it and
 * focus returns to the button.
 */
export function MenuButton({
  label,
  className,
  content,
  items,
  header,
  align = "end",
  menuClassName = "",
  onClosed,
  wrapClassName = "",
  tip,
  disabled = false,
  fixed = false,
  sheet = false,
}: {
  /**
   * Place the menu on the window (position: fixed) under, or with `is-up`
   * above, the button: for a button inside a scrolling box that would cut it off.
   */
  fixed?: boolean;
  /**
   * A phone's sheet from the bottom, over a backdrop (the row menu's) that takes every tap outside
   * the menu: the tap closes the menu and reaches nothing under it. It is modal for the keyboard
   * too: everything behind it is inert, and Tab walks its items round instead of leaving it.
   */
  sheet?: boolean;
  /** Extra class on the wrapper (where a row sizes its menus). */
  wrapClassName?: string;
  /**
   * The button's hover name where the sidebar's own tips draw it
   * (`data-rail-tip`, see `SidebarRailMenu.tsx`): given, the native tooltip is left out.
   */
  tip?: string;
  disabled?: boolean;
  /** The button's accessible name. */
  label: string;
  className: string;
  content: ReactNode;
  items: readonly MenuEntry[];
  /** Non-interactive lines above the items (who is signed in). */
  header?: ReactNode;
  align?: "start" | "end";
  /** Extra class on the menu panel. */
  menuClassName?: string;
  /** Told each time the menu closes (to fold anything a keepOpen item revealed). */
  onClosed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<CSSProperties | undefined>(undefined);
  const menuId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  /** Frees what an open sheet made inert (review round 3: Tab and Shift+Tab reached the rows behind it). */
  const releaseRef = useRef<(() => void) | null>(null);
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;

  useEffect(() => {
    if (!open || !sheet || !backdropRef.current) return;
    const release = containSettingsBackground(backdropRef.current);
    releaseRef.current = release;
    return () => {
      release();
      if (releaseRef.current === release) releaseRef.current = null;
    };
  }, [open, sheet]);

  useEffect(() => {
    if (!open) {
      onClosedRef.current?.();
      return;
    }
    menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      // A sheet's backdrop closes the menu on its own click: closed on the press, the backdrop would be
      // gone before the release and the tap would land on whatever was under it.
      if (!wrapRef.current?.contains(t) && !menuRef.current?.contains(t) && !backdropRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    // A menu placed on the window follows its button while the sidebar under it
    // scrolls or its sections load and move the button.
    const up = menuClassName.split(" ").includes("is-up");
    let frame = 0;
    let last = "";
    const follow = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      const key = r ? `${r.left},${r.top},${r.right},${r.bottom}` : "";
      if (key !== last) {
        last = key;
        setAt(fixedSpot(buttonRef.current, align, up));
      }
      frame = requestAnimationFrame(follow);
    };
    if (fixed) frame = requestAnimationFrame(follow);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      cancelAnimationFrame(frame);
    };
  }, [open, fixed, align, menuClassName]);

  const close = (refocus: boolean) => {
    // The button is behind a sheet, inert until this frees it: focus could not go back to it otherwise.
    releaseRef.current?.();
    releaseRef.current = null;
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };
  // A `fixed` menu lives on <body>, so no scrolling or clipping box above the button cuts it off; so
  // does a sheet, over its backdrop.
  const place = (el: ReactNode) =>
    !sheet ? (fixed ? createPortal(el, document.body) : el) : createPortal(
      <div ref={backdropRef} className="web-rowmenu-backdrop web-menu-backdrop" onClick={(e) => e.target === e.currentTarget && close(true)}>
        {el}
      </div>,
      document.body,
    );

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    const entries = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')];
    if (e.key === "Tab") {
      if (!sheet) {
        setOpen(false);
        return;
      }
      // A sheet keeps Tab: it walks the items round, and goes no further (not to the Inbox sheet's own trap).
      e.preventDefault();
      e.stopPropagation();
      const at = entries.indexOf(document.activeElement as HTMLButtonElement);
      entries[trapTabTarget(at, entries.length, e.shiftKey) ?? at + (e.shiftKey ? -1 : 1)]?.focus();
      return;
    }
    const key = e.key === "ArrowDown" ? "ArrowRight" : e.key === "ArrowUp" ? "ArrowLeft" : e.key;
    const next = nextRovingIndex(entries.indexOf(document.activeElement as HTMLButtonElement), entries.length, key);
    if (next === null) return;
    e.preventDefault();
    entries[next].focus();
  };

  return (
    <div className={`web-menu-wrap${wrapClassName ? ` ${wrapClassName}` : ""}`} ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        className={className}
        aria-label={label}
        title={tip === undefined ? label : undefined}
        data-rail-tip={tip}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (!open && fixed) setAt(fixedSpot(buttonRef.current, align, menuClassName.split(" ").includes("is-up")));
          setOpen((o) => !o);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            if (fixed) setAt(fixedSpot(buttonRef.current, align, menuClassName.split(" ").includes("is-up")));
            setOpen(true);
          }
        }}
      >
        {content}
      </button>
      {open && place(
        <div
          className={`web-menu align-${align}${fixed ? " is-fixed" : ""}${sheet ? " is-sheet" : ""}${menuClassName ? ` ${menuClassName}` : ""}`}
          style={fixed ? at : undefined}
          role="menu"
          id={menuId}
          aria-label={label}
          ref={menuRef}
          onKeyDown={onMenuKey}
        >
          {header}
          {items.map((item, i) =>
            item === "separator" ? (
              <div key={`sep-${i}`} className="web-menu-sep" role="separator" />
            ) : isNote(item) ? (
              <div key={item.key} className={`web-menu-note${item.className ? ` ${item.className}` : ""}`} role="presentation">
                {item.note}
              </div>
            ) : item.row ? (
              <div
                key={item.key}
                className="web-space-row-wrap"
                role="none"
                style={{ paddingInlineStart: `${item.row.depth * 18}px` }}
              >
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={item.checked ?? false}
                  className={`web-space-row${item.checked ? " is-current" : ""}`}
                  disabled={item.disabled}
                  tabIndex={-1}
                  onClick={() => {
                    close(true);
                    item.onSelect();
                  }}
                >
                  <span className="web-space-mono" aria-hidden="true">
                    {item.row.mono}
                  </span>
                  <span className="web-space-row-label">{item.label}</span>
                  {item.checked && (
                    <span className="web-space-row-check" aria-hidden="true">
                      {ICON.check}
                    </span>
                  )}
                  {!item.row.fold && item.row.count != null && <span className="web-count-pill">{item.row.count}</span>}
                </button>
                {item.row.fold && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-expanded={item.row.fold.open}
                    aria-label={`${item.row.fold.open ? "Hide" : "Show"} the ${item.row.fold.label} in ${item.label}`}
                    className={`web-space-fold${item.row.fold.open ? " is-open" : ""}`}
                    tabIndex={-1}
                    onClick={item.row.fold.onToggle}
                  >
                    {item.row.fold.label}
                    <span className="web-space-fold-caret" aria-hidden="true">
                      ›
                    </span>
                  </button>
                )}
              </div>
            ) : item.card ? (
              <button
                key={item.key}
                type="button"
                role="menuitemradio"
                aria-checked={item.checked ?? false}
                className={`web-space-card${item.checked ? " is-current" : ""}`}
                disabled={item.disabled}
                tabIndex={-1}
                onClick={() => {
                  close(true);
                  item.onSelect();
                }}
              >
                <span className="web-space-mono" aria-hidden="true">
                  {item.card.mono}
                </span>
                <span className="web-space-text">
                  <strong>{item.label}</strong>
                  <span>{item.card.sub}</span>
                </span>
                {item.card.count != null && <span className="web-count-pill">{item.card.count}</span>}
              </button>
            ) : (
              <button
                key={item.key}
                type="button"
                role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
                aria-checked={item.checked === undefined ? undefined : item.checked}
                className="web-menu-item"
                disabled={item.disabled}
                tabIndex={-1}
                onClick={() => {
                  if (item.keepOpen) {
                    // The pressed item goes away (e.g. "Show more"): keep focus in the
                    // menu on whatever now sits in its place, so arrows and Esc still work.
                    const all = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
                    const at = all.findIndex((el) => el === document.activeElement);
                    item.onSelect();
                    requestAnimationFrame(() => {
                      const now = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
                      (now[Math.max(0, Math.min(at, now.length - 1))] ?? now[0])?.focus();
                    });
                    return;
                  }
                  close(true);
                  item.onSelect();
                }}
              >
                <span className="web-menu-check" aria-hidden="true">
                  {item.icon ?? (item.checked ? ICON.check : null)}
                </span>
                {item.sub ? (
                  <span className="web-menu-label has-sub">
                    <span>{item.label}</span>
                    <span className="web-menu-sub">{item.sub}</span>
                  </span>
                ) : (
                  <span className="web-menu-label">{item.label}</span>
                )}
                {item.hint && <span className="web-menu-hint">{item.hint}</span>}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/** Where a `fixed` menu goes: lined up with the button's start or end edge, below it or above it. */
function fixedSpot(button: HTMLElement | null, align: "start" | "end", up: boolean): CSSProperties | undefined {
  if (!button) return undefined;
  const r = button.getBoundingClientRect();
  const v = { width: window.innerWidth, height: window.innerHeight };
  return {
    ...(up ? { top: "auto", bottom: v.height - r.top + 6 } : { top: r.bottom + 4, bottom: "auto" }),
    ...(align === "start" ? { left: Math.max(8, r.left), right: "auto" } : { right: Math.max(8, v.width - r.right), left: "auto" }),
  };
}

const platform = typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent : "";

/** The switcher's spaces (picked B1): the cards, which one is current, and how to pick. */
export interface SwitcherSpaces {
  all: readonly Space[];
  current: Space;
  onPick: (space: Space) => void;
  /** Owners and admins add shared spaces (a team and its folder) in Settings, Groups. */
  onAddSpace?: (() => void) | null;
}

function SpaceMono({ space }: { space: Space }) {
  if (space.kind === "personal") return <span className="web-space-glyph is-personal">{ICON.lock}</span>;
  return <span className={`web-space-glyph is-${space.kind} c${space.color}`}>{space.initial}</span>;
}

/**
 * The top of the sidebar: the space switcher (picked B1: the vault, the
 * person's teams and My notes as cards, three then "Show more"; plus the
 * other vaults, who is signed in and Sign out), New note, and Search.
 */
export function SidebarTop({
  vault,
  vaults,
  user,
  spaces = null,
  onSwitchVault,
  onSignOut,
  settings = null,
  spaceSettings = null,
  onNewNote,
  onNewDatabase,
  newNoteBusy,
  onSearch,
  onCloseSheet,
  rail = false,
  onCollapse = null,
}: {
  /** The sidebar is the slim icon bar: the switcher is its monogram, Search and New note their icons. */
  rail?: boolean;
  /** Folds the sidebar to the slim icon bar; null where that never applies. */
  onCollapse?: (() => void) | null;
  vault: WebVault;
  vaults: readonly WebVault[];
  user: { name: string; email: string };
  spaces?: SwitcherSpaces | null;
  onSwitchVault: (vault: WebVault) => void;
  onSignOut: () => void;
  /** Settings live here and behind the name at the foot, never as a sidebar row. */
  settings?: { label: string; onSelect: () => void } | null;
  /** The space in view's own settings (its knowledge base), for those who manage it. */
  spaceSettings?: { label: string; onSelect: () => void } | null;
  onNewNote: () => void;
  /** "New" offers a page or a database (picked option A, docs/design/database/). */
  onNewDatabase: () => void;
  newNoteBusy: boolean;
  onSearch: () => void;
  /** Phone width: the sidebar is a sheet, and this closes it. */
  onCloseSheet: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [openTeams, setOpenTeams] = useState<ReadonlySet<string>>(() => new Set());
  const current = spaces?.current ?? null;
  const menu = spaces ? spaceMenu(spaces.all, spaces.current.key, { expanded, openTeams }) : null;
  const otherVaults = vaults.filter((v) => v.id !== vault.id);
  const cardItem = (sp: Space): MenuItem => ({
    key: `space:${sp.key}`,
    label: sp.name,
    checked: sp.key === current!.key,
    card: { mono: <SpaceMono space={sp} />, sub: sp.sub, count: sp.count === null ? null : cardCount(sp.count) },
    onSelect: () => {
      if (sp.key !== current!.key) spaces!.onPick(sp);
    },
  });
  const rowItem = (sp: Space, depth: number, fold: RowFold): MenuItem => ({
    key: `space:${sp.key}`,
    label: sp.name,
    checked: sp.key === current!.key,
    row: { mono: <SpaceMono space={sp} />, depth, count: sp.count === null ? null : cardCount(sp.count), fold },
    onSelect: () => {
      if (sp.key !== current!.key) spaces!.onPick(sp);
    },
  });
  const items: MenuEntry[] = menu
    ? [
        { key: "spaces-label", note: "Your spaces", className: "web-menu-group" },
        ...menu.own.map(cardItem),
        ...(menu.more > 0
          ? [{ key: "spaces-more", label: moreLabel(menu.more), keepOpen: true, onSelect: () => setExpanded(true) }]
          : []),
        ...(menu.under.length > 0
          ? [
              { key: "under-label", note: "Teams under you", className: "web-menu-group" },
              ...menu.under.map((r) =>
                rowItem(
                  r.space,
                  r.depth,
                  r.children > 0
                    ? {
                        label: teamsLabel(r.space.teamCount || r.children),
                        open: r.open,
                        onToggle: () =>
                          setOpenTeams((prev) => {
                            const next = new Set(prev);
                            if (r.open) next.delete(r.space.key);
                            else next.add(r.space.key);
                            return next;
                          }),
                      }
                    : null,
                ),
              ),
            ]
          : []),
        ...(menu.above.length > 0
          ? [
              { key: "above-label", note: "Teams above yours", className: "web-menu-group" },
              ...menu.above.map((sp) => rowItem(sp, 0, null)),
            ]
          : []),
        ...(menu.under.length > 0 || menu.above.length > 0 ? ["separator" as const] : []),
        ...(menu.company ? [cardItem(menu.company)] : []),
        ...(menu.personal ? [cardItem(menu.personal)] : []),
        spaces!.onAddSpace
          ? { key: "spaces-add", label: "Add a shared space…", hint: "Groups", onSelect: spaces!.onAddSpace }
          : { key: "spaces-hint", note: "Only admins add shared spaces. Ask an admin.", className: "web-menu-hint-line" },
        ...(otherVaults.length > 0
          ? [
              "separator" as const,
              { key: "vaults-label", note: "Other workspaces", className: "web-menu-group" },
              ...otherVaults.map((v) => ({ key: `vault:${v.id}`, label: v.name, onSelect: () => onSwitchVault(v) })),
            ]
          : []),
        "separator",
        ...(spaceSettings ? [{ key: "space-settings", label: spaceSettings.label, onSelect: spaceSettings.onSelect }] : []),
        ...(settings ? [{ key: "settings", label: settings.label, onSelect: settings.onSelect }] : []),
        { key: "sign-out", label: "Sign out", onSelect: onSignOut },
      ]
    : [
        ...vaults.map((v) => ({
          key: `vault:${v.id}`,
          label: v.name,
          checked: v.id === vault.id,
          onSelect: () => {
            if (v.id !== vault.id) onSwitchVault(v);
          },
        })),
        "separator",
        ...(settings ? [{ key: "settings", label: settings.label, onSelect: settings.onSelect }] : []),
        { key: "sign-out", label: "Sign out", onSelect: onSignOut },
      ];
  const name = current ? current.name : vault.name;
  // Beside the switcher in the open sidebar; under Search in the slim bar (the drawing's order).
  // One "+": a page, or a database page whose rows are pages.
  const newNoteButton = (
    <MenuButton
      label="New"
      className="icon-btn web-side-icon web-side-new"
      wrapClassName="web-side-new-wrap"
      align={rail ? "start" : "end"}
      tip={rail ? "New" : undefined}
      disabled={newNoteBusy}
      content={ICON.plus}
      items={[
        { key: "page", label: "Page", icon: <FileText aria-hidden="true" />, onSelect: onNewNote },
        { key: "database", label: "Database", icon: <Table2 aria-hidden="true" />, hint: "Rows are pages", onSelect: onNewDatabase },
      ]}
    />
  );
  return (
    <div className="web-side-top">
      <div className="web-side-switch-row">
        <MenuButton
          label={
            current
              ? `Space: ${name}. Switch space, settings or sign out`
              : `Workspace: ${vault.name}. Switch workspace, settings or sign out`
          }
          className={`web-vault-switch${current ? " has-sub" : ""}`}
          align="start"
          menuClassName={current ? "web-space-menu" : ""}
          onClosed={() => {
            setExpanded(false);
            setOpenTeams(new Set());
          }}
          content={
            <>
              {current ? (
                <span className="web-vault-mono is-space" aria-hidden="true">
                  <SpaceMono space={current} />
                </span>
              ) : (
                <span className="web-vault-mono" aria-hidden="true">
                  {vaultMonogram(vault.name)}
                </span>
              )}
              <span className="web-vault-text">
                <span className="web-vault-label">{name}</span>
                {current && <span className="web-vault-sub">{switcherSub(current, vault.name)}</span>}
              </span>
              <span className="web-vault-caret">{ICON.caret}</span>
            </>
          }
          header={
            <div className="web-menu-account">
              <Avatar label={user.name || user.email} />
              <span className="web-menu-account-text">
                <strong>{user.name || user.email}</strong>
                {user.name && <span>{user.email}</span>}
              </span>
            </div>
          }
          items={items}
        />
        {!rail && newNoteButton}
        {onCollapse && !rail && (
          <button
            type="button"
            className="icon-btn web-side-icon web-rail-toggle"
            aria-label={railButtonLabel(false)}
            aria-keyshortcuts={"Control+\\ Meta+\\"}
            data-tip={`${railButtonLabel(false)} ${railShortcutLabel(platform)}`}
            data-tip-side="below"
            onClick={onCollapse}
          >
            <PanelLeftClose aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          className="icon-btn web-side-icon web-sheet-close"
          aria-label="Close sidebar"
          title="Close"
          onClick={onCloseSheet}
        >
          {ICON.close}
        </button>
      </div>
      <button
        type="button"
        className="web-side-search"
        onClick={onSearch}
        aria-keyshortcuts="Control+K Meta+K"
        data-rail-tip={`Search ${searchShortcutLabel(platform)}`}
      >
        {ICON.search}
        <span>Search</span>
        <kbd>{searchShortcutLabel(platform)}</kbd>
      </button>
      {rail && newNoteButton}
    </div>
  );
}

/**
 * The one slim bar over the note: the sidebar button (phone width), where the
 * note lives, and the ⋯ menu with the note tools.
 */
export function NoteTopBar({
  note,
  page = null,
  onOpenSidebar,
  menuItems,
  star = null,
  feedback = null,
  share = null,
  width = null,
  kb = null,
  crumbs = null,
  edit = null,
}: {
  /** A verified page's Edit / Done (`VerifiedEditControl`), after the share button. */
  edit?: ReactNode;
  note: { path: string; label: string } | null;
  /** A page that isn't a note (Needs review): the bar names it and has no note tools. */
  page?: {
    label: string;
    icon: ReactNode;
    /** Quiet words after the label ("Home · Company space"); hidden below 700 px. */
    sub?: string;
    /** The page above it ("Home › News"): a link back. */
    parent?: { label: string; href: string; onNavigate: (to: string) => void };
    /** A team home's trail ("Sales › GTM Ops › Deal desk"): crumbs with `onSelect` open that space. */
    trail?: { label: string; onSelect?: () => void }[];
    /** One button on the right of the bar ("+ New page" on the knowledge base). */
    action?: ReactNode;
  } | null;
  onOpenSidebar: () => void;
  menuItems: readonly MenuEntry[];
  /** The star right after the path (a sidebar pin). */
  star?: { on: boolean; busy: boolean; onToggle: () => void } | null;
  /** The person's helpful thumbs (picked analytics option B), before the share button. */
  feedback?: ReactNode;
  /** The "who can see this" avatars and share button, before the ⋯ menu. */
  share?: ReactNode;
  /** The page width button (picked option A), right before the ⋯ menu. Hidden
   *  below 700 px, where the text already fills the screen. */
  width?: { full: boolean; onToggle: () => void } | null;
  /** A knowledge base page's Published / Draft switch and review buttons, before the avatars. */
  kb?: ReactNode;
  /** The breadcrumb to draw instead of the note's folders ("Knowledge base / Pricing / …"). */
  crumbs?: readonly string[] | null;
}) {
  const crumb =
    note && crumbs && crumbs.length > 0
      ? { folders: crumbs.slice(0, -1), name: crumbs[crumbs.length - 1] }
      : note
        ? breadcrumbFor(note.path, note.label)
        : null;
  return (
    <div className="web-topbar">
      <button
        type="button"
        className="icon-btn web-topbar-icon web-sheet-open"
        aria-label="Open sidebar"
        title="Notes"
        onClick={onOpenSidebar}
      >
        {ICON.menu}
      </button>
      {page?.parent ? (
        <nav className="web-crumb web-crumb-trail" aria-label="Breadcrumb">
          <ol>
            <li>
              <a
                href={page.parent.href}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  page.parent?.onNavigate(page.parent.href);
                }}
              >
                {page.parent.label}
              </a>
            </li>
            <li aria-current="page">{page.label}</li>
          </ol>
        </nav>
      ) : page?.trail ? (
        <nav className="web-crumb web-crumb-trail" aria-label="Breadcrumb">
          <ol>
            {page.trail.map((t, i) =>
              i === page.trail!.length - 1 ? (
                <li key={`${i}:${t.label}`} aria-current="page">
                  {t.label}
                </li>
              ) : (
                <li key={`${i}:${t.label}`}>
                  {t.onSelect ? (
                    <button type="button" onClick={t.onSelect}>
                      {t.label}
                    </button>
                  ) : (
                    <span>{t.label}</span>
                  )}
                </li>
              ),
            )}
          </ol>
        </nav>
      ) : page && (
        <span className="web-crumb web-crumb-page">
          {page.icon}
          <span>{page.label}</span>
          {page.sub && (
            <span className="web-crumb-page-sub">
              <span aria-hidden="true">·</span> {page.sub}
            </span>
          )}
        </span>
      )}
      {crumb && (
        <nav className="web-crumb" aria-label="Breadcrumb">
          <ol>
            {crumb.folders.map((f, i) => (
              <li key={`${i}:${f}`}>{f}</li>
            ))}
            <li aria-current="page">{crumb.name}</li>
          </ol>
        </nav>
      )}
      {crumb && star && (
        <button
          type="button"
          className={`icon-btn web-topbar-icon web-star${star.on ? " is-on" : ""}`}
          aria-pressed={star.on}
          aria-label={star.on ? "Starred" : "Star"}
          title={star.on ? "Unstar" : "Star"}
          disabled={star.busy}
          onClick={star.onToggle}
        >
          {star.on ? ICON.starFilled : ICON.star}
        </button>
      )}
      <span className="web-topbar-space" />
      {page?.action}
      {!page && kb}
      {!page && feedback}
      {!page && share}
      {!page && edit}
      {!page && width && (
        <button
          type="button"
          className={`icon-btn web-topbar-icon web-width${width.full ? " is-on" : ""}`}
          aria-pressed={width.full}
          aria-label="Full width"
          title={width.full ? "Use normal width" : "Use full width"}
          onClick={width.onToggle}
        >
          {ICON.width}
        </button>
      )}
      {!page && <MenuButton label="More" className="icon-btn web-topbar-icon" content={ICON.more} items={menuItems} />}
    </div>
  );
}

/**
 * Jump to a note: a small dialog over the page. Names come from the notes
 * already in the sidebar (no request); with `search`, the notes whose TEXT
 * matches follow under "In note text", read from the server's full-text search
 * (debounced, and only the newest answer lands). Enter opens the highlighted one.
 */
export function QuickOpen({
  notes,
  onOpen,
  onClose,
  search,
}: {
  notes: readonly WebTreeNote[];
  onOpen: (docId: string) => void;
  onClose: () => void;
  search?: (q: string) => Promise<VaultSearchItem[]>;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<{ q: string; items: VaultSearchItem[] } | { q: string; error: true } | null>(null);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const results = useMemo(() => matchNotes(notes, query), [notes, query]);
  const q = query.trim();
  const wantText = !!search && q.length >= SEARCH_MIN_CHARS;
  // Held in a ref so a new function each parent render doesn't re-ask.
  const searchRef = useRef(search);
  searchRef.current = search;
  const canSearch = !!search;
  useEffect(() => {
    if (!canSearch || q.length < SEARCH_MIN_CHARS) return;
    const mine = ++seq.current;
    const t = setTimeout(() => {
      const run = searchRef.current;
      if (!run) return;
      run(q).then(
        (items) => mine === seq.current && setFound({ q, items }),
        () => mine === seq.current && setFound({ q, error: true }),
      );
    }, 200);
    return () => clearTimeout(t);
  }, [canSearch, q]);
  const current = wantText && found && found.q === q ? found : null;
  const hits = current && "items" in current ? textHits(current.items, results) : [];
  const rows: { docId: string; label: string; folder: string; snippet?: VaultSearchItem["snippet"] }[] = [
    ...results.map((n) => ({ docId: n.docId, label: n.label, folder: n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : "" })),
    ...hits.map((h) => ({
      docId: h.docId,
      label: noteLabel(h.relPath),
      folder: h.relPath.includes("/") ? h.relPath.slice(0, h.relPath.lastIndexOf("/")) : "",
      snippet: h.snippet,
    })),
  ];
  const restoreFocus = useRef<HTMLElement | null>(
    typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null,
  );

  useEffect(() => {
    inputRef.current?.focus();
    const back = restoreFocus.current;
    return () => back?.focus?.();
  }, []);
  useEffect(() => setActive(0), [query]);

  const pick = (row: { docId: string } | undefined) => {
    if (!row) return;
    onClose();
    onOpen(row.docId);
  };
  const textStatus = !wantText ? null : !current ? "Searching note text…" : "error" in current ? "Couldn't search note text." : null;

  const option = (row: (typeof rows)[number], i: number) => (
    <li
      key={row.docId}
      id={`${listId}-${i}`}
      role="option"
      aria-selected={i === active}
      className={`${i === active ? "active" : ""}${row.snippet ? " web-quick-hit" : ""}`.trim() || undefined}
      onPointerMove={() => setActive(i)}
      onClick={() => pick(row)}
    >
      <span className="web-quick-name">{row.label}</span>
      {row.folder && <span className="web-quick-path">{row.folder}</span>}
      {row.snippet && (
        <span className="web-quick-snippet">
          {snippetParts(row.snippet.text, row.snippet.matches).map((p, k) => (p.mark ? <mark key={k}>{p.text}</mark> : <span key={k}>{p.text}</span>))}
        </span>
      )}
    </li>
  );

  return (
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="web-quick" role="dialog" aria-modal="true" aria-label="Search notes">
        <div className="web-quick-field">
          {ICON.search}
          <input
            ref={inputRef}
            value={query}
            placeholder="Search notes"
            aria-label="Search notes"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={rows[active] ? `${listId}-${active}` : undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                if (rows.length === 0) return;
                setActive((i) => (i + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(rows[active]);
              } else if (e.key === "Tab") {
                e.preventDefault();
              }
            }}
          />
        </div>
        <ul className="web-quick-list" id={listId} role="listbox" aria-label="Notes">
          {results.map((_, i) => option(rows[i], i))}
          {hits.length > 0 && (
            <li className="web-quick-section" role="presentation">
              In note text
            </li>
          )}
          {hits.map((_, j) => option(rows[results.length + j], results.length + j))}
          {textStatus && (
            <li className="web-quick-empty" role="presentation" aria-live="polite">
              {textStatus}
            </li>
          )}
          {rows.length === 0 && (!wantText || (current && "items" in current)) && <li className="web-quick-empty">No matching notes</li>}
        </ul>
      </div>
    </div>
  );
}
