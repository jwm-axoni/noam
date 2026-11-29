// The Mac app's notes on disk (`web/localVault.ts`): a note in the vault's
// folder opens through the real desktop bridge, its edits reach the `.md`
// file, it opens with no server, and only the newest open owns the one
// bridge slot.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BridgeManager } from "../../lib/bridge/adapter";
import type { FileChanged, VaultInfo } from "../../lib/ipc";
import type { SessionInfo } from "../../lib/api";
import type { SyncStatus } from "../../lib/sync/syncManager";
import { makeHarness } from "../../lib/bridge/__tests__/helpers";
import { createLocalVault, type LocalStoreView } from "../localVault";

const VAULT: VaultInfo = { path: "/vaults/Demo", name: "Demo", epoch: 7 };
const SESSION = { user: { id: "u1", name: "Me", email: "me@example.com" }, activeOrganizationId: "org1" } as unknown as SessionInfo;

function setup(
  opts: {
    files?: Record<string, string>;
    map?: Record<string, string>;
    crdt?: Record<string, string>;
    /** path -> the folder index's own id; defaults to the server's id (a note made on this Mac). */
    index?: Record<string, string>;
  } = {},
) {
  const harness = makeHarness(opts.files ?? {});
  // A note this Mac already synced has its CRDT in SQLite: seed the fake.
  for (const [docId, content] of Object.entries(opts.crdt ?? {})) {
    const d = new Y.Doc();
    d.getText("content").insert(0, content);
    void harness.persistence.appendUpdate(docId, Y.encodeStateAsUpdate(d));
  }
  const bridges = new BridgeManager(harness.io);
  const map = new Map(Object.entries(opts.map ?? {}));
  let state: LocalStoreView = { vault: null, pendingVaultFolder: null, session: null };
  const storeListeners = new Set<() => void>();
  const setStore = (patch: Partial<LocalStoreView>) => {
    state = { ...state, ...patch };
    for (const l of [...storeListeners]) l();
  };
  let syncable = false;
  let current: { status: SyncStatus; readOnly: boolean } | null = null;
  let inbound: { onNotePathChanged?: (d: string) => void; onNoteRemoved?: (d: string) => void } = {};
  let filesCb: ((c: FileChanged[]) => void) | null = null;
  const synced: FileChanged[][] = [];
  const attachmentPings: number[] = [];
  const listings: number[] = [];
  const currentSession = vi.fn(async (): Promise<SessionInfo | null> => SESSION);
  const disabled: number[] = [];
  const activateOrg = vi.fn(async () => {
    setStore({ vault: VAULT });
    syncable = true;
  });
  const local = createLocalVault({
    store: {
      get: () => state,
      subscribe: (cb) => {
        storeListeners.add(cb);
        return () => storeListeners.delete(cb);
      },
      setSession: (session) => setStore({ session }),
      setVault: (v) => setStore({ vault: v }),
      activateOrg,
    },
    sync: {
      isSyncable: () => syncable,
      registryVaultId: () => (syncable ? "vault1" : null),
      pathForDocId: (docId) => [...map].find(([, d]) => d === docId)?.[0] ?? null,
      noteIdForPath: async (p) => (opts.index ? (opts.index[p] ?? null) : (map.get(p) ?? null)),
      hasHistory: async (docId) => {
        const st = await harness.persistence.loadState(docId);
        return Boolean(st.snapshot) || st.updates.length > 0;
      },
      willSync: (p) => map.has(p),
      openDoc: async (_bridge, relPath) => {
        current = { status: "offline", readOnly: false };
        return {
          awareness: {} as never,
          sync: map.has(relPath) ? (current as never) : null,
          readOnly: false,
          status: "offline",
        };
      },
      closeCurrent: () => {
        current = null;
      },
      currentSync: () => current,
      disable: () => {
        disabled.push(1);
        syncable = false;
        current = null;
      },
      handleLocalFilesChanged: (c) => synced.push(c),
      handleAttachmentChanged: () => attachmentPings.push(1),
      setRegistryMapListener: () => {},
      setInboundListeners: (l) => {
        inbound = l;
      },
    },
    bridges,
    ipc: {
      onFilesChanged: async (cb) => {
        filesCb = cb;
        return () => {};
      },
      onVaultOpened: async () => () => {},
      listAttachments: async () => {
        listings.push(1);
        return [{ relPath: "attachments/a.png", size: 12, sha256: "x" } as never];
      },
    },
    currentSession: () => currentSession(),
    fileUrl: (root, rel) => `asset://localhost${root}/${rel}`,
    log: () => {},
  });
  const ready = async () => {
    local.attach("org1");
    await vi.waitFor(() => expect(local.info("org1").state).toBe("ready"));
  };
  const openNote = (docId: string, cancelled = () => false) =>
    local.open({ orgId: "org1", vaultId: "vault1", docId, onStatus: () => {}, onAccessRecheck: () => {}, cancelled });
  return {
    listings,
    harness,
    bridges,
    local,
    ready,
    openNote,
    activateOrg,
    currentSession,
    disabled,
    store: () => state,
    setStore,
    isSyncable: () => syncable,
    inbound: () => inbound,
    files: () => filesCb,
    synced,
    attachmentPings,
    current: () => current,
  };
}

let disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers) d();
  disposers = [];
});

describe("the vault's folder on this Mac", () => {
  it("opens the bound folder through the classic switch and reports where it is", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    expect(t.local.info("org1").state).toBe("none");
    await t.ready();
    expect(t.activateOrg).toHaveBeenCalledWith("org1");
    expect(t.local.info("org1")).toEqual({ state: "ready", path: VAULT.path });
    // Another vault's info is not this folder.
    expect(t.local.info("org2").state).toBe("none");
    // A stable snapshot (useSyncExternalStore needs one).
    expect(t.local.info("org1")).toBe(t.local.info("org1"));
  });

  it("uses the session it already holds when the server cannot be asked", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    t.setStore({ session: SESSION });
    t.currentSession.mockRejectedValueOnce(new Error("Failed to fetch"));
    await t.ready();
    expect(t.activateOrg).toHaveBeenCalledWith("org1");
  });

  it("is not left opening when there is no session at all", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    t.currentSession.mockRejectedValueOnce(new Error("Failed to fetch"));
    t.local.attach("org1");
    await vi.waitFor(() => expect(t.local.info("org1").state).toBe("error"));
  });

  it("undoes a vault switch that finishes after sign-out", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    let release: () => void = () => {};
    t.activateOrg.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            // What the store action does when it lands: its session back, sync on.
            t.setStore({ vault: VAULT, session: SESSION });
            resolve();
          };
        }),
    );
    t.local.attach("org1");
    await vi.waitFor(() => expect(t.activateOrg).toHaveBeenCalled());
    t.local.detach();
    const before = t.disabled.length;
    release();
    await vi.waitFor(() => expect(t.disabled.length).toBeGreaterThan(before));
    expect(t.store().session).toBeNull();
    expect(t.local.info("org1").state).toBe("none");
  });

  it("reports a folder the classic switch could not open", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    t.activateOrg.mockImplementationOnce(async () => {
      throw new Error("Permission denied");
    });
    t.local.attach("org1");
    await vi.waitFor(() => expect(t.local.info("org1").state).toBe("error"));
    expect(t.local.info("org1").error).toBe("Permission denied");
  });
});

describe("a note opened from the folder", () => {
  it("is the bridge's doc, opens with no server, and its edits land in the .md file", async () => {
    const t = setup({ files: { "HR/Remote work.md": "Core hours" }, map: { "HR/Remote work.md": "d1" }, crdt: { d1: "Core hours" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("d1");
    expect(note).not.toBeNull();
    // Offline (the fake provider never syncs): the text is the folder's.
    expect(note!.text.toString()).toBe("Core hours");
    expect(note!.relPath).toBe("HR/Remote work.md");
    expect(note!.doc).toBe(t.bridges.currentBridge()!.doc);
    expect(note!.undo).toBe(t.bridges.currentBridge()!.undoManager);
    // The open's own check against the file settles first (as before any
    // person can type); then an editor keystroke (any non-disk origin) is
    // egested to disk.
    await new Promise((r) => setTimeout(r, 400));
    note!.doc.transact(() => note!.text.insert(note!.text.length, " are 10 to 3"), "editor");
    await vi.waitFor(() => expect(t.harness.fs.get("HR/Remote work.md")).toBe("Core hours are 10 to 3"), { timeout: 2000 });
    note!.close();
    await vi.waitFor(() => expect(t.bridges.currentBridge()).toBeNull());
    expect(t.current()).toBeNull();
  });

  it("keeps a note this Mac got from the server under the server's id, the history the feed shares", async () => {
    const t = setup({
      files: { "Your first week.md": "Welcome" },
      map: { "Your first week.md": "server-1" },
      index: { "Your first week.md": "local-1" },
      crdt: { "server-1": "Welcome" },
    });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("server-1");
    expect(note).not.toBeNull();
    expect(t.bridges.currentBridge()!.docId).toBe("server-1");
    // Offline, it opens from that history, never empty.
    expect(note!.text.toString()).toBe("Welcome");
    note!.close();
  });

  it("opens a note the classic editor has a history for under that history", async () => {
    // Classic keyed it by the index's local id. Opening it anywhere else would
    // leave classic a stale history to ingest the file into on the next switch.
    const t = setup({
      files: { "Your first week.md": "Welcome aboard" },
      map: { "Your first week.md": "server-1" },
      index: { "Your first week.md": "local-1" },
      crdt: { "local-1": "Welcome aboard", "server-1": "Welcome" },
    });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("server-1");
    expect(t.bridges.currentBridge()!.docId).toBe("local-1");
    expect(note!.text.toString()).toBe("Welcome aboard");
    await new Promise((r) => setTimeout(r, 400));
    note!.doc.transact(() => note!.text.insert(note!.text.length, "!"), "editor");
    await vi.waitFor(() => expect(t.harness.fs.get("Your first week.md")).toBe("Welcome aboard!"), { timeout: 2000 });
    // The write names the id the index holds, so Rust takes it as it is.
    expect(t.harness.fs.lastExpectedDocumentId).toBe("local-1");
    // The registry still names the note by the server's id.
    let lost = 0;
    note!.onLost(() => lost++);
    t.inbound().onNoteRemoved?.("server-1");
    expect(lost).toBe(1);
    note!.close();
  });

  it("flushes a pending write when the note closes", async () => {
    const t = setup({ files: { "a.md": "x" }, map: { "a.md": "d1" }, crdt: { d1: "x" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("d1");
    await new Promise((r) => setTimeout(r, 400));
    note!.doc.transact(() => note!.text.insert(1, "y"), "editor");
    note!.close();
    await vi.waitFor(() => expect(t.harness.fs.get("a.md")).toBe("xy"));
  });

  it("is not opened from the folder when it is not mapped there, or for another vault", async () => {
    const t = setup({ files: { "a.md": "x" }, map: { "a.md": "d1" } });
    disposers.push(t.local.dispose);
    await t.ready();
    expect(await t.openNote("not-here")).toBeNull();
    expect(await t.local.open({ orgId: "org2", vaultId: "vault1", docId: "d1", onStatus: () => {}, onAccessRecheck: () => {}, cancelled: () => false })).toBeNull();
    expect(await t.local.open({ orgId: "org1", vaultId: "vault9", docId: "d1", onStatus: () => {}, onAccessRecheck: () => {}, cancelled: () => false })).toBeNull();
    expect(t.bridges.currentBridge()).toBeNull();
  });

  it("lets only the newest open own the slot, and an older close never closes it", async () => {
    const t = setup({ files: { "a.md": "A", "b.md": "B" }, map: { "a.md": "dA", "b.md": "dB" }, crdt: { dA: "A", dB: "B" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const a = await t.openNote("dA");
    // React closes A before it opens B (cleanup, then effect).
    a!.close();
    const b = await t.openNote("dB");
    expect(b!.text.toString()).toBe("B");
    a!.close(); // a second, late close of A
    await new Promise((r) => setTimeout(r, 20));
    expect(t.bridges.currentBridge()?.docId).toBe("dB");
    expect(t.current()).not.toBeNull();
  });

  it("drops an open overtaken by a newer one", async () => {
    const t = setup({ files: { "a.md": "A", "b.md": "B" }, map: { "a.md": "dA", "b.md": "dB" }, crdt: { dA: "A", dB: "B" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const first = t.openNote("dA");
    const second = t.openNote("dB");
    expect(await first).toBeNull();
    expect((await second)!.text.toString()).toBe("B");
    expect(t.bridges.currentBridge()?.docId).toBe("dB");
  });

  it("closes what it opened when the view went away mid-open", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    let gone = false;
    const p = t.openNote("dA", () => gone);
    gone = true;
    expect(await p).toBeNull();
    await vi.waitFor(() => expect(t.bridges.currentBridge()).toBeNull());
  });

  it("tells the view to reopen when the registry moves or removes the note", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("dA");
    const lost = vi.fn();
    note!.onLost(lost);
    t.inbound().onNotePathChanged?.("other");
    expect(lost).not.toHaveBeenCalled();
    t.inbound().onNoteRemoved?.("dA");
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("tells the view to reopen when its bridge is destroyed under it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
      disposers.push(t.local.dispose);
      await t.ready();
      const note = await t.openNote("dA");
      const lost = vi.fn();
      note!.onLost(lost);
      await t.bridges.closeCurrent(); // e.g. a vault switch closed the slot
      vi.advanceTimersByTime(1100);
      expect(lost).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes the folder's file events to the open bridge and the sync layer", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("dA");
    t.harness.fs.externalWrite("a.md", "A edited by an agent");
    t.files()!([
      { path: "a.md", kind: "modified" },
      { path: "attachments/p.png", kind: "modified" },
    ]);
    expect(t.synced).toEqual([[{ path: "a.md", kind: "modified" }]]);
    expect(t.attachmentPings).toHaveLength(1);
    await vi.waitFor(() => expect(note!.text.toString()).toBe("A edited by an agent"), { timeout: 2000 });
  });

  it("stops everything on sign-out", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("dA");
    const lost = vi.fn();
    note!.onLost(lost);
    const detached = t.local.detach();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(t.local.info("org1").state).toBe("none");
    await detached;
    expect(t.bridges.currentBridge()).toBeNull();
    expect(await t.openNote("dA")).toBeNull();
  });

  it("writes the last keystroke before sign-out finishes", async () => {
    const t = setup({ files: { "a.md": "x" }, map: { "a.md": "d1" }, crdt: { d1: "x" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("d1");
    await new Promise((r) => setTimeout(r, 400));
    note!.doc.transact(() => note!.text.insert(1, "y"), "editor");
    await t.local.detach();
    // No wait: the reload that follows sign-out may come at once.
    expect(t.harness.fs.get("a.md")).toBe("xy");
  });

  it("closes a folder note still opening when the newest note takes the server path", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const first = t.openNote("dA");
    // A is past the ready check and inside the bridge open.
    await Promise.resolve();
    await Promise.resolve();
    const second = t.openNote("not-in-the-folder");
    expect(await second).toBeNull();
    expect(await first).toBeNull();
    await vi.waitFor(() => expect(t.bridges.currentBridge()).toBeNull());
    expect(t.current()).toBeNull();
  });

  it("closes a resident folder note when the next note takes the server path", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    expect(await t.openNote("dA")).not.toBeNull();
    // The view never closed A (it was overtaken): B still frees the slot.
    expect(await t.openNote("not-in-the-folder")).toBeNull();
    await vi.waitFor(() => expect(t.bridges.currentBridge()).toBeNull());
  });

  it("knows at once when the bridge is destroyed under the note", async () => {
    const t = setup({ files: { "a.md": "A" }, map: { "a.md": "dA" }, crdt: { dA: "A" } });
    disposers.push(t.local.dispose);
    await t.ready();
    const note = await t.openNote("dA");
    const lost = vi.fn();
    note!.onLost(lost);
    await t.bridges.closeCurrent();
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("reads the attachment listing once until attachments change", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    await t.ready();
    await t.local.attachments("vault1")!.list();
    await t.local.attachments("vault1")!.list();
    expect(t.listings).toHaveLength(1);
    t.files()!([{ path: "attachments/b.png", kind: "modified" }]);
    await t.local.attachments("vault1")!.list();
    expect(t.listings).toHaveLength(2);
  });

  it("lists the folder's attachments and draws them from the folder", async () => {
    const t = setup();
    disposers.push(t.local.dispose);
    expect(t.local.attachments("vault1")).toBeNull();
    await t.ready();
    const files = t.local.attachments("vault1")!;
    expect(await files.list()).toEqual([{ path: "attachments/a.png", size: 12 }]);
    expect(files.url("attachments/a.png")).toBe(`asset://localhost${VAULT.path}/attachments/a.png`);
    expect(t.local.attachments("vault9")).toBeNull();
  });
});
