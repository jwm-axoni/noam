// The Mac app running the browser shell's screens (the "web screens + Folders"
// plan). Everything a tab gets from being served by the server, this supplies:
//
// - the server: the address saved on this Mac (`authManager`, the same
//   per-device setting the classic app uses), asked for on first sign-in;
// - the session: the bearer token in the OS keychain, never a cookie, so the
//   same `ApiClient` (`authManager.api`) carries it on every call;
// - the host: hash routes, links on the server's address, outside URLs in the
//   default browser (`createHashHost`);
// - images: fetched once with the token and drawn from object URLs, because a
//   webview at `tauri://localhost` cannot load `/api/blobs/…` by itself;
// - notes on disk: each vault's folder on this Mac, kept current by the classic
//   sync engine, and the open note edited through the desktop's own bridge so
//   it lands in its `.md` file and opens offline (`./localVaultTauri`,
//   provided to the screens as `LocalNotesContext`);
// - Ask on this Mac (`localAsk`): the person's own Claude Code or Codex
//   answering a note's Ask, chosen under Your settings › Connections;
// - folders: the sidebar's Folders section (`macFolders`), told where this
//   workspace's folder is on this Mac (`localMacFolders`, over the same seam).
//
// - folders on this Mac (`macFolders.local`, picked options A + C): any folder
//   opened in Noam with no server (`LocalFolderApp`), while the workspace
//   screens step aside; the classic store holds that folder with sync off.
//
// - updates: the classic app's launch check, poll and required-update wall
//   (`components/UpdateGate`).
//
// These screens are the Mac app's default since 0.1.71 (`desktopShell.ts`).

import { Toasts } from "../components/Toasts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getRecentVaults, pickFolder, type RecentVault } from "../lib/ipc";
import { readOrgVaults, useStore } from "../store";
import { LocalFolderApp } from "./LocalFolderApp";
import { LOCAL_FOLDER_KEY, planOpenFolder, recentLocalFolders } from "./localFolderModel";
import type { LocalFolderEntry, MacLocalFolders } from "./macFolders";
import { authManager } from "../lib/auth/authManager";
import { normalizeServerUrl } from "../lib/auth/serverChoice";
import { writeServerChoice } from "../lib/prefs";
import { currentPlatform } from "../lib/platform/current";
import { serverFailureMessage } from "../components/serverFailureMessage";
import { startUpdatePolling, UpdateGate } from "../components/UpdateGate";
import { installMenuActions, SHELL_INDEPENDENT_MENU_ACTIONS } from "../menu/menuActions";
import { bridgeManager } from "../lib/bridge";
import { setBlobLoader } from "./blobAssets";
import { createHashHost, interceptLinks } from "./host";
import { localMacFolders } from "./macFolders";
import { tauriLocalAsk } from "./localAsk";
import { WebApp } from "./WebApp";
import { WebSignIn } from "./WebSignIn";
import { LocalNotesContext } from "./localNotes";
import { createTauriLocalVault } from "./localVaultTauri";

let localVault: ReturnType<typeof createTauriLocalVault> | null = null;
function tauriLocalVault() {
  localVault ??= createTauriLocalVault();
  return localVault;
}

// The folders this Mac opened before (Rust's recents list), read once and again
// after each open, shared by every menu that lists them.
let recentList: RecentVault[] = [];
const recentListeners = new Set<() => void>();
function refreshRecents() {
  getRecentVaults().then(
    (list) => {
      recentList = Array.isArray(list) ? list : [];
      for (const l of [...recentListeners]) l();
    },
    () => {},
  );
}
function useRecentLocalFolders(): LocalFolderEntry[] {
  const list = useSyncExternalStore(
    (cb) => {
      recentListeners.add(cb);
      return () => recentListeners.delete(cb);
    },
    () => recentList,
  );
  return useMemo(() => recentLocalFolders(list, readOrgVaults()), [list]);
}

function readSavedFolder(): string | null {
  try {
    return localStorage.getItem(LOCAL_FOLDER_KEY) || null;
  } catch {
    return null;
  }
}
function saveFolder(path: string | null) {
  try {
    if (path) localStorage.setItem(LOCAL_FOLDER_KEY, path);
    else localStorage.removeItem(LOCAL_FOLDER_KEY);
  } catch {
    /* private storage: the folder lasts this visit */
  }
}

function errorText(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return raw ? `Couldn't open that folder: ${raw}` : "Couldn't open that folder.";
}

export function DesktopWebApp() {
  const [ready, setReady] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  // One per app, for the app's lifetime: the folder seam owns the singleton
  // sync session and bridge (a module singleton, so StrictMode's double mount
  // never makes a second one or disposes the live one).
  const local = tauriLocalVault();
  const host = useMemo(
    () =>
      createHashHost({
        serverUrl: () => authManager.getServerUrl(),
        openUrl: (url) => void currentPlatform().openUrl(url),
      }),
    [],
  );
  // A folder on this Mac open in place of the workspace screens; `switching`
  // while the classic store swaps folders (the workspace screens are unmounted
  // meanwhile, so they attach again from scratch when they come back).
  const [localFolder, setLocalFolder] = useState<string | null>(() => readSavedFolder());
  const [switching, setSwitching] = useState<string | null>(() => readSavedFolder());
  const [folderNotice, setFolderNotice] = useState<string | null>(null);
  const [userName, setUserName] = useState<string | null>(null);

  const enterFolder = useCallback(
    async (raw: string | null): Promise<string | null> => {
      const plan = planOpenFolder(raw, readOrgVaults());
      if (plan.kind === "cancelled") return null;
      if (plan.kind === "workspace") return plan.message;
      setSwitching(plan.path);
      try {
        // Stop the workspace folder's sync before the store holds another folder.
        await local.detach();
        await useStore.getState().openLocalVault(plan.path);
      } catch (e) {
        saveFolder(null);
        setLocalFolder(null);
        setSwitching(null);
        return errorText(e);
      }
      saveFolder(plan.path);
      void authManager
        .currentSession()
        .then((s) => setUserName(s?.user.name || s?.user.email || null), () => {});
      setLocalFolder(plan.path);
      setFolderNotice(null);
      setSwitching(null);
      refreshRecents();
      return null;
    },
    [local],
  );

  const leaveFolder = useCallback(() => {
    useStore.getState().closeNote();
    saveFolder(null);
    setLocalFolder(null);
  }, []);

  const localFolders = useMemo<MacLocalFolders>(
    () => ({
      useRecents: useRecentLocalFolders,
      pick: async () => enterFolder(await pickFolder()),
      open: (path) => enterFolder(path),
    }),
    [enterFolder],
  );
  const macFolders = useMemo(() => ({ ...localMacFolders(), local: localFolders }), [localFolders]);
  useEffect(() => refreshRecents(), []);
  const localAsk = useMemo(() => tauriLocalAsk(), []);

  // `web.css` keys the macOS title-bar strip off this (a Mac browser tab has
  // the same `data-platform`, but no traffic lights over its page).
  useEffect(() => {
    document.documentElement.setAttribute("data-host", "desktop");
    return () => document.documentElement.removeAttribute("data-host");
  }, []);

  // New releases: the same launch check, 15-minute poll and required-update
  // wall as the classic app, or this shell would never hear of one.
  useEffect(() => startUpdatePolling(), []);

  // The native menu bar dispatches every item as a `noam:menu-action`; these
  // screens serve the ones that need no classic store or editor (zoom and its
  // ⌘= / ⌘- / ⌘0 keys, force reload, full screen, help). The rest stay inert.
  useEffect(
    () =>
      installMenuActions(
        {
          closeActiveTab: () => {},
          reload: async () => {
            try {
              await bridgeManager.currentBridge()?.flushEgest();
            } catch {
              // Best-effort: notes are already on disk.
            }
            window.location.reload();
          },
        },
        { only: SHELL_INDEPENDENT_MENU_ACTIONS },
      ),
    [],
  );

  // Links the shell's own handlers leave to the browser (an outside URL, a
  // cmd-click, `target="_blank"`) go through the host here instead.
  useEffect(() => interceptLinks(host), [host]);

  useEffect(() => {
    setBlobLoader((id) => authManager.api.downloadBlobFile(id));
    let cancelled = false;
    // Restores the saved server and this Mac's token for it. A server that is
    // down answers null here too; the shell then shows sign-in, as the token
    // stays in the keychain for the next launch.
    void authManager
      .init()
      .catch(() => null)
      .finally(() => {
        if (cancelled) return;
        setServerUrl(authManager.getServerUrl());
        setReady(true);
      });
    return () => {
      cancelled = true;
      setBlobLoader(null);
    };
  }, []);

  // A folder left open at the last quit opens again (no sign-in needed for it).
  const reopened = useRef(false);
  useEffect(() => {
    if (!ready || reopened.current) return;
    reopened.current = true;
    void authManager
      .currentSession()
      .then((s) => setUserName(s?.user.name || s?.user.email || null), () => setUserName(null));
    const saved = readSavedFolder();
    if (!saved) return;
    void useStore
      .getState()
      .openLocalVault(saved)
      .then(
        () => setSwitching(null),
        () => {
          saveFolder(null);
          setLocalFolder(null);
          setSwitching(null);
        },
      );
  }, [ready]);

  // The sign-in card's `onSignedIn` for the render in flight, so "Connect"
  // can finish a sign-in when the chosen server already has a saved token.
  const signedIn = useRef<() => void>(() => {});

  // Only the newest connect may change the saved server: a slow health check
  // for an address the person has since edited must not land after it.
  const connectSeq = useRef(0);

  const connect = useCallback(async (raw: string) => {
    const seq = ++connectSeq.current;
    const url = normalizeServerUrl(raw);
    if (!url)
      throw new Error(
        "That doesn't look like a server address. Try https://notes.example.com",
      );
    try {
      await authManager.api.health(url);
    } catch (e) {
      throw new Error(serverFailureMessage(e, url));
    }
    if (seq !== connectSeq.current) return false;
    writeServerChoice("custom");
    const session = await authManager.setServerUrl(url);
    setServerUrl(authManager.getServerUrl());
    if (seq !== connectSeq.current) return false;
    if (session) signedIn.current();
    return Boolean(session);
  }, []);

  // The window has no title bar of its own (`titleBarStyle: "Overlay"`): this
  // strip is where it is dragged from, over the room `web.css` leaves for the
  // traffic lights.
  const titlebar = (
    <div
      className="web-titlebar-drag"
      data-tauri-drag-region
      aria-hidden="true"
    />
  );
  if (!ready) {
    return (
      <>
        {titlebar}
        <UpdateGate />
        <div className="booting">Loading…</div>
      </>
    );
  }
  if (switching) {
    return (
      <>
        {titlebar}
        <UpdateGate />
        <div className="booting">Opening {switching.split(/[\\/]/).filter(Boolean).pop()}…</div>
      </>
    );
  }
  if (localFolder) {
    return (
      <>
        {titlebar}
        <UpdateGate />
        <LocalFolderApp
          key={localFolder}
          path={localFolder}
          local={localFolders}
          userName={userName}
          backLabel={serverUrl ? "Back to your workspace" : "Back to sign-in"}
          onBack={leaveFolder}
          onMessage={setFolderNotice}
        />
        {/* WebApp (and its toast viewport) is unmounted here, and the bridge reports a failed
            save through lib/toast, so the folder view mounts the viewport itself. */}
        <Toasts />
        {folderNotice && (
          <div className="web-localfolder-toast" role="alert" onClick={() => setFolderNotice(null)}>
            {folderNotice}
          </div>
        )}
      </>
    );
  }
  return (
    <>
      {titlebar}
      <UpdateGate />
      <LocalNotesContext.Provider value={local}>
      <WebApp
        host={host}
        api={authManager.api}
        signOut={async () => {
          // Stop the folder's sync before the token goes: nothing may push as nobody.
          await local.detach();
          await authManager.signOut();
        }}
        macFolders={macFolders}
        localAsk={localAsk}
        renderSignIn={({ next, onSignedIn }) => {
          signedIn.current = onSignedIn;
          return (
            <WebSignIn
              api={authManager.api}
              next={next}
              desktop={{
                serverUrl,
                connect,
                signIn: async (input) => {
                  await authManager.signIn(input);
                },
                signInWithGoogle: async () => {
                  await authManager.signInWithGoogle();
                },
                onSignedIn,
              }}
            />
          );
        }}
      />
      </LocalNotesContext.Provider>
    </>
  );
}
