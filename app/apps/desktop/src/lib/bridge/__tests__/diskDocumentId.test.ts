// Which id a bridge's write asks Rust's index to hold for the file
// (`write_note`'s "note identity changed" guard).

import { afterEach, describe, expect, it, vi } from "vitest";

const last = () => writes[writes.length - 1];
const writes = vi.hoisted(() => [] as Array<{ path: string; id: string | undefined; epoch: unknown }>);
vi.mock("../../ipc", () => ({
  writeNoteWithIdentity: vi.fn(async (path: string, _c: string, epoch: unknown, id?: string) => {
    writes.push({ path, id, epoch });
    return "file-1";
  }),
}));

import { createTauriBridgeIO, diskDocumentId, makeDiskIdResolver, setDiskIdResolver } from "../adapter";

afterEach(() => {
  setDiskIdResolver(null);
  writes.length = 0;
});

describe("diskDocumentId", () => {
  it("borrows the index's id for a server doc the registry maps to this path", () => {
    expect(diskDocumentId({ docId: "server-1", path: "A.md", mappedPath: "A.md", indexId: "local-1" })).toBe("local-1");
  });

  it("keeps the doc's own id when the registry maps it elsewhere, so Rust still refuses", () => {
    expect(diskDocumentId({ docId: "server-1", path: "A.md", mappedPath: "B.md", indexId: "local-1" })).toBe("server-1");
  });

  it("keeps the doc's own id for a bridge the registry does not map (the classic editor's)", () => {
    expect(diskDocumentId({ docId: "local-1", path: "A.md", mappedPath: null, indexId: "local-1" })).toBe("local-1");
  });

  it("keeps the doc's own id when the file is not indexed", () => {
    expect(diskDocumentId({ docId: "server-1", path: "A.md", mappedPath: "A.md", indexId: null })).toBe("server-1");
  });
});

describe("a production bridge write", () => {
  it("names the id the resolver gives for its file, keeping the bridge's own id otherwise", async () => {
    const io = createTauriBridgeIO(7);
    await io.writeFileAtomic("A.md", "x", "server-1");
    expect(last()).toEqual({ path: "A.md", id: "server-1", epoch: 7 });

    setDiskIdResolver(async (path, docId, epoch) => (path === "A.md" && docId === "server-1" && epoch === 7 ? "local-1" : docId));
    await io.writeFileAtomic("A.md", "x", "server-1");
    expect(last().id).toBe("local-1");
    await io.writeFileAtomic("B.md", "x", "server-1");
    expect(last().id).toBe("server-1");
  });

  it("falls back to the bridge's own id when the resolver fails", async () => {
    setDiskIdResolver(async () => {
      throw new Error("index unavailable");
    });
    await createTauriBridgeIO(7).writeFileAtomic("A.md", "x", "server-1");
    expect(last().id).toBe("server-1");
  });

  it("asks nothing for a write that names no id", async () => {
    const resolver = vi.fn(async () => "local-1");
    setDiskIdResolver(resolver);
    await createTauriBridgeIO(7).writeFileAtomic("A.md", "x");
    expect(resolver).not.toHaveBeenCalled();
    expect(last().id).toBeUndefined();
  });
});

describe("the resolver the sync layer installs", () => {
  const deps = (shell: string) => ({
    shell: () => shell,
    pathForDocId: (docId: string) => (docId === "server-1" ? "A.md" : null),
    indexId: async (path: string, epoch: unknown) => (path === "A.md" && epoch === 7 ? "local-1" : null),
  });

  it("borrows the index's id on the new screens for a doc mapped to that file", async () => {
    const resolve = makeDiskIdResolver(deps("web"));
    expect(await resolve("A.md", "server-1", 7)).toBe("local-1");
    expect(await resolve("B.md", "server-1", 7)).toBe("server-1");
    expect(await resolve("A.md", "local-9", 7)).toBe("local-9");
  });

  it("changes nothing on the classic screens, whose open note keeps a second, local history", async () => {
    expect(await makeDiskIdResolver(deps("classic"))("A.md", "server-1", 7)).toBe("server-1");
  });

  it("keeps the doc's own id when the index cannot be read", async () => {
    const resolve = makeDiskIdResolver({
      ...deps("web"),
      indexId: async () => {
        throw new Error("index unavailable");
      },
    });
    expect(await resolve("A.md", "server-1", 7)).toBe("server-1");
  });
});
