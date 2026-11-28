import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { FactorySummary, PageType, SavedFilter, SidebarPrefs, SourceSummary, TeamRow, TeamSpaceRow, TypeCount } from "../lib/sidebarTypes";
import type { Participant } from "../lib/presence/participants";
import { BookOpenCheck, Files, Inbox, LayoutGrid, ListFilter, Lock, Plus } from "lucide-react";
import { ICON } from "./WebChrome";
import { PageIcon } from "./PageIcon";
import { RailMenu, type RailMenuGroup, type RailMenuRow } from "./SidebarRailMenu";
import { railMenuLabel, railTip } from "./sidebarRail";
import { sectionsFor, type Space } from "./spacesModel";
import {
  agentRows,
  COLLAPSIBLE,
  factoryRows,
  isCollapsed,
  sameList,
  sourceRows,
  syncedTitle,
  toggleCollapsed,
  typeRows,
  visibleSections,
  type DrawnSection,
  type ListSelection,
} from "./sidebarModel";

// The sidebar (picked "Clean sidebar, outline icons", mockups + parity list in
// docs/design/sidebar-v2/): the page rows on top (Home, Inbox, Knowledge base,
// All notes, My notes), then Types as the only list of places, then Starred and
// the groups that start folded. No folder tree and no knowledge base tree: the
// middle column (NoteListColumn.tsx) lists pages. Each group reads its own
// server list; one that fails or that this server does not offer is left out.
// Rows carry NO totals (the owner's call, 2026-11-27: numbers on every row read
// as clutter): a list's count is in its own header once it is open. Inbox alone
// keeps its number, because it says what is waiting, not how big something is.

type Maybe<T> = T | null; // null: not loaded, or not offered by this server

export interface SidebarData {
  types: Maybe<TypeCount[]>;
  teams: Maybe<TeamRow[]>;
  /** The team tree's spaces (own, above, under). */
  teamSpaces: Maybe<TeamSpaceRow[]>;
  /** The team-spaces read has answered (or failed): until then the switcher waits rather than drawing the flat list. */
  teamSpacesSettled: boolean;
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
): SidebarData & { refreshTeamSpaces: () => void } {
  const [data, setData] = useState<SidebarData & { key: string }>({
    key: "",
    types: null,
    teams: null,
    teamSpaces: null,
    teamSpacesSettled: false,
    factories: null,
    participants: null,
    sources: null,
    prefs: null,
  });
  // Only the newest team-spaces read lands: the first load and every refresh
  // after a saved fix share this counter, so an older answer cannot win.
  const teamSpacesGen = useRef(0);
  // The workspace the sidebar shows now: a refresh asked for by a save in
  // another one (it answered after the switch) is ignored before it counts.
  const openKey = useRef("");
  useEffect(() => {
    if (!orgId || !vaultId) return;
    let cancelled = false;
    const key = `${orgId}/${vaultId}`;
    openKey.current = key;
    const gen = ++teamSpacesGen.current;
    setData({
      key,
      types: null,
      teams: null,
      teamSpaces: null,
      teamSpacesSettled: false,
      factories: null,
      participants: null,
      sources: null,
      prefs: null,
    });
    const set = <K extends keyof SidebarData>(k: K, v: SidebarData[K]) =>
      !cancelled && setData((d) => (d.key === key ? { ...d, [k]: v } : d));
    api.listTeams(orgId).then((v) => set("teams", v), () => set("teams", null));
    api.listTeamSpaces(orgId).then(
      (v) =>
        !cancelled &&
        gen === teamSpacesGen.current &&
        setData((d) => (d.key === key ? { ...d, teamSpaces: v, teamSpacesSettled: true } : d)),
      () =>
        !cancelled &&
        gen === teamSpacesGen.current &&
        setData((d) => (d.key === key ? { ...d, teamSpaces: null, teamSpacesSettled: true } : d)),
    );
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
  // An admin's fix to the team tree (Settings › Groups) re-reads the team
  // spaces in place, keeping the rest of the sidebar's lists.
  const refreshTeamSpaces = useCallback(() => {
    if (!orgId || !vaultId) return;
    const key = `${orgId}/${vaultId}`;
    if (openKey.current !== key) return;
    const gen = ++teamSpacesGen.current;
    // A failed refresh keeps the tree it has (the save itself succeeded), and
    // still settles the read, since it may have replaced the first load's.
    api.listTeamSpaces(orgId).then(
      (v) => gen === teamSpacesGen.current && setData((d) => (d.key === key ? { ...d, teamSpaces: v, teamSpacesSettled: true } : d)),
      () => gen === teamSpacesGen.current && setData((d) => (d.key === key ? { ...d, teamSpacesSettled: true } : d)),
    );
  }, [api, orgId, vaultId]);
  return { ...data, refreshTeamSpaces };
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
  scope: { teamGroupId?: string; folderId?: string; subteams?: 1 } | null,
  /** Changes when the counts should be read again (a type was set up or deleted); the old ones stay on screen meanwhile. */
  refresh = "",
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
  }, [api, vaultId, scopeKey, refresh]);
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

const SECTION_LABEL: Record<DrawnSection, string> = {
  inbox: "Inbox",
  all_notes: "All notes",
  factories: "Automations",
  agents: "Agents",
  sources: "Sources",
  types: "Types",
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
  railBadge = false,
}: {
  icon: ReactNode;
  label: string;
  count?: string | null;
  /** The slim bar keeps this row's count as a small badge on its icon (Inbox). */
  railBadge?: boolean;
  /** Read after the count by a screen reader, e.g. " waiting". */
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
        <span className={`web-sec-count${active ? " is-active" : ""}${railBadge ? " is-rail-badge" : ""}`}>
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
        data-rail-tip={railTip(label, count)}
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
    <button
      type="button"
      className={`web-side-nav-row${active ? " is-active" : ""}`}
      aria-pressed={active}
      data-rail-tip={railTip(label, count)}
      onClick={onClick}
    >
      {body}
    </button>
  );
}

export function SidebarSections({
  data,
  enabledFeatures,
  reviewCount,
  inboxHref,
  inboxActive,
  onInbox,
  list,
  onList,
  myNotes = null,
  onFactory,
  activeFactoryId = null,
  starred = null,
  filters = null,
  typeSetup = null,
  space = null,
  top = null,
  knowledgeBase = null,
  folders = null,
  rail = false,
}: {
  /**
   * The Mac app's Folders section (picked option A, docs/design/mac-folders/): drawn right under
   * Filters, before Starred. A browser tab never passes it. `rail` is its group in the slim bar's menu.
   */
  folders?: { band: ReactNode; rail: RailMenuGroup | null } | null;
  /**
   * The slim bar (sidebarRail.ts): the page rows keep their icons, and every group below them
   * (Types, Starred, Automations, Agents, Sources) sits in ONE icon's menu.
   */
  rail?: boolean;
  /** Page links drawn first in the top band (Home). */
  top?: ReactNode;
  /**
   * The Knowledge base row, right after Inbox: ONE row that opens the knowledge base of the space
   * you are in (never a tree).
   */
  knowledgeBase?: { href: string; active: boolean; onOpen: () => void } | null;
  /** The picked space (B1 + A2): a team or My notes keeps only what it can scope. */
  space?: Space | null;
  data: SidebarData;
  enabledFeatures: readonly string[] | null;
  /** Pages waiting on this person: the one number the sidebar shows (a to-do, not a size). */
  reviewCount: number | null;
  inboxHref: string;
  inboxActive: boolean;
  onInbox: () => void;
  list: ListSelection | null;
  onList: (s: ListSelection) => void;
  /** The person's private folder row, drawn under All notes; null when the feature is off. */
  myNotes?: { active: boolean; onOpen: () => void } | null;
  /** Opens a factory's review page; without it factory rows are static. */
  onFactory?: (factoryId: string) => void;
  activeFactoryId?: string | null;
  /** Starred notes the reader can open, drawn under Types; none = no section. */
  starred?: { rows: readonly { docId: string; label: string }[]; activeDocId: string | null; onOpen: (docId: string) => void } | null;
  /**
   * The person's saved filters, drawn right under Types with a "+" on the head. The group shows
   * with no filter yet (that is where the first one is made); null leaves it out (loading, or a
   * server that does not offer filters).
   */
  filters?: { rows: readonly SavedFilter[]; onNew: () => void; creating?: boolean } | null;
  /**
   * The types the workspace set up: ones no page has yet are listed too (`defs`), and an owner or
   * admin gets a "+" on the Types head (`onNew`), which also keeps the group drawn with no type yet.
   */
  typeSetup?: { defs: readonly PageType[] | null; onNew: (() => void) | null; creating?: boolean } | null;
}) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = (s: DrawnSection | "starred" | "filters") =>
    setCollapsed((c) => {
      const next = toggleCollapsed(c, s);
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        /* private window: the choice lasts this visit */
      }
      return next;
    });

  const types = data.types ? typeRows(data.types, typeSetup?.defs ?? null) : null;
  const newType = typeSetup?.onNew ?? null;
  const factories = data.factories ? factoryRows(data.factories) : null;
  const agents = data.participants ? agentRows(data.participants) : null;
  const sources = data.sources ? sourceRows(data.sources, Date.now()) : null;
  // A group with nothing to show is left out entirely, never drawn empty.
  const has: Record<DrawnSection, boolean> = {
    inbox: true,
    all_notes: true,
    factories: !!factories && factories.length > 0,
    agents: !!agents && agents.length > 0,
    sources: !!sources && sources.length > 0,
    types: !!types && (types.length > 0 || newType !== null),
  };

  const body = (s: DrawnSection): ReactNode => {
    switch (s) {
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
            icon={<PageIcon className="web-sec-icon" icon={t.icon} />}
            label={t.label}
            active={sameList(list, { kind: "type", value: t.value })}
            onClick={() => onList({ kind: "type", value: t.value })}
          />
        ));
      default:
        return null;
    }
  };

  // The slim bar: a group's rows as they read in the one menu.
  const railRows = (s: DrawnSection): RailMenuRow[] => {
    switch (s) {
      case "types":
        return types!.map((t) => ({
          key: t.value,
          icon: <PageIcon className="web-sec-icon" icon={t.icon} />,
          label: t.label,
          active: sameList(list, { kind: "type", value: t.value }),
          onOpen: () => onList({ kind: "type", value: t.value }),
        }));
      case "factories":
        return factories!.map((f) => ({
          key: f.id,
          icon: <span className="web-sec-icon c6">{ICON.sparkle}</span>,
          label: f.name,
          note: f.note,
          active: activeFactoryId === f.id,
          onOpen: onFactory ? () => onFactory(f.id) : undefined,
        }));
      case "agents":
        return agents!.map((a) => ({
          key: a.id,
          icon: (
            <span className="web-sec-icon web-sec-agent" style={{ color: a.color }}>
              {ICON.agent}
            </span>
          ),
          label: a.name,
        }));
      case "sources":
        return sources!.map((x) => ({
          key: x.id,
          icon: <span className="web-sec-icon c4">{ICON.source}</span>,
          label: x.name,
          note: x.note,
        }));
      default:
        return [];
    }
  };

  const order = space ? sectionsFor(space, visibleSections(data.prefs, enabledFeatures)) : visibleSections(data.prefs, enabledFeatures);
  // Tolaria's split: the page rows sit together at the top, and every group below
  // gets its own band with a rule between them.
  const topRows: ReactNode[] = [];
  const bands: ReactNode[] = [];
  // The slim bar's one menu: the groups in the sidebar's own order, Starred right under Types.
  const railGroups: RailMenuGroup[] = [];
  const starredRail: RailMenuGroup | null =
    rail && starred && starred.rows.length > 0
      ? {
          key: "starred",
          label: "Starred",
          rows: starred.rows.map((r) => ({
            key: r.docId,
            icon: <span className="web-sec-icon web-sec-star">{ICON.star}</span>,
            label: r.label,
            active: starred.activeDocId === r.docId,
            onOpen: () => starred.onOpen(r.docId),
          })),
        }
      : null;
  const starredBand =
    !rail && starred && starred.rows.length > 0
      ? (() => {
          const closed = isCollapsed(collapsed, "starred");
          return (
            <div key="starred" className="web-sec web-sec-starred">
              <button
                type="button"
                className="web-sec-head"
                aria-expanded={!closed}
                aria-controls="web-sec-starred"
                onClick={() => toggle("starred")}
              >
                <span className={`web-sec-caret${closed ? "" : " is-open"}`}>{ICON.chevron}</span>
                Starred
              </button>
              {!closed && (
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
          );
        })()
      : null;
  const filterIcon = (
    <span className="web-sec-icon web-sec-filter">
      <ListFilter aria-hidden="true" />
    </span>
  );
  const filtersRail: RailMenuGroup | null =
    rail && filters
      ? {
          key: "filters",
          label: "Filters",
          rows: [
            ...filters.rows.map((f) => ({
              key: f.id,
              icon: filterIcon,
              label: f.name,
              active: sameList(list, { kind: "filter", id: f.id, name: f.name }),
              onOpen: () => onList({ kind: "filter", id: f.id, name: f.name }),
            })),
            {
              key: "new-filter",
              icon: (
                <span className="web-sec-icon web-sec-filter">
                  <Plus aria-hidden="true" />
                </span>
              ),
              label: "New filter",
              onOpen: filters.onNew,
            },
          ],
        }
      : null;
  const filtersBand =
    !rail && filters
      ? (() => {
          const closed = isCollapsed(collapsed, "filters");
          return (
            <div key="filters" className="web-sec web-sec-filters">
              <div className="web-sec-headrow">
                <button
                  type="button"
                  className="web-sec-head"
                  aria-expanded={!closed}
                  aria-controls="web-sec-filters"
                  onClick={() => toggle("filters")}
                >
                  <span className={`web-sec-caret${closed ? "" : " is-open"}`}>{ICON.chevron}</span>
                  Filters
                </button>
                <button type="button" className={`web-sec-add${filters.creating ? " is-on" : ""}`} aria-label="New filter" data-tip="New filter" onClick={filters.onNew}>
                  <Plus aria-hidden="true" />
                </button>
              </div>
              {!closed && filters.rows.length > 0 && (
                <div id="web-sec-filters" className="web-sec-body">
                  {filters.rows.map((f) => (
                    <Row
                      key={f.id}
                      icon={filterIcon}
                      label={f.name}
                      active={sameList(list, { kind: "filter", id: f.id, name: f.name })}
                      onClick={() => onList({ kind: "filter", id: f.id, name: f.name })}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })()
      : null;
  const foldersBand = !rail && folders ? <Fragment key="folders">{folders.band}</Fragment> : null;
  const foldersRail = rail && folders?.rail && folders.rail.rows.length > 0 ? folders.rail : null;
  let starredDrawn = false;
  for (const s of order) {
    if (!has[s]) continue;
    if (s === "inbox") {
      topRows.push(
        <Row
          key={s}
          href={inboxHref}
          icon={<Inbox aria-hidden="true" />}
          label="Inbox"
          count={reviewCount ? String(reviewCount) : null}
          srCount=" to approve"
          railBadge
          active={inboxActive}
          onClick={onInbox}
        />,
      );
      if (knowledgeBase) {
        topRows.push(
          <Row
            key="knowledge-base"
            href={knowledgeBase.href}
            icon={<BookOpenCheck aria-hidden="true" />}
            label="Knowledge base"
            active={knowledgeBase.active}
            onClick={knowledgeBase.onOpen}
          />,
        );
      }
      continue;
    }
    if (s === "all_notes") {
      topRows.push(
        <Fragment key={s}>
          <Row
            icon={<Files aria-hidden="true" />}
            label="All notes"
            active={sameList(list, { kind: "all" })}
            onClick={() => onList({ kind: "all" })}
          />
          {myNotes && (
            <Row
              icon={<Lock aria-hidden="true" />}
              label="My notes"
              active={myNotes.active}
              onClick={myNotes.onOpen}
            />
          )}
        </Fragment>,
      );
      continue;
    }
    if (!COLLAPSIBLE.has(s)) continue;
    if (rail) {
      // The folds do not apply: the menu shows every group open.
      const rows = railRows(s);
      if (s === "types" && newType) {
        rows.push({
          key: "new-type",
          icon: (
            <span className="web-sec-icon web-sec-filter">
              <Plus aria-hidden="true" />
            </span>
          ),
          label: "New type",
          onOpen: newType,
        });
      }
      railGroups.push({ key: s, label: SECTION_LABEL[s], rows });
      if (s === "types" && filtersRail) railGroups.push(filtersRail);
      if (s === "types" && foldersRail) railGroups.push(foldersRail);
      if (s === "types" && starredRail) railGroups.push(starredRail);
      continue;
    }
    const closed = isCollapsed(collapsed, s);
    const id = `web-sec-${s}`;
    bands.push(
      <div key={s} className="web-sec">
        {s === "types" && newType ? (
          <div className="web-sec-headrow">
            <button type="button" className="web-sec-head" aria-expanded={!closed} aria-controls={id} onClick={() => toggle(s)}>
              <span className={`web-sec-caret${closed ? "" : " is-open"}`}>{ICON.chevron}</span>
              {SECTION_LABEL[s]}
            </button>
            <button type="button" className={`web-sec-add${typeSetup?.creating ? " is-on" : ""}`} aria-label="New type" data-tip="New type" onClick={newType}>
              <Plus aria-hidden="true" />
            </button>
          </div>
        ) : (
          <button type="button" className="web-sec-head" aria-expanded={!closed} aria-controls={id} onClick={() => toggle(s)}>
            <span className={`web-sec-caret${closed ? "" : " is-open"}`}>{ICON.chevron}</span>
            {SECTION_LABEL[s]}
          </button>
        )}
        {!closed && (s !== "types" || types!.length > 0) && (
          <div id={id} className="web-sec-body">
            {body(s)}
          </div>
        )}
      </div>,
    );
    // Filters, then Starred, sit right under Types (the mockup's order).
    if (s === "types") {
      if (filtersBand) bands.push(filtersBand);
      if (foldersBand) bands.push(foldersBand);
      if (starredBand) bands.push(starredBand);
      starredDrawn = true;
    }
  }
  // With no Types band to follow (none yet, or hidden), Filters and Starred lead the groups.
  if (!starredDrawn) {
    if (starredBand) bands.unshift(starredBand);
    if (foldersBand) bands.unshift(foldersBand);
    if (filtersBand) bands.unshift(filtersBand);
  }
  if (starredRail && !railGroups.includes(starredRail)) railGroups.unshift(starredRail);
  if (foldersRail && !railGroups.includes(foldersRail)) railGroups.unshift(foldersRail);
  if (filtersRail && !railGroups.includes(filtersRail)) railGroups.unshift(filtersRail);
  if (railGroups.length > 0) {
    bands.push(
      <div key="rail-menu" className="web-sec">
        <RailMenu
          icon={<LayoutGrid aria-hidden="true" />}
          label={railMenuLabel(railGroups.map((g) => g.label))}
          groups={railGroups}
          active={railGroups.some((g) => g.rows.some((r) => r.active))}
        />
      </div>,
    );
  }

  return (
    <nav className="web-sections" aria-label="Sidebar">
      {(top || topRows.length > 0) && (
        <div className="web-sec-top web-side-nav">
          {top}
          {topRows}
        </div>
      )}
      {bands}
    </nav>
  );
}
