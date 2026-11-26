import { Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode, type TouchEvent } from "react";
import { lazyPanel, panelRegistry } from "../../layout/panelRegistry";
import { PANEL_TYPES, type PanelType } from "../../layout/types";
import { MOBILE_OPEN_PANEL_EVENT, MOBILE_PANEL_HOMES, panelsAt } from "../../lib/mobilePanels";
import type { ShellMode } from "../../lib/shellMode";
import { useStore } from "../../store";
import { AccountMenu } from "../AccountMenu";
import { VaultSheet, openVaultSheet } from "../vaults/VaultSheet";
import { LazyAvatar } from "../Face";
import { requestSearchInputFocus } from "../searchFocus";
import { focusActiveNoteEnd } from "../../lib/editor/activeView";
import { holdKeyboard, releaseKeyboard } from "../../lib/keyboardHold";
import { noteLabel } from "../../lib/notePath";
import { ErrorBoundary } from "../ErrorBoundary";
import "./mobile.css";

/**
 * The phone shell: the same app, laid out for an iPhone (and the iPhone Duo).
 *
 * `document` is what the desktop puts in its center column — the open note's
 * editor, or Home when no note is open — so the editor, the md↔CRDT bridge and
 * sync are untouched; only the chrome around them changes. Every dock panel
 * is reached through `MOBILE_PANEL_HOMES` (`lib/mobilePanels.ts`) and rendered
 * with the same `PanelBodyProps` the dock gives it.
 *
 * Panel instance ids are `mobile:<type>`. They have no layout-store entry, so
 * panels that persist per-instance state there (People's collapsed sections)
 * simply keep it for the session.
 */
const PANEL_COMPONENTS = Object.fromEntries(
  PANEL_TYPES.map((type) => [type, lazyPanel(type)]),
) as Record<PanelType, ReturnType<typeof lazyPanel>>;

type SheetKind = "ask-sheet" | "note-info" | "more";

const SHEET_TITLES: Record<SheetKind, string> = {
  "ask-sheet": "Ask",
  "note-info": "Note info",
  more: "More",
};

export interface MobileShellProps {
  mode: Exclude<ShellMode, "desktop">;
  vaultKey: string;
  vaultEpoch: number;
  document: ReactNode;
}

function Icon({ children, size = 22 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const ICON_HOME = <path d="M4 11l8-7 8 7v9a1 1 0 01-1 1h-5v-6h-4v6H5a1 1 0 01-1-1z" />;
const ICON_ASK = <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />;
const ICON_NEW_NOTE = <><path d="M12 20h8" /><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z" /></>;
const ICON_INFO = <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></>;
const ICON_MORE = <><circle cx="5.5" cy="12" r="1.3" fill="currentColor" /><circle cx="12" cy="12" r="1.3" fill="currentColor" /><circle cx="18.5" cy="12" r="1.3" fill="currentColor" /></>;
const ICON_GEAR = <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 00.3 1.8l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.8-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.8.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.8 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.8l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.8.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.8-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.8V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z" /></>;
const ICON_CLOSE = <path d="M6 6l12 12M18 6L6 18" />;
const ICON_SIDEBAR = <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>;
const ICON_INSPECTOR = <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>;

/** Settings is the same dialog the desktop opens; `AccountMenu` owns it. */
function openSettings() {
  window.dispatchEvent(new Event("noam:open-settings"));
}

/**
 * The bottom of the side panel, like Obsidian's: your profile and the vault
 * you're in (tap it for sign-in and Vaults) and a gear for Settings.
 * `AccountMenu` mounts headless here because it owns the Settings and
 * sign-in dialogs; it stays mounted while the panel is closed, and the dialogs
 * portal to <body>.
 */
function VaultFooter() {
  return (
    <div className="mobile-drawer-foot">
      <div className="mobile-drawer-account">
        <ProfileButton />
        <AccountMenu headless />
      </div>
      <button type="button" className="mobile-round-btn" aria-label="Settings" onClick={openSettings}>
        <Icon size={20}>{ICON_GEAR}</Icon>
      </button>
    </div>
  );
}

/**
 * Who you are and the vault you're in; opens the profile sheet, whose first
 * page leads on to Vaults.
 */
function ProfileButton() {
  const vault = useStore((s) => s.vault);
  const switching = useStore((s) => s.switchingVault);
  const session = useStore((s) => s.session);
  const signedIn = useStore((s) => s.authStatus === "signed-in") && session != null;
  const vaultName = switching?.name ?? vault?.name ?? "No workspace open";
  const who = signedIn ? session.user.name || session.user.email : "Not signed in";
  return (
    <button
      type="button"
      className="identity-bar mobile-vault-button"
      aria-haspopup="dialog"
      aria-label={`Profile and workspaces. ${who}, workspace ${vaultName}`}
      onClick={() => openVaultSheet()}
    >
      {signedIn ? (
        <LazyAvatar label={who} image={session.user.image} />
      ) : (
        <span className="vh-swatch" aria-hidden="true">
          <Icon size={20}>
            <circle cx="12" cy="8" r="4" />
            <path d="M4 21a8 8 0 0 1 16 0" />
          </Icon>
        </span>
      )}
      <span className="identity-meta">
        <span className="identity-line1">{vaultName}</span>
        <span className="identity-line2">{switching ? "Switching…" : who}</span>
      </span>
      <span className="mobile-vault-chevron" aria-hidden="true">
        <Icon size={16}>
          <path d="M8 10l4-4 4 4M8 14l4 4 4-4" />
        </Icon>
      </span>
    </button>
  );
}

/**
 * A horizontal swipe on an element: `onLeft` / `onRight` past 60px, and
 * mostly sideways so a scroll never counts. With `edge`, only a swipe that
 * starts within that many px of the screen's left edge counts.
 */
function useSwipe({ onLeft, onRight, edge }: { onLeft?: () => void; onRight?: () => void; edge?: number }) {
  const start = useRef<{ x: number; y: number } | null>(null);
  return {
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0];
      start.current = edge != null && t.clientX > edge ? null : { x: t.clientX, y: t.clientY };
    },
    onTouchEnd: (e: TouchEvent) => {
      const from = start.current;
      start.current = null;
      const t = e.changedTouches[0];
      if (!from || !t) return;
      const dx = t.clientX - from.x;
      const dy = t.clientY - from.y;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (dx < 0) onLeft?.();
      else onRight?.();
    },
  };
}

/**
 * A tap on the blank page under a short note focuses the note at its end, the
 * way a notes app does. The note column is only as tall as its text, so that
 * page is outside CodeMirror, and taps there did nothing.
 */
function focusNoteFromBlank(e: MouseEvent<HTMLDivElement>) {
  const target = e.target as Element;
  if (!target.closest(".editor-wrap") && target !== e.currentTarget) return;
  if (target.closest(".cm-editor, button, input, textarea, select, a, [role='button'], [contenteditable]")) return;
  focusActiveNoteEnd();
}

/** Route `requestMobilePanel` calls to the shell's own opener. */
function useOpenPanelRequests(open: (type: PanelType) => void) {
  useEffect(() => {
    const onRequest = (event: Event) => {
      const type = (event as CustomEvent<PanelType>).detail;
      if (type in MOBILE_PANEL_HOMES) open(type);
    };
    window.addEventListener(MOBILE_OPEN_PANEL_EVENT, onRequest);
    return () => window.removeEventListener(MOBILE_OPEN_PANEL_EVENT, onRequest);
  }, [open]);
}

function PanelBody({
  type,
  vaultKey,
  vaultEpoch,
  onOpenNote,
  onRequestClose,
}: {
  type: PanelType;
  vaultKey: string;
  vaultEpoch: number;
  onOpenNote: (path: string) => void;
  onRequestClose: () => void;
}) {
  const activeNotePath = useStore((s) => s.openNote?.path ?? null);
  // The dock loads history when its tab opens (App's history effect), but
  // these `mobile:*` panels have no layout tab, so the shell loads it here.
  const historyDocId = useStore((s) => {
    if (type !== "history") return null;
    const path = s.openNote?.path;
    return path && s.syncEnabled ? (s.docIdByPath[path] ?? null) : null;
  });
  useEffect(() => {
    if (!historyDocId) return;
    void useStore.getState().openVersionPanel(historyDocId);
    return () => useStore.getState().closeVersionPanel();
  }, [historyDocId]);
  const Body = PANEL_COMPONENTS[type];
  return (
    <div className="mobile-panel-body" data-panel-type={type}>
      <ErrorBoundary label={panelRegistry[type].label} resetKeys={[type, activeNotePath]}>
        <Suspense fallback={<div className="mobile-panel-loading">Loading…</div>}>
          <Body
            instanceId={`mobile:${type}`}
            vaultKey={vaultKey}
            vaultEpoch={vaultEpoch}
            activeNotePath={activeNotePath}
            visible
            compact
            onOpenNote={onOpenNote}
            onRequestClose={onRequestClose}
          />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}

/** A row of segment buttons; the panels a sheet or column holds. */
function Segments({
  types,
  active,
  onPick,
  label,
}: {
  types: PanelType[];
  active: PanelType;
  onPick: (type: PanelType) => void;
  label: string;
}) {
  return (
    <div className="mobile-segments" role="tablist" aria-label={label}>
      {types.map((type) => (
        <button
          key={type}
          type="button"
          role="tab"
          aria-selected={type === active}
          className={`mobile-segment${type === active ? " on" : ""}`}
          onClick={() => onPick(type)}
        >
          {panelRegistry[type].label}
        </button>
      ))}
    </div>
  );
}

/**
 * Pin the shell to the part of the screen the keyboard leaves visible. iOS
 * does not shrink the layout viewport for the keyboard (or its input bar); it
 * scrolls the whole page up instead, which pushed the top bar under the clock.
 * So the shell takes `visualViewport`'s height, the page is held at scroll 0,
 * and `keyboard-open` on <html> lets the tab bar step aside while typing.
 */
function useVisualViewportLock(): void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const sync = () => {
      root.style.setProperty("--mobile-vh", `${vv.height}px`);
      // Anything taller than a stray rounding gap is the keyboard or its bar.
      root.classList.toggle("keyboard-open", window.innerHeight - vv.height > 40);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    window.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      window.removeEventListener("scroll", sync);
      root.style.removeProperty("--mobile-vh");
      root.classList.remove("keyboard-open");
    };
  }, []);
}

export function MobileShell(props: MobileShellProps) {
  useVisualViewportLock();
  return props.mode === "phone-regular" ? <RegularShell {...props} /> : <CompactShell {...props} />;
}

/** iPhone and folded Duo: a slide-out side panel, full-screen views, bottom sheets. */
function CompactShell({ vaultKey, vaultEpoch, document }: MobileShellProps) {
  const vault = useStore((s) => s.vault);
  const openNote = useStore((s) => s.openNote);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerPanel, setDrawerPanel] = useState<PanelType>("files");
  const [view, setView] = useState<PanelType | null>(null);
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [sheetPanel, setSheetPanel] = useState<PanelType>("ask");

  const openSheet = (kind: SheetKind) => {
    setSheet(kind);
    if (kind !== "more") setSheetPanel(panelsAt(kind, "compact")[0]);
  };
  const openDrawer = (panel?: PanelType) => {
    if (panel === "search") requestSearchInputFocus();
    if (panel) setDrawerPanel(panel);
    setSheet(null);
    setDrawerOpen(true);
  };
  const openNoteAt = (path: string) => {
    void useStore.getState().openNoteByPath(path);
    setDrawerOpen(false);
    setView(null);
    setSheet(null);
  };
  const shared = { vaultKey, vaultEpoch, onOpenNote: openNoteAt };
  // The file tree and search open notes through the store, not `onOpenNote`,
  // so follow the store: a note opened from the side panel brings it forward.
  const openPath = openNote?.path ?? null;
  const [seenPath, setSeenPath] = useState(openPath);
  if (openPath !== seenPath) {
    setSeenPath(openPath);
    if (openPath) {
      if (drawerOpen) setDrawerOpen(false);
      if (view) setView(null);
    }
  }
  useOpenPanelRequests((type) => {
    const home = MOBILE_PANEL_HOMES[type].compact;
    if (home === "drawer") {
      openDrawer(type);
    } else if (home === "more") {
      setDrawerOpen(false);
      setView(type);
      setSheet(null);
    } else {
      setDrawerOpen(false);
      setSheet(home);
      setSheetPanel(type);
    }
  });
  const swipe = useSwipe({ onLeft: () => setDrawerOpen(false) });
  const edgeSwipe = useSwipe({ onRight: () => openDrawer(), edge: 24 });

  // One top bar everywhere (Home, a note, Tasks, Calendar…): the round
  // side-panel button, Home when away from it, and the note-actions pill. A
  // view used to get a "< Back" bar instead, which left no way into the side
  // panel and so no way from Tasks straight to Calendar.
  const awayFromHome = view != null || openNote != null;
  const topBar = (
    <div className="mobile-bar floating">
      <button
        type="button"
        className="mobile-round-btn"
        aria-label="Open sidebar"
        aria-expanded={drawerOpen}
        onClick={() => openDrawer()}
      >
        <Icon size={20}>{ICON_SIDEBAR}</Icon>
      </button>
      {awayFromHome ? (
        <button
          type="button"
          className="mobile-round-btn"
          aria-label="Home"
          onClick={() => {
            setView(null);
            useStore.getState().closeNote();
          }}
        >
          <Icon size={20}>{ICON_HOME}</Icon>
        </button>
      ) : null}
      {view ? (
        <span className="mobile-bar-title floating-title">{panelRegistry[view].label}</span>
      ) : null}
      <span className="mobile-bar-spacer" />
      <div className="mobile-pill">
        <button
          type="button"
          className="mobile-icon-btn"
          aria-label="New note"
          onClick={() => {
            holdKeyboard();
            void useStore.getState().createNoteIn("").then((path) => {
              if (!path) releaseKeyboard();
            });
          }}
        >
          <Icon size={20}>{ICON_NEW_NOTE}</Icon>
        </button>
        <button type="button" className="mobile-icon-btn" aria-label="Ask" onClick={() => openSheet("ask-sheet")}>
          <Icon size={20}>{ICON_ASK}</Icon>
        </button>
        <button type="button" className="mobile-icon-btn" aria-label="More" onClick={() => openSheet("more")}>
          <Icon size={20}>{ICON_MORE}</Icon>
        </button>
      </div>
    </div>
  );

  let body: ReactNode;
  if (view) {
    body = (
      <>
        {topBar}
        <div className="mobile-view-body" {...edgeSwipe}>
          <PanelBody type={view} {...shared} onRequestClose={() => setView(null)} />
        </div>
      </>
    );
  } else {
    body = (
      <>
        {topBar}
        <div className="mobile-document" {...edgeSwipe} onClick={focusNoteFromBlank}>
          {document}
        </div>
      </>
    );
  }

  const moreRows: Array<{ key: string; label: string; icon: ReactNode; run: () => void }> = [
    { key: "search", label: "Search", icon: panelRegistry.search.icon, run: () => openDrawer("search") },
    ...(openNote
      ? [{ key: "note-info", label: "Note info", icon: <Icon>{ICON_INFO}</Icon>, run: () => openSheet("note-info") }]
      : []),
    ...panelsAt("more", "compact").map((type) => ({
      key: type,
      label: panelRegistry[type].label,
      icon: panelRegistry[type].icon,
      run: () => {
        setView(type);
        setSheet(null);
      },
    })),
    { key: "settings", label: "Settings", icon: <Icon>{ICON_GEAR}</Icon>, run: () => { setSheet(null); openSettings(); } },
  ];

  return (
    <div className={`mobile-shell compact${drawerOpen ? " drawer-open" : ""}`}>
      <div className="mobile-main" inert={drawerOpen}>
        {body}
      </div>
      <div className="mobile-drawer-scrim" aria-hidden="true" onClick={() => setDrawerOpen(false)} />
      <aside
        className={`mobile-drawer${drawerOpen ? " open" : ""}`}
        aria-label="Sidebar"
        aria-hidden={!drawerOpen}
        inert={!drawerOpen}
        {...swipe}
      >
        {/* No vault-name header: the footer names the vault, so the files
            switch and the tree start at the very top. */}
        <div className="mobile-drawer-head">
          <Segments
            types={panelsAt("drawer", "compact")}
            active={drawerPanel}
            onPick={(type) => {
              // Picking Search means typing next: focus its field.
              if (type === "search") requestSearchInputFocus();
              setDrawerPanel(type);
            }}
            label="Sidebar"
          />
          <span className="mobile-bar-spacer" />
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label="Close sidebar"
            onClick={() => setDrawerOpen(false)}
          >
            <Icon size={20}>{ICON_SIDEBAR}</Icon>
          </button>
        </div>
        {/* Only while open: a closed drawer has nothing to show, and Search
            would otherwise sit there holding focus behind the note. */}
        {drawerOpen ? (
          <PanelBody type={drawerPanel} {...shared} onRequestClose={() => setDrawerOpen(false)} />
        ) : (
          <div className="mobile-panel-body" />
        )}
        {/* The views as one row of icons, in thumb reach above the vault:
            the files and their tools get the top of the panel. */}
        <nav className="mobile-sidebar-nav mobile-view-icons" aria-label="Views">
          <button
            type="button"
            className={`mobile-view-icon${!view && !openNote ? " on" : ""}`}
            aria-label="Home"
            aria-current={!view && !openNote ? "page" : undefined}
            onClick={() => {
              setView(null);
              setDrawerOpen(false);
              useStore.getState().closeNote();
            }}
          >
            <Icon size={22}>{ICON_HOME}</Icon>
          </button>
          {panelsAt("more", "compact").map((type) => (
            <button
              key={type}
              type="button"
              className={`mobile-view-icon${view === type ? " on" : ""}`}
              aria-label={panelRegistry[type].label}
              aria-current={view === type ? "page" : undefined}
              onClick={() => {
                setView(type);
                setDrawerOpen(false);
              }}
            >
              {panelRegistry[type].icon}
            </button>
          ))}
        </nav>
        <VaultFooter />
      </aside>
      {sheet && (
        <div className="mobile-sheet-scrim" onClick={() => setSheet(null)}>
          <div
            className={`mobile-sheet${sheet === "more" ? " fit" : ""}`}
            role="dialog"
            aria-modal="true"
            aria-label={SHEET_TITLES[sheet]}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mobile-sheet-grip" aria-hidden="true" />
            <div className="mobile-sheet-head">
              {sheet === "more" ? (
                <span className="mobile-bar-title start">{openNote?.title ?? vault?.name ?? "Noam"}</span>
              ) : (
                <Segments
                  types={panelsAt(sheet, "compact")}
                  active={sheetPanel}
                  onPick={setSheetPanel}
                  label={SHEET_TITLES[sheet]}
                />
              )}
              <button type="button" className="mobile-icon-btn" aria-label="Close" onClick={() => setSheet(null)}>
                <Icon size={18}>{ICON_CLOSE}</Icon>
              </button>
            </div>
            {sheet === "more" ? (
              <ul className="mobile-views-list">
                {moreRows.map((row) => (
                  <li key={row.key}>
                    <button type="button" className="mobile-views-row" onClick={row.run}>
                      <span className="mobile-tab-icon">{row.icon}</span>
                      {row.label}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <PanelBody type={sheetPanel} {...shared} onRequestClose={() => setSheet(null)} />
            )}
          </div>
        </div>
      )}
      <VaultSheet onSwitched={() => setDrawerOpen(false)} />
    </div>
  );
}

/** Unfolded Duo (and iPad): sidebar + note + an optional right column. */
function RegularShell({ vaultKey, vaultEpoch, document }: MobileShellProps) {
  const vault = useStore((s) => s.vault);
  const openNote = useStore((s) => s.openNote);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarPanel, setSidebarPanel] = useState<PanelType>("files");
  const [center, setCenter] = useState<PanelType | null>(null);
  const [right, setRight] = useState<PanelType | null>(null);

  const openNoteAt = (path: string) => {
    void useStore.getState().openNoteByPath(path);
    setCenter(null);
  };
  const shared = { vaultKey, vaultEpoch, onOpenNote: openNoteAt };
  // Tapping the panel already showing closes the column; any other switches to it.
  const toggleRight = (type: PanelType) => setRight((cur) => (cur === type ? null : type));
  useOpenPanelRequests((type) => {
    const home = MOBILE_PANEL_HOMES[type].regular;
    if (home === "sidebar") {
      setSidebarOpen(true);
      setSidebarPanel(type);
    } else if (home === "right") {
      setRight(type);
    } else {
      setCenter(type);
    }
  });

  return (
    <div className={`mobile-shell regular${sidebarOpen ? "" : " no-sidebar"}${right ? " with-right" : ""}`}>
      {/* Hidden rather than unmounted: its footer's AccountMenu owns Settings. */}
      <aside className="mobile-sidebar" aria-label="Sidebar" hidden={!sidebarOpen}>
        <div className="mobile-bar">
          <span className="mobile-bar-title start">{vault?.name ?? "Noam"}</span>
          <span className="mobile-bar-spacer" />
          <button type="button" className="mobile-icon-btn" aria-label="Hide sidebar" onClick={() => setSidebarOpen(false)}>
            <Icon size={20}>{ICON_SIDEBAR}</Icon>
          </button>
        </div>
        <nav className="mobile-sidebar-nav" aria-label="Views">
          <button
            type="button"
            className={`mobile-nav-row${!center && !openNote ? " on" : ""}`}
            onClick={() => {
              setCenter(null);
              useStore.getState().closeNote();
            }}
          >
            <span className="mobile-tab-icon">
              <Icon size={18}>{ICON_HOME}</Icon>
            </span>
            Home
          </button>
          {panelsAt("center", "regular").map((type) => (
            <button
              key={type}
              type="button"
              className={`mobile-nav-row${center === type ? " on" : ""}`}
              onClick={() => setCenter(type)}
            >
              <span className="mobile-tab-icon">{panelRegistry[type].icon}</span>
              {panelRegistry[type].label}
            </button>
          ))}
        </nav>
        <Segments
          types={panelsAt("sidebar", "regular")}
          active={sidebarPanel}
          onPick={setSidebarPanel}
          label="Sidebar"
        />
        <PanelBody type={sidebarPanel} {...shared} onRequestClose={() => setSidebarOpen(false)} />
        <VaultFooter />
      </aside>
      <main className="mobile-center">
        <div className="mobile-bar">
          {!sidebarOpen && (
            <button type="button" className="mobile-icon-btn" aria-label="Show sidebar" onClick={() => setSidebarOpen(true)}>
              <Icon size={20}>{ICON_SIDEBAR}</Icon>
            </button>
          )}
          <span className="mobile-bar-title start">
            {center ? panelRegistry[center].label : openNote ? noteLabel(openNote.path) : "Home"}
          </span>
          <span className="mobile-bar-spacer" />
          {openNote && !center && (
            <button
              type="button"
              className="mobile-icon-btn"
              aria-label="Note info"
              aria-pressed={right != null && right !== "ask"}
              onClick={() => toggleRight("backlinks")}
            >
              <Icon size={20}>{ICON_INSPECTOR}</Icon>
            </button>
          )}
          <button
            type="button"
            className="mobile-icon-btn"
            aria-label="Ask"
            aria-pressed={right === "ask"}
            onClick={() => toggleRight("ask")}
          >
            <Icon size={20}>{ICON_ASK}</Icon>
          </button>
        </div>
        {center ? (
          <PanelBody type={center} {...shared} onRequestClose={() => setCenter(null)} />
        ) : (
          <div className="mobile-document" onClick={focusNoteFromBlank}>{document}</div>
        )}
      </main>
      {right && (
        <aside className="mobile-right" aria-label="Note panels">
          <div className="mobile-sheet-head">
            <Segments types={panelsAt("right", "regular")} active={right} onPick={setRight} label="Note panels" />
            <button type="button" className="mobile-icon-btn" aria-label="Close" onClick={() => setRight(null)}>
              <Icon size={18}>{ICON_CLOSE}</Icon>
            </button>
          </div>
          <PanelBody type={right} {...shared} onRequestClose={() => setRight(null)} />
        </aside>
      )}
      <VaultSheet />
    </div>
  );
}
