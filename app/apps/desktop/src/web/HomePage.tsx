import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { OrgHome, WhatsNewFilter, WhatsNewItem } from "../lib/homeTypes";
import { HomeAsk } from "./HomeAsk";
import { bannerChrome } from "./homeAskModel";
import { HomeEditor } from "./HomeEditor";
import type { EditTab, NoteChoice } from "./homeEditModel";
import { ICON } from "./WebChrome";
import {
  bannerFootnote,
  bannerMonogram,
  feedRows,
  isFilterUnsupported,
  tileIcon,
  tileTarget,
  tileTint,
  visibleFeedTabs,
  type FeedIcon,
  type FeedRow,
  type TileIcon,
} from "./homeModel";
import { noteHref, vaultKey, type WebVault } from "./routes";

// The vault's Home page (Portal, picked option B): the admin's welcome
// banner, the "What's new" feed and the "Find your way" link tiles. Every
// word on it comes from the server (`GET /api/orgs/:orgId/home` and
// `/whats-new`); a section with nothing to show is left out. The banner
// carries the Ask box (picked option B, `HomeAsk`).

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

const FEED_ICON: Record<FeedIcon, ReactNode> = {
  approved: stroke(
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="m8.5 12.2 2.4 2.4 4.6-5" />
    </>,
  ),
  doc: stroke(<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20zM14 3.5v4h4M9.5 12h5M9.5 15.5h5" />),
  digest: stroke(<path d="M5 5h11v14H6a1 1 0 0 1-1-1zM16 9h3v9a1 1 0 0 1-1 1h-2M8 9h5M8 12h5M8 15h3" />),
  announcement: stroke(<path d="M4 10v4h3l7 4V6l-7 4zM17 9.5a3.5 3.5 0 0 1 0 5" />),
};

const TILE_ICON: Record<TileIcon, ReactNode> = {
  hand: stroke(<path d="M8 13V6.5a1.5 1.5 0 0 1 3 0V12m0-6.5V5a1.5 1.5 0 0 1 3 0v7m0-5.5a1.5 1.5 0 0 1 3 0V14a6 6 0 0 1-6 6h-.5a5 5 0 0 1-4.2-2.3L4.6 14.4a1.5 1.5 0 0 1 2.4-1.8L8 14" />),
  book: stroke(<path d="M6 4.5h11a1 1 0 0 1 1 1v14H7a1.5 1.5 0 0 1-1.5-1.5V5a.5.5 0 0 1 .5-.5zM5.5 18A1.5 1.5 0 0 1 7 16.5h11" />),
  org: stroke(
    <>
      <rect x="9.5" y="3.5" width="5" height="4" rx="1" />
      <rect x="3.5" y="16.5" width="5" height="4" rx="1" />
      <rect x="15.5" y="16.5" width="5" height="4" rx="1" />
      <path d="M12 7.5V12M6 16.5V12h12v4.5" />
    </>,
  ),
  heart: stroke(<path d="M12 19s-7-4.4-7-9.5A3.8 3.8 0 0 1 12 7a3.8 3.8 0 0 1 7 2.5C19 14.6 12 19 12 19z" />),
  card: stroke(
    <>
      <rect x="3.5" y="6" width="17" height="12" rx="2" />
      <path d="M3.5 10h17M7 14.5h3" />
    </>,
  ),
  map: stroke(<path d="m9 5-5 2v12l5-2 6 2 5-2V5l-5 2zM9 5v12M15 7v12" />),
  laptop: stroke(<path d="M5.5 6.5h13v9h-13zM3.5 18.5h17" />),
  wifi: stroke(<path d="M4 10a12 12 0 0 1 16 0M7 13.2a7.5 7.5 0 0 1 10 0M10 16.3a3 3 0 0 1 4 0M12 19h.01" />),
  help: stroke(
    <>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3.2" />
      <path d="m6.4 6.4 3.3 3.3M14.3 14.3l3.3 3.3M17.6 6.4l-3.3 3.3M9.7 14.3l-3.3 3.3" />
    </>,
  ),
  users: stroke(
    <>
      <circle cx="9" cy="9" r="3" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 6.3a3 3 0 0 1 0 5.4M17.5 14.2A5.5 5.5 0 0 1 20.5 19" />
    </>,
  ),
  code: stroke(<path d="m9 8-4 4 4 4M15 8l4 4-4 4" />),
  doc: stroke(<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20zM14 3.5v4h4" />),
};

type FeedState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: WhatsNewItem[] };

export function HomePage({
  api,
  vault,
  vaults,
  hasNotes,
  notes,
  creating,
  onNewNote,
  onInvite,
  navigate,
}: {
  api: ApiClient;
  vault: WebVault;
  vaults: readonly WebVault[];
  hasNotes: boolean;
  /** The open vault's notes, for the editor's "Opens" field. */
  notes: readonly NoteChoice[];
  creating: boolean;
  onNewNote: () => void;
  onInvite: () => void;
  navigate: (to: string) => void;
}) {
  const orgId = vault.organizationId;
  const [home, setHome] = useState<{ orgId: string; home: OrgHome | null; version: number } | null>(null);
  const [homeVersion, setHomeVersion] = useState(0);
  const [editing, setEditing] = useState<EditTab | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.getOrgHome(orgId).then(
      (h) => !cancelled && setHome({ orgId, home: h, version: homeVersion }),
      (e) => {
        console.warn("[home] settings fetch failed", e);
        if (!cancelled) setHome({ orgId, home: null, version: homeVersion });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, homeVersion]);
  const settings = home && home.orgId === orgId ? home.home : null;

  const [filter, setFilter] = useState<WhatsNewFilter>("everything");
  const [unsupported, setUnsupported] = useState<Set<WhatsNewFilter>>(() => new Set());
  const [feed, setFeed] = useState<FeedState>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setFeed({ status: "loading" });
    api.whatsNew(orgId, filter).then(
      (page) => !cancelled && setFeed({ status: "ready", items: page.items }),
      (e) => {
        if (cancelled) return;
        if (isFilterUnsupported(e) && filter !== "everything") {
          setUnsupported((prev) => new Set(prev).add(filter));
          setFilter("everything");
          return;
        }
        setFeed({ status: "error", message: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, filter]);

  const now = Date.now();
  const rows = useMemo(
    () => (feed.status === "ready" ? feedRows(feed.items, settings?.announcement ?? null, filter, now) : []),
    // `now` changes every render; the feed only re-derives when its inputs do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [feed, settings, filter],
  );
  const tabs = visibleFeedTabs(unsupported);
  const banner = settings?.banner ?? null;
  // A Home nobody has saved yet still greets everyone (and offers owners/admins
  // the way to make it theirs); a saved Home whose banner was cleared shows none.
  const unsaved = !banner && !!settings && !settings.updatedAt;
  const [askOpen, setAskOpen] = useState(false);
  const chrome = bannerChrome(askOpen);
  const groups = (settings?.linkGroups ?? [])
    .map((g) => ({
      title: g.title,
      links: g.links
        .map((l) => ({ link: l, target: tileTarget(l.target, vaults, vault) }))
        .filter((l) => l.target.kind !== "hidden"),
    }))
    .filter((g) => g.links.length > 0);

  const openNote = (row: FeedRow) => {
    if (!row.open) return;
    const v = vaults.find((x) => x.id === row.open?.vaultId) ?? vault;
    navigate(noteHref(vaultKey(v), row.open.docId));
  };

  // Not while a re-read after a save is in flight: a draft opened from the
  // previous Home would PUT it back over the save (PUT replaces in full).
  const canEdit = settings?.canEdit === true && home?.version === homeVersion;
  const editButton = (tab: EditTab, label: string) =>
    canEdit && (
      <button type="button" className="web-home-edit-btn" data-home-edit={tab} onClick={() => setEditing(tab)}>
        {ICON.pencil}
        {label}
      </button>
    );

  return (
    <div className="web-home">
      {/* The banner always carries the Ask box (picked option B). Its title and
          message are the admin's, else the default welcome a Home nobody has set
          up shows; a banner cleared on purpose leaves only the box. While a
          conversation is open the answer takes the message's room. */}
      <section className={`web-home-banner${askOpen ? " is-asking" : ""}`} aria-label="Welcome">
        {chrome.edit && (banner ? editButton("banner", "Edit banner") : unsaved && editButton("banner", "Set up Home"))}
        {(banner || unsaved) && (
          <h1>
            <span className="web-home-mono" aria-hidden="true">
              {bannerMonogram(vault.name)}
            </span>
            {banner ? banner.title : `Welcome to ${vault.name}`}
          </h1>
        )}
        {chrome.body && banner && banner.body.trim() !== "" && <p>{banner.body}</p>}
        {chrome.body && !banner && unsaved && (
          <p>
            {canEdit
              ? "Greet everyone who opens this workspace: a title, a short message, the links people need and an announcement."
              : "Everything you need to do your job, in one place. Ask a question, or search any page with the box at the top of the sidebar."}
          </p>
        )}
        <HomeAsk
          api={api}
          orgId={orgId}
          vaultId={vault.id}
          vaultName={vault.name}
          notes={notes}
          onOpenNote={(docId) => navigate(noteHref(vaultKey(vault), docId))}
          onOpenChange={setAskOpen}
        />
        {chrome.foot && banner && <div className="web-home-banner-foot">{bannerFootnote(banner)}</div>}
      </section>
      <div className={`web-home-cols${groups.length === 0 && !canEdit ? " is-single" : ""}`}>
        <section className="web-home-feed" aria-labelledby="web-home-feed-title">
          <div className="web-home-head">
            <h2 id="web-home-feed-title">What's new</h2>
            {tabs.length > 1 && (
              <div className="web-home-tabs" role="tablist" aria-label="Show">
                {tabs.map((t) => (
                  <button
                    key={t.filter}
                    type="button"
                    role="tab"
                    aria-selected={filter === t.filter}
                    className={filter === t.filter ? "is-active" : undefined}
                    onClick={() => setFilter(t.filter)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {feed.status === "loading" && <p className="web-home-quiet">Loading…</p>}
          {feed.status === "error" && <p className="web-home-quiet">Couldn't load what's new: {feed.message}</p>}
          {!hasNotes && (
            <div className="web-home-empty">
              <h3>No notes yet</h3>
              <p>Write the first one, or paste Markdown in.</p>
              <div className="web-empty-actions">
                <button type="button" className="web-btn primary-dark" disabled={creating} onClick={onNewNote}>
                  {ICON.plus}
                  New note
                </button>
                <button type="button" className="web-btn" onClick={onInvite}>
                  Invite people
                </button>
              </div>
            </div>
          )}
          {feed.status === "ready" && rows.length === 0 && hasNotes && (
            <p className="web-home-quiet">
              {filter === "approved" ? "Nothing has been approved lately." : "Nothing new yet."}
            </p>
          )}
          {rows.length > 0 && (
            <ul className="web-home-list">
              {rows.map((row) => (
                <li key={row.key} className={`web-home-item tone-${row.icon}`}>
                  <span className="web-home-item-icon">{FEED_ICON[row.icon]}</span>
                  <div className="web-home-item-body">
                    <div className="web-home-item-title">
                      {row.open ? (
                        <a
                          href={noteHref(vaultKey(vaults.find((v) => v.id === row.open?.vaultId) ?? vault), row.open.docId)}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                            e.preventDefault();
                            openNote(row);
                          }}
                        >
                          <strong>{row.title}</strong>
                        </a>
                      ) : (
                        <strong>{row.title}</strong>
                      )}
                      {row.verb && <span> {row.verb}</span>}
                    </div>
                    {row.excerpt && <p className="web-home-item-excerpt">{row.excerpt}</p>}
                    <div className="web-home-item-meta">
                      {row.badge && <span className={`web-home-badge is-${row.badge.tone}`}>{row.badge.label}</span>}
                      <span>{row.meta}</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        {(groups.length > 0 || canEdit) && (
          <section className="web-home-links" aria-labelledby="web-home-links-title">
            <div className="web-home-head">
              <h2 id="web-home-links-title">Find your way</h2>
              {editButton("links", groups.length > 0 ? "Edit links" : "Add links")}
            </div>
            {groups.length === 0 && <p className="web-home-quiet">No links yet. Add the pages people look for most.</p>}
            {groups.map((g, gi) => (
              <div key={`${gi}:${g.title}`} className="web-home-group">
                {g.title && <h3>{g.title}</h3>}
                <div className="web-home-tiles">
                  {g.links.map(({ link, target }, li) => {
                    const tint = tileTint(link.color);
                    const body = (
                      <>
                        <span className="web-home-tile-icon" style={{ background: tint.bg, color: tint.fg }}>
                          {TILE_ICON[tileIcon(link.icon)]}
                        </span>
                        <span className="web-home-tile-label">{link.label}</span>
                      </>
                    );
                    const key = `${li}:${link.label}`;
                    if (target.kind === "app") {
                      return (
                        <a
                          key={key}
                          className="web-home-tile"
                          href={target.href}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                            e.preventDefault();
                            navigate(target.href);
                          }}
                        >
                          {body}
                        </a>
                      );
                    }
                    if (target.kind === "external") {
                      return (
                        <a key={key} className="web-home-tile" href={target.href} target="_blank" rel="noopener noreferrer">
                          {body}
                        </a>
                      );
                    }
                    return (
                      <span key={key} className="web-home-tile is-dead" aria-disabled="true">
                        {body}
                      </span>
                    );
                  })}
                </div>
              </div>
            ))}
          </section>
        )}
      </div>
      {editing && canEdit && (
        <HomeEditor
          api={api}
          orgId={orgId}
          vaultId={vault.id}
          vaultName={vault.name}
          home={settings}
          notes={notes}
          initialTab={editing}
          iconFor={(icon) => TILE_ICON[tileIcon(icon)]}
          onClose={() => setEditing(null)}
          onSaved={() => setHomeVersion((v) => v + 1)}
        />
      )}
    </div>
  );
}
