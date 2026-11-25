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
  enabledDrawerTabs,
  nextDrawerTab,
  nextRovingIndex,
  trapTabTarget,
  type DrawerTab,
} from "./drawer";

/** The Access panel's own shield (`AccessPanel` ICON.shield), at tab size. */
const SHIELD = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />
  </svg>
);

/** The same icons the desktop dock uses for History and People. */
export const DRAWER_TAB_ICON: Record<DrawerTab, ReactNode> = {
  history: panelRegistry.history.icon,
  access: SHIELD,
  people: panelRegistry.presence.icon,
};

const tabId = (tab: DrawerTab) => `web-drawer-tab-${tab}`;
export const DRAWER_PANEL_ID = "web-drawer-panel";

/** The drawer goes full screen at this width (web.css), and then traps focus. */
const PHONE_DRAWER_QUERY = "(max-width: 700px)";

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Arrow keys / Home / End move focus between a row's enabled buttons. */
function onRovingKey(e: KeyboardEvent<HTMLElement>) {
  const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const next = nextRovingIndex(buttons.indexOf(document.activeElement as HTMLButtonElement), buttons.length, e.key);
  if (next === null) return;
  e.preventDefault();
  buttons[next].focus();
}

/**
 * The icons beside the note title (Option B): each opens the drawer on its
 * tab, or closes it when that tab is already showing. Without a note (an
 * empty vault, a note that isn't available) History is disabled; Access,
 * People and the drawer's footer (account, Sign out) still work.
 */
export function NoteDrawerToggles({
  open,
  onToggle,
  hasNote = true,
}: {
  open: DrawerTab | null;
  onToggle: (tab: DrawerTab) => void;
  hasNote?: boolean;
}) {
  return (
    <div className="web-note-tools" role="toolbar" aria-label="Note tools" onKeyDown={onRovingKey}>
      {DRAWER_TABS.map((tab) => (
        <button
          key={tab}
          type="button"
          disabled={!hasNote && drawerTabNeedsNote(tab)}
          className={`icon-btn${open === tab ? " active" : ""}`}
          aria-pressed={open === tab}
          aria-controls={open ? DRAWER_PANEL_ID : undefined}
          aria-label={tab === "history" ? "Version history" : DRAWER_TAB_LABEL[tab]}
          title={tab === "history" ? "Version history" : DRAWER_TAB_LABEL[tab]}
          data-drawer-toggle={tab}
          onClick={() => onToggle(tab)}
        >
          {DRAWER_TAB_ICON[tab]}
        </button>
      ))}
    </div>
  );
}

/**
 * One right-side drawer with the desktop's own History, Access and People
 * panels, plus the account row and Sign out in its footer.
 */
export function NoteDrawer({
  ready,
  tab,
  onSelect,
  onClose,
  docId,
  notePath,
  vaultId,
  canManage,
  accessEntries,
  user,
  onSignOut,
}: {
  /** The store has been bound to this vault (role known); the tabs wait for it. */
  ready: boolean;
  tab: DrawerTab;
  onSelect: (tab: DrawerTab) => void;
  onClose: () => void;
  /** The open note; `null` when there is none (History is then disabled). */
  docId: string | null;
  notePath: string | null;
  vaultId: string;
  canManage: boolean;
  /** The reader's own tree, for Access when the server's structure isn't fetched (non-managers). */
  accessEntries: readonly AccessEntry[];
  user: { name: string; email: string };
  onSignOut: () => Promise<void>;
}) {
  const tabsRef = useRef<HTMLDivElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const enabled = enabledDrawerTabs(docId !== null);

  // Focus moves into the drawer when it opens, so the keyboard can use it.
  useEffect(() => {
    tabsRef.current?.querySelector<HTMLButtonElement>(`#${tabId(tab)}`)?.focus({ preventScroll: true });
    // Only on open: switching tabs keeps focus where the person put it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onTabKey = (e: KeyboardEvent) => {
    const next = nextDrawerTab(tab, e.key, enabled);
    if (!next) return;
    e.preventDefault();
    onSelect(next);
    tabsRef.current?.querySelector<HTMLButtonElement>(`#${tabId(next)}`)?.focus();
  };

  // Phone width: the drawer covers the whole screen, so Tab stays inside it.
  const onDrawerKey = (e: KeyboardEvent) => {
    const aside = asideRef.current;
    if (e.key !== "Tab" || !aside || !aside.contains(e.target as Node)) return;
    if (!window.matchMedia(PHONE_DRAWER_QUERY).matches) return;
    // Tab stops only: the tab strip's inactive tabs (tabIndex -1) are reached with the arrows.
    const items = [...aside.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.tabIndex >= 0 && el.getClientRects().length > 0,
    );
    const target = trapTabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, e.shiftKey);
    if (target === null) return;
    e.preventDefault();
    items[target].focus();
  };

  return (
    <aside className="web-drawer" aria-label="Note tools" data-tab={tab} ref={asideRef} onKeyDown={onDrawerKey}>
      <header className="workspace-panel-header web-drawer-head">
        <div className="workspace-dock-tabs" role="tablist" aria-label="Note tools" ref={tabsRef} onKeyDown={onTabKey}>
          {DRAWER_TABS.map((t) => (
            <button
              key={t}
              id={tabId(t)}
              type="button"
              role="tab"
              aria-selected={t === tab}
              disabled={!enabled.includes(t)}
              aria-controls={DRAWER_PANEL_ID}
              tabIndex={t === tab ? 0 : -1}
              className={`workspace-dock-tab${t === tab ? " active" : ""}`}
              onClick={() => onSelect(t)}
            >
              <span className="workspace-dock-tab-icon" aria-hidden="true">
                {DRAWER_TAB_ICON[t]}
              </span>
              <span className="workspace-dock-tab-label">{DRAWER_TAB_LABEL[t]}</span>
            </button>
          ))}
        </div>
        <button type="button" className="icon-btn workspace-panel-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m7 7 10 10M17 7 7 17" />
          </svg>
        </button>
      </header>
      <div className="web-drawer-body" id={DRAWER_PANEL_ID} role="tabpanel" aria-labelledby={tabId(tab)}>
        {!ready && <div className="muted version-panel-empty">Loading…</div>}
        {ready && tab === "history" && docId && <HistoryTab key={docId} docId={docId} onClose={onClose} />}
        {ready && tab === "access" && (
          <AccessPanel canManage={canManage} vaultId={vaultId} focusId={docId} entries={accessEntries} />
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
      <footer className="web-drawer-foot">
        <DrawerAccountRow user={user} onSignOut={onSignOut} />
      </footer>
    </aside>
  );
}

/**
 * Who is signed in, and Sign out: the drawer's footer. The screens with no
 * vault to open (no vaults yet, a vault that isn't yours, a failed load) show
 * the same row under their message, since they have no note area to hang the
 * drawer on.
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
