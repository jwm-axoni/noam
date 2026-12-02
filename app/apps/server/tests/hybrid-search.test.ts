import { randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AskModelRequest, AskProvider } from "../src/ask/provider.js";
import { config } from "../src/config.js";
import { createApp } from "../src/http/app.js";
import { chunkReadingsFor, searchChunks } from "../src/index/chunk-search.js";
import { searchChunkVectors } from "../src/index/chunk-vector-search.js";
import { createHashedEmbedder } from "../src/index/embedders/hashed.js";
import { updateEmbeddingSettings, type EmbedderFactory } from "../src/index/embedding-settings.js";
import { createEmbeddingWorker } from "../src/index/embedding-worker.js";
import { hybridSearch, setQueryEmbedderFactory } from "../src/index/hybrid-search.js";
import { pgvectorAvailable, resetPgvectorCache, vectorIndexReady } from "../src/index/vector-index.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedItemPrivate, seedMember, seedNote, seedOrg, seedShare, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Hybrid retrieval (issue #202): keyword + vector fusion over the passage
 * index, shared by the web search, MCP `search_notes` and the Ask. Proves the
 * readable set holds on BOTH vector paths (exact and the HNSW iterative scan)
 * even for the single nearest vector, that published-only readers find
 * published pages through their approved text only, that one long page
 * cannot fill every slot, and that retrieval falls back to keywords cleanly.
 * Every embedder is the hashed stand-in: nothing is downloaded or called.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}
const docWriter = createDocWriter(serverWithNoLiveDocs());

const MODEL = "claude-test";
class FakeProvider implements AskProvider {
  readonly model = MODEL;
  requests: AskModelRequest[] = [];
  async complete(req: AskModelRequest) {
    this.requests.push(req);
    const keys = [...req.messages.at(-1)!.content.matchAll(/<source-[0-9a-f]+ id="(S\d+)"/g)].map((m) => m[1]);
    return { text: JSON.stringify({ answer: "From the notes.", cited: keys, suggestions: [] }), usage: { inputTokens: 1, outputTokens: 1 } };
  }
}
const provider = new FakeProvider();
const app = createApp(testAppDeps({ docWriter, askProvider: provider, askLimits: { perMinute: 1000 } }));

async function http(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${user.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return { isError: (body.result?.isError ?? false) as boolean, data: body.result?.structuredContent as any, raw: JSON.stringify(body) };
}

const standIn: EmbedderFactory = (spec) => createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model });

async function embedAll(org: string) {
  await updateEmbeddingSettings(org, { enabled: true, adapter: "local" }, "test");
  await createEmbeddingWorker({ workerId: `w-${randomUUID().slice(0, 8)}`, factory: standIn, batchSize: 64, batchPauseMs: 0, heartbeat: false }).drain();
}

async function fixture(grant: "edit" | "view" = "edit") {
  const owner = await signUp(`owner-${randomUUID()}@hybrid.test`, undefined, "Olive Owner");
  const editor = await signUp(`editor-${randomUUID()}@hybrid.test`, undefined, "Dana Ruiz");
  const member = await signUp(`member-${randomUUID()}@hybrid.test`, undefined, "Mo Member");
  const org = await seedOrg("Hybrid", `hybrid-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, editor.userId, "member");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, grant);
  const vault = await seedVault(org);
  const note = async (relPath: string, text: string, folderId: string | null = null, by = owner.userId) => {
    const id = await seedNote(vault, folderId, relPath, by);
    await pool.query("UPDATE notes SET title = NULL WHERE id = $1", [id]);
    await docWriter.setContent(vault, id, text);
    return id;
  };
  return { owner, editor, member, org, vault, note };
}

let pgv = false;

beforeEach(async () => {
  await resetDb();
  resetPgvectorCache();
  pgv = await pgvectorAvailable();
  setQueryEmbedderFactory(standIn);
  provider.requests.length = 0;
});
afterEach(() => setQueryEmbedderFactory(undefined));
afterAll(async () => {
  await resetDb();
});

describe("the readable set holds on every vector path", () => {
  it("never returns a page the caller cannot read, even when it is the nearest vector (exact and ANN)", async () => {
    const f = await fixture();
    for (let i = 0; i < 6; i++) await f.note(`Open ${i}.md`, `# Open ${i}\n\nNotes about travel desk number ${i} and trains.\n`);
    const secret = await f.note("Salary bands.md", "# Salary bands\n\nThe confidential salary bands for engineers.\n");
    await seedItemPrivate(f.org, "file", secret);
    await seedShare(f.org, "file", secret, f.owner.userId, "view");
    await embedAll(f.org);
    if (!pgv) {
      const { live } = await chunkReadingsFor(f.member.userId, f.vault);
      const r = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "salary bands", k: 10, live });
      expect(r.vector).toBe("pgvector_unavailable");
      expect(r.pages.map((p) => p.docId)).not.toContain(secret);
      return;
    }
    // Make the secret page's chunk EXACTLY the query's vector: the #1 nearest.
    const query = "zebra quartz lantern";
    const [q] = await standIn({ adapter: "local", model: "Xenova/all-MiniLM-L6-v2", baseUrl: null, apiKey: null, dim: 384 }).embed([query]);
    await pool.query("UPDATE note_chunks SET embedding = $2::jsonb WHERE doc_id = $1", [secret, JSON.stringify(q)]);
    const fp = (await pool.query<{ fingerprint: string }>("SELECT fingerprint FROM embedding_settings WHERE org_id = $1", [f.org])).rows[0]
      .fingerprint;
    expect(await vectorIndexReady(fp)).toBe(true);

    for (const strategy of ["exact", "ann"] as const) {
      const as = async (userId: string) => {
        const { live, approved } = await chunkReadingsFor(userId, f.vault);
        return {
          vectors: await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 20, live, approved, strategy, factory: standIn }),
          hybrid: await hybridSearch({ orgId: f.org, vaultId: f.vault, query, k: 20, live, approved, strategy }),
        };
      };
      // The owner (shared by name) gets it first: the vector really is the nearest.
      const owner = await as(f.owner.userId);
      expect(owner.vectors.strategy, strategy).toBe(strategy);
      expect(owner.vectors.hits[0].docId, strategy).toBe(secret);
      expect(owner.hybrid.pages[0].docId, strategy).toBe(secret);
      expect(owner.hybrid.strategy).toBe(strategy);
      // The member never does, by either path.
      const member = await as(f.member.userId);
      expect(member.vectors.strategy, strategy).toBe(strategy);
      expect(member.vectors.hits.length).toBeGreaterThan(0);
      expect(member.vectors.hits.map((h) => h.docId), strategy).not.toContain(secret);
      expect(member.hybrid.pages.map((p) => p.docId), strategy).not.toContain(secret);
      expect(JSON.stringify(member), strategy).not.toContain("salary");
    }
    // `auto` picks the index scan once the candidate set is over the threshold.
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    const auto = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 5, live, exactScanMaxDocs: 2, factory: standIn });
    expect(auto.strategy).toBe("ann");
    expect(auto.hits.map((h) => h.docId)).not.toContain(secret);
    const small = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 5, live, factory: standIn });
    expect(small.strategy).toBe("exact");
  });

  it("the index scan over-fetches past nearer chunks of a vault the caller barely reads", async () => {
    const f = await fixture();
    // The member may read ONE page; every other page is Private and nearer.
    const query = "zebra quartz lantern";
    const open = await f.note("Open.md", "# Open\n\nA page about zebra things.\n");
    for (let i = 0; i < 30; i++) {
      const id = await f.note(`Hidden ${i}.md`, `# Hidden ${i}\n\nzebra quartz lantern ${i}.\n`);
      await seedItemPrivate(f.org, "file", id);
    }
    await embedAll(f.org);
    if (!pgv) return;
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    expect([...live]).toEqual([open]);
    const r = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 5, live, strategy: "ann", factory: standIn });
    expect(r.hits.map((h) => h.docId)).toEqual([open]);
  });
});

describe("published-only knowledge base readers", () => {
  const PUBLISHED = "# Partner pricing\n\nSilver partners get a 12% margin on every renewal.\n";
  const DRAFT = "# Partner pricing\n\nSilver partners get a 15% margin on every renewal. Marmalade clause pending.\n";

  async function kb() {
    const f = await fixture("view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    const kbFolder = made.body.folderId as string;
    await seedShare(f.org, "folder", kbFolder, f.editor.userId, "edit");
    const pricing = await seedFolder(f.vault, kbFolder, "Pricing", "Knowledge base/Pricing");
    const page = await f.note("Knowledge base/Pricing/Partner pricing.md", PUBLISHED, pricing, f.editor.userId);
    expect((await http(f.owner, "POST", `/notes/${page}/approvals`, { expectedRevision: revisionOf(PUBLISHED) })).status).toBe(201);
    await docWriter.setContent(f.vault, page, DRAFT);
    const never = await f.note("Knowledge base/Pricing/Gold tier.md", "# Gold tier\n\nGold partners margin unpublished tangerine.\n", pricing, f.editor.userId);
    await embedAll(f.org);
    return { ...f, page, never };
  }
  const draftOnly = ["15%", "Marmalade", "tangerine"];
  /** As the reader: no page is MATCHED by the words (no keyword rank), and vectors only ever compare approved chunks. */
  async function expectNoDraftMatch(f: Awaited<ReturnType<typeof kb>>, q: string) {
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const r = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: q, k: 10, live, approved });
    expect(r.pages.filter((p) => p.keywordRank !== null)).toEqual([]);
    expect(r.pages.map((p) => p.docId)).not.toContain(f.never);
    expect(r.pages.flatMap((p) => p.passages).every((x) => x.reading === "approved" && x.revision === revisionOf(PUBLISHED))).toBe(true);
  }

  it("web search finds the published page in its approved words, never the draft or an unpublished page", async () => {
    const f = await kb();
    const res = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("partner margin renewal")}`);
    expect(res.status).toBe(200);
    const item = res.body.items.find((i: any) => i.docId === f.page);
    expect(item).toMatchObject({ relPath: "Knowledge base/Pricing/Partner pricing.md", approval: "approved", freshness: null });
    expect(item.snippet.text).toContain("12%");
    const text = JSON.stringify(res.body);
    for (const d of draftOnly) expect(text).not.toContain(d);
    expect(text).not.toContain(f.never);
    // Words only the draft or the unpublished page holds never match: at most
    // the published page comes back as a nearest vector, in its approved words.
    for (const q of ["Marmalade", "tangerine"]) {
      const r = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}`);
      expect(r.body.items.every((i: any) => i.docId === f.page && i.approval === "approved")).toBe(true);
      for (const d of [...draftOnly, f.never]) expect(JSON.stringify(r.body)).not.toContain(d);
      await expectNoDraftMatch(f, q);
    }
    // The editor reads the draft live and finds it by its draft words.
    const editor = await http(f.editor, "GET", `/vaults/${f.vault}/search?q=Marmalade`);
    expect(editor.body.items[0]).toMatchObject({ docId: f.page, approval: "draft" });
    expect(editor.body.items[0].snippet.text).toContain("Marmalade");
  });

  it("MCP search_notes returns it as published, with approved passages only", async () => {
    const f = await kb();
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const r = await mcp(token, "search_notes", { vaultId: f.vault, query: "partner margin renewal" });
    expect(r.isError, r.raw).toBe(false);
    const hit = r.data.results.find((h: any) => h.docId === f.page);
    expect(hit).toMatchObject({ access: "published", reading: "approved", title: "Partner pricing" });
    expect(hit.freshness).toBeUndefined();
    expect(hit.revision).toBe(revisionOf(PUBLISHED));
    expect(hit.passages[0].text).toContain("12%");
    for (const d of draftOnly) expect(r.raw).not.toContain(d);
    expect(r.raw).not.toContain(f.never);
    for (const q of ["Marmalade", "tangerine"]) {
      const m = await mcp(token, "search_notes", { vaultId: f.vault, query: q });
      expect(m.data.results.every((h: any) => h.docId === f.page && h.access === "published")).toBe(true);
      for (const d of [...draftOnly, f.never]) expect(m.raw).not.toContain(d);
    }
  });

  it("the Ask answers from the published text and never sends the draft or an unpublished page", async () => {
    const f = await kb();
    const res = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "What margin do Silver partners get?", vaultId: f.vault });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.citations.map((c: any) => c.docId)).toContain(f.page);
    expect(res.body.citations.find((c: any) => c.docId === f.page)).toMatchObject({ approved: true, revision: revisionOf(PUBLISHED) });
    const sent = JSON.stringify(provider.requests);
    expect(sent).toContain("12%");
    for (const d of draftOnly) expect(sent).not.toContain(d);
    expect(sent + JSON.stringify(res.body)).not.toContain(f.never);
  });
});

describe("fusion", () => {
  it("one long page cannot fill every slot: one rank per page, at most three passages each", async () => {
    const f = await fixture();
    const sections = Array.from({ length: 12 }, (_, i) => `## Kestrel part ${i}\n\nThe kestrel budget line ${i} kestrel kestrel.\n`).join("\n");
    const long = await f.note("Kestrel handbook.md", `# Kestrel handbook\n\n${sections}`);
    const short: string[] = [];
    for (let i = 0; i < 5; i++) short.push(await f.note(`Short ${i}.md`, `# Short ${i}\n\nOne line on the kestrel budget, item ${i}.\n`));
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    // Chunk-level ranking alone: the long page takes every top slot.
    const chunks = await searchChunks({ vaultId: f.vault, query: "kestrel budget", k: 6, live });
    expect(new Set(chunks.map((h) => h.docId))).toEqual(new Set([long]));
    // Hybrid: six slots, six pages.
    const r = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "kestrel budget", k: 6, live });
    expect(r.pages.map((p) => p.docId).sort()).toEqual([long, ...short].sort());
    const page = r.pages.find((p) => p.docId === long)!;
    expect(page.passages.length).toBe(3);
    expect(page.passages.every((p) => p.headingPath.includes("Kestrel part"))).toBe(true);
    expect(r.vector).toBe("disabled");
  });
});

describe("falls back to keywords cleanly", () => {
  const saved = config.embeddingsPgvector;
  afterEach(() => {
    (config as { embeddingsPgvector: boolean }).embeddingsPgvector = saved;
    resetPgvectorCache();
  });

  it("with embeddings off, re-embedding, no pgvector, or a broken embedder", async () => {
    const f = await fixture();
    const doc = await f.note("Leave.md", "# Leave\n\nParental leave is sixteen weeks.\n");
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    const run = (factory?: EmbedderFactory) => hybridSearch({ orgId: f.org, vaultId: f.vault, query: "parental leave", k: 5, live, factory });
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "t");
    const viaRoutes = async () => {
      const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=parental%20leave`);
      expect(web.status).toBe(200);
      expect(web.body.items.map((i: any) => i.docId)).toEqual([doc]);
      const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "parental leave" });
      expect(m.isError, m.raw).toBe(false);
      expect(m.data.results.map((h: any) => h.docId)).toEqual([doc]);
    };

    const off = await run();
    expect(off.vector).toBe("disabled");
    expect(off.pages.map((p) => p.docId)).toEqual([doc]);
    await viaRoutes();

    await embedAll(f.org);
    if (pgv) {
      const on = await run();
      expect(on.vector).toBe("on");
      expect(on.pages[0]).toMatchObject({ docId: doc, keywordRank: 1, vectorRank: 1 });
    }
    // An embedder that fails: keyword results, no error.
    const broken: EmbedderFactory = (spec) => ({ ...standIn(spec), embed: async () => Promise.reject(new Error("down")) });
    const failed = await run(broken);
    expect(failed.vector).toBe(pgv ? "embedder_error" : "pgvector_unavailable");
    expect(failed.pages.map((p) => p.docId)).toEqual([doc]);
    setQueryEmbedderFactory(broken);
    await viaRoutes();
    setQueryEmbedderFactory(standIn);

    // A model change in progress: never a mix of two models, keywords carry on.
    await pool.query("UPDATE embedding_settings SET reembed_required = true WHERE org_id = $1", [f.org]);
    const mid = await run();
    expect(mid.vector).toBe(pgv ? "reembed_in_progress" : "pgvector_unavailable");
    expect(mid.pages.map((p) => p.docId)).toEqual([doc]);
    await viaRoutes();
    await pool.query("UPDATE embedding_settings SET reembed_required = false WHERE org_id = $1", [f.org]);

    // No pgvector at all.
    (config as { embeddingsPgvector: boolean }).embeddingsPgvector = false;
    resetPgvectorCache();
    const none = await run();
    expect(none.vector).toBe("pgvector_unavailable");
    expect(none.pages.map((p) => p.docId)).toEqual([doc]);
    await viaRoutes();
  });
});
