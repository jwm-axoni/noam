import { SHIELD_FILLED } from "./VerifiedShield";
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { OrgHome, WhatsNewFilter, WhatsNewItem } from "../lib/homeTypes";
import { indexBlobs, onBlobSettled, resolveWebAsset, UNAVAILABLE_ASSET } from "./blobAssets";
import {
  featuredCards,
  featuredMeta,
  feedRows,
  isFilterUnsupported,
  newsRow,
  tileTint,
  visibleFeedTabs,
  type FeaturedCard,
  type FeedIcon,
  type NewsRow,
} from "./homeModel";
import { noteHref, vaultKey, type HomeSubPage, type WebVault } from "./routes";

// Home's Featured cards, News list and Recent changes feed, shared by Home
// itself and by its three own pages ("See all", "All news", "Recent changes").
// Their look on Home is the Serenity refresh's (PR 2): elevated cards with a
// Verified pill and one grouped News card on the desktop (option A), a list
// with thumbnails and News by date below 700 px (option B).

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

export const MEGAPHONE = stroke(<path d="M4 10v4h3l7 4V6l-7 4zM17 9.5a3.5 3.5 0 0 1 0 5" />);
const CHEVRON = stroke(<path d="m9.5 6 6 6-6 6" />);

const FEED_ICON: Record<FeedIcon, ReactNode> = {
  approved: SHIELD_FILLED,
  doc: stroke(<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20zM14 3.5v4h4" />),
};

/** An in-app link that keeps cmd/ctrl/shift-click and middle-click for the browser. */
export function inApp(navigate: (to: string) => void, href: string) {
  return (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(href);
  };
}

/**
 * Image covers live in a vault's blob store, so the cards that have one ask
 * for each such vault's blob list once. Presets need nothing.
 */
export function useCoverImages(
  api: ApiClient,
  cards: readonly Pick<FeaturedCard, "docId" | "vaultId" | "cover">[],
): ReadonlyMap<string, string> {
  const vaultIds = useMemo(
    () => [...new Set(cards.filter((c) => c.cover.kind === "image").map((c) => c.vaultId))].sort(),
    [cards],
  );
  const vaultKeyList = vaultIds.join("\n");
  const [indexes, setIndexes] = useState<ReadonlyMap<string, ReadonlyMap<string, string>>>(new Map());
  useEffect(() => {
    let cancelled = false;
    for (const id of vaultIds) {
      api.listVaultBlobs(id).then(
        (blobs) => !cancelled && setIndexes((prev) => new Map(prev).set(id, indexBlobs(blobs))),
        (e) => console.warn("[home] cover images unavailable", e),
      );
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, vaultKeyList]);
  // A host that fetches blobs itself (the Mac app) answers each cover later.
  const [blobsSettled, setBlobsSettled] = useState(0);
  useEffect(() => onBlobSettled(() => setBlobsSettled((n) => n + 1)), []);
  return useMemo(() => {
    const out = new Map<string, string>();
    for (const c of cards) {
      if (c.cover.kind !== "image") continue;
      const r = resolveWebAsset({ index: indexes.get(c.vaultId) ?? null, documentPath: "", source: c.cover.src });
      // "" is still loading and `data:,` failed: neither is a picture to draw.
      if (r.kind === "url" && r.url && r.url !== UNAVAILABLE_ASSET) out.set(c.docId, r.url);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, indexes, blobsSettled]);
}

export function FeaturedCardView({
  card,
  href,
  imageUrl,
  navigate,
}: {
  card: FeaturedCard;
  href: string;
  imageUrl: string | null;
  navigate: (to: string) => void;
}) {
  const cover = card.cover;
  const meta = featuredMeta(card);
  return (
    <a className="web-home-card" href={href} onClick={inApp(navigate, href)}>
      <span
        className={`web-home-card-cover${cover.kind === "plain" || (cover.kind === "image" && !imageUrl) ? " is-plain" : ""}`}
        style={cover.kind === "preset" ? { background: cover.background } : undefined}
        aria-hidden="true"
      >
        {cover.kind === "image" && imageUrl && (
          <img src={imageUrl} alt="" style={{ objectPosition: `50% ${cover.y}%` }} loading="lazy" />
        )}
      </span>
      <span className="web-home-card-body">
        <span className="web-home-card-title">{card.title}</span>
        {card.excerpt && <span className="web-home-card-excerpt">{card.excerpt}</span>}
        <span className="web-home-card-foot">
          {/* The desktop card names the team (else the owner); the phone's row reads "team · owner". */}
          <span className="web-home-card-team">{card.team ?? card.owner?.name ?? ""}</span>
          {meta && <span className="web-home-card-meta">{meta}</span>}
          {card.verified && (
            <span className="web-home-verified" title="Verified">
              {SHIELD_FILLED}
              <span className="web-home-verified-word">Verified</span>
            </span>
          )}
        </span>
      </span>
    </a>
  );
}

export function FeaturedGrid({
  api,
  cards,
  vault,
  vaults,
  navigate,
  className,
}: {
  api: ApiClient;
  cards: readonly FeaturedCard[];
  vault: WebVault;
  vaults: readonly WebVault[];
  navigate: (to: string) => void;
  className: string;
}) {
  const images = useCoverImages(api, cards);
  return (
    <div className={className}>
      {cards.map((c) => (
        <FeaturedCardView
          key={c.key}
          card={c}
          href={noteHref(vaultKey(vaults.find((v) => v.id === c.vaultId) ?? vault), c.docId)}
          imageUrl={images.get(c.docId) ?? null}
          navigate={navigate}
        />
      ))}
    </div>
  );
}

/**
 * News posts. On Home (`grouped`) one elevated card of rows, a chevron on a
 * post that opens something and the whole row its link; below 700 px a short
 * date column on the left. The All news page keeps its tinted megaphones.
 */
export function NewsList({
  rows,
  navigate,
  grouped = false,
}: {
  rows: readonly NewsRow[];
  navigate: (to: string) => void;
  grouped?: boolean;
}) {
  return (
    <ul className={`web-home-list web-home-news${grouped ? " is-grouped" : ""}`}>
      {rows.map((row) => {
        const tint = tileTint(row.tint);
        const title =
          row.open?.kind === "app" ? (
            <a href={row.open.href} onClick={inApp(navigate, row.open.href)}>
              <strong>{row.title}</strong>
            </a>
          ) : row.open?.kind === "external" ? (
            <a href={row.open.href} target="_blank" rel="noopener noreferrer">
              <strong>{row.title}</strong>
            </a>
          ) : (
            <strong>{row.title}</strong>
          );
        return (
          <li key={row.key} className={`web-home-item${row.open ? " is-link" : ""}`}>
            {grouped && (
              <span className="web-home-news-date" aria-hidden="true">
                {row.date}
              </span>
            )}
            <span className="web-home-item-icon" style={grouped ? undefined : { background: tint.bg, color: tint.fg }}>
              {MEGAPHONE}
            </span>
            <div className="web-home-item-body">
              <div className="web-home-item-title">{title}</div>
              {row.body && <p className="web-home-item-excerpt">{row.body}</p>}
              <div className="web-home-item-meta">
                <span className="web-home-news-meta">{row.meta}</span>
                {grouped && row.team && <span className="web-home-news-team">{row.team}</span>}
              </div>
            </div>
            {grouped && row.open && (
              <span className="web-home-news-chevron" aria-hidden="true">
                {CHEVRON}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

type FeedState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: WhatsNewItem[] };

/** Every page change this person can open, newest first: the old "What's new", moved off Home. */
function RecentChanges({
  api,
  vault,
  vaults,
  navigate,
}: {
  api: ApiClient;
  vault: WebVault;
  vaults: readonly WebVault[];
  navigate: (to: string) => void;
}) {
  const orgId = vault.organizationId;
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
  const rows = useMemo(() => (feed.status === "ready" ? feedRows(feed.items, Date.now()) : []), [feed]);
  const tabs = visibleFeedTabs(unsupported);
  return (
    <>
      {tabs.length > 1 && (
        <div className="web-home-tabs web-home-page-tabs" role="tablist" aria-label="Show">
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
      {feed.status === "loading" && <p className="web-home-quiet">Loading…</p>}
      {feed.status === "error" && <p className="web-home-quiet">Couldn't load recent changes: {feed.message}</p>}
      {feed.status === "ready" && rows.length === 0 && (
        <p className="web-home-quiet">{filter === "approved" ? "Nothing has been verified lately." : "No changes yet."}</p>
      )}
      {rows.length > 0 && (
        <ul className="web-home-list">
          {rows.map((row) => {
            const href = noteHref(vaultKey(vaults.find((v) => v.id === row.open.vaultId) ?? vault), row.open.docId);
            return (
              <li key={row.key} className={`web-home-item tone-${row.icon}`}>
                <span className="web-home-item-icon">{FEED_ICON[row.icon]}</span>
                <div className="web-home-item-body">
                  <div className="web-home-item-title">
                    <a href={href} onClick={inApp(navigate, href)}>
                      <strong>{row.title}</strong>
                    </a>
                    {row.verb && <span> {row.verb}</span>}
                  </div>
                  {row.excerpt && <p className="web-home-item-excerpt">{row.excerpt}</p>}
                  <div className="web-home-item-meta">
                    {row.badge && (
                      <span className={`web-home-badge is-${row.badge.tone}`}>
                        {row.badge.tone === "approved" && SHIELD_FILLED}
                        {row.badge.label}
                      </span>
                    )}
                    <span>{row.meta}</span>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

const PAGE_TITLE: Record<HomeSubPage, string> = {
  featured: "Featured",
  news: "News",
  recent: "Recent changes",
};

export function homeSubPageLabel(page: HomeSubPage): string {
  return PAGE_TITLE[page];
}

/** "See all", "All news" and "Recent changes": Home's own pages. */
export function HomeSubPageView({
  page,
  api,
  vault,
  vaults,
  navigate,
}: {
  page: HomeSubPage;
  api: ApiClient;
  vault: WebVault;
  vaults: readonly WebVault[];
  navigate: (to: string) => void;
}) {
  const orgId = vault.organizationId;
  const [home, setHome] = useState<{ status: "loading" } | { status: "error" } | { status: "ready"; home: OrgHome }>({
    status: "loading",
  });
  useEffect(() => {
    if (page === "recent") return;
    let cancelled = false;
    setHome({ status: "loading" });
    api.getOrgHome(orgId).then(
      (h) => !cancelled && setHome({ status: "ready", home: h }),
      (e) => {
        console.warn("[home] settings fetch failed", e);
        if (!cancelled) setHome({ status: "error" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, page]);
  const cards = useMemo(() => (home.status === "ready" ? featuredCards(home.home.featured) : []), [home]);
  const news = useMemo(
    () => (home.status === "ready" ? home.home.news.map((p) => newsRow(p, vaults, vault)) : []),
    [home, vaults, vault],
  );
  const lede =
    page === "featured"
      ? `Pages ${vault.name} admins put on Home, in the order they set.`
      : page === "news"
        ? `Posts from ${vault.name} admins, newest first. The latest three are on Home.`
        : `Every page change across ${vault.name} that you can open, newest first.`;
  return (
    <div className="web-home web-home-page">
      <div className="web-home-page-head">
        <h1>{PAGE_TITLE[page]}</h1>
        <p>{lede}</p>
      </div>
      <div>
        {page === "recent" ? (
          <RecentChanges api={api} vault={vault} vaults={vaults} navigate={navigate} />
        ) : home.status === "loading" ? (
          <p className="web-home-quiet">Loading…</p>
        ) : home.status === "error" ? (
          <p className="web-home-quiet">Couldn't load Home.</p>
        ) : page === "featured" ? (
          cards.length === 0 ? (
            <p className="web-home-quiet">Nothing is featured yet.</p>
          ) : (
            <FeaturedGrid api={api} cards={cards} vault={vault} vaults={vaults} navigate={navigate} className="web-home-cards is-grid" />
          )
        ) : news.length === 0 ? (
          <p className="web-home-quiet">No news yet.</p>
        ) : (
          <NewsList rows={news} navigate={navigate} />
        )}
      </div>
    </div>
  );
}
