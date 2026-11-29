// Before a bridge keyed by the server's doc id writes a file, the folder's
// index takes that id for it (`write_note`'s "note identity changed" guard).

import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("../../ipc", () => ({
  writeNoteWithIdentity: vi.fn(async (path: string, _c: string, _epoch: unknown, id?: string) => {
    calls.push(`write ${path} ${id ?? "-"}`);
    return "file-1";
  }),
}));

import { createTauriBridgeIO, makeAdoptServerId, setBeforeWrite, shouldAdoptServerId } from "../adapter";

afterEach(() => {
  setBeforeWrite(null);
  calls.length = 0;
});

describe("shouldAdoptServerId", () => {
  const base = {
    docId: "server-1",
    path: "A.md",
    mappedPath: "A.md",
    mappedDocId: "server-1",
    indexId: "local-1",
    indexIdHasHistory: false,
  };

  it("re-keys a file the registry maps to this server doc both ways", () => {
    expect(shouldAdoptServerId(base)).toBe(true);
  });

  it("leaves it when the registry maps the doc elsewhere or the path to another doc", () => {
    expect(shouldAdoptServerId({ ...base, mappedPath: "B.md" })).toBe(false);
    expect(shouldAdoptServerId({ ...base, mappedDocId: "server-2" })).toBe(false);
  });

  it("leaves it for a bridge the registry does not map (the classic editor's)", () => {
    expect(shouldAdoptServerId({ ...base, docId: "local-1", mappedPath: null })).toBe(false);
  });

  it("leaves a file that is not indexed, or already has the server's id", () => {
    expect(shouldAdoptServerId({ ...base, indexId: null })).toBe(false);
    expect(shouldAdoptServerId({ ...base, indexId: "server-1" })).toBe(false);
  });

  it("never re-keys a note the classic editor keeps a history for", () => {
    expect(shouldAdoptServerId({ ...base, indexIdHasHistory: true })).toBe(false);
  });
});

describe("the hook the sync layer installs", () => {
  const deps = (shell: string, history: Record<string, boolean> = {}) => ({
    shell: () => shell,
    pathForDocId: (docId: string) => (docId === "server-1" ? "A.md" : null),
    docIdForPath: (path: string) => (path === "A.md" ? "server-1" : null),
    indexId: async (path: string, epoch: unknown) => (path === "A.md" && epoch === 7 ? "local-1" : null),
    hasHistory: vi.fn(async (docId: string) => history[docId] ?? false),
    rebind: vi.fn(async (path: string, docId: string) => {
      calls.push(`rebind ${path} ${docId}`);
      return true;
    }),
  });

  it("re-keys the index on the new screens before the write lands", async () => {
    const d = deps("web");
    setBeforeWrite(makeAdoptServerId(d));
    await createTauriBridgeIO(7).writeFileAtomic("A.md", "x", "server-1");
    expect(calls).toEqual(["rebind A.md server-1", "write A.md server-1"]);
  });

  it("does nothing on the classic screens", async () => {
    const d = deps("classic");
    await makeAdoptServerId(d)("A.md", "server-1", 7);
    expect(d.rebind).not.toHaveBeenCalled();
  });

  it("does nothing for a doc mapped elsewhere", async () => {
    const d = deps("web");
    await makeAdoptServerId(d)("B.md", "server-1", 7);
    expect(d.rebind).not.toHaveBeenCalled();
  });

  it("leaves a note with a classic history alone, and asks only once", async () => {
    const d = deps("web", { "local-1": true });
    const hook = makeAdoptServerId(d);
    await hook("A.md", "server-1", 7);
    await hook("A.md", "server-1", 7);
    expect(d.rebind).not.toHaveBeenCalled();
    expect(d.hasHistory).toHaveBeenCalledTimes(1);
  });

  it("leaves the row alone when it cannot tell whether a classic history exists", async () => {
    const d = { ...deps("web"), hasHistory: vi.fn(async () => Promise.reject(new Error("index unavailable"))) };
    await makeAdoptServerId(d)("A.md", "server-1", 7);
    expect(d.rebind).not.toHaveBeenCalled();
  });

  it("still writes when the hook fails", async () => {
    setBeforeWrite(async () => {
      throw new Error("index unavailable");
    });
    await createTauriBridgeIO(7).writeFileAtomic("A.md", "x", "server-1");
    expect(calls).toEqual(["write A.md server-1"]);
  });

  it("asks nothing for a write that names no id", async () => {
    const hook = vi.fn(async () => undefined);
    setBeforeWrite(hook);
    await createTauriBridgeIO(7).writeFileAtomic("A.md", "x");
    expect(hook).not.toHaveBeenCalled();
  });
});
