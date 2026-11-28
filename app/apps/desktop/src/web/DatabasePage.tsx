// A database page's own view, drawn under the page's text (picked option A:
// "Database is a page type, views as tabs", mockups and the parity list in
// docs/design/database/). Tabs List / Table / Board over the SAME rows: the
// pages of the type the page names, each a normal page a click opens.
//
// Every decision is in the pure `databaseModel.ts` (settings, columns, sort)
// and `viewsModel.ts` (lanes, moves); the table and the board are
// `ListViews.tsx`. The rows are `notes-list?type=&properties=1`; a board move
// is ONE `PUT /api/notes/:docId/property`, drawn at once and put back with the
// server's reason if it is refused.
//
// What a person clicks (a tab, the sort, the properties shown, the grouping)
// is theirs, kept on this device. The page's own look changes only when an
// editor presses "Save for everyone", which is one edit of the page's text.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Text } from "@codemirror/state";
import { planInlineTitleRename, TITLE_REFUSAL_MESSAGE } from "../lib/editor/titlePlan";
import { useDialog } from "./RowMenu";
import { ApiError, type ApiClient } from "../lib/api";
import type { CoverPlan } from "./coverModel";
import {
  DATABASE_VIEWS,
  databaseColumns,
  databaseTypeProblem,
  folderOf,
  lookChanges,
  lookPrefsJson,
  lookPrefsKey,
  mergeLook,
  offeredColumns,
  parseLookPrefs,
  planSetLook,
  planSetType,
  rowSeedKeys,
  sameColumn,
  sortChoices,
  sortLabel,
  typeLabel,
  type DatabaseConfig,
  type DatabaseLook,
  DATABASE_COLUMNS_MAX,
} from "./databaseModel";
import { shownIcon } from "./iconModel";
import { BoardView, ColumnsMenu, FilterBox, PropertyValue, TableView, VIEW_ICON, type TableColumn } from "./ListViews";
import { PageIcon } from "./PageIcon";
import { itemTitle } from "./sidebarModel";
import type { PageType } from "../lib/sidebarTypes";
import {
  chooseGroupKey,
  commonFolder,
  filterItems,
  groupKeys,
  keptLanes,
  keyLabel,
  lanesFor,
  moveErrorText,
  newPageProps,
  nextSort,
  planMove,
  sortItems,
  valuesOf,
  withKeptLane,
  withMoved,
  type KeptLanes,
  type ViewItem,
  type ViewMode,
} from "./viewsModel";
import { ICON, MenuButton, type MenuEntry } from "./WebChrome";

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

type RowsState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: ViewItem[]; nextCursor: string | null; more: boolean };

/** Rows read at once (the server's max page). */
const PAGE = 200;

const PHONE_QUERY = "(max-width: 700px)";
const VIEW_LABEL: Record<ViewMode, string> = { list: "List", table: "Table", board: "Board" };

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

function readMine(docId: string): Partial<DatabaseLook> {
  try {
    return parseLookPrefs(JSON.parse(localStorage.getItem(lookPrefsKey(docId)) ?? "null"));
  } catch {
    return {};
  }
}

export interface DatabaseControl {
  editable: boolean;
  write: (plan: (doc: Text) => CoverPlan) => string | null;
}

export function DatabaseView({
  api,
  vaultId,
  docId,
  docPath,
  config,
  control,
  typeDef,
  typeNames,
  refreshKey = "",
  onOpen,
  onNewRow,
  newBusy = false,
  onError,
}: {
  api: ApiClient;
  vaultId: string;
  /** The database page itself. */
  docId: string;
  docPath: string;
  /** Its settings, read off the page's live text. */
  config: DatabaseConfig;
  control: DatabaseControl;
  /** The set-up type its rows are, when the workspace set one up. */
  typeDef: PageType | null;
  /** The types a database with none yet can be pointed at. */
  typeNames: readonly string[];
  /** Changes when the workspace's pages do: the rows are read again. */
  refreshKey?: string;
  onOpen: (docId: string) => void;
  /** Make a row: a page in `folder` ("" = the root) starting with these properties. */
  onNewRow: (folder: string, props: Record<string, string>, emptyKeys: readonly string[]) => void;
  newBusy?: boolean;
  onError: (message: string) => void;
}) {
  const phone = usePhone();
  const [mine, setMineState] = useState<Partial<DatabaseLook>>(() => readMine(docId));
  const setMine = (next: Partial<DatabaseLook>) => {
    setMineState(next);
    try {
      const json = lookPrefsJson(next);
      if (json === "{}") localStorage.removeItem(lookPrefsKey(docId));
      else localStorage.setItem(lookPrefsKey(docId), json);
    } catch {
      /* private window: the choice lasts this visit */
    }
  };
  const look = mergeLook(config, mine);
  const changes = lookChanges(config, mine);
  const differs = Object.keys(changes).length > 0;

  const [state, setState] = useState<RowsState>({ status: "loading" });
  const [filter, setFilter] = useState("");
  // Empty lanes kept on the board this visit, per group-by key.
  const [extraLanes, setExtraLanes] = useState<KeptLanes>({});
  // Board moves the fetched rows don't show yet, drawn over whatever the list
  // holds; each card's writes go out one after another, in the order made.
  const [pending, setPending] = useState<Record<string, PendingMove>>({});
  const chains = useRef(new Map<string, Promise<unknown>>());
  const confirmed = useRef(new Map<string, { key: string; value: string | null }>());
  const moveSeq = useRef(0);
  const seq = useRef(0);
  const type = config.type;

  useEffect(() => {
    setFilter("");
    setExtraLanes({});
    setPending({});
    confirmed.current.clear();
  }, [type]);

  const lastType = useRef<string | null>(null);
  useEffect(() => {
    if (!type) return;
    const asked = ++seq.current;
    // Another type shows "Loading…"; the same rows re-read after an edit stay until the answer lands.
    if (lastType.current !== type) setState({ status: "loading" });
    lastType.current = type;
    api.listNotesPage(vaultId, { type, properties: 1, sort: "title", limit: PAGE }).then(
      (p) => asked === seq.current && setState({ status: "ready", items: p.items, nextCursor: p.nextCursor, more: false }),
      (e) =>
        asked === seq.current &&
        setState({ status: "error", message: e instanceof Error && e.message ? e.message : "Couldn't load these rows." }),
    );
  }, [api, vaultId, type, refreshKey]);

  const loadMore = useCallback(() => {
    if (!type || state.status !== "ready" || !state.nextCursor || state.more) return;
    const asked = seq.current;
    const cur = state;
    setState({ ...cur, more: true });
    api.listNotesPage(vaultId, { type, properties: 1, sort: "title", limit: PAGE, cursor: cur.nextCursor! }).then(
      (p) =>
        asked === seq.current &&
        setState({ status: "ready", items: [...cur.items, ...p.items], nextCursor: p.nextCursor, more: false }),
      () => asked === seq.current && setState({ ...cur, more: false }),
    );
  }, [api, vaultId, type, state]);

  // A pending move the server's rows now show is done.
  useEffect(() => {
    if (state.status !== "ready") return;
    setPending((all) => {
      let changed = false;
      const next = { ...all };
      for (const [id, p] of Object.entries(all)) {
        const row = state.items.find((it) => it.docId === id);
        if (!row?.properties || p.inFlight) continue;
        const now = valuesOf(row, p.key)?.[0] ?? null;
        const old = p.settledAt !== undefined && Date.now() - p.settledAt > PENDING_TRUST_MS;
        if (old || (now ?? "").toLowerCase() === (p.value ?? "").toLowerCase()) {
          delete next[id];
          confirmed.current.delete(id);
          changed = true;
        }
      }
      return changed ? next : all;
    });
  }, [state]);

  // A database is never one of its own rows.
  const fetched = state.status === "ready" ? state.items.filter((it) => it.docId !== docId) : [];
  const items = Object.entries(pending).reduce((rows, [id, p]) => withMoved(rows, id, p.key, p.value), fetched);
  const columns = databaseColumns(look.columns, typeDef, items);
  const offered = offeredColumns(columns, typeDef, items);
  const shown = sortItems(filterItems(items, filter), look.sort);
  // The key the board is on now sticks while cards move, even when nobody picked one.
  const activeGroup = useRef<string | null>(null);
  const groupKey = chooseGroupKey(items, look.group ?? activeGroup.current);
  activeGroup.current = groupKey;
  const lanes = groupKey ? lanesFor(shown, groupKey, keptLanes(extraLanes, groupKey)) : [];
  const keepLane = (key: string, value: string) => setExtraLanes((all) => withKeptLane(all, key, value));

  const move = (item: ViewItem, to: string | null) => {
    if (!groupKey) return;
    const plan = planMove(item, groupKey, to);
    if (!plan.ok) {
      if (plan.reason) onError(plan.reason);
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
        onError(moveErrorText(code));
      },
    );
  };

  if (!type) {
    return <TypeSetup names={typeNames} control={control} onError={onError} />;
  }

  const newRow = (lane: string | null = null) => {
    const props = newPageProps({ type, groupKey: look.view === "board" ? groupKey : null, lane });
    onNewRow(items.length > 0 ? commonFolder(items) : folderOf(docPath), props, rowSeedKeys(typeDef, columns, Object.keys(props)));
  };

  const saveForEveryone = () => {
    const refused = control.write((doc) => planSetLook(doc, changes));
    if (refused) onError(refused);
    else setMine({});
  };

  const now = Date.now();
  const sortItemsMenu: MenuEntry[] = [
    ...sortChoices(columns, look.sort).map((c) => ({
      key: c.column.kind === "property" ? `p:${c.column.key}` : c.column.kind,
      label: c.label,
      checked: sameColumn(look.sort.column, c.column),
      onSelect: () => setMine({ ...mine, sort: { column: c.column, dir: c.column.kind === "updated" ? "desc" : "asc" } }),
    })),
    "separator",
    {
      key: "asc",
      label: look.sort.column.kind === "updated" ? "Oldest first" : "A to Z, low to high",
      checked: look.sort.dir === "asc",
      onSelect: () => setMine({ ...mine, sort: { ...look.sort, dir: "asc" } }),
    },
    {
      key: "desc",
      label: look.sort.column.kind === "updated" ? "Newest first" : "Z to A, high to low",
      checked: look.sort.dir === "desc",
      onSelect: () => setMine({ ...mine, sort: { ...look.sort, dir: "desc" } }),
    },
  ];
  const groupChoices = groupKey ? [...new Set([groupKey, ...groupKeys(items)])] : groupKeys(items);
  const tableColumns: TableColumn[] = columns.map((key) => ({ kind: "property", key }));

  const status =
    state.status === "loading" ? (
      <p className="web-db-quiet">Loading…</p>
    ) : state.status === "error" ? (
      <p className="web-db-quiet">{state.message}</p>
    ) : null;
  const more = state.status === "ready" && state.nextCursor && (
    <div className="web-list-more">
      <button type="button" className="web-btn" disabled={state.more} onClick={loadMore}>
        {state.more ? "Loading…" : "Load more"}
      </button>
    </div>
  );
  const newButton = (
    <button type="button" className="web-btn primary-soft web-db-new" disabled={newBusy} onClick={() => newRow()}>
      {ICON.plus}
      {newBusy ? "Creating…" : "New"}
    </button>
  );
  const noneMatch = state.status === "ready" && items.length > 0 && shown.length === 0;

  return (
    <section className={`web-db-view is-${look.view}`} aria-label="Database">
      <div className="web-db-tabs">
        <div
          className="web-db-tablist"
          role="tablist"
          aria-label="View"
          onKeyDown={(e) => {
            // Left and Right walk the tabs, Home and End jump to the ends; the tab walked to opens.
            // With a modifier the key is the browser's (Alt+Left is Back), never the tabs'.
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            const n = DATABASE_VIEWS.length;
            const at = DATABASE_VIEWS.indexOf(look.view);
            const moves: Record<string, number> = { ArrowRight: (at + 1) % n, ArrowLeft: (at + n - 1) % n, Home: 0, End: n - 1 };
            const to = moves[e.key];
            if (to === undefined || to === at) return;
            e.preventDefault();
            setMine({ ...mine, view: DATABASE_VIEWS[to] });
            const tabs = e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]');
            tabs[to]?.focus();
          }}
        >
          {DATABASE_VIEWS.map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={look.view === m}
              tabIndex={look.view === m ? 0 : -1}
              className={`web-db-tab${look.view === m ? " is-on" : ""}`}
              onClick={() => setMine({ ...mine, view: m })}
            >
              {VIEW_ICON[m]}
              <span>{VIEW_LABEL[m]}</span>
            </button>
          ))}
        </div>
        {/* At phone width the tools fill their row, so "New" sits at the end of the tabs. */}
        {phone && <span className="web-db-gap" />}
        {phone && newButton}
      </div>
      <div className="web-db-tools">
        <FilterBox value={filter} onChange={setFilter} />
        <MenuButton
          label={`Sort: ${sortLabel(look.sort)}`}
          className="web-btn web-db-pick"
          align="start"
          content={
            <>
              <span>Sort: {sortLabel(look.sort)}</span>
              {ICON.caret}
            </>
          }
          items={sortItemsMenu}
        />
        {look.view === "board" ? (
          groupKey && (
            <MenuButton
              label={`Group by: ${keyLabel(groupKey)}`}
              className="web-btn web-db-pick"
              align="start"
              content={
                <>
                  <span>Group by: {keyLabel(groupKey)}</span>
                  {ICON.caret}
                </>
              }
              items={groupChoices.map((k) => ({
                key: k,
                label: keyLabel(k),
                checked: k === groupKey,
                onSelect: () => setMine({ ...mine, group: k }),
              }))}
            />
          )
        ) : (
          <ColumnsMenu
            label="Properties"
            items={items}
            offered={offered}
            shown={columns}
            max={DATABASE_COLUMNS_MAX}
            onChange={(next) => setMine({ ...mine, columns: next.slice(0, DATABASE_COLUMNS_MAX) })}
          />
        )}
        <span className="web-db-gap" />
        {differs && (
          <span className="web-db-mine">
            <button type="button" className="web-db-link" title="Back to how this database opens for everyone" onClick={() => setMine({})}>
              Reset
            </button>
            {control.editable && (
              <button
                type="button"
                className="web-db-link is-strong"
                title="Make this how the database opens for everyone"
                onClick={saveForEveryone}
              >
                Save for everyone
              </button>
            )}
          </span>
        )}
        {!phone && newButton}
      </div>
      <div className="web-db-body">
        {status ??
          (look.view === "table" ? (
            <TableView
              items={shown}
              columns={tableColumns}
              sort={look.sort}
              onSort={(c) => setMine({ ...mine, sort: nextSort(look.sort, c) })}
              selectedDocId={null}
              onOpen={onOpen}
              onNew={() => newRow()}
              newBusy={newBusy}
              newLabel="+ New row (a new page)"
              now={now}
            />
          ) : look.view === "board" ? (
            groupKey ? (
              <BoardView
                lanes={lanes}
                groupKey={groupKey}
                phone={phone}
                onMove={move}
                onOpen={onOpen}
                onNew={newRow}
                newBusy={newBusy}
                onAddLane={(name) => keepLane(groupKey, name)}
                now={now}
              />
            ) : (
              <p className="web-db-quiet">
                A board groups rows by a property with a few values, like <code>status</code>. None of these pages has one
                yet.
              </p>
            )
          ) : (
            <ul className="web-db-list">
              {shown.map((it) => (
                <li key={it.docId}>
                  <button type="button" className="web-db-row" onClick={() => onOpen(it.docId)}>
                    <PageIcon icon={shownIcon(it.icon, it.type)} />
                    <span className="web-db-row-name">{itemTitle(it.relPath)}</span>
                    <span className="web-db-row-values">
                      {columns.slice(0, phone ? 1 : 3).map((key) => (
                        <PropertyValue key={key} item={it} propKey={key} now={now} blank={false} />
                      ))}
                    </span>
                  </button>
                </li>
              ))}
              <li>
                <button type="button" className="web-view-add" disabled={newBusy} onClick={() => newRow()}>
                  {newBusy ? "Creating…" : "+ New row (a new page)"}
                </button>
              </li>
            </ul>
          ))}
        {noneMatch && <p className="web-db-quiet">No row matches “{filter.trim()}”.</p>}
        {more}
      </div>
    </section>
  );
}

/** A database nobody has pointed at a type yet: pick one (editors), or a plain line. */
function TypeSetup({ names, control, onError }: { names: readonly string[]; control: DatabaseControl; onError: (m: string) => void }) {
  const [picked, setPicked] = useState(names[0] ?? "");
  const [fresh, setFresh] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const making = picked === "" || names.length === 0;
  useEffect(() => {
    if (picked === "" && names.length > 0 && fresh === "") setPicked(names[0]!);
    // Only when the list of types arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [names.length]);
  if (!control.editable) {
    return <p className="web-db-quiet">This database isn't set up yet. Someone who can edit this page picks which pages are its rows.</p>;
  }
  const save = () => {
    const type = making ? fresh : picked;
    const why = databaseTypeProblem(type);
    if (why) {
      setProblem(why);
      return;
    }
    const refused = control.write((doc) => planSetType(doc, type));
    if (refused) onError(refused);
  };
  return (
    <form
      className="web-db-setup"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <p className="web-db-setup-lead">Which pages are this database's rows?</p>
      <p className="web-db-setup-sub">Each row is a normal page of one type. Pick a type, or name a new one.</p>
      <div className="web-db-setup-fields">
        {names.length > 0 && (
          <select
            aria-label="Type of page"
            value={making ? "" : picked}
            onChange={(e) => {
              setPicked(e.target.value);
              setProblem(null);
            }}
          >
            {names.map((n) => (
              <option key={n} value={n}>
                {typeLabel(n)}
              </option>
            ))}
            <option value="">A new type…</option>
          </select>
        )}
        {making && (
          <input
            type="text"
            value={fresh}
            maxLength={40}
            placeholder="Type name, like Project"
            aria-label="New type name"
            aria-invalid={problem ? true : undefined}
            onChange={(e) => {
              setFresh(e.target.value);
              setProblem(null);
            }}
          />
        )}
        <button type="submit" className="web-btn primary-soft">
          Use this type
        </button>
      </div>
      {problem && (
        <p className="web-me-status is-error" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}

/**
 * "New database": its name and which pages are its rows, in one small window
 * (the row menu's frame). The page it makes is an ordinary page that says it
 * is a database.
 */
export function NewDatabaseDialog({
  typeNames,
  where,
  onCreate,
  onClose,
}: {
  typeNames: readonly string[];
  /** Where it will be made, in plain words ("in HR", "in My notes"); empty = nothing to say. */
  where: string;
  /** Make it and open it. Resolves to why it couldn't, or null. */
  onCreate: (name: string, type: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [picked, setPicked] = useState(typeNames[0] ?? "");
  const [fresh, setFresh] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  useDialog(onClose, nameRef);
  const making = picked === "" || typeNames.length === 0;

  const save = async () => {
    if (busy) return;
    // Only the NAME is checked here (the same rules a page's title follows). There is no page to
    // rename yet, so the path is one no real file can have, and no name is ever "unchanged".
    const plan = planInlineTitleRename("\u0000.md", name);
    if (!plan.ok) {
      setError(TITLE_REFUSAL_MESSAGE[plan.reason].replace("A note needs", "A database needs") || "Give the database a name.");
      return;
    }
    const type = (making ? fresh : picked).trim();
    const why = databaseTypeProblem(type);
    if (why) {
      setError(why);
      return;
    }
    setBusy(true);
    setError(null);
    const refused = await onCreate(plan.stem, type);
    if (refused) {
      setError(refused);
      setBusy(false);
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="web-move web-db-new-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-db-new-title"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="web-db-new-title">New database</h2>
        <p className="web-db-new-sub">
          A page that shows other pages as a list, a table or a board. Each row is a normal page you can open
          {where ? `. It will be made ${where}.` : "."}
        </p>
        <label className="web-db-new-field">
          <span>Name</span>
          <input
            ref={nameRef}
            className="web-rowmenu-input"
            type="text"
            value={name}
            placeholder="Projects tracker"
            aria-invalid={error ? true : undefined}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
        </label>
        <label className="web-db-new-field">
          <span>Rows are pages of type</span>
          {typeNames.length > 0 && (
            <select
              className="web-rowmenu-input"
              value={making ? "" : picked}
              onChange={(e) => {
                setPicked(e.target.value);
                setError(null);
              }}
            >
              {typeNames.map((n) => (
                <option key={n} value={n}>
                  {typeLabel(n)}
                </option>
              ))}
              <option value="">A new type…</option>
            </select>
          )}
        </label>
        {making && (
          <input
            className="web-rowmenu-input"
            type="text"
            value={fresh}
            maxLength={40}
            placeholder="Type name, like Project"
            aria-label="New type name"
            onChange={(e) => {
              setFresh(e.target.value);
              setError(null);
            }}
          />
        )}
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button type="button" className="web-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="web-btn primary-soft" disabled={busy}>
            {busy ? "Creating…" : "Create database"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
