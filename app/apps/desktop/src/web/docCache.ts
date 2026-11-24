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

/** A tiny async key → bytes store. */
export interface DocCacheBackend {
  get(key: string): Promise<Uint8Array | undefined>;
  set(key: string, value: Uint8Array): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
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

/** Drop one doc's entry (the server said this user has no access to it). */
export async function dropDocCache(
  backend: DocCacheBackend,
  userId: string,
  vaultId: string,
  docId: string,
): Promise<void> {
  await backend.delete(docCacheKey(userId, vaultId, docId));
}

/**
 * What the shell does to the cache for the session it just resolved.
 * `undefined` = still asking (do nothing). `null` = the server CONFIRMED no
 * session (sign-out, expiry): clear everything. A user: keep only theirs.
 * A failed session check is not `null` (WebApp keeps it apart), so a network
 * blip never wipes edits that have not reached the server yet.
 */
export type CacheSessionAction = { action: "none" } | { action: "clear-all" } | { action: "keep-user"; userId: string };

export function cacheActionForSession(session: { user: { id: string } } | null | undefined): CacheSessionAction {
  if (session === undefined) return { action: "none" };
  if (session === null) return { action: "clear-all" };
  return { action: "keep-user", userId: session.user.id };
}

/**
 * One open note bound to its cache entry: `open` applies what is cached (so the
 * note paints before the server answers), then every later update writes the
 * doc's full state back, debounced. `discard` stops writing and deletes the
 * entry (no-access); `destroy` flushes and stops.
 */
export class DocCacheBinding {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private writing: Promise<void> = Promise.resolve();
  private readonly onUpdate = (_update: Uint8Array, origin: unknown) => {
    if (this.stopped || origin === ORIGIN_CACHE) return;
    this.schedule();
  };

  private constructor(
    private readonly backend: DocCacheBackend,
    readonly key: string,
    private readonly doc: Y.Doc,
    private readonly debounceMs: number,
  ) {}

  /** Bind `doc` to `key`, applying any cached state first. Resolves with whether there was one. */
  static async open(
    backend: DocCacheBackend,
    key: string,
    doc: Y.Doc,
    debounceMs = CACHE_WRITE_DEBOUNCE_MS,
  ): Promise<{ binding: DocCacheBinding; hadCache: boolean }> {
    const binding = new DocCacheBinding(backend, key, doc, debounceMs);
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
    return { binding, hadCache };
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.debounceMs);
  }

  /** Write the doc's current state now (and wait for any write in flight). */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return this.writing;
    const state = Y.encodeStateAsUpdate(this.doc);
    this.writing = this.writing
      .then(() => this.backend.set(this.key, state))
      .catch((e) => console.warn("[web-cache] write failed", e));
    return this.writing;
  }

  /** Stop and flush the last state. */
  async destroy(): Promise<void> {
    if (this.stopped) return this.writing;
    await this.flush();
    this.stop();
  }

  /** Stop and delete this entry: the user may no longer read this note. */
  async discard(): Promise<void> {
    this.stop();
    await this.writing;
    await this.backend.delete(this.key).catch((e) => console.warn("[web-cache] delete failed", e));
  }

  private stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.doc.off("update", this.onUpdate);
  }
}

/** In-memory backend (tests, and the fallback when IndexedDB is unavailable). */
export function memoryBackend(): DocCacheBackend & { entries: Map<string, Uint8Array> } {
  const entries = new Map<string, Uint8Array>();
  return {
    entries,
    get: async (k) => entries.get(k),
    set: async (k, v) => void entries.set(k, v),
    delete: async (k) => void entries.delete(k),
    keys: async () => [...entries.keys()],
  };
}

const DB_NAME = "noam-web-cache";
const STORE = "docs";

function req(r: IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/**
 * The production backend: one IndexedDB object store, values are the raw
 * bytes. Falls back to memory when IndexedDB is missing or refuses to open (a
 * private window can do either), so the editor still works, just uncached.
 */
export function indexedDbBackend(): DocCacheBackend {
  let dbp: Promise<IDBDatabase> | null = null;
  const fallback = memoryBackend();
  const open = (): Promise<IDBDatabase> => {
    if (!dbp) {
      dbp = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === "undefined") return reject(new Error("no IndexedDB"));
        const r = indexedDB.open(DB_NAME, 1);
        r.onupgradeneeded = () => {
          if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    }
    return dbp;
  };
  const run = async (
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => IDBRequest,
    alt: () => Promise<unknown>,
  ): Promise<unknown> => {
    let db: IDBDatabase;
    try {
      db = await open();
    } catch {
      return alt();
    }
    return req(fn(db.transaction(STORE, mode).objectStore(STORE)));
  };
  return {
    get: async (k) => {
      const v = await run("readonly", (s) => s.get(k), () => fallback.get(k));
      return v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : undefined;
    },
    set: async (k, v) => {
      await run("readwrite", (s) => s.put(v, k), () => fallback.set(k, v));
    },
    delete: async (k) => {
      await run("readwrite", (s) => s.delete(k), () => fallback.delete(k));
    },
    keys: async () =>
      ((await run("readonly", (s) => s.getAllKeys(), () => fallback.keys())) as IDBValidKey[]).map(String),
  };
}
