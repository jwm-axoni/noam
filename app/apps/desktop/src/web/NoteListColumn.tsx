import { SHIELD_FILLED } from "./VerifiedShield";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { FilterRule, NoteListItem } from "../lib/sidebarTypes";
import { agoFromIso } from "../components/versionFormat";
import { ListFilter, Shapes, Tag, Users } from "lucide-react";
import { ListEdge } from "./ListEdge";
import { ruleLine } from "./filtersModel";
import { ICON } from "./WebChrome";
import { shownIcon } from "./iconModel";
import { sortKbRows } from "./kbHomeModel";
import { PageIcon } from "./PageIcon";
import { useMascotTheme } from "./HelperPrefs";
import { useRailPhone } from "./sidebarRail";
import { scopedListQuery, type Space } from "./spacesModel";
import { colorSlot, itemTitle, listKey, listQuery, listTitle, type ListSelection } from "./sidebarModel";
import { commonFolder, newPageProps } from "./viewsModel";
import { LONG_PRESS_MS, LONG_PRESS_SLOP_PX } from "./rowMenuModel";
import {
  arrangedBy,
  filterRows,
  groupOptions,
  groupRows,
  listViewKey,
  longTitle,
  newPageFolder,
  rowsFolderIn,
  pagesLine,
  parseListView,
  quietList,
  rowMeta,
  menuStep,
  ROW_FIELDS,
  rowChips,
  rowPropertyKeys,
  rowProps,
  toggleRowProp,
  rowPill,
  serverSort,
  SORT_OPTIONS,
  type ListViewPrefs,
} from "./listViewModel";

// The middle column: the pages of the place picked in the sidebar. Its header
// is the picked option A "One View menu" (docs/design/list-header/): sort,
// search, one View button (group by, sort by, what each row shows) and +.
// Tables and boards are not here: they belong to the database page
// (DatabasePage.tsx).

type ListState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: NoteListItem[]; total: number; nextCursor: string | null; more: boolean };

/** A grouped list reads more rows at once, so its groups are not cut short. */
const GROUPED_PAGE = 200;
/** The most rows one read of the list returns (the route's limit). */
const MAX_PAGE = 200;
const PLAIN_PAGE = 50;

const VIEW_ICON = (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
    <path d="M4 7h10M18 7h2M4 17h4M12 17h8M14 5v4M8 15v4" />
  </svg>
);
const SORT_ICON = (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 4v16M7 20l-3.5-3.5M7 20l3.5-3.5M17 20V4M17 4l-3.5 3.5M17 4l3.5 3.5" />
  </svg>
);

/** What this device saved for a list's view (null when nothing, or storage is blocked); parsed where it is used. */
function readSavedView(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/**
 * Whether the quiet column is drawn: Serenity, wider than a phone (`quietList`). Kept current as the person
 * changes theme or the window crosses 700 px. The one React switch for it; web.css uses the same width.
 */
export function useQuietList(): boolean {
  return quietList(useMascotTheme().preset, useRailPhone());
}

/** The knowledge base list's rows, read by the page that owns the knowledge base (not by this column). */
export type ListSource =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: NoteListItem[] };

/**
 * A page's own outline icon in its colour, else its type's (a policy's shield,
 * a meeting's calendar), else the plain page outline. Never an emoji.
 */
function RowIcon({ item }: { item: NoteListItem }) {
  return <PageIcon className="web-list-icon" icon={shownIcon(item.icon, item.type)} />;
}

export function NoteListColumn({
  api,
  vaultId,
  list,
  selectedDocId,
  onOpen,
  onClose,
  onOpenSidebar,
  refreshKey = "",
  space = null,
  openSignal = 0,
  onNewPage,
  newPageHome = null,
  newPageBusy = false,
  onRowMenu,
  menuDocId = null,
  source = null,
  canAddPage = true,
  icons,
  jump = null,
  onJumped,
  savedFilter = null,
  typeSetup = null,
  hide = null,
}: {
  /**
   * Beside an open page (listFold.ts, picked option A "Edge tab"): the round tab on this list's
   * right edge, shown on hover or keyboard focus, that tucks the list away so the page has the
   * room, and once tucked away (`hidden`: the column is 0 wide and only this tab is drawn) pops it
   * back. Null draws nothing (no page open, or phone width).
   */
  hide?: { hidden: boolean; onToggle: () => void; tip: string; tipHandlers: Record<string, (e: never) => void> } | null;
  /**
   * On a saved filter's list: its rules, shown at the top of the View menu with "Edit filter…".
   * Nothing is added to the header (the owner's call: the list top stays clean).
   */
  savedFilter?: { rules: readonly FilterRule[]; onEdit: () => void } | null;
  /**
   * On a type's list: what files a page under it (when the workspace set the type up), shown at the
   * top of the View menu, with "Edit type…" for an owner or admin. Null draws nothing.
   */
  typeSetup?: { summary: { lead: string; value: string } | null; onEdit: (() => void) | null } | null;
  /** Icons picked this visit, by page: drawn at once, before the list is read again. */
  icons?: Record<string, NoteListItem["icon"]>;
  /** Scroll to this group once (a section's "See all"); `n` changes on every ask. */
  jump?: { groupKey: string; n: number } | null;
  /** The jump was made; the owner forgets it. */
  onJumped?: () => void;
  /** Rows handed in instead of read here: the knowledge base list (its pages come from the knowledge base). */
  source?: ListSource | null;
  /** False where this person may not make a page (a knowledge base they only read): no "+". */
  canAddPage?: boolean;
  api: ApiClient;
  vaultId: string;
  list: ListSelection;
  /** The picked space: the list is narrowed to it, and its header names it. */
  space?: Space | null;
  selectedDocId: string | null;
  onOpen: (docId: string) => void;
  onClose: () => void;
  /** Phone only: the list covers the page, so its header carries the menu button. */
  onOpenSidebar?: () => void;
  /** Changes when the vault's notes do (a create, rename or delete): the list is read again. */
  refreshKey?: string;
  /** Bumped each time the person picks this list in the sidebar: it is read again. */
  openSignal?: number;
  /** Make a page in `folder` ("" = root) starting with these properties; absent = no "+". */
  onNewPage?: (folder: string, props: Record<string, string>) => void;
  /** Where New note would put a page for this list ("" = the root); null = not known, so "+" waits. */
  newPageHome?: string | null;
  newPageBusy?: boolean;
  /** A right-click, the menu key or a long press on a row: open its menu at this point (viewport px). */
  onRowMenu?: (item: NoteListItem, at: { x: number; y: number }) => void;
  /** The row whose menu is open, so it stays marked while the pointer is in the menu. */
  menuDocId?: string | null;
}) {
  const [fetched, setState] = useState<ListState>({ status: "loading" });
  const seq = useRef(0);
  // Inside a team or My notes the list is narrowed to that space.
  const scoped = !!space && space.kind !== "company";
  const lk = listKey(list);
  // "All notes" in the company and in a team are different lists: each keeps its own view.
  const viewKey = listViewKey(vaultId, scoped ? `${space!.key}/${lk}` : lk);
  const quiet = useQuietList();
  // Parsed here, so a list nobody changed starts as its theme draws it (quiet or not).
  const [saved, setSaved] = useState<unknown>(() => readSavedView(viewKey));
  const view = useMemo(() => parseListView(saved, list.kind, quiet), [saved, list.kind, quiet]);
  const [viewFor, setViewFor] = useState(viewKey);
  // The rows' properties are asked for once the View menu has been opened in this list (it offers
  // them), or while one is switched on. Never for handed rows: the knowledge base read has none.
  const [propsSeen, setPropsSeen] = useState(false);
  if (viewFor !== viewKey) {
    setViewFor(viewKey);
    setPropsSeen(false);
    setSaved(readSavedView(viewKey));
  }
  const setView = (next: ListViewPrefs) => {
    setSaved(next);
    try {
      localStorage.setItem(viewKey, JSON.stringify(next));
    } catch {
      /* storage blocked: the choice lasts until another list is opened */
    }
  };

  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [filter, setFilter] = useState("");
  const [folded, setFolded] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setMenuOpen(false);
    setSearching(false);
    setFilter("");
    setFolded({});
  }, [viewKey]);
  useEffect(() => {
    if (menuOpen) setPropsSeen(true);
  }, [menuOpen]);

  // The View menu opens from its own button or from the sort beside the count.
  // It closes on Esc (focus goes back to the button that opened it) or a click
  // outside; either button toggles it. Arrow keys walk its items.
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const sortBtnRef = useRef<HTMLButtonElement | null>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const toggleMenu = (from: HTMLButtonElement | null) => {
    openerRef.current = from;
    setMenuOpen((o) => !o);
  };
  useEffect(() => {
    if (!menuOpen) return;
    // Keyboard users land on the chosen grouping, not on the buttons after the menu's own.
    menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || menuBtnRef.current?.contains(t) || sortBtnRef.current?.contains(t)) return;
      setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenuOpen(false);
      (openerRef.current ?? menuBtnRef.current)?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = menuStep(e.key);
    if (step === null) return;
    const rows = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role^='menuitem']") ?? [])];
    if (rows.length === 0) return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const next = step === "first" ? 0 : step === "last" ? rows.length - 1 : (at + step + rows.length) % rows.length;
    rows[next]?.focus();
  };

  const grouped = view.group !== "none";
  const pageSize = grouped ? GROUPED_PAGE : PLAIN_PAGE;
  const query = JSON.stringify({ ...(space ? scopedListQuery(space, list) : listQuery(list)), sort: serverSort(view.sort) });

  const handed = source !== null;
  const wantProps = !handed && (propsSeen || view.props.length > 0);
  const lastQuery = useRef<string | null>(null);
  const lastWantProps = useRef(wantProps);
  const rowsLoaded = useRef(0);
  rowsLoaded.current = fetched.status === "ready" ? fetched.items.length : 0;
  useEffect(() => {
    if (handed) return;
    const mine = ++seq.current;
    const sameList = lastQuery.current === query;
    // The same rows, asked for again only to bring their properties (View was opened): every row
    // already loaded comes back, "Load more" included, and a failed read leaves those rows up.
    const forProps = sameList && lastWantProps.current !== wantProps;
    // A new list shows "Loading…"; the same list re-read after an edit keeps its rows until the answer lands.
    if (!sameList) setState({ status: "loading" });
    lastQuery.current = query;
    lastWantProps.current = wantProps;
    const limit = forProps ? Math.min(MAX_PAGE, Math.max(pageSize, rowsLoaded.current)) : pageSize;
    api.listNotesPage(vaultId, { ...JSON.parse(query), limit, ...(wantProps ? { properties: 1 } : {}) }).then(
      (p) => mine === seq.current && setState({ status: "ready", items: p.items, total: p.total, nextCursor: p.nextCursor, more: false }),
      (e) => {
        if (mine !== seq.current) return;
        const failed: ListState = { status: "error", message: e instanceof Error && e.message ? e.message : "Couldn't load these pages." };
        // A failed read for properties keeps rows that are already up, and ends a "Load more" it
        // overtook; with no rows yet (the first read was still out) it is the list's own failure.
        setState((s) => (forProps && s.status === "ready" ? { ...s, more: false } : failed));
      },
    );
  }, [api, vaultId, query, refreshKey, pageSize, openSignal, handed, wantProps]);
  // Handed rows are all here already: they are sorted in the browser and never paged.
  const handedState: ListState | null = !source
    ? null
    : source.status === "ready"
      ? { status: "ready", items: sortKbRows(source.items, view.sort), total: source.items.length, nextCursor: null, more: false }
      : source;
  const state = handedState ?? fetched;

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || !state.nextCursor || state.more) return;
    const mine = seq.current;
    const cur = state;
    setState({ ...cur, more: true });
    api.listNotesPage(vaultId, { ...JSON.parse(query), limit: pageSize, cursor: cur.nextCursor!, ...(wantProps ? { properties: 1 } : {}) }).then(
      (p) =>
        mine === seq.current &&
        setState({ status: "ready", items: [...cur.items, ...p.items], total: p.total, nextCursor: p.nextCursor, more: false }),
      () => mine === seq.current && setState({ ...cur, more: false }),
    );
  }, [api, vaultId, query, state, pageSize, wantProps]);

  const now = Date.now();
  const title = listTitle(list);
  const items = state.status === "ready" ? state.items : [];
  const shown = filterRows(items, filter);
  const groups = groupRows(shown, view.group, now);
  const propKeys = handed ? [] : rowPropertyKeys(items, view.props);
  // Where "+" puts the page is decided once the rows are in (or failed to come); until then the button waits.
  const newPageIn =
    state.status === "loading"
      ? null
      : newPageFolder(list.kind, rowsFolderIn(items.length > 0 ? commonFolder(items) : null, scoped ? space!.roots : null), newPageHome);
  const newPage =
    onNewPage && canAddPage && newPageIn !== null
      ? () => onNewPage(newPageIn, newPageProps({ type: list.kind === "type" ? list.value : null }))
      : null;

  // Touch has no right-click: a finger held still on a row opens the same menu.
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const pressOpened = useRef(false);
  const endPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => endPress, []);

  // A section's "See all": the list is cut by section (whatever it was), that section is unfolded
  // and brought to the top once its heading is drawn.
  const jumped = useRef(0);
  const jumpN = jump?.n ?? 0;
  const jumpKey = jump?.groupKey ?? null;
  const colRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!jumpKey || jumpN === jumped.current || state.status !== "ready") return;
    if (view.group !== "section") {
      setView({ ...view, group: "section" });
      return; // the next render has the headings
    }
    jumped.current = jumpN;
    setFolded((f) => (f[jumpKey] ? { ...f, [jumpKey]: false } : f));
    const head = [...(colRef.current?.querySelectorAll<HTMLElement>("[data-group]") ?? [])].find((el) => el.dataset.group === jumpKey);
    head?.scrollIntoView({ block: "start" });
    // Done once: a list that comes back later (after the front page, the inbox) must not jump again.
    onJumped?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpN, jumpKey, state.status, view.group]);

  const row = (raw: NoteListItem, key: string) => {
    const item = icons && icons[raw.docId] !== undefined ? { ...raw, icon: icons[raw.docId] } : raw;
    const pill = view.show.status ? rowPill(item) : null;
    // The switched-on properties, the team's chip, then the page's tags, on ONE line: what does not fit the count folds into "+N".
    const chips = rowChips(view.show.tags ? item.team : null, view.show.tags ? item.tags : [], undefined, rowProps(item, view.props));
    const selected = item.docId === selectedDocId;
    // Date groups are by last update, so their rows say when that was.
    const when = view.sort === "created" && view.group !== "date" ? item.createdAt : item.updatedAt;
    // The quiet row says when beside the name; the owner, when switched on, stays on the line under it.
    const { top, foot: meta } = rowMeta(when ? agoFromIso(when, now) : "", view.show.owner ? item.ownerName || null : null, quiet);
    return (
      <li key={key}>
        <button
          type="button"
          className={`web-list-item${selected ? " is-selected" : ""}${menuDocId === item.docId ? " is-menu" : ""}`}
          aria-current={selected ? "true" : undefined}
          onClick={() => {
            // The tap that ends a long press opened the menu; it does not also open the page.
            if (pressOpened.current) {
              pressOpened.current = false;
              return;
            }
            onOpen(item.docId);
          }}
          onContextMenu={
            onRowMenu
              ? (e) => {
                  e.preventDefault();
                  endPress();
                  // The menu key (and Shift+F10) sends no pointer position: open beside the row's name.
                  const r = e.currentTarget.getBoundingClientRect();
                  const byKey = e.clientX === 0 && e.clientY === 0;
                  onRowMenu(item, byKey ? { x: r.left + 40, y: r.top + 28 } : { x: e.clientX, y: e.clientY });
                }
              : undefined
          }
          onTouchStart={
            onRowMenu
              ? (e) => {
                  endPress();
                  pressOpened.current = false;
                  if (e.touches.length !== 1) return;
                  const t = e.touches[0];
                  const at = { x: t.clientX, y: t.clientY };
                  press.current = {
                    ...at,
                    timer: window.setTimeout(() => {
                      press.current = null;
                      pressOpened.current = true;
                      onRowMenu(item, at);
                    }, LONG_PRESS_MS),
                  };
                }
              : undefined
          }
          onTouchMove={(e) => {
            const p = press.current;
            const t = e.touches[0];
            if (p && t && Math.hypot(t.clientX - p.x, t.clientY - p.y) > LONG_PRESS_SLOP_PX) endPress();
          }}
          onTouchEnd={() => {
            endPress();
            // Some browsers send no click after a long touch: do not let the flag eat the next real one.
            if (pressOpened.current) window.setTimeout(() => (pressOpened.current = false), 400);
          }}
          onTouchCancel={endPress}
        >
          <span className="web-list-title">
            <RowIcon item={item} />
            <span className="web-list-name">{itemTitle(item.relPath)}</span>
            {item.approval === "approved" && (
              <span className="web-list-shield" aria-label="Approved">
                {SHIELD_FILLED}
              </span>
            )}
            {top && <span className="web-list-when is-top">{top}</span>}
          </span>
          {view.show.preview && item.excerpt && <span className="web-list-excerpt">{item.excerpt}</span>}
          {(pill || chips.shown.length > 0 || meta) && (
            <span className="web-list-foot">
              <span className="web-list-tags">
                {pill && <span className={`web-list-pill is-${pill.tone}`}>{pill.text}</span>}
                {chips.shown.map((c) =>
                  c.kind === "prop" ? (
                    <span key={`prop:${c.key}`} className="web-list-tag is-prop" title={`${c.key}: ${c.text}`}>
                      <span>
                        <span className="web-list-tag-key">{c.key}</span> {c.text}
                      </span>
                    </span>
                  ) : (
                    <span key={`${c.kind}:${c.text}`} className={`web-list-tag t${colorSlot(c.text)}${c.short ? " is-short" : ""}`}>
                      {c.kind === "team" ? <Users aria-hidden="true" /> : <Tag aria-hidden="true" />}
                      <span>{c.text}</span>
                    </span>
                  ),
                )}
                {chips.more > 0 && (
                  <span className="web-list-tag is-more" title={chips.rest}>
                    +{chips.more}
                    <span className="web-sr-only"> more: {chips.rest}</span>
                  </span>
                )}
              </span>
              {meta && <span className="web-list-when">{meta}</span>}
            </span>
          )}
        </button>
      </li>
    );
  };

  const body =
    state.status === "loading" ? (
      <p className="web-list-quiet">Loading…</p>
    ) : state.status === "error" ? (
      <p className="web-list-quiet">{state.message}</p>
    ) : items.length === 0 ? (
      <p className="web-list-quiet">{list.kind === "filter" ? "No pages match this filter." : "No pages here yet."}</p>
    ) : shown.length === 0 ? (
      state.nextCursor ? (
        <div className="web-list-quiet">
          <p>
            None of the {items.length} pages loaded so far match “{filter.trim()}”.
          </p>
          <button type="button" className="web-btn" disabled={state.more} onClick={loadMore}>
            {state.more ? "Loading…" : "Load more"}
          </button>
        </div>
      ) : (
        <p className="web-list-quiet">No page here matches “{filter.trim()}”.</p>
      )
    ) : (
      <ul className="web-list">
        {groups.map((g) => {
          if (g.label === null) return g.items.map((it) => row(it, it.docId));
          const closed = !!folded[g.key];
          return (
            <li key={`g:${g.key}`} className="web-list-group" data-group={g.key}>
              <button
                type="button"
                className="web-list-group-head"
                aria-expanded={!closed}
                onClick={() => setFolded((f) => ({ ...f, [g.key]: !closed }))}
              >
                <span className="web-list-group-name">
                  {g.hash ? "# " : ""}
                  {g.label}
                </span>
                <span className="web-list-group-count">{g.items.length}</span>
                <span className={`web-list-group-caret${closed ? " is-closed" : ""}`}>{ICON.caret}</span>
              </button>
              {!closed && <ul className="web-list-group-rows">{g.items.map((it) => row(it, `${g.key}:${it.docId}`))}</ul>}
            </li>
          );
        })}
        {state.nextCursor && (
          <li className="web-list-more">
            <button type="button" className="web-btn" disabled={state.more} onClick={loadMore}>
              {state.more ? "Loading…" : "Load more"}
            </button>
          </li>
        )}
      </ul>
    );

  const count = state.status === "ready" ? pagesLine(state.items.length, state.total) : "";

  return (
    <section className="web-list-col" aria-label={title} ref={colRef}>
      <header className={`web-list-head${longTitle(title, quiet) ? " is-long" : ""}`}>
        {onOpenSidebar && (
          <button type="button" className="web-icon-btn web-list-menu" aria-label="Open sidebar" onClick={onOpenSidebar}>
            {ICON.menu}
          </button>
        )}
        {scoped ? (
          <div className="web-list-heading">
            <h2>{title}</h2>
            <span className="web-list-count" title={count ? `${space!.name} · ${count}` : space!.name}>
              {space!.name}
              {count && ` · ${count}`}
            </span>
          </div>
        ) : (
          <>
            {/* A long name (a filter's can run to 60 characters) is cut in a narrow column: hover reads it whole. */}
            <h2 title={longTitle(title, quiet) ? title : undefined}>{title}</h2>
            {state.status === "ready" && (
              <span className="web-list-count" title={count}>
                <span className="web-list-count-long">{count}</span>
                {/* A narrow column shows the total alone, never half a line. */}
                <span className="web-list-count-short">{state.total.toLocaleString("en-US")}</span>
              </span>
            )}
          </>
        )}
        <span className="web-list-tools">
          <button
            ref={sortBtnRef}
            type="button"
            className="web-list-sortbtn"
            aria-label={`Sorted by ${SORT_OPTIONS.find((o) => o.value === view.sort)?.label ?? ""}. Change view`}
            title={`Arranged by ${arrangedBy(view)}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => toggleMenu(sortBtnRef.current)}
          >
            {SORT_ICON}
            <span>{arrangedBy(view)}</span>
          </button>
          <button
            type="button"
            className={`web-icon-btn${searching ? " is-on" : ""}`}
            aria-label="Search this list"
            aria-pressed={searching}
            onClick={() => {
              if (searching) setFilter("");
              setSearching(!searching);
            }}
          >
            {ICON.search}
          </button>
          <button
            ref={menuBtnRef}
            type="button"
            className={`web-icon-btn${menuOpen ? " is-on" : ""}`}
            aria-label="View"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => toggleMenu(menuBtnRef.current)}
          >
            {VIEW_ICON}
          </button>
          {onNewPage && canAddPage && (
            <button
              type="button"
              className="web-icon-btn"
              aria-label="New page"
              disabled={newPageBusy || !newPage}
              onClick={newPage ?? undefined}
            >
              {ICON.plus}
            </button>
          )}
          <button type="button" className="web-icon-btn" aria-label={`Close ${title}`} onClick={onClose}>
            {ICON.close}
          </button>
        </span>
      </header>
      {searching && (
        <div className="web-list-search">
          <span aria-hidden="true">{ICON.search}</span>
          <input
            type="search"
            autoFocus
            value={filter}
            placeholder={`Search ${title}…`}
            aria-label={`Search ${title}`}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              setFilter("");
              setSearching(false);
            }}
          />
        </div>
      )}
      {menuOpen && (
        <div ref={menuRef} className="web-list-viewmenu" role="menu" aria-label="View" onKeyDown={onMenuKey}>
          {savedFilter && (
            <div role="group" aria-label="Filter">
              <p className="web-list-viewmenu-h" aria-hidden="true">Filter</p>
              {savedFilter.rules.map((r, i) => {
                const line = ruleLine(r);
                return (
                  <p key={i} className="web-list-viewmenu-rule">
                    {line.lead} <strong>{line.value}</strong>
                  </p>
                );
              })}
              <button
                type="button"
                role="menuitem"
                className="web-list-viewmenu-row web-list-viewmenu-edit"
                onClick={() => {
                  setMenuOpen(false);
                  // The window hands focus back to where it was when it closes: the View button, not this row, which is gone by then.
                  (openerRef.current ?? menuBtnRef.current)?.focus();
                  savedFilter.onEdit();
                }}
              >
                <ListFilter aria-hidden="true" />
                Edit filter…
              </button>
            </div>
          )}
          {typeSetup && (
            <div role="group" aria-label="Type">
              <p className="web-list-viewmenu-h" aria-hidden="true">Type</p>
              {typeSetup.summary && (
                <p className="web-list-viewmenu-rule">
                  {typeSetup.summary.lead}
                  {typeSetup.summary.value && (
                    <>
                      {" "}
                      <strong>{typeSetup.summary.value}</strong>
                    </>
                  )}
                </p>
              )}
              {typeSetup.onEdit && (
                <button
                  type="button"
                  role="menuitem"
                  className="web-list-viewmenu-row web-list-viewmenu-edit"
                  onClick={() => {
                    setMenuOpen(false);
                    // As with Edit filter: focus goes back to the View button, since this row is gone by then.
                    (openerRef.current ?? menuBtnRef.current)?.focus();
                    typeSetup.onEdit?.();
                  }}
                >
                  <Shapes aria-hidden="true" />
                  Edit type…
                </button>
              )}
            </div>
          )}
          <div role="group" aria-label="Group by">
          <p className={`web-list-viewmenu-h${savedFilter || typeSetup ? " is-next" : ""}`} aria-hidden="true">Group by</p>
          {groupOptions(list.kind).map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={view.group === o.value}
              className={`web-list-viewmenu-row${view.group === o.value ? " is-on" : ""}`}
              onClick={() => {
                setFolded({});
                setView({ ...view, group: o.value });
              }}
            >
              <span>{o.label}</span>
              {view.group === o.value && <span className="web-list-viewmenu-check">{ICON.check}</span>}
            </button>
          ))}
          </div>
          <div role="group" aria-label="Sort by">
          <p className="web-list-viewmenu-h is-next" aria-hidden="true">Sort by</p>
          {SORT_OPTIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              role="menuitemradio"
              aria-checked={view.sort === o.value}
              className={`web-list-viewmenu-row${view.sort === o.value ? " is-on" : ""}`}
              onClick={() => setView({ ...view, sort: o.value })}
            >
              <span>{o.label}</span>
              {view.sort === o.value && o.hint && <span className="web-list-viewmenu-hint">{o.hint}</span>}
              {view.sort === o.value && !o.hint && <span className="web-list-viewmenu-check">{ICON.check}</span>}
            </button>
          ))}
          </div>
          <div role="group" aria-label="Show on each row">
          <p className="web-list-viewmenu-h is-next" aria-hidden="true">Show on each row</p>
          {ROW_FIELDS.map((f) => (
            <button
              key={f.value}
              type="button"
              role="menuitemcheckbox"
              aria-checked={view.show[f.value]}
              className="web-list-viewmenu-row"
              onClick={() => setView({ ...view, show: { ...view.show, [f.value]: !view.show[f.value] } })}
            >
              <span>{f.label}</span>
              <span className={`web-list-switch${view.show[f.value] ? " is-on" : ""}`} aria-hidden="true" />
            </button>
          ))}
          {propKeys.length > 0 && (
            <p className="web-list-viewmenu-sub" aria-hidden="true">
              Page properties
            </p>
          )}
          {propKeys.map((k) => {
            const on = view.props.includes(k);
            return (
              <button
                key={`prop:${k}`}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                aria-label={`Property ${k}`}
                className="web-list-viewmenu-row"
                onClick={() => setView({ ...view, props: toggleRowProp(view.props, k) })}
              >
                <span className="web-list-viewmenu-key">{k}</span>
                <span className={`web-list-switch${on ? " is-on" : ""}`} aria-hidden="true" />
              </button>
            );
          })}
          </div>
        </div>
      )}
      {body}
      {hide && <ListEdge side={hide.hidden ? "show" : "hide"} title={title} tip={hide.tip} tipHandlers={hide.tipHandlers} onClick={hide.onToggle} />}
    </section>
  );
}
