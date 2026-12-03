import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import "../styles/workspace.css";
import { AccessPanel } from "../components/AccessPanel";
import { AsyncButton } from "../components/AsyncButton";
import { Avatar } from "../components/Avatar";
import { PresencePanel } from "../components/PresencePanel";
import { VaultSettingsSection } from "../components/VaultSettingsDialog";
import { VersionPanel } from "../components/VersionPanel";
import { panelRegistry } from "../layout/panelRegistry";
import { useStore } from "../store";
import type { AccessEntry } from "../lib/accessTree";
import {
  DRAWER_TAB_LABEL,
  DRAWER_TABS,
  drawerTabNeedsNote,
  nextRovingIndex,
  trapTabTarget,
  type DrawerTab,
} from "./drawer";
import { ICON } from "./WebChrome";
import { AskMascot } from "./AskMascot";
import { SHIELD_CHECK } from "./Verification";
import { ACTIVITY_ICON } from "./PageActivity";

/** The Access panel's own shield (`AccessPanel` ICON.shield), at tab size. */
const SHIELD = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />
  </svg>
);

/** Page info: an "i" in a circle. */
const INFO = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 11v5.5M12 7.8v.2" />
  </svg>
);

/** Properties: two sliders. */
export const PROPERTIES_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4.5 8h8M16.5 8h3M4.5 16h3M11.5 16h8" />
    <circle cx="14.5" cy="8" r="2" />
    <circle cx="9.5" cy="16" r="2" />
  </svg>
);

/** Comments: a speech bubble. */
export const COMMENT_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4.5 5.5h15v10.5H9.5l-5 4z" />
  </svg>
);

/** The same icons the desktop dock uses for History and People. */
export const DRAWER_TAB_ICON: Record<DrawerTab, ReactNode> = {
  history: panelRegistry.history.icon,
  access: SHIELD,
  people: panelRegistry.presence.icon,
  ask: ICON.sparkle,
  properties: PROPERTIES_ICON,
  info: INFO,
  activity: ACTIVITY_ICON,
  comments: COMMENT_ICON,
};

export const DRAWER_PANEL_ID = "web-drawer-panel";

/** Focus already sits inside the panel's body (a box the panel focused on open). */
export function drawerBodyHasFocus(aside: Element, active: Element | null): boolean {
  if (!active) return false;
  const body = aside.querySelector(`#${DRAWER_PANEL_ID}`);
  return !!body && body !== active && body.contains(active);
}

/** The panel goes full screen at this width (web.css), and then traps focus. */
const PHONE_DRAWER_QUERY = "(max-width: 700px)";

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Arrow keys / Home / End move focus between the rail's enabled buttons. */
function onRovingKey(e: KeyboardEvent<HTMLElement>) {
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const next = nextRovingIndex(buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length, e.key);
  if (next === null) return;
  e.preventDefault();
  buttons[next].focus();
}

/**
 * The rail on the right edge: one icon per tool. Each opens its panel beside
 * the rail, or closes it when that tool is already showing. Without a note (an
 * empty vault, a note that isn't available) History is disabled; Access and
 * People still work.
 */
export function NoteRail({
  open,
  onToggle,
  hasNote = true,
  onVerify,
  verifyOpen = false,
  commentCount = 0,
}: {
  open: DrawerTab | null;
  onToggle: (tab: DrawerTab) => void;
  hasNote?: boolean;
  /** The shield that opens the note's Verification window (not a drawer tool). */
  onVerify?: () => void;
  verifyOpen?: boolean;
  /** Open comment threads on this note: the Comments button's badge. */
  commentCount?: number;
}) {
  const tabButton = (tab: DrawerTab) => (
    <button
      key={tab}
      type="button"
      disabled={!hasNote && drawerTabNeedsNote(tab)}
      className={`web-rail-btn${open === tab ? " active" : ""}`}
      aria-pressed={open === tab}
      aria-controls={open ? DRAWER_PANEL_ID : undefined}
      aria-label={tab === "comments" && commentCount > 0 ? `Comments, ${commentCount} open` : DRAWER_TAB_TITLE[tab]}
      title={DRAWER_TAB_TITLE[tab]}
      data-drawer-toggle={tab}
      onClick={() => onToggle(tab)}
    >
      {DRAWER_TAB_ICON[tab]}
      {tab === "comments" && commentCount > 0 && hasNote && (
        <span className="web-rail-count" aria-hidden="true">
          {commentCount > 99 ? "99+" : commentCount}
        </span>
      )}
    </button>
  );
  return (
    <div
      className="web-rail"
      role="toolbar"
      aria-label="Note tools"
      aria-orientation="vertical"
      onKeyDown={onRovingKey}
    >
      {DRAWER_TABS.filter((t) => t !== "comments").map(tabButton)}
      {onVerify && (
        <button
          type="button"
          className={`web-rail-btn${verifyOpen ? " active" : ""}`}
          aria-haspopup="dialog"
          aria-label="Verification"
          title="Verification"
          data-verify-toggle=""
          onClick={onVerify}
        >
          {SHIELD_CHECK}
        </button>
      )}
      {tabButton("comments")}
    </div>
  );
}

/** The panel's heading and the rail's tooltip: History is about this note. */
export const DRAWER_TAB_TITLE: Record<DrawerTab, string> = {
  history: "Version history",
  access: DRAWER_TAB_LABEL.access,
  people: DRAWER_TAB_LABEL.people,
  ask: DRAWER_TAB_LABEL.ask,
  properties: DRAWER_TAB_LABEL.properties,
  info: DRAWER_TAB_LABEL.info,
  activity: DRAWER_TAB_LABEL.activity,
  comments: DRAWER_TAB_LABEL.comments,
};

/**
 * One slim panel beside the rail with the desktop's own History, Access or
 * People panel: a plain title and a close button, nothing else. At phone width
 * it covers the screen (web.css) and keeps Tab inside it.
 */
export function NoteDrawer({
  ready,
  tab,
  onClose,
  docId,
  notePath,
  vaultId,
  canManage,
  accessEntries,
  ask,
  info,
  activity,
  properties,
  comments,
}: {
  /** The store has been bound to this vault (role known); the panels wait for it. */
  ready: boolean;
  tab: DrawerTab;
  onClose: () => void;
  /** The open note; `null` when there is none (History is then unavailable). */
  docId: string | null;
  notePath: string | null;
  vaultId: string;
  canManage: boolean;
  /** The reader's own tree, for Access when the server's structure isn't fetched (non-managers). */
  accessEntries: readonly AccessEntry[];
  /** The Ask tab's panel (it needs no store binding, so it shows before `ready`). */
  ask?: ReactNode;
  /** The Page info tab's panel (no store binding either). */
  info?: ReactNode;
  /** The Activity tab's panel (no store binding either). */
  activity?: ReactNode;
  /** The Properties tab's panel (no store binding either). */
  properties?: ReactNode;
  /** The Comments tab's panel (no store binding either). */
  comments?: ReactNode;
}) {
  const asideRef = useRef<HTMLElement>(null);
  const headingId = `web-drawer-title-${tab}`;

  // Focus moves into the panel when it opens or switches tool, so the keyboard
  // (and a screen reader) lands on what was just opened. A panel that already
  // put focus somewhere inside itself keeps it: a child's effect runs before
  // this one, so the new-comment box focused by Comment on a selection would
  // otherwise lose its focus to the heading and the first keystrokes with it.
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    if (drawerBodyHasFocus(aside, document.activeElement)) return;
    aside.querySelector<HTMLElement>(".web-drawer-title")?.focus({ preventScroll: true });
  }, [tab]);

  // Phone width: the panel covers the whole screen, so Tab stays inside it.
  const onDrawerKey = (e: KeyboardEvent) => {
    const aside = asideRef.current;
    if (e.key !== "Tab" || !aside || !aside.contains(e.target as Node)) return;
    if (!window.matchMedia(PHONE_DRAWER_QUERY).matches) return;
    const items = [...aside.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.tabIndex >= 0 && el.getClientRects().length > 0,
    );
    const target = trapTabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, e.shiftKey);
    if (target === null) return;
    e.preventDefault();
    items[target].focus();
  };

  return (
    <aside
      className="web-drawer"
      aria-labelledby={headingId}
      data-tab={tab}
      ref={asideRef}
      onKeyDown={onDrawerKey}
    >
      <header className="web-drawer-head">
        <h2 className="web-drawer-title" id={headingId} tabIndex={-1}>
          {tab === "ask" ? (
            <>
              {/* The person's helper (the owner's call in PR #263), small and still. */}
              <span className="web-drawer-title-icon is-mascot">
                <AskMascot size={18} still />
              </span>
              Ask
              {docId && <span className="web-drawer-title-sub"> · on this page</span>}
            </>
          ) : tab === "info" ? (
            <>
              <span className="web-drawer-title-icon is-muted">{INFO}</span>
              {DRAWER_TAB_TITLE.info}
            </>
          ) : tab === "activity" ? (
            <>
              <span className="web-drawer-title-icon is-muted">{ACTIVITY_ICON}</span>
              {DRAWER_TAB_TITLE.activity}
            </>
          ) : tab === "properties" ? (
            <>
              <span className="web-drawer-title-icon is-muted">{PROPERTIES_ICON}</span>
              {DRAWER_TAB_TITLE.properties}
            </>
          ) : tab === "comments" ? (
            <>
              <span className="web-drawer-title-icon">{COMMENT_ICON}</span>
              {DRAWER_TAB_TITLE.comments}
            </>
          ) : (
            DRAWER_TAB_TITLE[tab]
          )}
        </h2>
        <button type="button" className="icon-btn web-drawer-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m7 7 10 10M17 7 7 17" />
          </svg>
        </button>
      </header>
      <div className="web-drawer-body" id={DRAWER_PANEL_ID} role="region" aria-labelledby={headingId}>
        {tab === "ask" && ask}
        {tab === "info" && info}
        {tab === "activity" && activity}
        {tab === "properties" && properties}
        {tab === "comments" && comments}
        {!ready && tab !== "ask" && tab !== "info" && tab !== "activity" && tab !== "properties" && tab !== "comments" && (
          <div className="muted version-panel-empty">Loading…</div>
        )}
        {ready && tab === "history" && docId && <HistoryTab key={docId} docId={docId} onClose={onClose} />}
        {ready && tab === "access" && (
          <AccessPanel
            canManage={canManage}
            vaultId={vaultId}
            focusId={docId}
            entries={accessEntries}
            noteFirst
          />
        )}
        {ready && tab === "people" && (
          <>
            <PresencePanel
              instanceId="web:presence"
              vaultKey={vaultId}
              vaultEpoch={0}
              activeNotePath={notePath}
              visible
              compact={false}
              quiet
              onOpenNote={() => {}}
              onRequestClose={onClose}
            />
            <div className="web-drawer-members">
              <VaultSettingsSection
                section="members"
                isSynced
                canManage={canManage}
                activeOrgName={null}
                onNavigate={() => {}}
              />
            </div>
          </>
        )}
      </div>
    </aside>
  );
}

/**
 * Who is signed in, and Sign out. The vault menu shows it; the screens with no
 * vault to open (no vaults yet, a vault that isn't yours, a failed load) show
 * it under their message.
 */
export function DrawerAccountRow({
  user,
  onSignOut,
}: {
  user: { name: string; email: string };
  onSignOut: () => Promise<void>;
}) {
  return (
    <>
      <span className="web-drawer-account">
        <Avatar label={user.name || user.email} />
        <span className="web-drawer-account-text">
          <strong>{user.name || user.email}</strong>
          {user.name && <span className="muted"> · {user.email}</span>}
        </span>
      </span>
      <AsyncButton className="link-btn" onClick={onSignOut}>
        Sign out
      </AsyncButton>
    </>
  );
}

/** History: the desktop VersionPanel over this note's server versions. */
function HistoryTab({ docId, onClose }: { docId: string; onClose: () => void }) {
  useEffect(() => {
    void useStore.getState().openVersionPanel(docId);
    return () => useStore.getState().closeVersionPanel();
  }, [docId]);
  return <VersionPanel onRequestClose={onClose} />;
}
