import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  DocCacheBinding,
  ORIGIN_CACHE,
  cacheActionForSession,
  clearAllDocCache,
  clearOtherUsersDocCache,
  docCacheKey,
  memoryBackend,
  mergeStored,
  type PageLifecycle,
  userCachePrefix,
} from "../docCache";

afterEach(() => {
  vi.useRealTimers();
});

describe("cache keys", () => {
  it("key by user, vault and doc, so two people on one browser never share an entry", () => {
    const a = docCacheKey("user-a", "vault-1", "doc-1");
    expect(a).toBe("u:user-a/v:vault-1/d:doc-1");
    expect(docCacheKey("user-b", "vault-1", "doc-1")).not.toBe(a);
    expect(docCacheKey("user-a", "vault-2", "doc-1")).not.toBe(a);
    expect(docCacheKey("user-a", "vault-1", "doc-2")).not.toBe(a);
    expect(a.startsWith(userCachePrefix("user-a"))).toBe(true);
  });

  it("escapes separators, so one user's prefix cannot match another's ids", () => {
    expect(docCacheKey("a/v:x", "y", "z").startsWith(userCachePrefix("a"))).toBe(false);
  });
});

describe("clearing", () => {
  const seeded = () => {
    const b = memoryBackend();
    b.entries.set(docCacheKey("user-a", "v", "d1"), new Uint8Array([1]));
    b.entries.set(docCacheKey("user-a", "v", "d2"), new Uint8Array([2]));
    b.entries.set(docCacheKey("user-b", "v", "d1"), new Uint8Array([3]));
    return b;
  };

  it("sign-out (a confirmed null session) clears everything", async () => {
    const b = seeded();
    expect(cacheActionForSession(null)).toEqual({ action: "clear-all" });
    await clearAllDocCache(b);
    expect(b.entries.size).toBe(0);
  });

  it("a signed-in user keeps only their own entries", async () => {
    const b = seeded();
    expect(cacheActionForSession({ user: { id: "user-a" } })).toEqual({ action: "keep-user", userId: "user-a" });
    await clearOtherUsersDocCache(b, "user-a");
    expect([...b.entries.keys()].sort()).toEqual([docCacheKey("user-a", "v", "d1"), docCacheKey("user-a", "v", "d2")]);
  });

  it("a session still being checked touches nothing", () => {
    expect(cacheActionForSession(undefined)).toEqual({ action: "none" });
  });

});

describe("DocCacheBinding", () => {
  const key = docCacheKey("user-a", "v", "d1");

  it("paints from the cache, then writes later edits back (debounced)", async () => {
    const b = memoryBackend();
    // A previous session's state.
    const before = new Y.Doc();
    before.getText("content").insert(0, "cached text");
    b.entries.set(key, Y.encodeStateAsUpdate(before));

    const doc = new Y.Doc();
    const { binding, hadCache } = await DocCacheBinding.open(b, key, doc, 20);
    expect(hadCache).toBe(true);
    expect(doc.getText("content").toString()).toBe("cached text");

    doc.getText("content").insert(0, ">> ");
    await new Promise((r) => setTimeout(r, 40));
    const stored = new Y.Doc();
    Y.applyUpdate(stored, b.entries.get(key)!);
    expect(stored.getText("content").toString()).toBe(">> cached text");
    await binding.destroy();
  });

  it("applying the cache is not itself written back as an edit", async () => {
    const b = memoryBackend();
    const before = new Y.Doc();
    before.getText("content").insert(0, "x");
    b.entries.set(key, Y.encodeStateAsUpdate(before));
    const merge = vi.spyOn(b, "merge");
    const doc = new Y.Doc();
    let origin: unknown = null;
    doc.on("update", (_u: Uint8Array, o: unknown) => (origin = o));
    const { binding } = await DocCacheBinding.open(b, key, doc, 10);
    expect(origin).toBe(ORIGIN_CACHE);
    await new Promise((r) => setTimeout(r, 30));
    expect(merge).not.toHaveBeenCalled();
    binding.discard();
  });

  it("offline edits survive in the cache and merge with the server's concurrent edits on reconnect", async () => {
    // Shared history: both sides start from the same server state.
    const server = new Y.Doc();
    server.getText("content").insert(0, "Agenda\n");
    const b = memoryBackend();
    const doc = new Y.Doc();
    const { binding } = await DocCacheBinding.open(b, key, doc, 5);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server), "remote");
    // Offline: typed here, while a teammate typed on the server.
    doc.getText("content").insert(doc.getText("content").length, "- browser item\n");
    server.getText("content").insert(server.getText("content").length, "- teammate item\n");
    await binding.destroy();

    // Reload: a fresh doc paints from the cache, then the sync exchange merges.
    const reopened = new Y.Doc();
    const again = await DocCacheBinding.open(b, key, reopened, 5);
    expect(reopened.getText("content").toString()).toBe("Agenda\n- browser item\n");
    Y.applyUpdate(server, Y.encodeStateAsUpdate(reopened, Y.encodeStateVector(server)));
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(server, Y.encodeStateVector(reopened)));
    const merged = reopened.getText("content").toString();
    expect(server.getText("content").toString()).toBe(merged);
    expect(merged.startsWith("Agenda\n")).toBe(true);
    expect(merged).toContain("- browser item\n");
    expect(merged).toContain("- teammate item\n");
    // Merged, not duplicated: the shared line appears once.
    expect(merged.split("Agenda").length - 1).toBe(1);
    await again.binding.destroy();
  });

  it("discard stops writing and deletes the entry (no access)", async () => {
    const b = memoryBackend();
    const doc = new Y.Doc();
    const { binding } = await DocCacheBinding.open(b, key, doc, 5);
    doc.getText("content").insert(0, "secret");
    await binding.flush();
    expect(b.entries.has(key)).toBe(true);
    await binding.discard();
    expect(b.entries.has(key)).toBe(false);
    doc.getText("content").insert(0, "more");
    await new Promise((r) => setTimeout(r, 20));
    expect(b.entries.has(key)).toBe(false);
  });

  it("an unreadable entry is only a cache: the doc starts empty", async () => {
    const b = memoryBackend();
    b.get = async () => {
      throw new Error("boom");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const doc = new Y.Doc();
    const { hadCache, binding } = await DocCacheBinding.open(b, key, doc);
    expect(hadCache).toBe(false);
    expect(doc.getText("content").length).toBe(0);
    warn.mockRestore();
    await binding.discard();
  });
});

describe("two tabs on one note (merge on write)", () => {
  const key = docCacheKey("user-a", "v", "d1");

  it("divergent offline edits written to the same key both survive", async () => {
    const b = memoryBackend();
    const base = new Y.Doc();
    base.getText("content").insert(0, "Agenda\n");
    const baseState = Y.encodeStateAsUpdate(base);

    const tab1 = new Y.Doc();
    const tab2 = new Y.Doc();
    Y.applyUpdate(tab1, baseState);
    Y.applyUpdate(tab2, baseState);
    const one = await DocCacheBinding.open(b, key, tab1, 5, null);
    const two = await DocCacheBinding.open(b, key, tab2, 5, null);
    tab1.getText("content").insert(7, "tab one\n");
    await one.binding.flush();
    // tab2 has never seen tab one's edit; its write must not erase it.
    tab2.getText("content").insert(7, "tab two\n");
    await two.binding.flush();

    const reopened = new Y.Doc();
    await DocCacheBinding.open(b, key, reopened, 5, null);
    const text = reopened.getText("content").toString();
    expect(text).toContain("tab one\n");
    expect(text).toContain("tab two\n");
    expect(text.split("Agenda").length - 1).toBe(1);
    await one.binding.destroy();
    await two.binding.destroy();
  });

  it("mergeStored folds updates instead of replacing them", () => {
    const a = new Y.Doc();
    a.getText("t").insert(0, "a");
    const c = new Y.Doc();
    c.getText("t").insert(0, "c");
    const merged = mergeStored(Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(c));
    const d = new Y.Doc();
    Y.applyUpdate(d, merged);
    expect(d.getText("t").toString().split("").sort().join("")).toBe("ac");
    const only = Y.encodeStateAsUpdate(c);
    expect(mergeStored(undefined, only)).toBe(only);
  });
});

describe("page lifecycle flush", () => {
  const key = docCacheKey("user-a", "v", "d1");
  const fakePage = () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    return { lifecycle: { window: win, document: doc } as PageLifecycle, win, doc };
  };

  it("pagehide writes edits still inside the debounce at once", async () => {
    const b = memoryBackend();
    const page = fakePage();
    const doc = new Y.Doc();
    // A debounce far longer than the test: only the pagehide can write.
    const { binding } = await DocCacheBinding.open(b, key, doc, 60_000, page.lifecycle);
    doc.getText("content").insert(0, "typed just before closing");
    expect(b.entries.has(key)).toBe(false);
    page.win.dispatchEvent(new Event("pagehide"));
    await Promise.resolve();
    await Promise.resolve();
    const stored = new Y.Doc();
    Y.applyUpdate(stored, b.entries.get(key)!);
    expect(stored.getText("content").toString()).toBe("typed just before closing");
    await binding.discard();
  });

  it("visibilitychange to hidden writes at once; to visible does not", async () => {
    const b = memoryBackend();
    const page = fakePage();
    const doc = new Y.Doc();
    const { binding } = await DocCacheBinding.open(b, key, doc, 60_000, page.lifecycle);
    doc.getText("content").insert(0, "x");
    page.doc.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(b.entries.has(key)).toBe(false);
    page.doc.visibilityState = "hidden";
    page.doc.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();
    expect(b.entries.has(key)).toBe(true);
    await binding.discard();
  });

  it("destroy removes the listeners", async () => {
    const b = memoryBackend();
    const page = fakePage();
    const doc = new Y.Doc();
    const { binding } = await DocCacheBinding.open(b, key, doc, 60_000, page.lifecycle);
    doc.getText("content").insert(0, "x");
    await binding.destroy();
    const merge = vi.spyOn(b, "merge");
    page.win.dispatchEvent(new Event("pagehide"));
    page.doc.visibilityState = "hidden";
    page.doc.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    expect(merge).not.toHaveBeenCalled();
  });
});
