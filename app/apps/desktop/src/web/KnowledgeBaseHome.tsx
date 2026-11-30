// The knowledge base front page (picked option B "Wiki front page", mockups +
// parity list in docs/design/sidebar-v2/): the space's name, a search box, one
// card per section with its top pages and "See all", and what was verified
// lately. Opening a page or "See all" lands in the list beside the page,
// grouped by section. People who manage the knowledge base also add, rename
// and delete its sections here (KbSections.tsx). Every decision is in the pure
// kbHomeModel.ts.

import { SHIELD_FILLED } from "./VerifiedShield";
import { useState, type ReactNode } from "react";
import { BookOpenCheck, Search } from "lucide-react";
import type { KnowledgeBaseTree } from "../lib/api";
import type { NoteListItem } from "../lib/sidebarTypes";
import { agoFromIso } from "../components/versionFormat";
import { shownIcon } from "./iconModel";
import { kbEmptyState, kbSections, kbSubtitle, kbTitle, recentlyVerified, searchKb, sectionNames, type KbSection } from "./kbHomeModel";
import { AddSectionCard, DeleteSectionDialog, RenameSectionDialog, SectionMenu, type SectionActions } from "./KbSections";
import { Glyph, PageIcon } from "./PageIcon";
import { itemTitle } from "./sidebarModel";

export type KbHomeState =
  | { status: "loading" }
  /** The space has no knowledge base (or this person cannot see it). */
  | { status: "none" }
  | { status: "ready"; tree: KnowledgeBaseTree };

function PageLine({ item, onOpen, when }: { item: NoteListItem; onOpen: (docId: string) => void; when?: string }) {
  return (
    <button type="button" className="web-kbhome-page" onClick={() => onOpen(item.docId)}>
      <PageIcon icon={{ ...shownIcon(item.icon, item.type), color: "slate" }} />
      <span className="web-kbhome-page-name">{itemTitle(item.relPath)}</span>
      {when ? (
        <span className="web-kbhome-page-when">{when}</span>
      ) : (
        item.approval === "approved" && (
          <span className="web-list-shield" aria-label="Verified">
            {SHIELD_FILLED}
          </span>
        )
      )}
    </button>
  );
}

function SectionCard({
  section,
  menu,
  onOpen,
  onSeeAll,
}: {
  section: KbSection;
  /** The card's ⋯ menu, for someone who manages the sections. */
  menu?: ReactNode;
  onOpen: (docId: string) => void;
  onSeeAll: (section: KbSection) => void;
}) {
  return (
    <section className="web-kbhome-card" aria-label={section.name}>
      <header>
        <span className="web-kbhome-card-icon">
          <Glyph id={section.icon} />
        </span>
        <h2>{section.name}</h2>
        {section.count > 0 && (
          <span className="web-kbhome-card-count">
            {section.count} {section.count === 1 ? "page" : "pages"}
          </span>
        )}
        {menu}
      </header>
      {section.count === 0 ? (
        <p className="web-kbhome-quiet web-kbhome-card-empty">No pages yet.</p>
      ) : (
        <>
          <ul>
            {section.top.map((it) => (
              <li key={it.docId}>
                <PageLine item={it} onOpen={onOpen} />
              </li>
            ))}
          </ul>
          <button type="button" className="web-kbhome-seeall" onClick={() => onSeeAll(section)}>
            See all {section.count}
          </button>
        </>
      )}
    </section>
  );
}

export function KnowledgeBaseHome({
  state,
  spaceName,
  spaceKind,
  isAdmin,
  setupBusy,
  onSetup,
  onNewPage,
  manage,
  onOpenPage,
  onSeeAll,
}: {
  state: KbHomeState;
  spaceName: string;
  spaceKind: "company" | "team";
  /** Owners and admins may set up a knowledge base that does not exist yet. */
  isAdmin: boolean;
  setupBusy: boolean;
  onSetup: () => void;
  /** A new page in the knowledge base; null for someone who only reads it. */
  onNewPage: (() => void) | null;
  /** Add, rename and delete sections; null for everyone who does not manage this knowledge base. */
  manage: SectionActions | null;
  onOpenPage: (docId: string) => void;
  onSeeAll: (section: KbSection) => void;
}) {
  const [query, setQuery] = useState("");
  const [renaming, setRenaming] = useState<KbSection | null>(null);
  const [deleting, setDeleting] = useState<KbSection | null>(null);
  const now = Date.now();
  const tree = state.status === "ready" ? state.tree : null;
  // A section with no page yet shows only to the people who manage the knowledge base.
  const sections = tree ? kbSections(tree, { withEmpty: manage !== null }) : [];
  const taken = tree ? sectionNames(tree) : [];
  const pages = tree ? tree.pages.length : 0;
  const recent = tree ? recentlyVerified(tree) : [];
  const results = tree ? searchKb(tree, query) : [];
  const searching = query.trim() !== "";
  // The cards show with pages, and for a manager even before the first page (to add sections).
  const showCards = tree !== null && (pages > 0 || manage !== null || sections.length > 0);
  const empty =
    state.status === "loading" || pages > 0
      ? null
      : kbEmptyState({ hasKb: state.status === "ready", isAdmin, writes: onNewPage !== null, spaceKind });

  return (
    <div className="web-kbhome">
      <div className="web-kbhome-head">
        <div className="web-kbhome-inner">
          <h1>
            <span className="web-kbhome-mark">
              <BookOpenCheck aria-hidden="true" />
            </span>
            {kbTitle(spaceName)}
          </h1>
          <p className="web-kbhome-sub">{kbSubtitle(spaceKind, pages, sections.length)}</p>
          {tree && pages > 0 && (
            <div className="web-kbhome-search">
              <label>
                <Search aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  placeholder="Search the knowledge base…"
                  aria-label="Search the knowledge base"
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && results[0]) onOpenPage(results[0].docId);
                    if (e.key === "Escape") setQuery("");
                  }}
                />
              </label>
              {searching && (
                <div className="web-kbhome-results" role="region" aria-label="Search results" aria-live="polite">
                  {results.length === 0 ? (
                    <p className="web-kbhome-quiet">No page in the knowledge base matches “{query.trim()}”.</p>
                  ) : (
                    <ul>
                      {results.map((it) => (
                        <li key={it.docId}>
                          <button type="button" className="web-kbhome-result" onClick={() => onOpenPage(it.docId)}>
                            <PageIcon icon={shownIcon(it.icon, it.type)} />
                            <span className="web-kbhome-result-text">
                              <span className="web-kbhome-page-name">{itemTitle(it.relPath)}</span>
                              {it.excerpt && <span className="web-kbhome-result-excerpt">{it.excerpt}</span>}
                            </span>
                            <span className="web-kbhome-result-section">{it.section}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="web-kbhome-body">
        <div className="web-kbhome-inner">
          {state.status === "loading" ? (
            <p className="web-kbhome-quiet">Loading…</p>
          ) : (
            <>
              {empty && (
                <div className={`web-kbhome-empty${showCards ? " has-cards" : ""}`}>
                  <p>{empty.text}</p>
                  {empty.action === "setup" && (
                    <button type="button" className="web-btn primary-soft" disabled={setupBusy} onClick={onSetup}>
                      {setupBusy ? "Setting up…" : "Set up the knowledge base"}
                    </button>
                  )}
                  {empty.action === "new-page" && onNewPage && (
                    <button type="button" className="web-btn primary-soft" onClick={onNewPage}>
                      New page
                    </button>
                  )}
                </div>
              )}
              {showCards && (
                <div className="web-kbhome-cards">
                  {sections.map((s) => (
                    <SectionCard
                      // By its folder, so a renamed section's card (and the focus on its menu) stays put.
                      key={s.folderId ?? s.key}
                      section={s}
                      menu={
                        manage && s.folderId ? (
                          <SectionMenu section={s} onRename={() => setRenaming(s)} onDelete={() => setDeleting(s)} />
                        ) : undefined
                      }
                      onOpen={onOpenPage}
                      onSeeAll={onSeeAll}
                    />
                  ))}
                  {manage && <AddSectionCard taken={taken} onAdd={manage.add} />}
                </div>
              )}
              {recent.length > 0 && (
                <section className="web-kbhome-recent" aria-label="Recently verified">
                  <h2>Recently verified</h2>
                  <ul>
                    {recent.map((r) => (
                      <li key={r.item.docId}>
                        <PageLine item={r.item} onOpen={onOpenPage} when={agoFromIso(r.at, now)} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
        </div>
      </div>
      {manage && renaming?.folderId && (
        <RenameSectionDialog
          section={renaming}
          taken={taken}
          onRename={(name) => manage.rename(renaming.folderId!, name)}
          onClose={() => setRenaming(null)}
        />
      )}
      {manage && deleting?.folderId && (
        <DeleteSectionDialog section={deleting} onDelete={() => manage.remove(deleting.folderId!)} onClose={() => setDeleting(null)} />
      )}
    </div>
  );
}
