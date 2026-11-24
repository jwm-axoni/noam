// The browser's offline copy of each opened note's Yjs state (W3).
//
// The desktop keeps a note's CRDT in SQLite (`yjs_updates`/`yjs_snapshot`) and
// hydrates the bridge from it before the provider connects; this is the web
// equivalent, in IndexedDB. What is stored is the doc's CRDT state
// (`Y.encodeStateAsUpdate`), never markdown: applying it is a MERGE of the
// same history the server holds, so it cannot duplicate text the way seeding a
// doc from a file's string would (`sync/startup.ts` `decideSeed`). Edits made
// while disconnected live here too, and reach the server on reconnect through
// the provider's normal SyncStep exchange.
//
// Keys are `(user, vault, doc)`: one person's cache is never painted for
// another person signed in on the same browser, and dropping one user's entries
// is a prefix delete. The storage backend is injected so the logic runs under
// vitest in Node; `indexedDbBackend()` is the production one.

import * as Y from "yjs";

/** Transaction origin for state applied from the cache, so nothing re-saves it as an edit. */
export const ORIGIN_CACHE = "web-cache";

/** Debounce for writing the doc back after an update (the bridge's egest pace). */
export const CACHE_WRITE_DEBOUNCE_MS = 300;

/**
 * A tiny async store of Yjs updates per key. Nothing in it can REPLACE what
 * is stored for a key: two tabs on the same note each write their own doc's
 * state, and a tab that has not seen the other's offline edit must not erase
 * it, so every write is a merge.
 */
export interface DocCacheBackend {
  /** Everything stored for `key`, merged into one update (undefined if none). */
  get(key: string): Promise<Uint8Array | undefined>;
  /**
   * Fold `update` into what is stored for `key` (`Y.mergeUpdates`). Starts its
   * write synchronously and needs no read first, so a flush from a `pagehide`
   * handler is not lost to the page going away mid-way through.
   */
  merge(key: string, update: Uint8Array): Promise<void>;
  /**
   * Fold every part stored for `key` back into one, atomically (the same
   * transaction `get` compacts in), so an open note's writes do not pile up.
   */
  compact(key: string): Promise<void>;
  /** Drop everything stored for `key`. */
  delete(key: string): Promise<void>;
  /** Every stored key (a key may be stored as several parts; each part's key starts with it). */
  keys(): Promise<string[]>;
}

/** The stored update with `update` folded in (both are Yjs updates). */
export function mergeStored(stored: Uint8Array | undefined, update: Uint8Array): Uint8Array {
  return stored && stored.byteLength > 0 ? Y.mergeUpdates([stored, update]) : update;
}

function part(s: string): string {
  return encodeURIComponent(s);
}

/** The prefix every entry of one user shares. */
export function userCachePrefix(userId: string): string {
  return `u:${part(userId)}/`;
}

/** The cache key for one note as one user sees it. */
export function docCacheKey(userId: string, vaultId: string, docId: string): string {
  return `${userCachePrefix(userId)}v:${part(vaultId)}/d:${part(docId)}`;
}

/** Drop every cached doc (sign-out: we no longer know whose they are). */
export async function clearAllDocCache(backend: DocCacheBackend): Promise<void> {
  for (const key of await backend.keys()) await backend.delete(key);
}

/** Drop every cached doc that does NOT belong to `userId`. */
export async function clearOtherUsersDocCache(backend: DocCacheBackend, userId: string): Promise<void> {
  const keep = userCachePrefix(userId);
  for (const key of await backend.keys()) if (!key.startsWith(keep)) await backend.delete(key);
}

/**
 * What the shell does to the cache for the session it just resolved.
 * `undefined` = still asking (do nothing). `null` = the server CONFIRMED no
 * session (sign-out, expiry): clear everything. A user: keep only theirs.
 * A failed session check is not `null` (WebApp keeps it apart), so a network
 * blip never wipes edits that have not reached the server yet.
 *
 * Trade-off, on purpose: an EXPIRED session also reads as `null`, and the
 * server cannot say whose session it was, so a person whose session lapsed
 * while they had offline edits that never reached the server loses those
 * edits here. On a shared or public computer, leaving one person's notes
 * readable to whoever signs in next is the worse failure, so sign-out and
 * expiry both clear everything.
 */
export type CacheSessionAction = { action: "none" } | { action: "clear-all" } | { action: "keep-user"; userId: string };

export function cacheActionForSession(session: { user: { id: string } } | null | undefined): CacheSessionAction {
  if (session === undefined) return { action: "none" };
  if (session === null) return { action: "clear-all" };
  return { action: "keep-user", userId: session.user.id };
}

/** An open note's entry is compacted after this many writes from it. */
export const COMPACT_AFTER_PARTS = 20;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Where a page announces it is going away: `pagehide` on the window (a tab
 * close, a reload, navigating away) and `visibilitychange` to hidden on the
 * document (a tab switched away from, which mobile browsers may then kill).
 * React cleanup does not run on a tab close, so these are what get the last
 * keystrokes into the cache. Injected in tests.
 */
export interface PageLifecycle {
  window: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  document: Pick<EventTarget, "addEventListener" | "removeEventListener"> & { visibilityState?: string };
}

function browserLifecycle(): PageLifecycle | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  return { window, document };
}

/**
 * One open note bound to its cache entry: `open` applies what is cached (so the
 * note paints before the server answers), then every later update folds the
 * doc's changes since its last write into the entry, debounced, and
 * immediately when the page is hidden or unloaded. Writes MERGE into what is stored (another tab on the
 * same note may have written edits this doc has never seen). `discard` stops
 * writing and deletes the entry (no-access); `destroy` flushes and stops.
 */
export class DocCacheBinding {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly pending = new Set<Promise<void>>();
  /**
   * The doc's state vector as of the last write issued. `null` until the first
   * write (which is the full state), and again after a failed write, so the
   * entry never holds a delta whose base was not stored.
   */
  private lastWrittenSV: Uint8Array | null = null;
  /** Parts this binding has written since it last compacted the entry. */
  private partsSinceCompact = 0;
  private readonly onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (this.stopped || origin === ORIGIN_CACHE) return;
    this.schedule();
  };
  private readonly onPageHide = () => {
    void this.flush();
  };
  private readonly onVisibility = () => {
    if (this.lifecycle?.document.visibilityState === "hidden") void this.flush();
  };

  private constructor(
    private readonly backend: DocCacheBackend,
    readonly key: string,
    private readonly doc: Y.Doc,
    private readonly debounceMs: number,
    private readonly lifecycle: PageLifecycle | null,
  ) {}

  /** Bind `doc` to `key`, applying any cached state first. Resolves with whether there was one. */
  static async open(
    backend: DocCacheBackend,
    key: string,
    doc: Y.Doc,
    debounceMs = CACHE_WRITE_DEBOUNCE_MS,
    lifecycle: PageLifecycle | null = browserLifecycle(),
  ): Promise<{ binding: DocCacheBinding; hadCache: boolean }> {
    const binding = new DocCacheBinding(backend, key, doc, debounceMs, lifecycle);
    let hadCache = false;
    try {
      const cached = await backend.get(key);
      if (cached && cached.byteLength > 0) {
        Y.applyUpdate(doc, cached, ORIGIN_CACHE);
        hadCache = true;
      }
    } catch (e) {
      // A corrupt or unreadable entry is only a cache: start from the server.
      console.warn("[web-cache] read failed", e);
    }
    doc.on("update", binding.onUpdate);
    lifecycle?.window.addEventListener("pagehide", binding.onPageHide);
    lifecycle?.document.addEventListener("visibilitychange", binding.onVisibility);
    return { binding, hadCache };
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.debounceMs);
  }

  /**
   * Fold the doc's current state into the entry now, and wait for every write
   * in flight. The write starts at once, not behind a queue of earlier writes,
   * so a `pagehide` flush gets its transaction in before the page goes; merges
   * are order-independent, so concurrent writes need no ordering.
   */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.stopped) this.write();
    return this.idle();
  }

  /**
   * One write: nothing when the doc has not moved since the last one, else
   * the delta since that write (the full state the first time). Every
   * {@link COMPACT_AFTER_PARTS} parts the entry is compacted, so an open note's
   * storage stays bounded by its size rather than by how long it stays open.
   * Never throws: a backend that throws synchronously becomes a logged failure.
   */
  private write(): void {
    const sv = Y.encodeStateVector(this.doc);
    const base = this.lastWrittenSV;
    if (base && sameBytes(base, sv)) return;
    const update = base ? Y.encodeStateAsUpdate(this.doc, base) : Y.encodeStateAsUpdate(this.doc);
    this.lastWrittenSV = sv;
    const compactNow = ++this.partsSinceCompact >= COMPACT_AFTER_PARTS;
    if (compactNow) this.partsSinceCompact = 0;
    let started: Promise<void>;
    try {
      started = this.backend.merge(this.key, update);
    } catch (e) {
      started = Promise.reject(e);
    }
    const write = started
      .then(() => (compactNow ? this.backend.compact(this.key) : undefined))
      .catch((e) => {
        // The delta may not be stored: next time, write the full state.
        this.lastWrittenSV = null;
        console.warn("[web-cache] write failed", e);
      });
    this.pending.add(write);
    void write.finally(() => this.pending.delete(write));
  }

  private async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** Stop and flush the last state. */
  async destroy(): Promise<void> {
    if (this.stopped) return this.idle();
    const done = this.flush();
    this.stop();
    await done;
  }

  /** Stop and delete this entry: the user may no longer read this note. */
  async discard(): Promise<void> {
    this.stop();
    await this.idle();
    await this.backend.delete(this.key).catch((e) => console.warn("[web-cache] delete failed", e));
  }

  private stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.doc.off("update", this.onUpdate);
    this.lifecycle?.window.removeEventListener("pagehide", this.onPageHide);
    this.lifecycle?.document.removeEventListener("visibilitychange", this.onVisibility);
  }
}

/** In-memory backend (tests, and the fallback when IndexedDB is unavailable). */
export function memoryBackend(): DocCacheBackend & { entries: Map<string, Uint8Array> } {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    get: async (k) => entries.get(k),
    // One synchronous read-modify-write: atomic within this JS realm.
    merge: async (k, v) => void entries.set(k, mergeStored(entries.get(k), v)),
    // Already one entry per key.
    compact: async () => {},
    delete: async (k) => void entries.delete(k),
    keys: async () => [...entries.keys()],
  };
}

const DB_NAME = "noam-web-cache";
const STORE = "docs";

/**
 * Parts of one key: the compacted base under `key` itself, plus one part per
 * write under `key + PART + <unique>`. `\u0000` sorts before every character a
 * cache key contains (they are `encodeURIComponent`-escaped), so the range
 * `[key, key + "\u0001")` holds exactly this key's parts and no other key.
 */
const PART = "\u0000";
function partRange(key: string): IDBKeyRange {
  return IDBKeyRange.bound(key, key + "\u0001", false, true);
}

function asBytes(raw: unknown): Uint8Array | undefined {
  return raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : undefined;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * The production backend: one IndexedDB object store of Yjs updates. A write
 * is ONE `put` of a new part, issued synchronously (no read, so nothing for an
 * unloading page to drop half-way: a read-modify-write needs a second callback
 * that a closing tab never runs). A read folds the base and every part into
 * one update and compacts them back into the base, all in one readwrite
 * transaction; IndexedDB runs overlapping readwrite transactions on a store one
 * at a time, so a concurrent write from another tab is never lost.
 *
 * Falls back to memory when IndexedDB is missing or refuses to open (a private
 * window can do either), so the editor still works, just uncached.
 */
export function indexedDbBackend(): DocCacheBackend {
  let dbp: Promise<IDBDatabase> | null = null;
  // Set once the database is open, so a write can start synchronously.
  let db: IDBDatabase | null = null;
  let seq = 0;
  const tag = Math.random().toString(36).slice(2);
  const fallback = memoryBackend();
  const open = (): Promise<IDBDatabase> => {
    if (!dbp) {
      dbp = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === "undefined") return reject(new Error("no IndexedDB"));
        const r = indexedDB.open(DB_NAME, 1);
        r.onupgradeneeded = () => {
          if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
        };
        r.onsuccess = () => {
          const opened = r.result;
          // Another tab upgrading the database, or the browser closing the
          // connection (storage cleared, a crash): forget it so the next call
          // reopens instead of throwing on a dead handle.
          opened.onversionchange = () => {
            opened.close();
            forget(opened);
          };
          opened.onclose = () => forget(opened);
          db = opened;
          resolve(opened);
        };
        r.onerror = () => reject(r.error);
      });
    }
    return dbp;
  };
  const forget = (dead: IDBDatabase) => {
    if (db === dead) {
      db = null;
      dbp = null;
    }
  };
  /**
   * `IDBDatabase.transaction` THROWS (it does not reject) on a closed
   * connection. Every transaction starts here, so the throw becomes a
   * rejection, and an InvalidStateError drops the dead connection for the next
   * call to reopen.
   */
  const transaction = (d: IDBDatabase, mode: IDBTransactionMode): IDBTransaction => {
    try {
      return d.transaction(STORE, mode);
    } catch (e) {
      if ((e as { name?: string } | null)?.name === "InvalidStateError") forget(d);
      throw e;
    }
  };
  const ready = async (): Promise<IDBDatabase | null> => {
    if (db) return db;
    try {
      return await open();
    } catch {
      return null;
    }
  };
  const put = (d: IDBDatabase, k: string, v: Uint8Array): Promise<void> => {
    try {
      const tx = transaction(d, "readwrite");
      tx.objectStore(STORE).put(v, `${k}${PART}${Date.now().toString(36)}-${tag}-${seq++}`);
      const finished = done(tx);
      (tx as IDBTransaction & { commit?: () => void }).commit?.();
      return finished;
    } catch (e) {
      return Promise.reject(e);
    }
  };
  /** Read every part of `k`, merge them, and (if there were several) store them back as one, in ONE readwrite transaction. */
  const readCompacted = async (d: IDBDatabase, k: string): Promise<Uint8Array | undefined> => {
    const tx = transaction(d, "readwrite");
    const store = tx.objectStore(STORE);
    const finished = done(tx);
    const merged = await new Promise<Uint8Array | undefined>((resolve, reject) => {
      const r = store.getAll(partRange(k));
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const parts = (r.result as unknown[]).map(asBytes).filter((u): u is Uint8Array => !!u && u.byteLength > 0);
        if (parts.length === 0) return resolve(undefined);
        const one = parts.length === 1 ? parts[0] : Y.mergeUpdates(parts);
        if (parts.length > 1) {
          store.delete(partRange(k));
          store.put(one, k);
        }
        resolve(one);
      };
    });
    await finished;
    return merged;
  };
  return {
    get: async (k) => {
      const d = await ready();
      if (!d) return fallback.get(k);
      return readCompacted(d, k);
    },
    merge: (k, v) => (db ? put(db, k, v) : ready().then((d) => (d ? put(d, k, v) : fallback.merge(k, v)))),
    compact: async (k) => {
      const d = await ready();
      if (!d) return fallback.compact(k);
      await readCompacted(d, k);
    },
    delete: async (k) => {
      const d = await ready();
      if (!d) return fallback.delete(k);
      const tx = transaction(d, "readwrite");
      tx.objectStore(STORE).delete(partRange(k));
      await done(tx);
    },
    keys: async () => {
      const d = await ready();
      if (!d) return fallback.keys();
      const tx = transaction(d, "readonly");
      const r = tx.objectStore(STORE).getAllKeys();
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      // A key stored in parts is one key.
      return [...new Set(keys.map((key) => String(key).split(PART)[0]))];
    },
  };
}
