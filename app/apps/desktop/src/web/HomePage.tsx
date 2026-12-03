import { useEffect, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ApiClient } from "../lib/api";
import type { OrgHome } from "../lib/homeTypes";
import { HomeAsk } from "./HomeAsk";
import { bannerChrome } from "./homeAskModel";
import { HomeEditor } from "./HomeEditor";
import type { EditTab, NoteChoice } from "./homeEditModel";
import { FeaturedGrid, inApp, NewsList } from "./HomeSections";
import { ICON } from "./WebChrome";
import {
  bannerFootnote,
  featuredCards,
  HOME_FEATURED_SHOWN,
  HOME_NEWS_SHOWN,
  homeDateLine,
  homeGreeting,
  newsRow,
  tileIcon,
  tileTarget,
  tileTint,
  type TileIcon,
  welcomeLine,
} from "./homeModel";
import { homeHref, noteHref, vaultKey, type WebVault } from "./routes";

// The vault's Home page (Serenity refresh, PR 2: option A "Morning Briefing"
// on the desktop, option B "Reading Room" below 700 px; parity list in
// docs/design/serenity-refresh/README.md). A welcome card greets the reader by
// the time of day and holds the Ask bar; under it Featured and News on the
// left, "Find your way" on the right. Edit home sits in the top bar (portalled
// into the slot WebApp gives it). Every word but the greeting comes from the
// server (`GET /api/orgs/:orgId/home`); a section with nothing to show is left
// out. Page changes are not listed here: they live behind the quiet "Recent
// changes" link, so nothing lands on Home by itself.

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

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
  userName,
  topBarSlot,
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
  /** The reader's name, for the greeting (their first word of it). */
  userName: string | null;
  /** The top bar's slot for Edit home; null until it is mounted (then no button). */
  topBarSlot: HTMLElement | null;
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

  const cards = useMemo(() => featuredCards(settings?.featured ?? []), [settings]);
  const news = useMemo(
    () => (settings?.news ?? []).slice(0, HOME_NEWS_SHOWN).map((p) => newsRow(p, vaults, vault)),
    [settings, vaults, vault],
  );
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
  // The greeting follows the reader's own clock; it is read once per render.
  const now = new Date();
  const line = welcomeLine(banner, unsaved, settings?.canEdit === true);
  const topEdit =
    canEdit && topBarSlot
      ? createPortal(
          <button
            type="button"
            className="web-home-edit-btn web-home-edit-top"
            data-home-edit="banner"
            onClick={() => setEditing("banner")}
          >
            {ICON.pencil}
            <span className="web-home-edit-word">{banner || !unsaved ? "Edit home" : "Set up Home"}</span>
          </button>,
          topBarSlot,
        )
      : null;

  const featuredHref = homeHref(vaultKey(vault), "featured");
  const newsHref = homeHref(vaultKey(vault), "news");
  const recentHref = homeHref(vaultKey(vault), "recent");

  return (
    <div className="web-home">
      {topEdit}
      {/* The welcome card (option A; a plain greeting below 700 px, option B):
          the greeting, one line (the admin's message, else the default
          welcome), the Ask bar and its answer. The banner's title is not drawn
          here any more; it stays in the Edit home panel. */}
      <section className={`web-home-banner web-home-welcome${askOpen ? " is-asking" : ""}`} aria-label="Welcome">
        <h1 className="web-home-greet">{homeGreeting(userName, now)}</h1>
        <p className="web-home-date">{homeDateLine(vault.name, now)}</p>
        {chrome.body && <p className={`web-home-lede${line.kind === "default" ? " is-default" : ""}`}>{line.text}</p>}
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
        <div className="web-home-main">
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
          {(cards.length > 0 || canEdit) && (
            <section className="web-home-featured" aria-labelledby="web-home-featured-title">
              <div className="web-home-head">
                <h2 id="web-home-featured-title">Featured</h2>
                {cards.length > 0 ? (
                  <a className="web-home-more" href={featuredHref} onClick={inApp(navigate, featuredHref)}>
                    See all ›
                  </a>
                ) : (
                  editButton("featured", "Feature a page")
                )}
              </div>
              {cards.length === 0 ? (
                <p className="web-home-quiet">Nothing featured yet. Pick the pages everyone should read first.</p>
              ) : (
                <FeaturedGrid
                  api={api}
                  cards={cards.slice(0, HOME_FEATURED_SHOWN)}
                  vault={vault}
                  vaults={vaults}
                  navigate={navigate}
                  className="web-home-cards"
                />
              )}
            </section>
          )}
          {(news.length > 0 || canEdit) && (
            <section className="web-home-newsbox" aria-labelledby="web-home-news-title">
              <div className="web-home-head">
                <h2 id="web-home-news-title">News</h2>
                {news.length > 0 ? (
                  <a className="web-home-more" href={newsHref} onClick={inApp(navigate, newsHref)}>
                    All news ›
                  </a>
                ) : (
                  editButton("news", "Post news")
                )}
              </div>
              {news.length === 0 ? (
                <p className="web-home-quiet">No news yet. Posts you add show here, newest first.</p>
              ) : (
                <NewsList rows={news} navigate={navigate} grouped />
              )}
            </section>
          )}
          <p className="web-home-recent is-wide">
            Every page change across the company lives in{" "}
            <a href={recentHref} onClick={inApp(navigate, recentHref)}>
              Recent changes ›
            </a>{" "}
            It never shows up here on its own.
          </p>
        </div>
        {(groups.length > 0 || canEdit) && (
          <section className="web-home-links" aria-labelledby="web-home-links-title">
            <div className="web-home-head">
              <h2 id="web-home-links-title">Find your way</h2>
              {groups.length === 0 && editButton("links", "Add links")}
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
      {/* Below 700 px the link tiles come before it, so it closes the page (shared phone mockup). */}
      <p className="web-home-recent is-narrow">
        Every page change lives in{" "}
        <a href={recentHref} onClick={inApp(navigate, recentHref)}>
          Recent changes ›
        </a>
      </p>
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
          onClose={() => {
            setEditing(null);
            // Read Home again, so reopening after a refused save (someone changed
            // it meanwhile) starts from their change, not the copy that was refused.
            setHomeVersion((v) => v + 1);
          }}
          onSaved={() => setHomeVersion((v) => v + 1)}
        />
      )}
    </div>
  );
}
