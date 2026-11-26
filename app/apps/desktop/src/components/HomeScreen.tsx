import { useEffect, useState } from "react";
import * as ipc from "../lib/ipc";
import {
  liveNotes,
  namesPhrase,
  RECENT_LIMIT,
  recentRows,
  shortcutHint,
} from "../lib/homeScreen/home";
import { platformClass } from "../lib/platform";
import { presenceV1Enabled } from "../lib/presence/flag";
import { holdKeyboard, releaseKeyboard } from "../lib/keyboardHold";
import { useShellMode } from "../lib/shellMode";
import { useStore } from "../store";
import "./home.css";

/** Past the egest (300ms) and watcher (150ms) debounces, so the index has the write. */
const REFRESH_DELAY_MS = 500;

export interface HomeScreenProps {
  /** Open (or focus) the Search panel — the same path as ⌘F. */
  onSearch: () => void;
  /** Open the workflow action picker — the same path as ⇧⌘P. */
  onRunWorkflow: () => void;
  /** Bring the Ask panel forward — the same path as ⌘J. */
  onAsk: () => void;
}

/**
 * The editor column's resting state when no note is open: the vault's name,
 * the four things you most often do next, the notes you touched last, and who
 * is live in the vault right now.
 *
 * Everything here is data the app already has. Recents come from the local
 * index (`list_recent_notes`, newest mtime first), presence from the vault
 * channel roster. It is eager (App renders it without the lazy Editor chunk),
 * so it must stay free of CodeMirror.
 */
/** Touch screens get an icon on each tile in place of the shortcut hint. */
function TileIcon({ d }: { d: string }) {
  return (
    <svg className="home-action-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function HomeScreen({ onSearch, onRunWorkflow, onAsk }: HomeScreenProps) {
  const vault = useStore((s) => s.vault);
  // A phone has no keyboard shortcuts to advertise.
  const touch = useShellMode() !== "desktop";
  const session = useStore((s) => s.session);
  const organizations = useStore((s) => s.organizations);
  const syncEnabled = useStore((s) => s.syncEnabled);
  const switching = useStore((s) => s.switchingVault);
  // `titles` is patched on every create/rename/delete; a re-read on it covers
  // the moves that the files-changed listener below would see only as paths.
  const titles = useStore((s) => s.titles);
  const peers = useStore((s) => s.vaultPresence);
  const docIdByPath = useStore((s) => s.docIdByPath);

  // Tagged with the epoch it was read for: after a vault switch the old
  // vault's rows must not render (or be clickable) while the new read runs.
  const [recent, setRecent] = useState<{ epoch: number; rows: ipc.RecentNote[] } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Bumped (debounced) on every watcher batch that touches a note, so a save
  // that changes no title — a teammate typing, an external editor — still
  // re-orders the list. The delay lets the index catch up with the write.
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let timer: number | undefined;
    let unlisten: (() => void) | undefined;
    let live = true;
    void ipc
      .onFilesChanged((changes) => {
        if (!changes.some((c) => /\.(md|html?)$/i.test(c.path))) return;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setRevision((r) => r + 1), REFRESH_DELAY_MS);
      })
      .then((fn) => {
        if (live) unlisten = fn;
        else fn();
      })
      .catch((e) => console.error("home: files-changed listener failed", e));
    return () => {
      live = false;
      window.clearTimeout(timer);
      unlisten?.();
    };
  }, []);

  const epoch = vault?.epoch;
  useEffect(() => {
    if (epoch == null) return;
    let live = true;
    ipc
      .listRecentNotes(RECENT_LIMIT, epoch)
      .then((rows) => {
        if (!live) return;
        setRecent({ epoch, rows });
        setNow(Date.now());
      })
      .catch((e) => {
        if (!ipc.isVaultMismatch(e)) console.error("list recent notes failed", e);
      });
    return () => {
      live = false;
    };
  }, [epoch, titles, revision]);

  // Keep "5 min ago" honest while the screen sits open.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  if (!vault) return null;

  const activeOrg = organizations.find((o) => o.id === session?.activeOrganizationId) ?? null;
  // Same naming rule as the sidebar header: name the vault whose folder is open.
  const name = switching?.name ?? (syncEnabled && activeOrg ? activeOrg.name : vault.name);
  const isMac = platformClass() === "macos";
  const rows = recent && recent.epoch === epoch ? recentRows(recent.rows, now) : null;
  const live = syncEnabled && presenceV1Enabled() ? liveNotes(peers, docIdByPath) : [];
  const open = (path: string) => void useStore.getState().openNoteByPath(path);

  return (
    <div className="home-screen">
      <div className="home-inner">
        <header className="home-head">
          <h1 className="home-title">{name}</h1>
          {/* The tiles under the title already say it on a touch screen. */}
          {!touch && (
            <p className="home-sub">
              Select a note, or press {shortcutHint("N", isMac)} to create one.
            </p>
          )}
        </header>

        <div className="home-actions">
          <button
            type="button"
            className="home-action"
            onClick={() => {
              // On a touch screen the new note's title should come up ready to
              // type, which needs the keyboard raised inside this tap.
              if (touch) holdKeyboard();
              void useStore.getState().createNoteIn("").then((path) => {
                if (!path) releaseKeyboard();
              });
            }}
          >
            {touch && <TileIcon d="M12 5v14M5 12h14" />}
            <span>New note</span>
            {!touch && <kbd>{shortcutHint("N", isMac)}</kbd>}
          </button>
          <button type="button" className="home-action" onClick={onSearch}>
            {touch && <TileIcon d="M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4" />}
            <span>Search notes</span>
            {!touch && <kbd>{shortcutHint("F", isMac)}</kbd>}
          </button>
          <button type="button" className="home-action" onClick={onRunWorkflow}>
            {touch && <TileIcon d="M13 3L5 14h6l-1 7 8-11h-6l1-7z" />}
            <span>Run a workflow</span>
            {!touch && <kbd>{shortcutHint("P", isMac, true)}</kbd>}
          </button>
          <button type="button" className="home-action" onClick={onAsk}>
            {touch && <TileIcon d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />}
            <span>Ask about this workspace</span>
            {!touch && <kbd>{shortcutHint("J", isMac)}</kbd>}
          </button>
        </div>

        {rows && (
          <section className="home-recent" aria-labelledby="home-recent-cap">
            <h2 id="home-recent-cap" className="home-cap">
              Recent
            </h2>
            {rows.length === 0 ? (
              <p className="home-empty">No notes yet. Create one to get started.</p>
            ) : (
              <ul className="home-list">
                {rows.map((r) => (
                  <li key={r.path}>
                    <button type="button" className="home-row" onClick={() => open(r.path)}>
                      <span className="home-row-name">{r.label}</span>
                      <span className="home-row-meta">
                        {[r.folder, r.when].filter(Boolean).join(" · ")}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {live.length > 0 && (
          <div className="home-live" aria-label="Live now">
            {live.map((n) => (
              <button
                key={n.path}
                type="button"
                className="home-live-card"
                onClick={() => open(n.path)}
              >
                <span className="home-live-dot" aria-hidden="true" />
                <span>
                  {namesPhrase(n.names)} {n.names.length === 1 ? "is" : "are"} in{" "}
                  <span className="home-live-note">{n.label}</span> now
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
