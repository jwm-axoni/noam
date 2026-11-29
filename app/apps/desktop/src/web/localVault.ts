// The Mac app's folder for the open vault, run by the classic app's own
// machinery (see `./localNotes.ts` for what it is for).
//
// - The folder is the one the classic app binds to the vault
//   (`store.setActiveOrganization`: the bound folder, else one it finds, else a
//   new one under the vaults root, exactly as the classic app picks it).
// - Its sync is the classic engine (`syncManager.enable`, started by that same
//   store action): the registry maps paths to doc ids, the vault channel keeps
//   every readable note's `.md` current, attachments are mirrored.
// - A note opens through the singleton `bridgeManager` + `syncManager.openDoc`,
//   the same two calls the classic editor makes (`components/Editor.tsx`), so
//   the background feed skips it and only ONE provider writes its Y.Doc.
// - Rust's watcher events are routed here as `App.tsx` routes them (minus the
//   classic sidebar's refreshes): external edits reach the open bridge and the
//   sync layer.
//
// Every dependency is injected so the open/close ordering runs under vitest.

import type { SessionInfo } from "../lib/api";
import type { NoteBridge } from "../lib/bridge";
import type { FileChanged, VaultInfo } from "../lib/ipc";
import type { OpenedDoc } from "../lib/sync/docSession";
import type { AccessRecheckReason, SyncStatus } from "../lib/sync/syncManager";
import type { LocalAttachments, LocalNotes, LocalOpenedNote, LocalVaultInfo } from "./localNotes";
import { NO_LOCAL_VAULT } from "./localNotes";

/** How long a note open waits for the folder's doc map before using the browser path. */
export const LOCAL_READY_WAIT_MS = 4000;
/** How long past the folder opening a note waits for its doc map (the local prime). */
export const PRIME_GRACE_MS = 1000;
/** How often an open note checks that its bridge is still alive. */
export const LOST_CHECK_MS = 1000;

/** What the classic store holds that this reads. */
export interface LocalStoreView {
  vault: VaultInfo | null;
  /** Set when the store could not open a folder for the vault and would ask. */
  pendingVaultFolder: { orgId: string; reason?: { text: string } | null } | null;
  session: SessionInfo | null;
}

export interface LocalVaultDeps {
  store: {
    get(): LocalStoreView;
    subscribe(cb: () => void): () => void;
    /** Put the shell's session in the store (the classic actions read it from there). */
    setSession(session: SessionInfo | null): void;
    setVault(v: VaultInfo): void;
    /** The classic vault switch: opens (or makes) the folder and starts its sync. */
    activateOrg(orgId: string): Promise<void>;
  };
  sync: {
    isSyncable(): boolean;
    registryVaultId(): string | null;
    pathForDocId(docId: string): string | null;
    /**
     * The id the folder's own index gives the note at `relPath` (Rust
     * `get_note_meta`), or null when it is not indexed. For a note this Mac got
     * from the server it is a LOCAL id, not the server's doc id.
     */
    noteIdForPath(relPath: string): Promise<string | null>;
    /** Whether a CRDT history is stored under `docId` in this folder. */
    hasHistory(docId: string): Promise<boolean>;
    willSync(relPath: string): boolean;
    openDoc(
      bridge: NoteBridge,
      relPath: string,
      extras: { onStatus: (s: SyncStatus) => void; onAccessRecheck: (r: AccessRecheckReason) => void },
    ): Promise<OpenedDoc>;
    closeCurrent(): void;
    currentSync(): unknown;
    disable(): void;
    handleLocalFilesChanged(changes: FileChanged[]): void;
    handleAttachmentChanged(): void;
    /** The path↔doc id map changed (the prime publishes it first). */
    setRegistryMapListener(cb: (() => void) | undefined): void;
    setInboundListeners(l: {
      onNotePathChanged?: (docId: string) => void;
      onNoteRemoved?: (docId: string) => void;
    }): void;
  };
  bridges: {
    openNote(path: string, docId: string, opts: { seedFromFile?: boolean }): Promise<NoteBridge>;
    currentBridge(): NoteBridge | null;
    closeCurrent(): Promise<void>;
    handleFileChanged(path: string): void;
  };
  ipc: {
    onFilesChanged(cb: (changes: FileChanged[]) => void): Promise<() => void>;
    onVaultOpened(cb: (v: VaultInfo) => void): Promise<() => void>;
    listAttachments(epoch?: number): Promise<Array<{ relPath: string; size: number }>>;
  };
  currentSession(): Promise<SessionInfo | null>;
  /** The webview URL for an absolute file path (`convertFileSrc`). */
  fileUrl(vaultPath: string, relPath: string): string;
  setInterval?(fn: () => void, ms: number): unknown;
  clearInterval?(id: unknown): void;
  now?(): number;
  log?(msg: string, err?: unknown): void;
}

function isAttachmentPath(path: string): boolean {
  return path === "attachments" || path.startsWith("attachments/");
}

export function createLocalVault(deps: LocalVaultDeps): LocalNotes & { dispose(): void } {
  const log = deps.log ?? ((m, e) => console.warn(`[mac-folder] ${m}`, e ?? ""));
  const setIntervalFn = deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = deps.clearInterval ?? ((id) => clearInterval(id as ReturnType<typeof setInterval>));

  let attachedOrg: string | null = null;
  let attachFailed: string | null = null;
  let attachSeq = 0;
  let activating = false;
  const listeners = new Set<() => void>();
  const attachmentListeners = new Set<() => void>();
  let unlisten: Array<() => void> = [];
  let eventsWired: Promise<void> | null = null;

  // The open note: only the newest open may own the bridge slot.
  let latestOpen = 0;
  let current: { gen: number; docId: string; bridge: NoteBridge; lost: () => void } | null = null;

  let attachmentCache: {
    key: string;
    epoch: number | undefined;
    list: Promise<Array<{ path: string; size: number }>>;
  } | null = null;

  let snapshot: { key: string; info: LocalVaultInfo } = { key: "", info: NO_LOCAL_VAULT };

  function computeInfo(orgId: string | null): LocalVaultInfo {
    if (!orgId || orgId !== attachedOrg) return NO_LOCAL_VAULT;
    const st = deps.store.get();
    if (attachFailed) return { state: "error", path: st.vault?.path ?? null, error: attachFailed };
    const pending = st.pendingVaultFolder;
    if (pending && pending.orgId === orgId && !activating) {
      return {
        state: "error",
        path: null,
        error: pending.reason?.text ?? "This vault has no folder on this Mac yet.",
      };
    }
    if (!activating && st.vault && deps.sync.isSyncable() && deps.sync.registryVaultId()) {
      return { state: "ready", path: st.vault.path };
    }
    return { state: "opening", path: activating ? null : (st.vault?.path ?? null) };
  }

  function info(orgId: string | null): LocalVaultInfo {
    const next = computeInfo(orgId);
    const key = `${orgId}|${next.state}|${next.path}|${next.error ?? ""}`;
    if (key !== snapshot.key) snapshot = { key, info: next };
    return snapshot.info;
  }

  const emit = () => {
    for (const l of [...listeners]) l();
  };

  function loseCurrent(docId?: string) {
    if (!current || (docId && current.docId !== docId)) return;
    const lost = current.lost;
    current = null;
    lost();
  }

  function wireEvents(): Promise<void> {
    eventsWired ??= (async () => {
      const unsubStore = deps.store.subscribe(emit);
      unlisten.push(unsubStore);
      deps.sync.setRegistryMapListener(emit);
      unlisten.push(() => deps.sync.setRegistryMapListener(undefined));
      deps.sync.setInboundListeners({
        // The registry moved or removed the open note's file: its bridge is
        // gone (`releaseDoc`), so the view must reopen on whatever is true now.
        onNotePathChanged: (docId) => loseCurrent(docId),
        onNoteRemoved: (docId) => loseCurrent(docId),
      });
      unlisten.push(() => deps.sync.setInboundListeners({}));
      try {
        unlisten.push(
          await deps.ipc.onFilesChanged((changes) => {
            if (changes.length === 0) return;
            const forSync: FileChanged[] = [];
            let attachments = false;
            for (const e of changes) {
              // Attachments are blob-synced, never bridged (as `App.tsx`).
              if (isAttachmentPath(e.path)) {
                attachments = true;
                continue;
              }
              // The bridge drops our own echo and merges a genuine outside edit
              // into the open Y.Text; it ignores any path but the open one.
              if (e.kind === "modified") deps.bridges.handleFileChanged(e.path);
              forSync.push(e);
            }
            if (attachments) {
              attachmentCache = null;
              deps.sync.handleAttachmentChanged();
              for (const l of [...attachmentListeners]) l();
            }
            if (forSync.length > 0) deps.sync.handleLocalFilesChanged(forSync);
          }),
        );
        unlisten.push(await deps.ipc.onVaultOpened((v) => deps.store.setVault(v)));
      } catch (e) {
        log("couldn't listen to the folder's changes", e);
      }
    })();
    return eventsWired;
  }

  async function attachNow(orgId: string, seq: number): Promise<void> {
    await wireEvents();
    // The session the shell is signed in with. Re-read from the server when it
    // answers; with no network, the one this app already holds (a rejection
    // here must never leave the folder "opening" for good).
    let session: SessionInfo | null = null;
    try {
      session = await deps.currentSession();
    } catch (e) {
      session = deps.store.get().session;
      if (!session) log("couldn't read the session", e);
    }
    if (seq !== attachSeq) return;
    if (!session) {
      attachFailed = "Not signed in.";
      activating = false;
      emit();
      return;
    }
    deps.store.setSession(session);
    try {
      await deps.store.activateOrg(orgId);
    } catch (e) {
      if (seq === attachSeq) {
        attachFailed = e instanceof Error ? e.message : String(e);
        log("couldn't open the vault's folder", e);
      }
    }
    if (attachedOrg === null) {
      // Signed out while the switch was under way. The store action cannot be
      // cancelled, and it put its session back and started the folder's sync:
      // undo both, so nothing syncs for nobody. (Its own background enable
      // re-checks the session after each await and stops on a null one.)
      deps.store.setSession(null);
      deps.sync.disable();
      void deps.bridges.closeCurrent();
      return;
    }
    if (seq !== attachSeq) return;
    activating = false;
    emit();
  }

  const lostTimer = setIntervalFn(() => {
    if (current && current.bridge.isDestroyed) loseCurrent();
  }, LOST_CHECK_MS);

  function waitReady(vaultId: string, cancelled: () => boolean): Promise<boolean> {
    const isReady = () =>
      !activating && !!deps.store.get().vault && deps.sync.isSyncable() && deps.sync.registryVaultId() === vaultId;
    if (isReady()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        unsub();
        clearTimeout(timer);
        resolve(ok);
      };
      // Once the folder is open, its prime (one config read) is moments away;
      // a folder still past that is being reconciled for the first time, which
      // can take minutes, so the note opens from the server meanwhile.
      let grace: ReturnType<typeof setTimeout> | null = null;
      const check = () => {
        if (cancelled()) finish(false);
        else if (isReady()) finish(true);
        // No folder is coming (it could not be opened): the browser path, now.
        else if (!activating && computeInfo(attachedOrg).state === "error") finish(false);
        else if (!activating && !grace) grace = setTimeout(() => finish(isReady()), PRIME_GRACE_MS);
      };
      listeners.add(check);
      // The prime does not always reach the store, so look again on a beat too.
      const poll = setInterval(check, 200);
      const unsub = () => {
        listeners.delete(check);
        clearInterval(poll);
        if (grace) clearTimeout(grace);
      };
      const timer = setTimeout(() => finish(isReady()), LOCAL_READY_WAIT_MS);
      check();
    });
  }

  /**
   * Which CRDT history the open note's bridge uses. Normally the server's doc
   * id, shared with the background feed. But when the classic editor already
   * opened this note it did so under the index's LOCAL id, and that history is
   * the one the file is in step with: open it there too, so switching between
   * the two screens never leaves classic a stale history to ingest the file
   * into (doubled text). Its writes then match the index as they are.
   */
  async function historyIdFor(relPath: string, docId: string): Promise<string> {
    try {
      const localId = await deps.sync.noteIdForPath(relPath);
      if (localId && localId !== docId && (await deps.sync.hasHistory(localId))) return localId;
    } catch (e) {
      log(`could not read the index for ${relPath}`, e);
    }
    return docId;
  }

  return {
    attach(orgId) {
      if (attachedOrg === orgId && !attachFailed) return;
      attachedOrg = orgId;
      attachFailed = null;
      activating = true;
      const seq = ++attachSeq;
      emit();
      void attachNow(orgId, seq);
    },

    async detach() {
      attachSeq++;
      attachedOrg = null;
      attachFailed = null;
      activating = false;
      latestOpen++;
      loseCurrent();
      deps.sync.disable();
      deps.store.setSession(null);
      attachmentCache = null;
      emit();
      // Waits for the bridge's last egest, so a reload right after keeps the
      // final keystrokes in the `.md`.
      await deps.bridges.closeCurrent();
    },

    info,

    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    async open({ orgId, vaultId, docId, onStatus, onAccessRecheck, cancelled }) {
      const gen = ++latestOpen;
      // The newest open that will not use the folder frees the slot: a note
      // opened before it (whose own open was overtaken) must not stay resident.
      // Always queued: an older folder open still under way lands in the slot
      // before this close runs (the bridge queue is ordered), so it is closed too.
      const browserPath = () => {
        if (gen === latestOpen) {
          current = null;
          if (deps.sync.currentSync()) deps.sync.closeCurrent();
          void deps.bridges.closeCurrent();
        }
        return null;
      };
      if (orgId !== attachedOrg) return browserPath();
      const stale = () => gen !== latestOpen || cancelled();
      if (!(await waitReady(vaultId, stale))) return stale() ? null : browserPath();
      if (stale()) return null;
      const relPath = deps.sync.pathForDocId(docId);
      if (!relPath) return browserPath();
      const bridgeId = await historyIdFor(relPath, docId);
      if (stale()) return null;
      // Pull before seed (spec 03 §5): a mapped note never seeds from its file
      // until the server has answered (`confirmOpenDoc`).
      const bridge = await deps.bridges.openNote(relPath, bridgeId, { seedFromFile: !deps.sync.willSync(relPath) });
      // A newer open took the slot (and retired this bridge), or this one was
      // dropped while it opened: whoever is newest owns the slot now.
      if (gen !== latestOpen || deps.bridges.currentBridge() !== bridge) return null;
      if (cancelled()) {
        latestOpen++;
        void deps.bridges.closeCurrent();
        return null;
      }
      const opened = await deps.sync.openDoc(bridge, relPath, { onStatus, onAccessRecheck });
      if (!opened.sync) {
        // Not a synced note after all (the map changed under us): the browser path.
        deps.sync.closeCurrent();
        if (gen === latestOpen) {
          latestOpen++;
          void deps.bridges.closeCurrent();
        }
        return null;
      }
      const sync = opened.sync;
      let lostCb: (() => void) | null = null;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        if (current?.gen === gen) current = null;
        // Only the newest open may close the slot: a newer note has already
        // replaced this one's provider and bridge.
        if (gen !== latestOpen) return;
        latestOpen++;
        if (deps.sync.currentSync() === sync) deps.sync.closeCurrent();
        void deps.bridges.closeCurrent();
      };
      current = {
        gen,
        docId,
        bridge,
        lost: () => {
          if (!closed) lostCb?.();
        },
      };
      // A bridge torn down under the note (a rename, a vault switch) is lost at
      // once, not on the next beat of the check below.
      bridge.doc.once("destroy", () => {
        if (current?.gen === gen) loseCurrent();
      });
      const note: LocalOpenedNote = {
        doc: bridge.doc,
        text: bridge.text,
        sync,
        undo: bridge.undoManager,
        relPath,
        onLost: (cb) => {
          lostCb = cb;
        },
        close,
      };
      return note;
    },

    attachments(vaultId): LocalAttachments | null {
      const st = deps.store.get();
      const vault = st.vault;
      if (!vault || !deps.sync.isSyncable() || deps.sync.registryVaultId() !== vaultId) return null;
      return {
        // One listing per folder until `attachments/` changes: Rust reads (and
        // hashes) every file for it, so it must not run on every note open.
        list: () => {
          if (attachmentCache?.key !== vault.path || attachmentCache.epoch !== vault.epoch) {
            const pending = deps.ipc
              .listAttachments(vault.epoch)
              .then((rows) => rows.map((a) => ({ path: a.relPath.replace(/^\/+/, ""), size: a.size })));
            const entry = { key: vault.path, epoch: vault.epoch, list: pending };
            attachmentCache = entry;
            pending.catch(() => {
              if (attachmentCache === entry) attachmentCache = null;
            });
          }
          return attachmentCache.list;
        },
        url: (relPath) => deps.fileUrl(vault.path, relPath),
        onChange: (cb) => {
          attachmentListeners.add(cb);
          return () => attachmentListeners.delete(cb);
        },
      };
    },

    dispose() {
      clearIntervalFn(lostTimer);
      for (const u of unlisten) u();
      unlisten = [];
      eventsWired = null;
    },
  };
}
