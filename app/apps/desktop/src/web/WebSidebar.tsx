import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { FactorySummary, NoteListItem, SidebarPrefs, SourceSummary, TeamRow, TypeCount } from "../lib/sidebarTypes";
import type { Participant } from "../lib/presence/participants";
import { agoFromIso } from "../components/versionFormat";
import { ICON } from "./WebChrome";
import { INBOX_ICON } from "./ReviewPage";
import { scopedListQuery, sectionsFor, type Space } from "./spacesModel";
import {
  agentRows,
  COLLAPSIBLE,
  countLabel,
  countLine,
  factoryRows,
  isCollapsed,
  itemPill,
  itemTitle,
  listQuery,
  listTitle,
  sameList,
  sourceRows,
  syncedTitle,
  teamRows,
  toggleCollapsed,
  typeRows,
  visibleSections,
  type DrawnSection,
  type ListSelection,
  type TypeIcon,
} from "./sidebarModel";

// The sectioned sidebar (picked option A, three columns) and the note list
// column beside it. Each section reads its own server list; a list that
// fails or that this server does not offer yet simply leaves its section out.

type Maybe<T> = T | null; // null: not loaded, or not offered by this server

export interface SidebarData {
  types: Maybe<TypeCount[]>;
  teams: Maybe<TeamRow[]>;
  factories: Maybe<FactorySummary[]>;
  /** The org's participant registry (only its agents are drawn). */
  participants: Maybe<Participant[]>;
  /** Owners/admins only: anyone else gets 403 and the section is left out. */
  sources: Maybe<SourceSummary[]>;
  prefs: Maybe<SidebarPrefs>;
}

/**
 * `canListSources`: only owners/admins may list sources (the server answers
 * anyone else 403), so the call is skipped for them instead of failing.
 */
export function useSidebarData(
  api: ApiClient,
  orgId: string | null,
  vaultId: string | null,
  canListSources = false,
): SidebarData {
  const [data, setData] = useState<SidebarData & { key: string }>({ key: "", types: null, teams: null, factories: null, participants: null, sources: null, prefs: null });
  useEffect(() => {
    if (!orgId || !vaultId) return;
    let cancelled = false;
    const key = `${orgId}/${vaultId}`;
    setData({ key, types: null, teams: null, factories: null, participants: null, sources: null, prefs: null });
    const set = <K extends keyof SidebarData>(k: K, v: SidebarData[K]) =>
      !cancelled && setData((d) => (d.key === key ? { ...d, [k]: v } : d));
    api.listTeams(orgId).then((v) => set("teams", v), () => set("teams", null));
    api.listFactories(vaultId).then((v) => set("factories", v), () => set("factories", null));
    api.listParticipants(orgId).then((v) => set("participants", v.participants), () => set("participants", null));
    api.getSidebarPrefs(orgId).then((v) => set("prefs", v), () => set("prefs", null));
    return () => {
      cancelled = true;
    };
  }, [api, orgId, vaultId]);
  // Its own effect: the role arrives after first paint, and flipping it must
  // not clear and refetch every other list.
  useEffect(() => {
    if (!orgId || !vaultId || !canListSources) return;
    let cancelled = false;
    const key = `${orgId}/${vaultId}`;
    const set = (v: SourceSummary[] | null) =>
      !cancelled && setData((d) => (d.key === key ? { ...d, sources: v } : d));
    api.listSources(orgId).then(set, () => set(null));
    return () => {
      cancelled = true;
    };
  }, [api, orgId, vaultId, canListSources]);
  return data;
}

/**
 * The Types section's counts, narrowed to the picked space (all of the
 * vault for the company). Its own hook, because the space is only known
 * once the teams have loaded. Undefined while loading, null when the server
 * does not offer the list.
 */
export function useScopedTypes(
  api: ApiClient,
  vaultId: string | null,
  scope: { teamGroupId?: string; folderId?: string } | null,
): TypeCount[] | null {
  const scopeKey = scope ? JSON.stringify(scope) : null;
  const [state, setState] = useState<{ key: string; types: TypeCount[] | null } | null>(null);
  useEffect(() => {
    if (!vaultId || scopeKey === null) return;
    let cancelled = false;
    const key = `${vaultId}|${scopeKey}`;
    api.listTypes(vaultId, JSON.parse(scopeKey)).then(
      (v) => !cancelled && setState({ key, types: v }),
      () => !cancelled && setState({ key, types: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, scopeKey]);
  return state && state.key === `${vaultId}|${scopeKey}` ? state.types : null;
}

const COLLAPSED_KEY = "noam.web.sidebar.collapsed";
function readCollapsed(): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

const TYPE_ICON: Record<TypeIcon, ReactNode> = {
  project: ICON.project,
  decision: ICON.decision,
  policy: ICON.shield,
  meeting: ICON.calendar,
  person: ICON.person,
  doc: ICON.file,
};

const SECTION_LABEL: Record<DrawnSection, string> = {
  inbox: "Inbox",
  all_notes: "All notes",
  teams: "Teams",
  factories: "Factories",
  agents: "Agents",
  sources: "Sources",
  types: "Types",
  folders: "Folders",
};

function Row({
  icon,
  label,
  count,
  active,
  onClick,
  href,
  trailing,
  srCount,
}: {
  icon: ReactNode;
  label: string;
  count?: string | null;
  /** Read after the count by a screen reader, e.g. " to review". */
  srCount?: string;
  active?: boolean;
  onClick: () => void;
  href?: string;
  trailing?: ReactNode;
}) {
  const body = (
    <>
      {icon}
      <span className="web-sec-label">{label}</span>
      {trailing}
      {count != null && (
        <span className={`web-sec-count${active ? " is-active" : ""}`}>
          {count}
          {srCount && <span className="web-sr-only">{srCount}</span>}
        </span>
      )}
    </>
  );
  if (href) {
    return (
      <a
        href={href}
        className={`web-side-nav-row${active ? " is-active" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          onClick();
        }}
      >
        {body}
      </a>
    );
  }
  return (
    <button type="button" className={`web-side-nav-row${active ? " is-active" : ""}`} aria-pressed={active} onClick={onClick}>
      {body}
    </button>
  );
}

export function SidebarSections({
  data,
  enabledFeatures,
  noteCount,
  reviewCount,
  inboxHref,
  inboxActive,
  onInbox,
  list,
  onList,
  folders,
  myNotes = null,
  onFactory,
  activeFactoryId = null,
  starred = null,
  space = null,
}: {
  /** The picked space (B1 + A2): the company drops Teams, a team or My notes keeps only what it can scope. */
  space?: Space | null;
  data: SidebarData;
  enabledFeatures: readonly string[] | null;
  noteCount: number;
  reviewCount: number | null;
  inboxHref: string;
  inboxActive: boolean;
  onInbox: () => void;
  list: ListSelection | null;
  onList: (s: ListSelection) => void;
  folders: ReactNode;
  /** The person's private folder row, drawn under All notes; null when the feature is off. */
  myNotes?: { count: number | null; active: boolean; onOpen: () => void } | null;
  /** Opens a factory's review page; without it factory rows are static. */
  onFactory?: (factoryId: string) => void;
  activeFactoryId?: string | null;
  /** Starred notes the reader can open, drawn above Teams; none = no section. */
  starred?: { rows: readonly { docId: string; label: string }[]; activeDocId: string | null; onOpen: (docId: string) => void } | null;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = (s: DrawnSection | "starred") =>
    setCollapsed((c) => {
      // Starred starts open (the mockup); every other group starts collapsed.
      const next = s === "starred" ? { ...c, starred: !(c.starred ?? false) } : toggleCollapsed(c, s);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        /* private window: the choice lasts this visit */
      }
      return next;
    });

  const types = data.types ? typeRows(data.types) : null;
  const teams = data.teams ? teamRows(data.teams) : null;
  const factories = data.factories ? factoryRows(data.factories) : null;
  const agents = data.participants ? agentRows(data.participants) : null;
  const sources = data.sources ? sourceRows(data.sources, Date.now()) : null;
  // A group with nothing to show is left out entirely, never drawn empty.
  const has: Record<DrawnSection, boolean> = {
    inbox: true,
    all_notes: true,
    teams: !!teams && teams.length > 0,
    factories: !!factories && factories.length > 0,
    agents: !!agents && agents.length > 0,
    sources: !!sources && sources.length > 0,
    types: !!types && types.length > 0,
    folders: true,
  };

  const body = (s: DrawnSection): ReactNode => {
    switch (s) {
      case "teams":
        return teams!.map((t) => (
          <Row
            key={t.groupId}
            icon={<span className={`web-sec-chip c${t.color}`}>{t.initial}</span>}
            label={t.name}
            trailing={t.locked ? <span className="web-sec-lock" title="Read-only">{ICON.lock}</span> : null}
            count={countLabel(t.noteCount)}
            active={sameList(list, { kind: "team", groupId: t.groupId, name: t.name })}
            onClick={() => onList({ kind: "team", groupId: t.groupId, name: t.name })}
          />
        ));
      case "factories":
        return factories!.map((f) =>
          onFactory ? (
            <Row
              key={f.id}
              icon={<span className="web-sec-icon c6">{ICON.sparkle}</span>}
              label={f.name}
              trailing={f.note ? <span className="web-sec-note">{f.note}</span> : null}
              active={activeFactoryId === f.id}
              onClick={() => onFactory(f.id)}
            />
          ) : (
            <div key={f.id} className="web-side-nav-row is-static">
              <span className="web-sec-icon c6">{ICON.sparkle}</span>
              <span className="web-sec-label">{f.name}</span>
              {f.note && <span className="web-sec-note">{f.note}</span>}
            </div>
          ),
        );
      case "agents":
        return agents!.map((a) => (
          <div key={a.id} className="web-side-nav-row is-static">
            <span className="web-sec-icon web-sec-agent" style={{ color: a.color }}>
              {ICON.agent}
            </span>
            <span className="web-sec-label">{a.name}</span>
          </div>
        ));
      case "sources":
        return sources!.map((s) => (
          <div key={s.id} className="web-side-nav-row is-static web-sec-source">
            <span className="web-sec-icon c4">{ICON.source}</span>
            <span className="web-sec-label">{s.name}</span>
            <span className={`web-sec-note${s.failed ? " is-failed" : ""}`} title={syncedTitle(s.note)}>
              {s.note}
            </span>
          </div>
        ));
      case "types":
        return types!.map((t) => (
          <Row
            key={t.value}
            icon={<span className={`web-sec-icon c${t.color}`}>{TYPE_ICON[t.icon]}</span>}
            label={t.label}
            count={countLabel(t.count)}
            active={sameList(list, { kind: "type", value: t.value })}
            onClick={() => onList({ kind: "type", value: t.value })}
          />
        ));
      case "folders":
        return folders;
      default:
        return null;
    }
  };

  return (
    <nav className="web-sections" aria-label="Sidebar">
      {(space ? sectionsFor(space, visibleSections(data.prefs, enabledFeatures)) : visibleSections(data.prefs, enabledFeatures)).map((s) => {
        if (!has[s]) return null;
        if (s === "inbox") {
          return (
            <Row
              key={s}
              href={inboxHref}
              icon={INBOX_ICON}
              label="Inbox"
              count={reviewCount ? String(reviewCount) : null}
              srCount=" to review"
              active={inboxActive}
              onClick={onInbox}
            />
          );
        }
        if (s === "all_notes") {
          return (
            <Fragment key={s}>
              <Row
                icon={ICON.file}
                label="All notes"
                count={countLabel(noteCount)}
                active={sameList(list, { kind: "all" })}
                onClick={() => onList({ kind: "all" })}
              />
              {myNotes && (
                <Row
                  icon={ICON.lock}
                  label="My notes"
                  count={myNotes.count ? countLabel(myNotes.count) : null}
                  active={myNotes.active}
                  onClick={myNotes.onOpen}
                />
              )}
              {starred && starred.rows.length > 0 && (
                <div className="web-sec web-sec-starred">
                  <button
                    type="button"
                    className="web-sec-head"
                    aria-expanded={!(collapsed.starred ?? false)}
                    aria-controls="web-sec-starred"
                    onClick={() => toggle("starred")}
                  >
                    <span className={`web-sec-caret${collapsed.starred ?? false ? "" : " is-open"}`}>{ICON.chevron}</span>
                    Starred
                  </button>
                  {!(collapsed.starred ?? false) && (
                    <div id="web-sec-starred" className="web-sec-body">
                      {starred.rows.map((r) => (
                        <Row
                          key={r.docId}
                          icon={<span className="web-sec-icon web-sec-star">{ICON.star}</span>}
                          label={r.label}
                          active={starred.activeDocId === r.docId}
                          onClick={() => starred.onOpen(r.docId)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </Fragment>
          );
        }
        if (!COLLAPSIBLE.has(s)) return null;
        const closed = isCollapsed(collapsed, s);
        const id = `web-sec-${s}`;
        return (
          <div key={s} className="web-sec">
            <button type="button" className="web-sec-head" aria-expanded={!closed} aria-controls={id} onClick={() => toggle(s)}>
              <span className={`web-sec-caret${closed ? "" : " is-open"}`}>{ICON.chevron}</span>
              {SECTION_LABEL[s]}
            </button>
            {!closed && (
              <div id={id} className="web-sec-body">
                {body(s)}
              </div>
            )}
          </div>
        );
      })}
    </nav>
  );
}

// ---- The middle column -----------------------------------------------------------

type ListState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: NoteListItem[]; total: number; nextCursor: string | null; more: boolean };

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
}) {
  const [state, setState] = useState<ListState>({ status: "loading" });
  const seq = useRef(0);
  const query = JSON.stringify(space ? scopedListQuery(space, list) : listQuery(list));
  const scoped = !!space && space.kind !== "company";

  const lastQuery = useRef<string | null>(null);
  useEffect(() => {
    const mine = ++seq.current;
    // A new list shows "Loading…"; the same list re-read after an edit keeps its rows until the answer lands.
    if (lastQuery.current !== query) setState({ status: "loading" });
    lastQuery.current = query;
    api.listNotesPage(vaultId, { ...JSON.parse(query), limit: 50 }).then(
      (p) => mine === seq.current && setState({ status: "ready", items: p.items, total: p.total, nextCursor: p.nextCursor, more: false }),
      (e) =>
        mine === seq.current &&
        setState({ status: "error", message: e instanceof Error && e.message ? e.message : "Couldn't load these notes." }),
    );
  }, [api, vaultId, query, refreshKey]);

  const loadMore = useCallback(() => {
    if (state.status !== "ready" || !state.nextCursor || state.more) return;
    const mine = seq.current;
    const cur = state;
    setState({ ...cur, more: true });
    api.listNotesPage(vaultId, { ...JSON.parse(query), limit: 50, cursor: cur.nextCursor! }).then(
      (p) =>
        mine === seq.current &&
        setState({ status: "ready", items: [...cur.items, ...p.items], total: p.total, nextCursor: p.nextCursor, more: false }),
      () => mine === seq.current && setState({ ...cur, more: false }),
    );
  }, [api, vaultId, query, state]);

  const now = Date.now();
  const title = listTitle(list);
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
        <span className="web-list-sort">Updated</span>
        <button type="button" className="web-icon-btn" aria-label={`Close ${title}`} onClick={onClose}>
          {ICON.close}
        </button>
      </header>
      {state.status === "loading" ? (
        <p className="web-list-quiet">Loading…</p>
      ) : state.status === "error" ? (
        <p className="web-list-quiet">{state.message}</p>
      ) : state.items.length === 0 ? (
        <p className="web-list-quiet">No notes here yet.</p>
      ) : (
        <ul className="web-list">
          {state.items.map((item) => {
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
          {state.nextCursor && (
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
