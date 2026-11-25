// App self-update, backed by the Tauri updater plugin.
//
// Released builds use the signed endpoint configured in tauri.conf.json.
//
// This module is a tiny external store so both the launch-time banner and the
// Settings → Updates tab observe one shared check/install lifecycle instead of
// each firing their own network request.
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { useSyncExternalStore } from "react";

import { bridgeManager } from "./bridge";
import { getUpdatePreferences } from "./ipc";
import { platformKind } from "./platform/current";
import { version as packageVersion } from "../../package.json";

export type UpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "available"; version: string; notes?: string; date?: string }
  | { phase: "downloading"; version: string; downloaded: number; total: number }
  | { phase: "installing"; version: string }
  | { phase: "uptodate" }
  | { phase: "error"; message: string };

/** Where a person can fetch the installer by hand when the in-app install fails. */
export const RELEASES_PAGE = "https://github.com/jwm-axoni/noam-releases/releases/latest";

/**
 * Upper bound on one download+install. The plugin only reports progress once
 * the first chunk arrives, so without a bound a stalled connection left the
 * wall on "Install Update" forever, with no error and no way out.
 */
export const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

let pending: Update | null = null;
let state: UpdateState = { phase: "idle" };
const listeners = new Set<() => void>();

function setState(next: UpdateState) {
  state = next;
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function getSnapshot() {
  return state;
}

/** React hook: current update lifecycle state, shared app-wide. */
export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Ask the endpoint whether a newer version exists. Returns true if one is
 * available (and stashes it for `installUpdate`). Safe to call anywhere — in a
 * non-bundled dev build the updater is unavailable and this resolves to an
 * `error` state rather than throwing.
 */
export async function checkForUpdate(): Promise<boolean> {
  try {
    setState({ phase: "checking" });
    const update = await check();
    if (update) {
      pending = update;
      setState({
        phase: "available",
        version: update.version,
        notes: update.body || undefined,
        date: update.date || undefined,
      });
      return true;
    }
    pending = null;
    setState({ phase: "uptodate" });
    return false;
  } catch (e) {
    setState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/**
 * Download + install the update discovered by `checkForUpdate`, then relaunch
 * into the new version. Progress is reflected in the shared state.
 */
export async function installUpdate(): Promise<void> {
  // The Update handle can be gone (a re-check in flight, a reloaded webview):
  // re-discover rather than returning silently, which read as a dead button.
  if (!pending && !(await checkForUpdate())) return;
  const update = pending;
  if (!update) return;
  // Stash the version/notes now — the Update object dies with this process, and
  // the next boot reads the stash back to show the "Updated to vX" banner.
  try {
    localStorage.setItem(
      JUST_UPDATED_KEY,
      JSON.stringify({ version: update.version, notes: update.body ?? null }),
    );
  } catch {
    // Storage full/blocked: the update still proceeds, only the banner is lost.
  }
  let total = 0;
  let downloaded = 0;
  // Show the download as started the moment it is asked for: the first event
  // only arrives with the first chunk, and until then the wall looked untouched.
  setState({ phase: "downloading", version: update.version, downloaded, total });
  try {
    await update.downloadAndInstall((event) => {
      switch (event.event) {
        case "Started":
          total = event.data.contentLength ?? 0;
          downloaded = 0;
          setState({ phase: "downloading", version: update.version, downloaded, total });
          break;
        case "Progress":
          downloaded += event.data.chunkLength;
          setState({ phase: "downloading", version: update.version, downloaded, total });
          break;
        case "Finished":
          setState({ phase: "installing", version: update.version });
          break;
      }
    }, { timeout: INSTALL_TIMEOUT_MS });
    // The user clicks Install & Restart mid-session with a note open, so flush
    // the bridge's debounced disk write first — same rule as the ⌘R reload
    // path. A no-op when nothing is open.
    try {
      await bridgeManager.currentBridge()?.flushEgest();
    } catch (e) {
      console.error("flush before update relaunch failed", e);
    }
    // New bytes are in place; restart into them. On macOS this quits and
    // relaunches; on Windows the installer hands off to the new process.
    await relaunch();
  } catch (e) {
    console.error("update install failed", e);
    setState({ phase: "error", message: e instanceof Error ? e.message : String(e) });
  }
}

/** The running app's version (from tauri.conf.json), for display. */
export function currentVersion(): Promise<string> {
  // The browser build has no tauri.conf.json behind it; same version string.
  if (platformKind() !== "desktop") return Promise.resolve(packageVersion);
  return getVersion();
}

/**
 * Updates are REQUIRED: is the app currently blocked behind one?
 *
 * True for every live stage of an update — discovered, downloading, installing.
 * The `error` phase is deliberately NOT blocking on its own: a failed background
 * CHECK (offline launch, dev build without the updater) must never wall off the
 * app. The gate component latches the version once it has seen `available`, so
 * an error *during the install* keeps the wall up with a retry instead of
 * silently letting a known-stale build back in.
 */
export function isUpdateBlocking(state: UpdateState): boolean {
  return (
    state.phase === "available" ||
    state.phase === "downloading" ||
    state.phase === "installing"
  );
}

// ---------------------------------------------------------------------------
// The post-restart "Updated to vX" banner.
//
// The handoff problem: by the time the new version is running, the Update
// object (and its release notes) died with the old process. So installUpdate
// writes the stash just before download/relaunch, and it's read back on the
// next boot — if the running version matches the stashed one, the update
// landed and the banner shows its notes; if not (install failed, or a newer
// hop), it's stale and dropped.
// ---------------------------------------------------------------------------

const JUST_UPDATED_KEY = "context.justUpdated";

interface JustUpdated {
  version: string;
  notes: string | null;
}

/**
 * Background check, no install: when a newer version exists it lands the shared
 * state in `available`, which App's UpdateBanner renders as "Install & Restart".
 * The install itself is always a user click (the banner or Settings → Updates) —
 * a mid-session relaunch the user didn't ask for proved too disruptive. Callers
 * treat this as fire-and-forget from launch AND from the poll; every failure
 * lands in the `error` phase (surfaced only in Settings → Updates — an offline
 * launch is not an event).
 */
export async function backgroundUpdateCheck(): Promise<void> {
  // The web build is updated by its server, not by the desktop updater.
  if (platformKind() !== "desktop") return;
  // Skip a tick that fires while a check or a user-initiated download/install
  // is in flight. An `available` state is NOT skipped: re-checking keeps a
  // long-running app's banner current if an even newer version ships.
  if (
    state.phase === "checking" ||
    state.phase === "downloading" ||
    state.phase === "installing"
  ) {
    return;
  }
  // Respect the per-user "automatically check for updates" toggle and any
  // managed IT policy. The manual checkForUpdate() path (the Settings button)
  // is deliberately NOT gated — a user can always ask. If preferences can't be
  // read (a dev build without the command), fall through to the historic check.
  try {
    const prefs = await getUpdatePreferences();
    // A locked policy wins in BOTH directions: locked+enabled forces checks on
    // even if the user opted out; locked+disabled forces them off. The stored
    // user preference is consulted only when the policy is unlocked.
    const autoCheck = prefs.managed.locked ? prefs.managed.enabled : prefs.autoCheckEnabled;
    if (!autoCheck) {
      return;
    }
  } catch {
    // Ignore: keep the default launch/poll behaviour.
  }
  await checkForUpdate();
}

/**
 * The update we just restarted into, if that is what happened — else null.
 * Non-destructive: the banner clears the stash on dismiss via
 * {@link clearJustUpdated}, so an un-dismissed banner survives a quit.
 */
export async function justUpdatedTo(): Promise<JustUpdated | null> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(JUST_UPDATED_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const stash = JSON.parse(raw) as JustUpdated;
    if (!stash?.version) throw new Error("bad stash");
    const running = await getVersion();
    if (running === stash.version) return stash;
    // Stale: the install never landed, or we've since hopped past it.
    clearJustUpdated();
    return null;
  } catch {
    clearJustUpdated();
    return null;
  }
}

/** Forget the just-updated stash (the banner was dismissed). */
export function clearJustUpdated(): void {
  try {
    localStorage.removeItem(JUST_UPDATED_KEY);
  } catch {
    // Nothing to do — worst case the banner shows once more.
  }
}

/**
 * Release notes → the banner's one-liners. Keeps markdown bullet lines (and
 * plain lines) as-is minus the bullet, drops headings/blanks and the historic
 * placeholder body, and caps the list so a long release stays a glance.
 *
 * `**bold**` is unwrapped rather than rendered: the same text is the GitHub
 * release body, where emphasis reads well, and these lines land in a plain
 * `<span>` where the asterisks would just be litter.
 */
export function releaseNoteLines(notes: string | null | undefined, max = 6): string[] {
  if (!notes) return [];
  return notes
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .filter((line) => !line.startsWith("See the assets below"))
    .map((line) => line.replace(/^[-*•]\s+/, ""))
    .map((line) => line.replace(/\*\*(.+?)\*\*/g, "$1"))
    .slice(0, max);
}
