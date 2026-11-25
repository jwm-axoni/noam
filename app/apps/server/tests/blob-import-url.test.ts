import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { setImageImportDepsForTests } from "../src/http/routes/blobs.js";
import {
  fetchRemoteImage,
  ImageImportError,
  parseImageUrl,
  resolvePublic,
  pinnedGet,
  sniffImage,
  type ImageImportDeps,
  type PinnedAddress,
  type PinnedResponse,
} from "../src/attachments/import-url.js";
import { pool } from "../src/db/pool.js";
import { testAppDeps } from "./helpers/app.js";
import { resetDb } from "./helpers/db.js";
import { signUp } from "./helpers/auth.js";
import { seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

const app = createApp(testAppDeps());

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("rest-of-a-png"),
]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

interface Hop {
  status: number;
  headers?: Record<string, string>;
  body?: Buffer | Buffer[];
}

/** A fake network: DNS table + one canned response per URL, recording calls. */
function fakeNet(dns: Record<string, string[]>, routes: Record<string, Hop>) {
  const calls: Array<{ url: string; pinned: PinnedAddress }> = [];
  const deps: ImageImportDeps = {
    lookup: async (host) => {
      const a = dns[host];
      if (!a) throw new Error("ENOTFOUND");
      return a.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    get: async (url, pinned): Promise<PinnedResponse> => {
      calls.push({ url: url.toString(), pinned });
      const hop = routes[url.toString()];
      if (!hop) throw new Error("ECONNREFUSED");
      const chunks = hop.body === undefined ? [] : Array.isArray(hop.body) ? hop.body : [hop.body];
      return { status: hop.status, headers: hop.headers ?? {}, body: Readable.from(chunks), destroy() {} };
    },
  };
  return { deps, calls };
}

async function importUrl(token: string | null, vaultId: string, url: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return app.fetch(
    new Request(`http://local/api/vaults/${vaultId}/blobs/import-url`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url }),
    }),
  );
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (err) {
    return err instanceof ImageImportError ? err.code : `threw:${String(err)}`;
  }
}

describe("fetchRemoteImage (SSRF guard)", () => {
  it("refuses bad schemes, credentials and non-default ports before resolving", () => {
    for (const u of [
      "ftp://example.com/a.png",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pw@example.com/a.png",
      "https://example.com:8443/a.png",
      "http://example.com:6379/",
      "not a url",
      42,
    ]) {
      expect(() => parseImageUrl(u), String(u)).toThrow(ImageImportError);
    }
    expect(parseImageUrl("https://example.com:443/a.png").port).toBe("");
  });

  it("refuses private, loopback, link-local/metadata, CGNAT and mapped addresses", async () => {
    const { deps, calls } = fakeNet(
      {
        "internal.example": ["10.0.0.5"],
        "mixed.example": ["93.184.216.34", "127.0.0.1"],
        "v6.example": ["::ffff:169.254.169.254"],
      },
      {},
    );
    for (const u of [
      "http://127.0.0.1/a.png",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/a.png",
      "http://100.64.0.1/a.png",
      "http://0.0.0.0/a.png",
      "http://internal.example/a.png",
      "http://mixed.example/a.png",
      "http://v6.example/a.png",
    ]) {
      expect(await codeOf(fetchRemoteImage(u, deps)), u).toBe("private_address");
    }
    expect(calls).toHaveLength(0);
  });

  it("re-checks every redirect hop and stops after three", async () => {
    const toPrivate = fakeNet(
      { "cdn.example": ["93.184.216.34"], "evil.example": ["192.168.1.1"] },
      {
        "https://cdn.example/a.png": { status: 302, headers: { location: "http://evil.example/admin" } },
      },
    );
    expect(await codeOf(fetchRemoteImage("https://cdn.example/a.png", toPrivate.deps))).toBe("private_address");
    expect(toPrivate.calls.map((c) => c.url)).toEqual(["https://cdn.example/a.png"]);

    const toMetadata = fakeNet(
      { "cdn.example": ["93.184.216.34"] },
      { "https://cdn.example/a.png": { status: 301, headers: { location: "http://169.254.169.254/" } } },
    );
    expect(await codeOf(fetchRemoteImage("https://cdn.example/a.png", toMetadata.deps))).toBe("private_address");

    const toPort = fakeNet(
      { "cdn.example": ["93.184.216.34"] },
      { "https://cdn.example/a.png": { status: 307, headers: { location: "https://cdn.example:8080/a.png" } } },
    );
    expect(await codeOf(fetchRemoteImage("https://cdn.example/a.png", toPort.deps))).toBe("invalid_url");

    const loop = fakeNet(
      { "cdn.example": ["93.184.216.34"] },
      {
        "https://cdn.example/0": { status: 302, headers: { location: "/1" } },
        "https://cdn.example/1": { status: 302, headers: { location: "/2" } },
        "https://cdn.example/2": { status: 302, headers: { location: "/3" } },
        "https://cdn.example/3": { status: 302, headers: { location: "/4" } },
        "https://cdn.example/4": { status: 200, body: PNG },
      },
    );
    expect(await codeOf(fetchRemoteImage("https://cdn.example/0", loop.deps))).toBe("too_many_redirects");
    expect(loop.calls).toHaveLength(4);

    const ok = fakeNet(
      { "cdn.example": ["93.184.216.34"], "img.example": ["151.101.1.1"] },
      {
        "https://cdn.example/a.png": { status: 302, headers: { location: "https://img.example/real.png" } },
        "https://img.example/real.png": { status: 200, body: PNG },
      },
    );
    const got = await fetchRemoteImage("https://cdn.example/a.png", ok.deps);
    expect(got.mime).toBe("image/png");
    // Each hop connects to the address that passed ITS check.
    expect(ok.calls.map((c) => c.pinned.address)).toEqual(["93.184.216.34", "151.101.1.1"]);
  });

  it("caps size by the declared length and while streaming", async () => {
    const declared = fakeNet(
      { "cdn.example": ["93.184.216.34"] },
      { "https://cdn.example/a.png": { status: 200, headers: { "content-length": "999999999" }, body: PNG } },
    );
    expect(await codeOf(fetchRemoteImage("https://cdn.example/a.png", declared.deps))).toBe("image_too_large");

    const chunk = Buffer.alloc(64 * 1024, 1);
    const streamed = fakeNet(
      { "cdn.example": ["93.184.216.34"] },
      { "https://cdn.example/a.png": { status: 200, body: [PNG, chunk, chunk, chunk] } },
    );
    expect(
      await codeOf(fetchRemoteImage("https://cdn.example/a.png", { ...streamed.deps, maxBytes: 100 * 1024 })),
    ).toBe("image_too_large");
  });

  it("keeps only raster images, judged by their bytes", async () => {
    const { deps } = fakeNet(
      { "cdn.example": ["93.184.216.34"] },
      {
        "https://cdn.example/x.svg": { status: 200, headers: { "content-type": "image/svg+xml" }, body: SVG },
        "https://cdn.example/x.png": { status: 200, headers: { "content-type": "image/png" }, body: Buffer.from("<html>") },
        "https://cdn.example/empty": { status: 200, body: Buffer.alloc(0) },
        "https://cdn.example/404": { status: 404, body: PNG },
      },
    );
    expect(await codeOf(fetchRemoteImage("https://cdn.example/x.svg", deps))).toBe("not_an_image");
    expect(await codeOf(fetchRemoteImage("https://cdn.example/x.png", deps))).toBe("not_an_image");
    expect(await codeOf(fetchRemoteImage("https://cdn.example/empty", deps))).toBe("not_an_image");
    expect(await codeOf(fetchRemoteImage("https://cdn.example/404", deps))).toBe("upstream_error");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe("jpg");
    expect(sniffImage(Buffer.from("GIF89a......"))?.ext).toBe("gif");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))?.ext).toBe("webp");
    expect(sniffImage(Buffer.from("\0\0\0\x1cftypavif\0\0"))?.ext).toBe("avif");
  });

  it("times out a DNS answer that never comes, and pins IPv4 when both families pass", async () => {
    const hang: ImageImportDeps = {
      lookup: () => new Promise(() => {}),
      get: async () => {
        throw new Error("never");
      },
      timeoutMs: 50,
    };
    expect(await codeOf(fetchRemoteImage("https://slow-dns.example/a.png", hang))).toBe("upstream_timeout");
    const pinned = await resolvePublic(
      "dual.example",
      async () => [
        { address: "2606:4700::1111", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ],
      false,
    );
    expect(pinned).toEqual({ address: "93.184.216.34", family: 4 });
  });

  it("times out a server that never answers", async () => {
    const deps: ImageImportDeps = {
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      get: (_u, _p, signal) =>
        new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))),
      timeoutMs: 50,
    };
    expect(await codeOf(fetchRemoteImage("https://slow.example/a.png", deps))).toBe("upstream_timeout");
  });
});

describe("pinnedGet (the real client)", () => {
  let server: Server;
  let port = 0;
  beforeEach(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "image/png", "x-host-seen": req.headers.host ?? "" });
      res.end(PNG);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it("connects to the pinned address, never re-resolving the hostname", async () => {
    // `rebind.invalid` cannot resolve at all: the request only succeeds
    // because the socket goes to the pinned address the check approved.
    const url = new URL(`http://rebind.invalid:${port}/img.png`);
    const res = await pinnedGet(url, { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(5000));
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(c);
    expect(res.status).toBe(200);
    expect(res.headers["x-host-seen"]).toBe(`rebind.invalid:${port}`);
    expect(Buffer.concat(chunks).equals(PNG)).toBe(true);
  });
});

describe("POST /api/vaults/:vaultId/blobs/import-url", () => {
  beforeEach(async () => {
    await resetDb();
    setImageImportDepsForTests(
      fakeNet(
        { "cdn.example": ["93.184.216.34"] },
        {
          "https://cdn.example/a.png": { status: 200, body: PNG },
          "https://cdn.example/x.svg": { status: 200, body: SVG },
        },
      ).deps,
    );
  });
  afterEach(() => setImageImportDepsForTests(null));
  afterAll(async () => {
    await pool.end();
  });

  async function fixture() {
    const owner = await signUp("owner@import.com");
    const outsider = await signUp("out@import.com");
    const org = await seedOrg("Acme", "acme-import");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    return { owner, outsider, org, vault };
  }

  it("stores the image under its content-hash name and dedupes a re-import", async () => {
    const { owner, vault } = await fixture();
    const res = await importUrl(owner.token, vault, "https://cdn.example/a.png");
    expect(res.status).toBe(201);
    const meta = (await res.json()) as { id: string; relPath: string; mime: string; size: number; sha256: string };
    expect(meta.relPath).toBe(`attachments/${meta.sha256.slice(0, 16)}.png`);
    expect(meta.mime).toBe("image/png");
    expect(meta.size).toBe(PNG.byteLength);

    const again = await importUrl(owner.token, vault, "https://cdn.example/a.png");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { id: string }).id).toBe(meta.id);

    const dl = await app.fetch(
      new Request(`http://local/api/blobs/${meta.id}`, { headers: { authorization: `Bearer ${owner.token}` } }),
    );
    expect(dl.status).toBe(200);
    expect(Buffer.from(await dl.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("checks the session, membership and write access before fetching anything", async () => {
    const calls: string[] = [];
    setImageImportDepsForTests({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      get: async (u) => {
        calls.push(u.toString());
        return { status: 200, headers: {}, body: Readable.from([PNG]), destroy() {} };
      },
    });
    const { owner, outsider, org, vault } = await fixture();
    expect((await importUrl(null, vault, "https://cdn.example/a.png")).status).toBe(401);
    expect((await importUrl(outsider.token, vault, "https://cdn.example/a.png")).status).toBe(403);
    expect((await importUrl(owner.token, "no-such-vault", "https://cdn.example/a.png")).status).toBe(404);
    // Read-only posture: nobody adds bytes, the owner included.
    await pool.query(
      `UPDATE shares SET permission = 'view' WHERE org_id = $1 AND resource_type = 'vault' AND principal_type = 'org'`,
      [org],
    );
    const ro = await importUrl(owner.token, vault, "https://cdn.example/a.png");
    expect(ro.status).toBe(403);
    expect(((await ro.json()) as { code: string }).code).toBe("no_write_access");
    expect(calls).toHaveLength(0);
  });

  it("answers refusals with a code and stores nothing", async () => {
    const { owner, vault } = await fixture();
    setImageImportDepsForTests(null); // the real guard: loopback is refused before any connect
    const priv = await importUrl(owner.token, vault, "http://127.0.0.1/a.png");
    expect(priv.status).toBe(400);
    expect(((await priv.json()) as { code: string }).code).toBe("private_address");

    setImageImportDepsForTests(
      fakeNet({ "cdn.example": ["93.184.216.34"] }, { "https://cdn.example/x.svg": { status: 200, body: SVG } }).deps,
    );
    const svg = await importUrl(owner.token, vault, "https://cdn.example/x.svg");
    expect(svg.status).toBe(415);
    expect(((await svg.json()) as { code: string }).code).toBe("not_an_image");

    const bad = await importUrl(owner.token, vault, "ftp://cdn.example/a.png");
    expect(bad.status).toBe(400);

    const { rows } = await pool.query("SELECT 1 FROM blobs WHERE vault_id = $1", [vault]);
    expect(rows).toHaveLength(0);
  });
});
