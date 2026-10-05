import { Suspense, useEffect, useState, type ReactNode } from "react";
import { lazyPanel, panelRegistry } from "../../layout/panelRegistry";
import { PANEL_TYPES, type PanelType } from "../../layout/types";
import { MOBILE_OPEN_PANEL_EVENT, MOBILE_PANEL_HOMES, panelsAt } from "../../lib/mobilePanels";
import type { ShellMode } from "../../lib/shellMode";
import { useStore } from "../../store";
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

type CompactTab = "home" | "files" | "search";
type SheetKind = "ask-sheet" | "note-info" | "views";

const SHEET_TITLES: Record<SheetKind, string> = {
  "ask-sheet": "Ask",
  "note-info": "Note info",
  views: "Views",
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
const ICON_BACK = <path d="M15 5l-7 7 7 7" />;
const ICON_INFO = <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></>;
const ICON_VIEWS = <><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></>;
const ICON_CLOSE = <path d="M6 6l12 12M18 6L6 18" />;
const ICON_SIDEBAR = <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>;
const ICON_INSPECTOR = <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>;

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

/** iPhone and folded Duo: tab bar, full-screen views, bottom sheets. */
function CompactShell({ vaultKey, vaultEpoch, document }: MobileShellProps) {
  const vault = useStore((s) => s.vault);
  const openNote = useStore((s) => s.openNote);
  const [tab, setTab] = useState<CompactTab>("home");
  const [view, setView] = useState<PanelType | null>(null);
  const [sheet, setSheet] = useState<SheetKind | null>(null);
  const [sheetPanel, setSheetPanel] = useState<PanelType>("ask");

  const openSheet = (kind: SheetKind) => {
    setSheet(kind);
    if (kind !== "views") setSheetPanel(panelsAt(kind, "compact")[0]);
  };
  const openNoteAt = (path: string) => {
    void useStore.getState().openNoteByPath(path);
    setTab("home");
    setView(null);
    setSheet(null);
  };
  const shared = { vaultKey, vaultEpoch, onOpenNote: openNoteAt };
  // The file tree and search open notes through the store, not `onOpenNote`,
  // so follow the store: a note opened from a tab brings the note forward.
  const openPath = openNote?.path ?? null;
  const [seenPath, setSeenPath] = useState(openPath);
  if (openPath !== seenPath) {
    setSeenPath(openPath);
    if (openPath && (tab === "files" || tab === "search")) setTab("home");
  }
  useOpenPanelRequests((type) => {
    const home = MOBILE_PANEL_HOMES[type].compact;
    if (home === "tab") {
      setTab(type as CompactTab);
      setView(null);
      setSheet(null);
    } else if (home === "views") {
      setView(type);
      setSheet(null);
    } else {
      setSheet(home);
      setSheetPanel(type);
    }
  });

  let body: ReactNode;
  if (view) {
    body = (
      <>
        <div className="mobile-bar">
          <button type="button" className="mobile-icon-btn with-label" onClick={() => setView(null)}>
            <Icon>{ICON_BACK}</Icon>Back
          </button>
          <span className="mobile-bar-title">{panelRegistry[view].label}</span>
          <span className="mobile-bar-spacer" />
        </div>
        <PanelBody type={view} {...shared} onRequestClose={() => setView(null)} />
      </>
    );
  } else if (tab === "home") {
    body = (
      <>
        <div className="mobile-bar">
          {openNote ? (
            <button
              type="button"
              className="mobile-icon-btn with-label"
              onClick={() => useStore.getState().closeNote()}
            >
              <Icon>{ICON_BACK}</Icon>Home
            </button>
          ) : (
            <span className="mobile-bar-title start">{vault?.name ?? "Noam"}</span>
          )}
          <span className="mobile-bar-spacer" />
          <button type="button" className="mobile-icon-btn" aria-label="Views" onClick={() => openSheet("views")}>
            <Icon>{ICON_VIEWS}</Icon>
          </button>
          {openNote && (
            <button type="button" className="mobile-icon-btn" aria-label="Note info" onClick={() => openSheet("note-info")}>
              <Icon>{ICON_INFO}</Icon>
            </button>
          )}
        </div>
        <div className="mobile-document">{document}</div>
      </>
    );
  } else {
    const type: PanelType = tab;
    body = (
      <>
        <h1 className="mobile-large-title">{panelRegistry[type].label}</h1>
        <PanelBody type={type} {...shared} onRequestClose={() => setTab("home")} />
      </>
    );
  }

  const tabs: Array<{ id: CompactTab; label: string; icon: ReactNode }> = [
    { id: "home", label: openNote ? "Note" : "Home", icon: ICON_HOME },
    { id: "files", label: "Files", icon: panelRegistry.files.icon },
    { id: "search", label: "Search", icon: panelRegistry.search.icon },
  ];

  return (
    <div className="mobile-shell compact">
      <div className="mobile-main">{body}</div>
      {!view && (
        <>
          <nav className="mobile-tabbar" aria-label="Main">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`mobile-tab${tab === t.id ? " on" : ""}`}
                aria-current={tab === t.id ? "page" : undefined}
                onClick={() => setTab(t.id)}
              >
                <span className="mobile-tab-icon">{t.icon}</span>
                {t.label}
              </button>
            ))}
          </nav>
          <button type="button" className="mobile-ask-fab" aria-label="Ask" onClick={() => openSheet("ask-sheet")}>
            <Icon size={24}>{ICON_ASK}</Icon>
          </button>
        </>
      )}
      {sheet && (
        <div className="mobile-sheet-scrim" onClick={() => setSheet(null)}>
          <div
            className="mobile-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={SHEET_TITLES[sheet]}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mobile-sheet-grip" aria-hidden="true" />
            <div className="mobile-sheet-head">
              {sheet === "views" ? (
                <span className="mobile-bar-title start">Views</span>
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
            {sheet === "views" ? (
              <ul className="mobile-views-list">
                {panelsAt("views", "compact").map((type) => (
                  <li key={type}>
                    <button
                      type="button"
                      className="mobile-views-row"
                      onClick={() => {
                        setView(type);
                        setSheet(null);
                      }}
                    >
                      <span className="mobile-tab-icon">{panelRegistry[type].icon}</span>
                      {panelRegistry[type].label}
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
  const toggleRight = (type: PanelType) => setRight((cur) => (cur ? null : type));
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
      {sidebarOpen && (
        <aside className="mobile-sidebar" aria-label="Sidebar">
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
        </aside>
      )}
      <main className="mobile-center">
        <div className="mobile-bar">
          {!sidebarOpen && (
            <button type="button" className="mobile-icon-btn" aria-label="Show sidebar" onClick={() => setSidebarOpen(true)}>
              <Icon size={20}>{ICON_SIDEBAR}</Icon>
            </button>
          )}
          <span className="mobile-bar-title start">
            {center ? panelRegistry[center].label : openNote?.title ?? "Home"}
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
          <div className="mobile-document">{document}</div>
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
    </div>
  );
}
