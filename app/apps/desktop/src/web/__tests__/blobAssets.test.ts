import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://localhost${path}`,
}));

import { ApiClient, type BlobMeta } from "../../lib/api";
import { attachmentRelPath, saveAttachment } from "../../lib/attachments";
import { resolveVaultAsset } from "../../lib/fileTypes/assetResolver";
import {
  BLOB_RELIST_DELAYS_MS,
  UNAVAILABLE_ASSET,
  BLOB_RETRY_MS,
  drawableType,
  WebAssetIndex,
  assetSrc,
  blobUrl,
  blobPath,
  indexBlobs,
  onBlobSettled,
  setBlobLoader,
  resolveWebAsset,
  uploadWebAttachment,
  importWebImage,
} from "../blobAssets";

vi.mock("../../lib/ipc", () => ({ writeBinaryFile: vi.fn() }));

const meta = (id: string, relPath: string | null, extra: Partial<BlobMeta> = {}): BlobMeta =>
  ({ id, sha256: `sha-${id}`, relPath, size: 1234, mime: "image/png", ...extra }) as BlobMeta;

describe("embed resolution: desktop vs web", () => {
  const index = indexBlobs([meta("b-1", "attachments/map.png"), meta("b-2", "Docs/attachments/rel.png")]);

  it("the same vault path is an asset: URL on the desktop and the blob route on the web", () => {
    const source = "/attachments/map.png";
    expect(resolveVaultAsset({ vaultPath: "/vault", documentPath: "Whiteboard.md", source })).toBe(
      "asset://localhost/vault/attachments/map.png",
    );
    expect(resolveWebAsset({ index, documentPath: "Whiteboard.md", source })).toEqual({
      kind: "url",
      url: "/api/blobs/b-1",
    });
  });

  it("resolves relative and encoded paths against the note's folder, like the desktop", () => {
    expect(resolveWebAsset({ index, documentPath: "Docs/Note.md", source: "attachments/rel.png" })).toEqual({
      kind: "url",
      url: "/api/blobs/b-2",
    });
    expect(resolveWebAsset({ index, documentPath: "Docs/Deep/Note.md", source: "../attachments/rel.png" })).toEqual({
      kind: "url",
      url: "/api/blobs/b-2",
    });
    expect(resolveWebAsset({ index, documentPath: "x.md", source: "/attachments/m%61p.png#zoom" })).toEqual({
      kind: "url",
      url: "/api/blobs/b-1",
    });
  });

  it("passes loadable URLs through and loads nothing for asset:/tauri: or vault escapes", () => {
    expect(resolveWebAsset({ index, documentPath: "a.md", source: "https://example.com/i.png" })).toEqual({
      kind: "url",
      url: "https://example.com/i.png",
    });
    expect(resolveWebAsset({ index, documentPath: "a.md", source: "data:image/png;base64,AA" }).kind).toBe("url");
    for (const source of ["asset://localhost/etc/passwd", "tauri://x", "javascript:alert(1)", "../../outside.png", ""]) {
      const r = resolveWebAsset({ index, documentPath: "a.md", source });
      expect(r.kind).toBe("none");
      expect(assetSrc(r)).toBe(UNAVAILABLE_ASSET);
    }
  });

  it("is pending (the widget's Loading state) until the blob list answers", () => {
    const r = resolveWebAsset({ index: null, documentPath: "a.md", source: "/attachments/map.png" });
    expect(r).toEqual({ kind: "pending", path: "attachments/map.png" });
    expect(assetSrc(r)).toBe("");
  });

  it("refusal: a path with no blob this person may read loads nothing and names nothing", () => {
    // The server's list leaves out what this person may not read, so the
    // index simply has no entry: no id, no size, no stored name.
    const r = resolveWebAsset({ index, documentPath: "a.md", source: "/attachments/secret.png" });
    expect(r).toEqual({ kind: "missing", path: "attachments/secret.png" });
    const src = assetSrc(r);
    expect(src).toBe(UNAVAILABLE_ASSET);
    expect(src).not.toContain("/api/blobs");
  });

  it("indexes by path, skipping pathless rows, first row wins", () => {
    const m = indexBlobs([meta("a", null), meta("b", "/attachments/x.png"), meta("c", "attachments/x.png")]);
    expect([...m]).toEqual([["attachments/x.png", "b"]]);
    expect(blobUrl("a b/c")).toBe("/api/blobs/a%20b%2Fc");
  });
});

describe("WebAssetIndex", () => {
  function harness(lists: Array<BlobMeta[] | Error>) {
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const list = vi.fn(async () => {
      const next = lists.length > 1 ? lists.shift()! : lists[0];
      if (next instanceof Error) throw next;
      return next;
    });
    const onChange = vi.fn();
    const index = new WebAssetIndex({
      list,
      onChange,
      setTimeout: ((fn: () => void, ms: number) => {
        timers.push({ fn, ms });
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      }) as never,
      clearTimeout: () => {},
    });
    const fire = async () => {
      const t = timers.shift();
      t?.fn();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      return t?.ms;
    };
    return { index, list, onChange, timers, fire };
  }

  it("redraws once the first list answers, then resolves to the blob route", async () => {
    const h = harness([[meta("b-1", "attachments/map.png")]]);
    expect(h.index.resolve("n.md", "/attachments/map.png")).toBe("");
    await h.index.load();
    expect(h.onChange).toHaveBeenCalledTimes(1);
    expect(h.index.resolve("n.md", "/attachments/map.png")).toBe("/api/blobs/b-1");
    expect(h.timers).toHaveLength(0);
  });

  it("re-lists with backoff when an embed is missing, and redraws when it appears", async () => {
    const h = harness([[], [], [meta("p-1", "attachments/pasted.png")]]);
    await h.index.load();
    expect(h.index.resolve("n.md", "/attachments/pasted.png")).toBe(UNAVAILABLE_ASSET);
    expect(await h.fire()).toBe(BLOB_RELIST_DELAYS_MS[0]);
    expect(h.onChange).toHaveBeenCalledTimes(1); // still missing: no redraw
    expect(await h.fire()).toBe(BLOB_RELIST_DELAYS_MS[1]);
    expect(h.onChange).toHaveBeenCalledTimes(2);
    expect(h.index.resolve("n.md", "/attachments/pasted.png")).toBe("/api/blobs/p-1");
    expect(h.timers).toHaveLength(0);
    expect(h.list).toHaveBeenCalledTimes(3);
  });

  it("stops after the last delay for a path that never appears", async () => {
    const h = harness([[]]);
    await h.index.load();
    h.index.resolve("n.md", "/attachments/never.png");
    const delays: number[] = [];
    while (h.timers.length) delays.push((await h.fire())!);
    expect(delays).toEqual([...BLOB_RELIST_DELAYS_MS]);
    // Resolving it again (every redraw does) does not start another run.
    h.index.resolve("n.md", "/attachments/never.png");
    expect(h.timers).toHaveLength(0);
  });

  it("a failed first list leaves embeds unavailable instead of loading forever", async () => {
    const h = harness([new Error("offline")]);
    await h.index.load();
    expect(h.index.loaded).toBe(true);
    expect(h.onChange).toHaveBeenCalledTimes(1);
    expect(h.index.resolve("n.md", "/attachments/map.png")).toBe(UNAVAILABLE_ASSET);
  });

  it("does nothing after destroy", async () => {
    const h = harness([[meta("b-1", "attachments/map.png")]]);
    h.index.destroy();
    await h.index.load();
    expect(h.list).not.toHaveBeenCalled();
    expect(h.onChange).not.toHaveBeenCalled();
  });
});

describe("paste upload on the web", () => {
  it("names the bytes like the desktop, uploads them with the cookie session, returns the embed src", async () => {
    const bytes = Uint8Array.of(137, 80, 78, 71, 1, 2, 3);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const relPath = (init.headers as Record<string, string>)["x-rel-path"];
      return new Response(JSON.stringify(meta("new-1", relPath)), { status: 201 });
    }) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });

    const src = await uploadWebAttachment(api, "vault-1", bytes, "png");

    const rel = await attachmentRelPath(bytes, "png");
    expect(src).toBe(`/${rel}`);
    // The desktop's own naming for the same bytes.
    expect(await saveAttachment(bytes, "png")).toBe(`/${rel}`);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://notes.example.com/api/vaults/vault-1/blobs");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(calls[0].init.method).toBe("POST");
    expect(headers["x-rel-path"]).toBe(rel);
    expect(headers["Content-Type"]).toBe("image/png");
    expect(headers.Authorization).toBeUndefined(); // the session cookie, never a bearer
  });

  it("embeds the server's path when the same bytes are already stored under another one", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ...meta("old-1", "attachments/noam/covers/c.png"), deduped: true }), {
        status: 200,
      })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
    expect(await uploadWebAttachment(api, "v", Uint8Array.of(1), "png")).toBe("/attachments/noam/covers/c.png");
  });

  it("encodes each path segment, so #, ? and a space survive and resolve back to the blob", async () => {
    const stored = ["attachments/photo#1.png", "attachments/what?.png", "attachments/My Pic.png"];
    const index = indexBlobs(stored.map((p, i) => meta(`b-${i}`, p)));
    const srcs: string[] = [];
    for (const [i, relPath] of stored.entries()) {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ ...meta(`b-${i}`, relPath), deduped: true }), {
          status: 200,
        })) as unknown as typeof fetch;
      const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
      const src = await uploadWebAttachment(api, "v", Uint8Array.of(i), "png");
      srcs.push(src);
      // The editor resolves the embed it wrote to that same blob, from any note.
      expect(resolveWebAsset({ index, documentPath: "Folder/Note.md", source: src })).toEqual({
        kind: "url",
        url: blobUrl(`b-${i}`),
      });
    }
    expect(srcs).toEqual([
      "/attachments/photo%231.png",
      "/attachments/what%3F.png",
      "/attachments/My%20Pic.png",
    ]);
  });

  it("never embeds an unsafe path the server echoes back", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify(meta("x", ".context/index.sqlite")), { status: 200 })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
    const src = await uploadWebAttachment(api, "v", Uint8Array.of(9), "png");
    expect(src).toMatch(/^\/attachments\/[0-9a-f]{16}\.png$/);
  });

  it("propagates a refused upload (the paste path logs it and inserts nothing)", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "This vault is read-only for you" }), { status: 403 })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
    await expect(uploadWebAttachment(api, "v", Uint8Array.of(9), "png")).rejects.toMatchObject({ status: 403 });
  });
});

describe("pasted web images on the web", () => {
  it("asks the server to import the URL and embeds the stored path", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(meta("img-1", "attachments/0123456789abcdef.png")), { status: 201 });
    }) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
    expect(await importWebImage(api, "vault-1", "https://cdn.example/a.png")).toBe("/attachments/0123456789abcdef.png");
    expect(calls[0].url).toBe("https://notes.example.com/api/vaults/vault-1/blobs/import-url");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ url: "https://cdn.example/a.png" });
  });

  it("throws on a refusal, so the paste keeps its remote link", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "private", code: "private_address" }), { status: 400 })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
    await expect(importWebImage(api, "v", "http://10.0.0.1/a.png")).rejects.toMatchObject({ status: 400 });
  });

  it("refuses a stored path outside attachments/", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify(meta("x", "../etc/passwd")), { status: 201 })) as unknown as typeof fetch;
    const api = new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl });
    await expect(importWebImage(api, "v", "https://cdn.example/a.png")).rejects.toThrow();
  });
});

describe("a host that fetches blobs itself (the Mac app)", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("without a loader, an embed is the plain download route", () => {
    setBlobLoader(null);
    expect(blobUrl("b-1")).toBe("/api/blobs/b-1");
    expect(blobPath("a b")).toBe("/api/blobs/a%20b");
  });

  it("fetches each blob once, says Loading until it lands, then draws an object URL", async () => {
    const loader = vi.fn(async () => new Uint8Array([137, 80, 78, 71]));
    setBlobLoader(loader);
    const settled = vi.fn();
    const off = onBlobSettled(settled);
    try {
      expect(blobUrl("b-1")).toBe("");
      expect(blobUrl("b-1")).toBe("");
      expect(loader).toHaveBeenCalledTimes(1);
      await flush();
      expect(settled).toHaveBeenCalledTimes(1);
      const url = blobUrl("b-1");
      expect(url.startsWith("blob:")).toBe(true);
      expect(blobUrl("b-1")).toBe(url);
      expect(loader).toHaveBeenCalledTimes(1);
    } finally {
      off();
      setBlobLoader(null);
    }
  });

  it("a failed fetch is the unavailable embed, not Loading forever", async () => {
    setBlobLoader(async () => {
      throw new Error("403");
    });
    try {
      expect(blobUrl("b-2")).toBe("");
      await flush();
      expect(blobUrl("b-2")).toBe(UNAVAILABLE_ASSET);
    } finally {
      setBlobLoader(null);
    }
  });

  it("an object URL keeps a media type (an SVG needs one to draw) and nothing else", async () => {
    expect(drawableType("image/svg+xml")).toBe("image/svg+xml");
    expect(drawableType("IMAGE/PNG")).toBe("image/png");
    expect(drawableType("video/mp4")).toBe("video/mp4");
    expect(drawableType("application/pdf")).toBe("application/pdf");
    for (const t of ["text/html", "application/xhtml+xml", "text/javascript", "image/svg+xml; x", ""]) {
      expect(drawableType(t)).toBe("");
    }
    const made: Blob[] = [];
    const create = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
      made.push(b as Blob);
      return `blob:test/${made.length}`;
    });
    setBlobLoader(async (id) => ({ bytes: new Uint8Array([60]), type: id === "svg" ? "image/svg+xml" : "text/html" }));
    try {
      blobUrl("svg");
      blobUrl("html");
      await flush();
      expect(made.map((b) => b.type)).toEqual(["image/svg+xml", ""]);
    } finally {
      setBlobLoader(null);
      create.mockRestore();
    }
  });

  it("a failed fetch is tried again after a while, so one dropped connection is not permanent", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    let fail = true;
    const loader = vi.fn(async () => {
      if (fail) throw new Error("offline");
      return new Uint8Array([1]);
    });
    setBlobLoader(loader);
    try {
      expect(blobUrl("b-9")).toBe("");
      await flush();
      expect(blobUrl("b-9")).toBe(UNAVAILABLE_ASSET);
      now.mockReturnValue(1_000_000 + BLOB_RETRY_MS - 1);
      expect(blobUrl("b-9")).toBe(UNAVAILABLE_ASSET);
      expect(loader).toHaveBeenCalledTimes(1);
      fail = false;
      now.mockReturnValue(1_000_000 + BLOB_RETRY_MS);
      expect(blobUrl("b-9")).toBe("");
      await flush();
      expect(blobUrl("b-9").startsWith("blob:")).toBe(true);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
      setBlobLoader(null);
    }
  });

  it("a fetch that lands after the loader was swapped is dropped", async () => {
    let release: (b: Uint8Array) => void = () => {};
    setBlobLoader(() => new Promise<Uint8Array>((r) => (release = r)));
    const settled = vi.fn();
    const off = onBlobSettled(settled);
    try {
      expect(blobUrl("b-3")).toBe("");
      setBlobLoader(async () => new Uint8Array([1]));
      release(new Uint8Array([2]));
      await flush();
      expect(settled).not.toHaveBeenCalled();
      expect(blobUrl("b-3")).toBe("");
    } finally {
      off();
      setBlobLoader(null);
    }
  });

  it("an index redraws its embeds as each fetched blob lands, and stops once destroyed", async () => {
    setBlobLoader(async () => new Uint8Array([1, 2, 3]));
    const onChange = vi.fn();
    const index = new WebAssetIndex({ list: async () => [meta("b-9", "attachments/x.png")], onChange });
    try {
      await index.load();
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(index.resolve("Note.md", "attachments/x.png")).toBe("");
      await flush();
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(index.resolve("Note.md", "attachments/x.png").startsWith("blob:")).toBe(true);
      index.destroy();
      setBlobLoader(async () => new Uint8Array([4]));
      expect(index.resolve("Note.md", "attachments/x.png")).toBe("");
      await flush();
      expect(onChange).toHaveBeenCalledTimes(2);
    } finally {
      setBlobLoader(null);
    }
  });

  it("an attachment's Open gets the server path whatever draws the embed", async () => {
    setBlobLoader(async () => new Uint8Array([1]));
    const index = new WebAssetIndex({ list: async () => [meta("b-7", "attachments/brief.pdf")], onChange: () => {} });
    try {
      expect(index.attachmentPath("Note.md", "attachments/brief.pdf")).toBeNull();
      await index.load();
      expect(index.attachmentPath("Note.md", "attachments/brief.pdf")).toBe("/api/blobs/b-7");
      expect(index.attachmentPath("Note.md", "attachments/none.pdf")).toBeNull();
      expect(index.attachmentPath("Note.md", "https://example.org/a.pdf")).toBeNull();
    } finally {
      index.destroy();
      setBlobLoader(null);
    }
  });
});

describe("WebAssetIndex with the Mac app's folder", () => {
  const folder = (files: Array<{ path: string; size: number }>) => {
    const listeners = new Set<() => void>();
    return {
      files,
      list: vi.fn(async () => files),
      url: (rel: string) => `asset://localhost/vaults/Demo/${rel}`,
      onChange: (cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      fire: () => {
        for (const l of [...listeners]) l();
      },
    };
  };

  it("draws a path that is a file in the folder from the folder, decoration kept", async () => {
    const local = folder([{ path: "attachments/map.png", size: 99 }]);
    const index = new WebAssetIndex({ list: async () => [meta("b-1", "attachments/map.png")], onChange: () => {}, local });
    await index.load();
    await vi.waitFor(() =>
      expect(index.resolve("Docs/Plan.md", "/attachments/map.png#w=200")).toBe(
        "asset://localhost/vaults/Demo/attachments/map.png#w=200",
      ),
    );
    expect(index.info("Docs/Plan.md", "/attachments/map.png")).toEqual({ size: 99 });
    // An outside URL is never rewritten to the folder.
    expect(index.resolve("Docs/Plan.md", "https://example.com/a.png")).toBe("https://example.com/a.png");
    index.destroy();
  });

  it("falls back to the blob store for a path the folder does not have yet", async () => {
    const local = folder([]);
    const index = new WebAssetIndex({ list: async () => [meta("b-2", "attachments/new.png")], onChange: () => {}, local });
    await index.load();
    expect(index.resolve("a.md", "/attachments/new.png")).toBe(blobPath("b-2"));
    index.destroy();
  });

  it("still draws folder images when the server cannot be reached (offline)", async () => {
    const local = folder([{ path: "attachments/map.png", size: 5 }]);
    const onChange = vi.fn();
    const index = new WebAssetIndex({
      list: async () => {
        throw new Error("offline");
      },
      onChange,
      local,
    });
    await index.load();
    await vi.waitFor(() => expect(index.resolve("a.md", "attachments/map.png")).toContain("/attachments/map.png"));
    expect(index.resolve("a.md", "attachments/gone.png")).toBe(UNAVAILABLE_ASSET);
    expect(onChange).toHaveBeenCalled();
    index.destroy();
  });

  it("re-reads the folder when its attachments change, and redraws", async () => {
    const local = folder([]);
    const onChange = vi.fn();
    const index = new WebAssetIndex({ list: async () => [], onChange, local });
    await index.load();
    await vi.waitFor(() => expect(local.list).toHaveBeenCalledTimes(1));
    local.files.push({ path: "attachments/pasted.png", size: 3 });
    onChange.mockClear();
    local.fire();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(index.resolve("a.md", "/attachments/pasted.png")).toBe("asset://localhost/vaults/Demo/attachments/pasted.png");
    index.destroy();
    // A destroyed index stops listening.
    local.fire();
    expect(local.list).toHaveBeenCalledTimes(2);
  });

  it("without a folder behaves exactly as in a tab", async () => {
    const index = new WebAssetIndex({ list: async () => [meta("b-3", "attachments/x.png")], onChange: () => {}, local: null });
    await index.load();
    expect(index.resolve("a.md", "/attachments/x.png")).toBe(blobPath("b-3"));
    index.destroy();
  });
});
