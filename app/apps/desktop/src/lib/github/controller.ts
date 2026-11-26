/**
 * GitHub vault sync, wired into the running app: sign-in state, the open
 * vault's link, and when a pass runs.
 *
 * A pass runs when a linked vault opens, ~60 s after the vault last changed on
 * disk (any writer: the editor's egest, an AI, Finder), every 5 minutes, when
 * the window regains focus (or the phone app comes back) after a while, and on
 * "Sync now". There is no background sync on iOS. One pass at a time; a
 * trigger during a pass queues exactly one more.
 *
 * Everything vault-relative is pinned to the epoch of the vault the pass
 * started in, so a vault switch mid-pass is refused by Rust rather than writing
 * one vault's repo into another vault's folder.
 */
import { create } from "zustand";
import * as ipc from "../ipc";
import { useStore } from "../../store";
import { GitHubClient, GitHubError, type GitHubRepo, type GitHubUser } from "./client";
import {
  BulkDeleteError,
  PassStoppedError,
  sync,
  summaryCount,
  type LinkState,
  type LocalIO,
  type SyncSummary,
} from "./engine";

/**
 * The Noam OAuth app's client id. Public by design (the device flow has no
 * secret), so it ships in the build; a fork or self-built app sets its own via
 * `VITE_GITHUB_CLIENT_ID`.
 */
export const GITHUB_CLIENT_ID: string =
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_GITHUB_CLIENT_ID ||
  "Ov23liZUqbBLVZwqv3ZH";
/** `repo`: private repos need it, and an OAuth app has nothing narrower. */
export const GITHUB_SCOPE = "repo";
export const TOKEN_KEY = "github:token";

const DEBOUNCE_MS = 60_000;
const INTERVAL_MS = 5 * 60_000;
const FOCUS_STALE_MS = 2 * 60_000;

export interface DeviceFlowView {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}

export type GithubStatus = "off" | "idle" | "syncing" | "error";

interface GithubState {
  /** undefined = not checked yet, null = signed out. */
  account: GitHubUser | null | undefined;
  deviceFlow: DeviceFlowView | null;
  signInError: string | null;
  link: LinkState | null;
  status: GithubStatus;
  error: string | null;
  /** The last pass stopped at the delete cap; "Sync anyway" may override. */
  bulkDelete: boolean;
}

export const useGithub = create<GithubState>(() => ({
  account: undefined,
  deviceFlow: null,
  signInError: null,
  link: null,
  status: "off",
  error: null,
  bulkDelete: false,
}));

const set = (patch: Partial<GithubState>) => useGithub.setState(patch);

async function token(): Promise<string | null> {
  try {
    return await ipc.keychainGet(TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function client(): Promise<GitHubClient | null> {
  const t = await token();
  return t ? new GitHubClient(t) : null;
}

// ---- sign-in ---------------------------------------------------------------

/**
 * Bumped whenever the saved token changes (sign-out, a finished sign-in). An
 * account check or pass that started under an older one never touches the
 * account or the token: its 401 is about a token that's already gone, and
 * deleting "the" token then would sign out the new one.
 */
let authGen = 0;

export async function refreshAccount(): Promise<void> {
  const gen = authGen;
  const gh = await client();
  if (gen !== authGen) return;
  if (!gh) {
    set({ account: null });
    return;
  }
  try {
    const account = await gh.user();
    if (gen === authGen) set({ account });
  } catch (e) {
    if (gen !== authGen) return;
    if (e instanceof GitHubError && e.status === 401) {
      await ipc.keychainDelete(TOKEN_KEY).catch(() => {});
      set({ account: null, signInError: "Your GitHub sign-in expired. Sign in again." });
    }
    // Offline: keep whatever we showed; the next refresh fixes it.
  }
}

let flowToken = 0;

/** Start the device flow: show the code, open github.com, poll until done. */
export async function signIn(): Promise<void> {
  if (!GITHUB_CLIENT_ID) {
    set({ signInError: "GitHub sign-in isn't set up in this build of Noam." });
    return;
  }
  const mine = ++flowToken;
  set({ signInError: null });
  let code: ipc.GithubDeviceCode;
  try {
    code = await ipc.githubDeviceStart(GITHUB_CLIENT_ID, GITHUB_SCOPE);
  } catch (e) {
    if (mine === flowToken) set({ signInError: String((e as Error)?.message ?? e) });
    return;
  }
  // A newer Sign in (or Cancel) superseded this one while GitHub answered.
  if (mine !== flowToken) return;
  const expiresAt = Date.now() + code.expiresIn * 1000;
  set({ deviceFlow: { userCode: code.userCode, verificationUri: code.verificationUri, expiresAt } });
  void ipc.openExternal(code.verificationUri).catch(() => {});

  let interval = Math.max(code.interval, 5);
  while (mine === flowToken && Date.now() < expiresAt) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    if (mine !== flowToken) return;
    let poll: ipc.GithubDevicePoll;
    try {
      poll = await ipc.githubDevicePoll(GITHUB_CLIENT_ID, code.deviceCode);
    } catch {
      continue; // a network blip: keep polling until the code expires
    }
    if (mine !== flowToken) {
      // Cancelled or replaced while GitHub answered: Rust holds a "done"
      // token until told, so drop it. Deleting the saved token instead would
      // take a newer sign-in's with it.
      if (poll.status === "done") await ipc.githubDeviceFinish(code.deviceCode, false).catch(() => {});
      return;
    }
    if (poll.status === "pending") continue;
    if (poll.status === "slow_down") {
      interval = poll.interval ?? interval + 5;
      continue;
    }
    set({ deviceFlow: null });
    if (poll.status === "done") {
      try {
        await ipc.githubDeviceFinish(code.deviceCode, true);
      } catch (e) {
        set({ signInError: String((e as Error)?.message ?? e) });
        return;
      }
      authGen++;
      await refreshAccount();
      kick(0);
    } else if (poll.status === "denied") {
      set({ signInError: "GitHub sign-in was cancelled." });
    } else if (poll.status === "expired") {
      set({ signInError: "That code expired. Try again." });
    } else {
      set({ signInError: poll.message ?? "GitHub sign-in failed." });
    }
    return;
  }
  if (mine === flowToken) set({ deviceFlow: null, signInError: "That code expired. Try again." });
}

export function cancelSignIn(): void {
  flowToken++;
  set({ deviceFlow: null });
}

export async function signOut(): Promise<void> {
  cancelSignIn();
  authGen++;
  await ipc.keychainDelete(TOKEN_KEY).catch(() => {});
  // The link stays: signing back in resumes syncing from the same base.
  set({ account: null, error: null });
}

// ---- link ------------------------------------------------------------------

function parseLink(raw: string | null): LinkState | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (v && v.version === 1 && v.owner && v.repo && v.branch && v.base) return v as LinkState;
  } catch {
    /* a hand-edited or truncated file: treat as unlinked */
  }
  return null;
}

let linkEpoch: number | null = null;

/** Bumped by every load and every link change: a load that a newer load,
 *  link or unlink overtook must not apply what it read. */
let loadSeq = 0;

async function loadLink(): Promise<void> {
  const vault = useStore.getState().vault;
  linkEpoch = vault?.epoch ?? null;
  const seq = ++loadSeq;
  // Drop the last vault's link now, not after the await: a pass started in
  // between would sync this vault's folder against that vault's repo.
  set({ link: null, status: "off", error: null, bulkDelete: false });
  if (!vault) return;
  const raw = await ipc.githubGetLink(vault.epoch).catch(() => null);
  if (linkEpoch !== vault.epoch || seq !== loadSeq) return;
  const link = parseLink(raw);
  set({ link, status: link ? "idle" : "off", error: null, bulkDelete: false });
  if (link) kick(3_000);
}

/**
 * Link `repo` to the vault whose epoch is `epoch`: by default the open one. A
 * caller that awaited something first (creating the repo) passes the epoch it
 * started with, so a vault opened in the meantime is never linked instead.
 */
export async function linkRepo(repo: GitHubRepo, epoch = useStore.getState().vault?.epoch): Promise<void> {
  const vault = useStore.getState().vault;
  if (!vault || vault.epoch !== epoch) return;
  const link: LinkState = {
    version: 1,
    owner: repo.owner,
    repo: repo.name,
    branch: repo.defaultBranch,
    htmlUrl: repo.htmlUrl,
    base: { commit: null, files: {} },
  };
  await ipc.githubSetLink(JSON.stringify(link), vault.epoch);
  if (useStore.getState().vault?.epoch !== vault.epoch) return;
  loadSeq++;
  set({ link, status: "idle", error: null, bulkDelete: false });
  await syncNow();
}

/**
 * Link a vault that was opened a moment ago (a fresh clone). The switch to it
 * starts its own `loadLink`, which reads "no link" from disk. `linkRepo`
 * bumps `loadSeq`, so that load (and any other in flight) drops its result
 * instead of landing after this link and blanking it.
 */
export async function linkRepoToOpenVault(repo: GitHubRepo, vaultPath: string): Promise<void> {
  // The person may have switched vaults while the clone was opening: never
  // link (and two-way sync) a repo into a vault it wasn't cloned into.
  if (useStore.getState().vault?.path !== vaultPath) {
    throw new Error("Another workspace opened before the repo was linked. Open the new workspace and link it from Settings → GitHub.");
  }
  // The vault this clone left may still be finishing a pass. Our first pass
  // would only be queued behind it, and the caller reads the outcome as soon
  // as this returns, so let it end first.
  while (running) await passDone;
  if (useStore.getState().vault?.path !== vaultPath) {
    throw new Error("Another workspace opened before the repo was linked. Open the new workspace and link it from Settings → GitHub.");
  }
  // A retry after a first download that stopped partway: the saved link's
  // base already counts the files that came down, so keep it. A fresh empty
  // base would read a file deleted on GitHub since as new here and upload it.
  const cur = useGithub.getState().link;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (cur && same(cur.owner, repo.owner) && same(cur.repo, repo.name) && cur.branch === repo.defaultBranch) {
    await syncNow();
    return;
  }
  await linkRepo(repo);
}

/** Stop syncing this vault. Files stay exactly as they are on both sides. */
export async function unlink(): Promise<void> {
  const vault = useStore.getState().vault;
  if (!vault) return;
  if (timer) clearTimeout(timer);
  timer = null;
  await ipc.githubSetLink(null, vault.epoch);
  // A vault opened meanwhile has loaded its own link and scheduled its pass.
  if (useStore.getState().vault?.epoch !== vault.epoch) return;
  loadSeq++;
  set({ link: null, status: "off", error: null, bulkDelete: false });
}

// ---- passes ----------------------------------------------------------------

function localIO(epoch: number): LocalIO {
  return {
    listFiles: () => ipc.githubListFiles(epoch),
    readFile: (path) => ipc.readBinaryFile(path, epoch),
    writeFile: (path, expected, bytes) => ipc.githubWriteFile(path, expected, bytes, epoch),
    trashFile: (path, expected, stamp) => ipc.githubTrashFile(path, expected, stamp, epoch),
  };
}

function trashStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `github-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * A pass's result belongs to the vault and link it started with. If the vault
 * switched, or the link was unlinked or replaced mid-pass, saving it would
 * bring back a link the user just removed, so it is dropped.
 */
function stale(epoch: number, link: LinkState): boolean {
  return useStore.getState().vault?.epoch !== epoch || useGithub.getState().link !== link;
}

let running = false;
/** Settles when the running pass ends. */
let passDone: Promise<void> = Promise.resolve();
/** A pass asked for while one was running; its options ride along. */
let again: { allowBulkDelete?: boolean } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let timerDue = 0;

/** Schedule a pass `delayMs` from now (an earlier pending one wins). */
export function kick(delayMs: number): void {
  if (!useGithub.getState().link) return;
  const due = Date.now() + delayMs;
  if (timer && timerDue <= due) return;
  if (timer) clearTimeout(timer);
  timerDue = due;
  timer = setTimeout(() => {
    timer = null;
    void syncNow();
  }, delayMs);
}

export async function syncNow(opts: { allowBulkDelete?: boolean } = {}): Promise<SyncSummary | null> {
  if (running) {
    again = { allowBulkDelete: again?.allowBulkDelete || opts.allowBulkDelete };
    return null;
  }
  const vault = useStore.getState().vault;
  const link = useGithub.getState().link;
  if (!vault || !link) return null;
  // Taken before the first await, so a second trigger can't slip in alongside.
  running = true;
  let release!: () => void;
  passDone = new Promise((r) => (release = r));
  const gen = authGen;
  try {
    const gh = await client();
    if (stale(vault.epoch, link)) return null;
    if (!gh) {
      set({ status: "error", error: "Sign in to GitHub to keep this workspace synced." });
      return null;
    }
    set({ status: "syncing", error: null });
    const res = await sync(gh, localIO(vault.epoch), link, {
      stamp: trashStamp(),
      allowBulkDelete: opts.allowBulkDelete,
    });
    if (stale(vault.epoch, link)) return null;
    const unsaved = await ipc.githubSetLink(JSON.stringify(res.link), vault.epoch).then(
      () => null,
      (e: unknown) => e,
    );
    if (stale(vault.epoch, link)) return null;
    if (unsaved) {
      // Kept in memory anyway (a full disk): the next pass must plan from
      // what this one already changed here, not from the base before it.
      set({
        link: res.link,
        status: "error",
        error: `Synced, but couldn't save the sync state: ${String((unsaved as Error)?.message ?? unsaved)}`,
        bulkDelete: false,
      });
      return null;
    }
    set({ link: res.link, status: "idle", error: null, bulkDelete: false });
    if (res.summary.conflicts.length > 0) {
      const { toast } = await import("../toast");
      toast(
        res.summary.conflicts.length === 1
          ? `GitHub and this workspace both changed ${res.summary.conflicts[0]}. Kept both versions.`
          : `GitHub and this workspace both changed ${res.summary.conflicts.length} files. Kept both versions.`,
        "error",
      );
    }
    return res.summary;
  } catch (err) {
    if (stale(vault.epoch, link)) return null;
    if (err instanceof PassStoppedError) {
      // The next pass must plan from a base that counts what this one
      // already changed here, or it would push those files back.
      await ipc.githubSetLink(JSON.stringify(err.link), vault.epoch).catch(() => {});
      if (stale(vault.epoch, link)) return null;
      set({ link: err.link });
    }
    const e = err instanceof PassStoppedError ? err.reason : err;
    if (e instanceof GitHubError && e.status === 401 && gen === authGen) {
      await ipc.keychainDelete(TOKEN_KEY).catch(() => {});
      set({ account: null });
    }
    set({
      status: "error",
      error: String((e as Error)?.message ?? e),
      bulkDelete: e instanceof BulkDeleteError,
    });
    return null;
  } finally {
    running = false;
    release();
    if (again) {
      const next = again;
      again = null;
      if (next.allowBulkDelete) setTimeout(() => void syncNow(next), 1_000);
      else kick(1_000);
    }
  }
}

export function describeSummary(s: SyncSummary | undefined): string {
  if (!s) return "";
  const n = summaryCount(s);
  if (n === 0) return "Everything matched";
  const parts: string[] = [];
  const down = s.pulled.length + s.deletedLocal.length;
  const up = s.pushed.length + s.deletedRemote.length;
  if (down) parts.push(`${down} from GitHub`);
  if (up) parts.push(`${up} to GitHub`);
  if (s.merged.length) parts.push(`${s.merged.length} merged`);
  if (s.conflicts.length) parts.push(`${s.conflicts.length} kept both`);
  return parts.join(", ");
}

// ---- lifecycle -------------------------------------------------------------

let started = false;

/** Start the controller once per app run (App.tsx). Returns a stop function. */
export function startGithubSync(): () => void {
  if (started) return () => {};
  started = true;
  void refreshAccount();
  void loadLink();

  let lastVaultEpoch = useStore.getState().vault?.epoch ?? null;
  const unsubStore = useStore.subscribe((s) => {
    const epoch = s.vault?.epoch ?? null;
    if (epoch === lastVaultEpoch) return;
    lastVaultEpoch = epoch;
    if (timer) clearTimeout(timer);
    timer = null;
    void loadLink();
  });

  let unlistenFiles: (() => void) | null = null;
  void ipc
    .onFilesChanged((changes) => {
      if (changes.length > 0) kick(DEBOUNCE_MS);
    })
    .then((u) => {
      unlistenFiles = u;
    });

  const interval = setInterval(() => {
    if (useGithub.getState().status !== "syncing") kick(0);
  }, INTERVAL_MS);

  const onFocus = () => {
    const last = useGithub.getState().link?.lastSyncAt ?? 0;
    if (Date.now() - last > FOCUS_STALE_MS) kick(1_000);
  };
  // iOS never sends the window `focus` on returning to the app; it sends this.
  const onVisible = () => {
    if (document.visibilityState === "visible") onFocus();
  };
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisible);

  return () => {
    started = false;
    unsubStore();
    unlistenFiles?.();
    clearInterval(interval);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisible);
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
