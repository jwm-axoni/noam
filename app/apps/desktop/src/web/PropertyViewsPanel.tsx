import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { agoFromIso } from "../components/versionFormat";
import { ICON } from "./WebChrome";
import { scopedListQuery, type Space } from "./spacesModel";
import { countLine, itemPill, itemTitle, listKey, listQuery, listTitle, type ListSelection } from "./sidebarModel";
import { BoardView, ColumnsMenu, FilterBox, TableView, ViewSwitch, type TableColumn } from "./ListViews";
import {
  chooseGroupKey,
  commonFolder,
  DEFAULT_PREFS,
  DEFAULT_SORT,
  filterItems,
  groupKeys,
  keyLabel,
  lanesFor,
  moveErrorText,
  newPageProps,
  nextSort,
  parseViewPrefs,
  planMove,
  shownColumns,
  sortItems,
  subtitle,
  keptLanes,
  valuesOf,
  viewPrefsKey,
  withKeptLane,
  withMoved,
  type KeptLanes,
  type SortState,
  type ViewItem,
  type ViewMode,
  type ViewPrefs,
} from "./viewsModel";

// PARKED for the database page (John picked "A: Database page type", 2026-11-27).
// This is the table/board view that used to sit atop the notes-list column
// (#119/#123). The list column no longer offers it (the picked header is one
// View menu: group, sort, show). The database page reuses it from here.
/** The last open signal this panel saw, across remounts (one per tab). */
let seenOpenSignal = 0;

interface PendingMove {
  key: string;
  value: string | null;
  /** Which move this is; a reply only touches the entry its own move made. */
  token: number;
  /** Not yet answered: a fetched row can't settle it. */
  inFlight: boolean;
  /** When the server answered; past {@link PENDING_TRUST_MS} the fetched rows win either way. */
  settledAt?: number;
}

/** Longer than the server index's debounce: a row fetched this long after a write shows it, or someone changed it since. */
const PENDING_TRUST_MS = 10_000;

type ListState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: ViewItem[]; total: number; nextCursor: string | null; more: boolean };

/** Pages a table or board loads at once (the server's max page). */
const WIDE_PAGE = 200;

const PHONE_QUERY = "(max-width: 700px)";

function readPrefs(key: string): ViewPrefs {
  try {
    return parseViewPrefs(JSON.parse(localStorage.getItem(key) ?? "null"));
  } catch {
    return DEFAULT_PREFS;
  }
}

function usePhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY);
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

export function PropertyViewsPanel({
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
  collapseSignal = 0,
  onWideChange,
  onNewPage,
  newPageBusy = false,
  onError,
}: {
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
  /** Bumped each time the person picks this list in the sidebar: a table/board opens wide again. */
  openSignal?: number;
  /** Bumped when the person asks for the page under the list (Home): fold the wide view back. */
  collapseSignal?: number;
  /** Table or Board is filling the screen (the page column steps aside), or not. */
  onWideChange?: (wide: boolean) => void;
  /** Make a page in `folder` ("" = root) starting with these properties; absent = no "+ New page". */
  onNewPage?: (folder: string, props: Record<string, string>) => void;
  newPageBusy?: boolean;
  onError?: (message: string) => void;
}) {
  const [state, setState] = useState<ListState>({ status: "loading" });
  const seq = useRef(0);
  const lk = listKey(list);
  const prefsKey = viewPrefsKey(vaultId, lk);
  const [prefs, setPrefsState] = useState<ViewPrefs>(() => readPrefs(prefsKey));
  const [prefsFor, setPrefsFor] = useState(prefsKey);
  if (prefsFor !== prefsKey) {
    setPrefsFor(prefsKey);
    setPrefsState(readPrefs(prefsKey));
  }
  const setPrefs = (next: ViewPrefs) => {
    setPrefsState(next);
    try {
      localStorage.setItem(prefsKey, JSON.stringify(next));
    } catch {
      /* private window: the choice lasts this visit */
    }
  };
  const mode = prefs.mode;
  const phone = usePhone();
  // Wide = Table/Board filling the screen. It opens when the person picks the
  // list or the mode, and folds back to the narrow list once a page opens.
  // A list the person just chose opens wide even beside an open note (it may be
  // remounting after its ×); one restored on load beside a note stays narrow.
  const [wideOpen, setWideOpen] = useState(
    () => mode !== "list" && (selectedDocId === null || openSignal !== seenOpenSignal),
  );
  const lastSignal = useRef(openSignal);
  useEffect(() => {
    seenOpenSignal = openSignal;
  }, [openSignal]);
  useEffect(() => {
    if (lastSignal.current === openSignal) return;
    lastSignal.current = openSignal;
    setWideOpen(readPrefs(prefsKey).mode !== "list");
  }, [openSignal, prefsKey]);
  const lastCollapse = useRef(collapseSignal);
  useEffect(() => {
    if (lastCollapse.current === collapseSignal) return;
    lastCollapse.current = collapseSignal;
    setWideOpen(false);
  }, [collapseSignal]);
  const lastSelected = useRef(selectedDocId);
  useEffect(() => {
    if (lastSelected.current === selectedDocId) return;
    lastSelected.current = selectedDocId;
    if (selectedDocId !== null) setWideOpen(false);
  }, [selectedDocId]);
  const wide = mode !== "list" && wideOpen;
  useEffect(() => {
    onWideChange?.(wide);
  }, [wide, onWideChange]);
  useEffect(() => () => onWideChange?.(false), [onWideChange]);

  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);
  const [filter, setFilter] = useState("");
  // Empty lanes kept on the board this visit, per group-by key.
  const [extraLanes, setExtraLanes] = useState<KeptLanes>({});
  // Board moves the fetched rows don't show yet (sent, or written while the
  // server's index catches up), drawn over whatever the list holds; each card's
  // writes go out one after another, in the order they were made.
  const [pending, setPending] = useState<Record<string, PendingMove>>({});
  const chains = useRef(new Map<string, Promise<unknown>>());
  const confirmed = useRef(new Map<string, { key: string; value: string | null }>());
  const moveSeq = useRef(0);
  useEffect(() => {
    setFilter("");
    setExtraLanes({});
    setSort(DEFAULT_SORT);
    setPending({});
    confirmed.current.clear();
  }, [lk]);
  // A pending move the server's rows now show is done.
  useEffect(() => {
    if (state.status !== "ready") return;
    setPending((all) => {
      let changed = false;
      const next = { ...all };
      for (const [docId, p] of Object.entries(all)) {
        const row = state.items.find((it) => it.docId === docId);
        if (!row?.properties || p.inFlight) continue;
        const now = valuesOf(row, p.key)?.[0] ?? null;
        const old = p.settledAt !== undefined && Date.now() - p.settledAt > PENDING_TRUST_MS;
        if (old || (now ?? "").toLowerCase() === (p.value ?? "").toLowerCase()) {
          delete next[docId];
          confirmed.current.delete(docId);
          changed = true;
        }
      }
      return changed ? next : all;
    });
  }, [state]);

  const withProps = mode !== "list";
  // Inside a team or My notes the list is narrowed to that space.
  const scoped = !!space && space.kind !== "company";
  const query = JSON.stringify({
    ...(space ? scopedListQuery(space, list) : listQuery(list)),
    ...(withProps ? { properties: 1, sort: "title" } : {}),
  });
  const pageSize = withProps ? WIDE_PAGE : 50;

  const lastQuery = useRef<string | null>(null);
  useEffect(() => {
    const mine = ++seq.current;
    // A new list shows "Loading…"; the same list re-read after an edit keeps its rows until the answer lands.
    if (lastQuery.current !== query) setState({ status: "loading" });
    lastQuery.current = query;
    api.listNotesPage(vaultId, { ...JSON.parse(query), limit: pageSize }).then(
      (p) => mine === seq.current && setState({ status: "ready", items: p.items, total: p.total, nextCursor: p.nextCursor, more: false }),
      (e) =>
        mine === seq.current &&
        setState({ status: "error", message: e instanceof Error && e.message ? e.message : "Couldn't load these notes." }),
    );
    // Re-read each time the table or board opens: a page made from it (whose
    // properties are typed in after it is created) or edited meanwhile shows.
  }, [api, vaultId, query, refreshKey, pageSize, wide]);

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || !state.nextCursor || state.more) return;
    const mine = seq.current;
    const cur = state;
    setState({ ...cur, more: true });
    api.listNotesPage(vaultId, { ...JSON.parse(query), limit: pageSize, cursor: cur.nextCursor! }).then(
      (p) =>
        mine === seq.current &&
        setState({ status: "ready", items: [...cur.items, ...p.items], total: p.total, nextCursor: p.nextCursor, more: false }),
      () => mine === seq.current && setState({ ...cur, more: false }),
    );
  }, [api, vaultId, query, state, pageSize]);

  const items = Object.entries(pending).reduce(
    (rows, [docId, p]) => withMoved(rows, docId, p.key, p.value),
    state.status === "ready" ? state.items : [],
  );
  // The key the board is on now sticks while the person moves cards, even when
  // they never picked one (so emptying a lane can't swap the board).
  const activeGroup = useRef<string | null>(null);
  const groupKey = chooseGroupKey(items, prefs.groupKey ?? activeGroup.current);
  activeGroup.current = groupKey;
  const columns = shownColumns(items, prefs.columns);
  const shown = sortItems(filterItems(items, filter), sort);
  const tableColumns: TableColumn[] = [];
  for (const key of columns) {
    tableColumns.push({ kind: "property", key });
    if (key.toLowerCase() === "owner" && !columns.some((k) => k.toLowerCase() === "team")) tableColumns.push({ kind: "team" });
  }
  if (!tableColumns.some((c) => c.kind === "team") && !columns.some((k) => k.toLowerCase() === "team")) tableColumns.push({ kind: "team" });
  tableColumns.push({ kind: "verified" }, { kind: "updated" });

  const lanes = groupKey ? lanesFor(shown, groupKey, keptLanes(extraLanes, groupKey)) : [];

  const keepLane = (key: string, value: string) =>
    setExtraLanes((all) => withKeptLane(all, key, value));

  const move = (item: ViewItem, to: string | null) => {
    if (!groupKey) return;
    const plan = planMove(item, groupKey, to);
    if (!plan.ok) {
      if (plan.reason) onError?.(plan.reason);
      return;
    }
    if (state.status !== "ready") return;
    // The lane it leaves stays, even if this was its last card.
    const from = valuesOf(item, groupKey)?.[0];
    if (from) keepLane(groupKey, from);
    const token = ++moveSeq.current;
    setPending((all) => ({ ...all, [plan.docId]: { key: plan.key, value: plan.value, token, inFlight: true } }));
    const run = (chains.current.get(plan.docId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => api.setNoteProperty(plan.docId, plan.key, plan.value));
    chains.current.set(plan.docId, run);
    run.then(
      () => {
        confirmed.current.set(plan.docId, { key: plan.key, value: plan.value });
        setPending((all) =>
          all[plan.docId]?.token === token ? { ...all, [plan.docId]: { ...all[plan.docId]!, inFlight: false, settledAt: Date.now() } } : all,
        );
      },
      (e: unknown) => {
        // Back to the last value the server took, unless a later move is already on its way.
        setPending((all) => {
          if (all[plan.docId]?.token !== token) return all;
          const next = { ...all };
          const ok = confirmed.current.get(plan.docId);
          if (ok && ok.key === plan.key) next[plan.docId] = { ...ok, token, inFlight: false, settledAt: Date.now() };
          else delete next[plan.docId];
          return next;
        });
        const code = e instanceof ApiError ? (e.body as { code?: string } | undefined)?.code : undefined;
        onError?.(moveErrorText(code));
      },
    );
  };

  const typeValue = list.kind === "type" ? list.value : null;
  const newPage = onNewPage
    ? (lane: string | null = null) =>
        onNewPage(commonFolder(items), newPageProps({ type: typeValue, groupKey: mode === "board" ? groupKey : null, lane }))
    : null;

  // Opening a page from the table or board shows it, even the one already selected.
  const openFromView = (docId: string) => {
    setWideOpen(false);
    onOpen(docId);
  };

  const now = Date.now();
  const title = listTitle(list);
  const switchTo = (m: ViewMode) => {
    setPrefs({ ...prefs, mode: m });
    setWideOpen(m !== "list");
  };
  const status = state.status === "loading" ? (
    <p className="web-list-quiet">Loading…</p>
  ) : state.status === "error" ? (
    <p className="web-list-quiet">{state.message}</p>
  ) : state.items.length === 0 ? (
    <p className="web-list-quiet">No notes here yet.</p>
  ) : null;
  const more = state.status === "ready" && state.nextCursor && (
    <div className="web-list-more">
      <button type="button" className="web-btn" disabled={state.more} onClick={loadMore}>
        {state.more ? "Loading…" : "Load more"}
      </button>
    </div>
  );

  if (wide) {
    return (
      <section className={`web-list-col is-wide is-${mode}`} aria-label={title}>
        <header className="web-list-head web-view-head">
          {onOpenSidebar && (
            <button type="button" className="web-icon-btn web-list-menu" aria-label="Open sidebar" onClick={onOpenSidebar}>
              {ICON.menu}
            </button>
          )}
          <h2>{title}</h2>
          {state.status === "ready" && (
            <span className="web-list-count web-view-sub">
              {scoped ? `${space!.name} · ` : ""}
              {subtitle(state.total, mode, { type: typeValue ?? undefined, groupKey })}
            </span>
          )}
          <span className="web-view-tools">
            <ViewSwitch mode={mode} onChange={switchTo} iconsOnly={phone} />
            {!phone && mode === "board" && groupKey && (
              <label className="web-view-group">
                <span>Group by</span>
                <select value={groupKey} onChange={(e) => setPrefs({ ...prefs, groupKey: e.target.value })}>
                  {groupKeys(items).map((k) => (
                    <option key={k} value={k}>
                      {keyLabel(k)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!phone && <FilterBox value={filter} onChange={setFilter} />}
            {!phone && mode === "table" && (
              <ColumnsMenu items={items} shown={columns} onChange={(next) => setPrefs({ ...prefs, columns: next })} />
            )}
            {!phone && newPage && (
              <button type="button" className="web-btn primary-dark" disabled={newPageBusy} onClick={() => newPage()}>
                {ICON.plus}
                {newPageBusy ? "Creating…" : "New page"}
              </button>
            )}
            <button type="button" className="web-icon-btn" aria-label={`Close ${title}`} onClick={onClose}>
              {ICON.close}
            </button>
          </span>
        </header>
        <div className="web-view-body">
          {status ??
            (mode === "table" ? (
              <TableView
                items={shown}
                columns={tableColumns}
                sort={sort}
                onSort={(c) => setSort(nextSort(sort, c))}
                selectedDocId={selectedDocId}
                onOpen={openFromView}
                onNew={newPage ? () => newPage() : null}
                newBusy={newPageBusy}
                now={now}
              />
            ) : groupKey ? (
              <BoardView
                lanes={lanes}
                groupKey={groupKey}
                phone={phone}
                onMove={move}
                onOpen={openFromView}
                onNew={newPage}
                newBusy={newPageBusy}
                onAddLane={(name) => keepLane(groupKey, name)}
                now={now}
              />
            ) : (
              <p className="web-list-quiet">
                A board groups pages by a property with a few values, like <code>status</code>. None of these pages has
                one yet.
              </p>
            ))}
          {more}
        </div>
      </section>
    );
  }

  return (
    <section className="web-list-col" aria-label={title}>
      <header className="web-list-head">
        {onOpenSidebar && (
          <button type="button" className="web-icon-btn web-list-menu" aria-label="Open sidebar" onClick={onOpenSidebar}>
            {ICON.menu}
          </button>
        )}
        {scoped ? (
          <div className="web-list-heading">
            <h2>{title}</h2>
            <span className="web-list-count">
              {space!.name}
              {state.status === "ready" &&
                ` · ${countLine(state.items.length, state.total)} ${state.total === 1 ? "page" : "pages"}`}
            </span>
          </div>
        ) : (
          <h2>{title}</h2>
        )}
        {!scoped && state.status === "ready" && <span className="web-list-count">{countLine(state.items.length, state.total)}</span>}
        <span className="web-list-sort">
          <ViewSwitch mode={mode} onChange={switchTo} iconsOnly />
        </span>
        <button type="button" className="web-icon-btn" aria-label={`Close ${title}`} onClick={onClose}>
          {ICON.close}
        </button>
      </header>
      {status ?? (
        <ul className="web-list">
          {(mode === "list" ? state.status === "ready" ? state.items : [] : shown).map((item) => {
            const pill = itemPill(item);
            const selected = item.docId === selectedDocId;
            return (
              <li key={item.docId}>
                <button
                  type="button"
                  className={`web-list-item${selected ? " is-selected" : ""}`}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => onOpen(item.docId)}
                >
                  <span className="web-list-title">
                    {itemTitle(item.relPath)}
                    {item.approval === "approved" && <span className="web-list-shield" aria-label="Approved">{ICON.shield}</span>}
                  </span>
                  {item.excerpt && <span className="web-list-excerpt">{item.excerpt}</span>}
                  {(pill || item.team) && (
                    <span className="web-list-tags">
                      {pill && <span className={`web-list-pill is-${pill.tone}`}>{pill.text}</span>}
                      {item.team && <span className="web-list-tag">{item.team}</span>}
                    </span>
                  )}
                  <span className="web-list-meta">
                    <span>{item.updatedAt ? `Updated ${agoFromIso(item.updatedAt, now)}` : ""}</span>
                    {item.ownerName && <span>Owner {item.ownerName}</span>}
                  </span>
                </button>
              </li>
            );
          })}
          {state.status === "ready" && state.nextCursor && (
            <li className="web-list-more">
              <button type="button" className="web-btn" disabled={state.more} onClick={loadMore}>
                {state.more ? "Loading…" : "Load more"}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
