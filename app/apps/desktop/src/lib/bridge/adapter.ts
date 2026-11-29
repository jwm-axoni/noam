// Production wiring: maps the bridge's injected I/O to `ipc.ts` (Tauri) and a
// Web Crypto SHA-256, plus a small manager that owns the currently-open note's
// bridge and routes watcher events into it.

import * as ipc from "../ipc";
import { currentVaultEpoch } from "../sync/vaultScope";
import { dismissToast, toast } from "../toast";
import { NoteBridge } from "./noteBridge";
import type { BridgeIO } from "./types";

/**
 * One sticky "couldn't save" toast per note with a failing egest, dismissed the
 * moment a write lands. Module-level so every bridge (the open note's and the
 * background store's) shares the same de-duplication.
 */
const saveFailureToasts = new Map<string, number>();

function baseName(relPath: string): string {
  const i = relPath.lastIndexOf("/");
  return i === -1 ? relPath : relPath.slice(i + 1);
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.length > 160 ? `${raw.slice(0, 157)}…` : raw;
}

/** An egest write failed. Surface it once (sticky), keep it until it recovers. */
export function reportSaveFailure(relPath: string, err: unknown, attempt: number): void {
  if (saveFailureToasts.has(relPath)) return;
  const id = toast(
    `Couldn't save "${baseName(relPath)}" to disk — ${errorText(err)}. Your text is kept and the save will be retried.`,
    "error",
  );
  saveFailureToasts.set(relPath, id);
  if (attempt > 1) console.warn(`[bridge] save still failing for ${relPath} (attempt ${attempt})`);
}

/** A write landed after failures: clear the warning. */
export function reportSaveRecovered(relPath: string): void {
  const id = saveFailureToasts.get(relPath);
  if (id == null) return;
  saveFailureToasts.delete(relPath);
  dismissToast(id);
  toast(`Saved "${baseName(relPath)}"`, "success");
}

/** SHA-256 hex via the Web Crypto API (available in the Tauri webview). */
export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Whether the folder's index should take the server's doc id for a file before
 * a bridge keyed by that id writes it.
 *
 * A note this Mac materialized from the server is indexed under a fresh LOCAL
 * id, and Rust's `write_note` refuses a write that names any other id ("note
 * identity changed"). The new screens key every bridge by the server's id, so
 * every save of such a note was refused. Re-keying the index row
 * (`rebind_note_id`) fixes the note for good, on both screens: the classic
 * editor opens a note under the index's id, so it then opens the SAME CRDT
 * history the new screens and the background feed write, instead of a second
 * one that a moved-on file would be ingested into (doubled text).
 *
 * Only for a doc the registry maps to exactly this path both ways (that mapping
 * is what joins the server's id to the file; a doc mapped anywhere else keeps
 * being refused). Never when the local id already has a CRDT history: the
 * classic editor opened the note under it, the file is in step with that
 * history, and the new screens open the note there too (`localVault.ts`).
 */
export function shouldAdoptServerId(input: {
  docId: string;
  path: string;
  mappedPath: string | null;
  mappedDocId: string | null;
  indexId: string | null;
  indexIdHasHistory: boolean;
}): boolean {
  if (input.mappedPath !== input.path || input.mappedDocId !== input.docId) return false;
  if (!input.indexId || input.indexId === input.docId) return false;
  return !input.indexIdHasHistory;
}

/** Runs before every production bridge write. Set once by `docSession.ts`
 *  (the registry lives there; importing it here would be a cycle). */
type BeforeWrite = (path: string, docId: string, epoch: ipc.VaultEpoch | undefined) => Promise<void>;
let beforeWrite: BeforeWrite | null = null;

/** Install (or clear) the hook every production bridge write awaits first. */
export function setBeforeWrite(fn: BeforeWrite | null): void {
  beforeWrite = fn;
}

/**
 * The hook `docSession.ts` installs: on the new Mac screens only, re-key the
 * index row to the server's id when {@link shouldAdoptServerId} says so.
 */
export function makeAdoptServerId(deps: {
  shell(): string;
  pathForDocId(docId: string): string | null;
  docIdForPath(path: string): string | null;
  indexId(path: string, epoch: ipc.VaultEpoch | undefined): Promise<string | null>;
  hasHistory(docId: string, epoch: ipc.VaultEpoch | undefined): Promise<boolean>;
  rebind(path: string, docId: string, epoch: ipc.VaultEpoch | undefined): Promise<boolean>;
}): BeforeWrite {
  // A local id found to have a history keeps it for the session (these screens
  // never clear one, and switching to classic reloads the app), so a feed write
  // for such a note does not load that history again every time.
  const withHistory = new Set<string>();
  return async (path, docId, epoch) => {
    if (deps.shell() !== "web") return;
    const mappedPath = deps.pathForDocId(docId);
    const mappedDocId = deps.docIdForPath(path);
    if (mappedPath !== path || mappedDocId !== docId) return;
    const indexId = await deps.indexId(path, epoch).catch(() => null);
    if (!indexId || indexId === docId) return;
    const key = `${epoch ?? ""}:${indexId}`;
    if (withHistory.has(key)) return;
    // Unreadable counts as "has one": leaving the row alone is the safe side.
    const indexIdHasHistory = await deps.hasHistory(indexId, epoch).catch(() => true);
    if (indexIdHasHistory) withHistory.add(key);
    if (!shouldAdoptServerId({ docId, path, mappedPath, mappedDocId, indexId, indexIdHasHistory })) return;
    // False when another row already holds the server's id: the write is then
    // refused exactly as before.
    await deps.rebind(path, docId, epoch).catch(() => false);
  };
}

export function createTauriBridgeIO(epoch?: ipc.VaultEpoch): BridgeIO {
  return {
    readFile: (path) => ipc.readNote(path, epoch),
    readFileSnapshot: (path) => ipc.readNoteSnapshot(path, epoch),
    // write_note performs the atomic temp-file+rename AND re-indexes in Rust,
    // so egest gets FTS/backlink refresh for free — no separate reindex hook.
    writeFileAtomic: (
      path,
      content,
      expectedDocumentId,
      expectedSourceRevision,
      expectedFileIdentity,
    ) => (async () => {
      if (expectedDocumentId && beforeWrite) {
        await beforeWrite(path, expectedDocumentId, epoch).catch(() => undefined);
      }
      return ipc.writeNoteWithIdentity(
        path,
        content,
        epoch,
        expectedDocumentId,
        expectedSourceRevision,
        expectedFileIdentity,
      );
    })(),
    sha256: sha256Hex,
    // A failed write is the one bridge error a person must see (#81): the .md is
    // the durable copy, and "nothing happened" is how it would otherwise read.
    onWriteFailed: reportSaveFailure,
    onWriteRecovered: reportSaveRecovered,
    persistence: {
      // No conversion: `loadYjsState` decodes Rust's byte frame straight into
      // `YjsPersistedState` (`ipcCodec.ts`), where it used to hand back number
      // arrays this had to copy element by element.
      loadState: (docId) => ipc.loadYjsState(docId, epoch),
      appendUpdate: (docId, update) => ipc.appendYjsUpdate(docId, update, epoch),
      saveSnapshot: (docId, snapshot, stateVector) =>
        ipc.saveYjsSnapshot(docId, snapshot, stateVector, epoch),
    },
  };
}

/**
 * Owns the bridge for the currently-open note. The editor opens a note through
 * this; the watcher subscription funnels `file-changed` events into the live
 * bridge's debounced ingest.
 */
export class BridgeManager {
  /** Injected IO (tests). When absent, production IO is built per `openNote` so
   *  it can be pinned to the vault epoch that open ran under. */
  private readonly io: BridgeIO | null;
  private current: { path: string; docId: string; bridge: NoteBridge } | null =
    null;

  /**
   * Serialises open/close so the slot has exactly one writer at a time.
   *
   * A fast note switch calls `openNote(B)` while `openNote(A)` is still awaiting
   * `NoteBridge.open` (React runs the old effect's cleanup — which only fires
   * `closeCurrent()` — before the new effect body). Without a queue the two
   * opens interleave and the later assignment silently overwrites the earlier
   * one, dropping a fully-wired bridge without `destroy()`. Worse, two
   * concurrent opens of the SAME doc_id both see an empty CRDT log and both
   * seed from the file, so the note's persisted history ends up containing the
   * file's text twice (two client ids ⇒ the inserts merge instead of dedupe).
   */
  private chain: Promise<unknown> = Promise.resolve();
  /** Bumped per `openNote` call: only the newest request may install a bridge. */
  private generation = 0;

  constructor(io?: BridgeIO) {
    this.io = io ?? null;
  }

  /**
   * The IO a newly-opened note should use. Production builds a fresh one pinned
   * to the CURRENT vault epoch, so the bridge (and every later flush/persist it
   * does, including the one on close) is bound to the vault it was opened in.
   */
  private ioForOpen(): BridgeIO {
    return this.io ?? createTauriBridgeIO(currentVaultEpoch());
  }

  /** Run `fn` after every previously-queued open/close, whatever their outcome. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    // Swallow on the chain only — the caller still sees the real outcome.
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async openNote(
    path: string,
    docId: string,
    opts: { seedFromFile?: boolean } = {},
  ): Promise<NoteBridge> {
    const gen = ++this.generation;
    // Captured before the queue wait: this is the vault the *request* was made
    // in, which is the vault whose file the caller means.
    const io = this.ioForOpen();
    return this.enqueue(async () => {
      if (this.current?.path === path && this.current.docId === docId) {
        return this.current.bridge;
      }
      await this.closeCurrentNow();
      const bridge = await NoteBridge.open(io, {
        docId,
        path,
        seedFromFile: opts.seedFromFile,
      });
      if (gen !== this.generation) {
        // A newer openNote was requested while we were opening. Never install a
        // stale bridge over the newest slot: retire this one ourselves so it
        // can't outlive its request. The caller is a React effect that has
        // already been cleaned up (`cancelled`), so it drops the return value.
        await this.retire(bridge);
        return bridge;
      }
      this.current = { path, docId, bridge };
      return bridge;
    });
  }

  async withNoteBridge<T>(
    path: string,
    docId: string,
    opts: { seedFromFile?: boolean; io?: BridgeIO },
    use: (bridge: NoteBridge) => Promise<T>,
  ): Promise<T> {
    const io = opts.io ?? this.ioForOpen();
    return this.enqueue(async () => {
      if (this.current?.path === path && this.current.docId === docId) {
        return use(this.current.bridge);
      }
      const bridge = await NoteBridge.open(io, {
        docId,
        path,
        seedFromFile: opts.seedFromFile,
      });
      try {
        return await use(bridge);
      } finally {
        await this.retire(bridge);
      }
    });
  }

  /** Route a watcher event: ingest if it targets the open note. */
  handleFileChanged(path: string): void {
    if (this.current?.path === path) this.current.bridge.ingest();
  }

  currentBridge(): NoteBridge | null {
    return this.current?.bridge ?? null;
  }

  currentPath(): string | null {
    return this.current?.path ?? null;
  }

  /**
   * Close the open note. Queued behind any in-flight open, so closing during a
   * note switch can't no-op on an empty slot and leave that bridge resident.
   */
  async closeCurrent(): Promise<void> {
    // A close supersedes any *pending* open (there is nothing to show it in).
    this.generation++;
    await this.enqueue(() => this.closeCurrentNow());
  }

  /** Unqueued close — only call from inside the queue. */
  private async closeCurrentNow(): Promise<void> {
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    await this.retire(cur.bridge);
  }

  /** Flush a bridge's pending write, then tear it down. Never throws. */
  private async retire(bridge: NoteBridge): Promise<void> {
    try {
      await bridge.flushEgest();
    } catch (e) {
      console.error("[bridge] flush on close failed", e);
    }
    bridge.destroy();
  }
}

/** Process-wide singleton used by the UI. */
export const bridgeManager = new BridgeManager();
