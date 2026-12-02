import { randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AskModelRequest, AskProvider } from "../src/ask/provider.js";
import { config } from "../src/config.js";
import { createApp } from "../src/http/app.js";
import { chunkReadingsFor, searchChunks } from "../src/index/chunk-search.js";
import { searchChunkVectors } from "../src/index/chunk-vector-search.js";
import { createHashedEmbedder } from "../src/index/embedders/hashed.js";
import { EmbedderError, fingerprintOf, type EmbedOptions } from "../src/index/embedders/types.js";
import { chunkDoc } from "../src/index/chunks.js";
import { recordApproval } from "../src/approvals/store.js";
import { indexDoc } from "../src/index/indexer.js";
import { updateEmbeddingSettings, type EmbedderFactory } from "../src/index/embedding-settings.js";
import { createEmbeddingWorker } from "../src/index/embedding-worker.js";
import { HYBRID_MAX_PAGES, hybridSearch, setQueryEmbedderFactory } from "../src/index/hybrid-search.js";
import { ensureVectorIndex, pgvectorAvailable, resetPgvectorCache, vectorIndexReady } from "../src/index/vector-index.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createMcpToken, type McpAuth } from "../src/mcp/tokens.js";
import { egressCheck, mcpQueryEmbedCheck, mcpRecordReturned } from "../src/egress/policy.js";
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
  /** Cite every passage sent instead of every source (a citation with sections). */
  citePassages = false;
  async complete(req: AskModelRequest) {
    this.requests.push(req);
    const re = this.citePassages ? /<passage-[0-9a-f]+ id="(S\d+\.\d+)"/g : /<source-[0-9a-f]+ id="(S\d+)"/g;
    const keys = [...req.messages.at(-1)!.content.matchAll(re)].map((m) => m[1]);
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
  provider.citePassages = false;
});
afterEach(() => setQueryEmbedderFactory(undefined));
afterAll(async () => {
  await resetDb();
});

describe("the readable set holds on every vector path", () => {
  it("never returns a page the caller cannot read, even when it is the nearest vector (exact and ANN)", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector");
    const f = await fixture();
    for (let i = 0; i < 6; i++) await f.note(`Open ${i}.md`, `# Open ${i}\n\nNotes about travel desk number ${i} and trains.\n`);
    const secret = await f.note("Salary bands.md", "# Salary bands\n\nThe confidential salary bands for engineers.\n");
    await seedItemPrivate(f.org, "file", secret);
    await seedShare(f.org, "file", secret, f.owner.userId, "view");
    await embedAll(f.org);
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
          // k = 3: few enough for the index scan to fill in a 7-page vault, so its answer stands.
          vectors: await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 3, live, approved, strategy, factory: standIn }),
          hybrid: await hybridSearch({ orgId: f.org, vaultId: f.vault, query, k: 20, live, approved, strategy }),
        };
      };
      // The owner (shared by name) gets it first: the vector really is the nearest.
      const owner = await as(f.owner.userId);
      expect(owner.vectors.strategy, strategy).toBe(strategy);
      expect(owner.vectors.hits[0].docId, strategy).toBe(secret);
      expect(owner.hybrid.pages[0].docId, strategy).toBe(secret);
      // The hybrid asks for 50+ pages, more than this vault has: its index scan is
      // always short here and the exact scan answers (the scan still ran, filtered).
      expect(owner.hybrid.strategy).toBe("exact");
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
    const auto = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 3, live, exactScanMaxDocs: 2, factory: standIn });
    expect(auto.strategy).toBe("ann");
    expect(auto.hits.map((h) => h.docId)).not.toContain(secret);
    const small = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 5, live, factory: standIn });
    expect(small.strategy).toBe("exact");
  });

  it("the index scan over-fetches past nearer chunks of a vault the caller barely reads", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector");
    const f = await fixture();
    // The member may read ONE page; every other page is Private and nearer.
    const query = "zebra quartz lantern";
    const open = await f.note("Open.md", "# Open\n\nA page about zebra things.\n");
    for (let i = 0; i < 30; i++) {
      const id = await f.note(`Hidden ${i}.md`, `# Hidden ${i}\n\nzebra quartz lantern ${i}.\n`);
      await seedItemPrivate(f.org, "file", id);
    }
    await embedAll(f.org);
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    expect([...live]).toEqual([open]);
    const r = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 5, live, strategy: "ann", factory: standIn });
    expect(r.hits.map((h) => h.docId)).toEqual([open]);
  });
});

describe("an index scan that comes up short", () => {
  it("falls back to the exact scan when nearer chunks the caller cannot read fill its budget", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector");
    const f = await fixture();
    const query = "zebra quartz lantern";
    // One readable page near the query, two far from it, and many nearer pages the member may not read.
    const near = await f.note("Near.md", "# Near\n\nzebra quartz lantern open.\n");
    const far = [await f.note("Far one.md", "# Far one\n\nTrains and the travel desk.\n"), await f.note("Far two.md", "# Far two\n\nInvoices and vendors.\n")];
    for (let i = 0; i < 30; i++) {
      const id = await f.note(`Hidden ${i}.md`, `# Hidden ${i}\n\nzebra quartz lantern ${i}.\n`);
      await seedItemPrivate(f.org, "file", id);
    }
    await embedAll(f.org);
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    expect(new Set(live)).toEqual(new Set([near, ...far]));
    // A tiny scan budget: the nearest five chunks are the near page and four the member cannot read.
    const short = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 5, live, strategy: "ann", annMaxFetch: 5, factory: standIn });
    expect(short.strategy).toBe("exact");
    expect(new Set(short.hits.map((h) => h.docId))).toEqual(new Set([near, ...far]));
    // When the scan does fill `k`, its answer stands.
    const full = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 1, live, strategy: "ann", factory: standIn });
    expect(full).toMatchObject({ strategy: "ann" });
    expect(full.hits.map((h) => h.docId)).toEqual([near]);
  });
});

describe("the text the vector side embeds (#204)", () => {
  it("embeds embedText instead of the query, and nothing with null", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await fixture();
    await f.note("Heron.md", "# Heron\n\nThe heron stipend is paid monthly.\n");
    await embedAll(f.org);
    const sent: string[] = [];
    const recording: EmbedderFactory = (spec) => {
      const inner = standIn(spec);
      return { ...inner, embed: async (texts: string[], o?: EmbedOptions) => (sent.push(...texts), inner.embed(texts, o)) };
    };
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    const run = (embedText?: string | null) =>
      hybridSearch({ orgId: f.org, vaultId: f.vault, query: "heron stipend earlier question words", k: 5, live, factory: recording, embedText });
    expect((await run()).vector).toBe("on");
    expect(sent).toEqual(["heron stipend earlier question words"]);
    sent.length = 0;
    const own = await run("heron stipend");
    expect(own.vector).toBe("on");
    expect(sent).toEqual(["heron stipend"]);
    sent.length = 0;
    const none = await run(null);
    expect(sent).toEqual([]);
    // A text with no searchable word is never embedded, whatever the query
    // around it holds (a rewritten "??" follow-up, round 2).
    sent.length = 0;
    const marks = await run("??");
    expect(sent).toEqual([]);
    expect(marks.vector).not.toBe("on");
    // Keywords still rank it.
    expect(none.pages.map((p) => p.docId)).toHaveLength(1);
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
    return { ...f, page, never, pricing };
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

  it("a query of only exclusions still finds the published page by its approved text (#239 round 1)", async () => {
    const f = await kb();
    const ids = async (q: string) => {
      const r = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&limit=50`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return { ids: (r.body.items as any[]).map((i) => i.docId), raw: JSON.stringify(r.body) };
    };
    // The draft says Marmalade; the approved text does not.
    const marmalade = await ids("-marmalade");
    expect(marmalade.ids).toContain(f.page);
    expect(marmalade.ids).not.toContain(f.never);
    expect(marmalade.raw).not.toContain("15%");
    // The approved text says silver.
    expect((await ids("-silver")).ids).not.toContain(f.page);
  });

  it("an exclusion reads a reapproval the indexer has not cut yet from its approved text (#239 round 2)", async () => {
    const f = await kb();
    // Approved again under the same name, adding beta; nothing has re-cut the approved passages yet.
    await recordApproval({ docId: f.page, vaultId: f.vault, content: `${PUBLISHED}\nA beta clause was added.\n`, approvedBy: f.owner.userId });
    expect((await pool.query("SELECT 1 FROM note_chunks WHERE doc_id = $1 AND reading = 'approved' AND revision = $2", [f.page, revisionOf(`${PUBLISHED}\nA beta clause was added.\n`)])).rowCount).toBe(0);
    const ids = async (q: string) => {
      const r = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&limit=50`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.items as any[]).map((i) => i.docId);
    };
    expect(await ids("-beta")).not.toContain(f.page);
    expect(await ids("-marmalade")).toContain(f.page);
    // Once it is cut, the same answers from its passages.
    await chunkDoc(f.page);
    expect(await ids("-beta")).not.toContain(f.page);
    expect(await ids("-marmalade")).toContain(f.page);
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

  it("the Ask's passages, headings and page name are the approved ones, never a draft rename (#204)", async () => {
    const f = await kb();
    await pool.query("UPDATE notes SET rel_path = 'Knowledge base/Pricing/Secret rename.md', title = NULL WHERE id = $1", [f.page]);
    // The draft also has a property and a block id of its own.
    await docWriter.setContent(
      f.vault,
      f.page,
      "---\nstatus: Draft-walrus\n---\n# Secret rename\n\n## Marmalade tiers\n\nSilver partners get a 15% margin on every renewal. ^draft-only-block\n",
    );
    await indexDoc(f.page);
    provider.requests = [];
    const res = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "What margin do Silver partners get on a renewal?", vaultId: f.vault });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const sent = JSON.stringify(provider.requests);
    expect(sent).toContain("12%");
    expect(sent).toMatch(/heading=\\"Partner pricing\\"/);
    const leaks = ["Secret rename", "Marmalade", "15%", "Draft-walrus", "status:", "draft-only-block"];
    for (const leak of leaks) expect(sent + JSON.stringify(res.body)).not.toContain(leak);
    // A cited passage's excerpt (#204 UI) is the approved passage too, never the draft's.
    provider.citePassages = true;
    const cited = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "What margin do Silver partners get on a renewal?", vaultId: f.vault });
    expect(cited.status, JSON.stringify(cited.body)).toBe(200);
    expect(cited.body.citations.find((c: any) => c.docId === f.page)).toMatchObject({
      title: "Partner pricing",
      headingPath: "Partner pricing",
      passages: [{ headingPath: "Partner pricing", blockId: null, excerpt: "Silver partners get a 12% margin on every renewal." }],
    });
    for (const leak of leaks) expect(JSON.stringify(cited.body)).not.toContain(leak);
    provider.citePassages = false;
    // Cited by its source id, so no section (review round 2); its name is the approved one.
    expect(res.body.citations.find((c: any) => c.docId === f.page)).toMatchObject({ title: "Partner pricing", headingPath: null, blockId: null, passages: [] });

  });
});

describe("published-only readers: legacy route and draft metadata", () => {
  const PUBLISHED = "# Partner pricing\n\nSilver partners get a 12% margin on every renewal.\n";
  const OLD = "# Partner tiers\n\nSilver partners renew yearly after a margin review.\n";

  async function kb() {
    const f = await fixture("view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    const kbFolder = made.body.folderId as string;
    await seedShare(f.org, "folder", kbFolder, f.editor.userId, "edit");
    const pricing = await seedFolder(f.vault, kbFolder, "Pricing", "Knowledge base/Pricing");
    const page = await f.note("Knowledge base/Pricing/Partner pricing.md", PUBLISHED, pricing, f.editor.userId);
    const old = await f.note("Knowledge base/Pricing/Tiers.md", OLD, pricing, f.editor.userId);
    for (const [id, text] of [[page, PUBLISHED], [old, OLD]] as const) {
      expect((await http(f.owner, "POST", `/notes/${id}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);
    }
    // An approval older than note_approvals.rel_path (migration 046): no recorded name.
    await pool.query("UPDATE note_approvals SET rel_path = NULL WHERE doc_id = $1", [old]);
    await chunkDoc(old);
    return { ...f, page, old, pricing };
  }

  it("the legacy ?k= search reaches published pages and leaves hidden kinds out", async () => {
    const f = await kb();
    const index = await f.note("_Index.md", "---\nnoam_kind: index\n---\nSilver margin index of every page.\n");
    const legacy = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("silver margin")}&k=10`);
    expect(legacy.status).toBe(200);
    const ids = legacy.body.results.map((r: any) => r.docId);
    expect(ids).toContain(f.page);
    expect(ids).toContain(f.old);
    expect(ids).not.toContain(index);
    expect(legacy.body.results.find((r: any) => r.docId === f.page)).toMatchObject({
      title: "Partner pricing",
      relPath: "Knowledge base/Pricing/Partner pricing.md",
    });
    // The same pages as the web search's ?limit= form.
    const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("silver margin")}&limit=10`);
    expect(web.body.items.map((i: any) => i.docId).sort()).toEqual([...ids].sort());
  });

  it("never shows a published-only reader an unpublished rename or the draft's edit time", async () => {
    const f = await kb();
    // Draft edits and renames after publishing, both pages, with a later edit time.
    for (const [id, name] of [[f.page, "Secret rename one"], [f.old, "Secret rename two"]] as const) {
      await pool.query(
        "UPDATE notes SET rel_path = $2, title = NULL, last_edited_at = now() + interval '1 hour' WHERE id = $1",
        [id, `Knowledge base/Pricing/${name}.md`],
      );
      await docWriter.setContent(f.vault, id, `# ${name}\n\nSilver margin draft marmalade.\n`);
      await indexDoc(id);
      await pool.query("UPDATE notes SET last_edited_at = now() + interval '1 hour' WHERE id = $1", [id]);
    }
    const approvedUs = async (id: string) =>
      (
        await pool.query<{ us: string }>(
          `SELECT (floor(extract(epoch FROM approved_at) * 1000000))::bigint::text AS us
             FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1`,
          [id],
        )
      ).rows[0].us;

    // Web, one row a page: every cursor carries the approval's time, never the draft's.
    const seen: any[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const q = `q=${encodeURIComponent("silver margin")}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = await http(f.member, "GET", `/vaults/${f.vault}/search?${q}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items);
      cursor = res.body.nextCursor;
      if (!cursor) break;
      // A signed cursor: its JSON body, then "." and the MAC.
      const c = JSON.parse(Buffer.from(cursor.split(".")[0]!, "base64url").toString("utf8"));
      expect(c.t, `cursor after ${c.d}`).toBe(await approvedUs(c.d));
    }
    const byId = new Map(seen.map((i) => [i.docId, i]));
    expect(byId.get(f.page)?.relPath).toBe("Knowledge base/Pricing/Partner pricing.md");
    expect(byId.get(f.old)?.relPath).toBe("Knowledge base/Pricing/Partner tiers.md");
    const webText = JSON.stringify(seen);
    for (const leak of ["Secret rename", "marmalade", "Tiers.md"]) expect(webText).not.toContain(leak);

    // MCP: names and passages from the approved text only.
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "silver margin" });
    expect(m.isError, m.raw).toBe(false);
    const hits = new Map(m.data.results.map((h: any) => [h.docId, h]));
    expect(hits.get(f.page)).toMatchObject({ title: "Partner pricing", relPath: "Knowledge base/Pricing/Partner pricing.md", access: "published" });
    expect(hits.get(f.old)).toMatchObject({ title: "Partner tiers", relPath: "Knowledge base/Pricing/Partner tiers.md", access: "published" });
    for (const leak of ["Secret rename", "marmalade"]) expect(m.raw).not.toContain(leak);
    const read = await mcp(token, "read_approved_note", { docId: f.old });
    expect(read.data).toMatchObject({ title: "Partner tiers", relPath: "Knowledge base/Pricing/Partner tiers.md" });
    expect(read.raw).not.toContain("Secret rename");
  });

  it("never matches or shows a pre-upgrade approved chunk cut under the live title", async () => {
    const f = await kb();
    // As the chunker wrote an approval with no recorded name BEFORE this release:
    // under the live title, which a draft has since renamed.
    await pool.query("UPDATE notes SET rel_path = 'Knowledge base/Pricing/Secret rename two.md', title = NULL WHERE id = $1", [f.old]);
    await pool.query("UPDATE note_chunk_state SET title = 'Secret rename two' WHERE doc_id = $1 AND reading = 'approved'", [f.old]);
    await pool.query(
      `UPDATE note_chunks SET heading_path = 'Secret rename two' || CASE WHEN heading_path = '' THEN '' ELSE ' › ' || heading_path END
        WHERE doc_id = $1 AND reading = 'approved'`,
      [f.old],
    );
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const look = async (q: string) => {
      const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&limit=20`);
      const legacy = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&k=20`);
      const m = await mcp(token, "search_notes", { vaultId: f.vault, query: q });
      return { ids: [web.body.items, legacy.body.results, m.data.results].map((l: any[]) => l.map((x) => x.docId)), raw: JSON.stringify([web.body, legacy.body]) + m.raw };
    };
    for (const q of ["silver margin", "Secret rename two"]) {
      const r = await look(q);
      expect(r.raw).not.toContain("Secret rename");
      for (const ids of r.ids) expect(ids).not.toContain(f.old);
    }
    // The backfill re-cuts it under its approved name; then it is found, by that name only.
    await chunkDoc(f.old);
    const after = await look("silver margin");
    for (const ids of after.ids) expect(ids).toContain(f.old);
    expect(after.raw).not.toContain("Secret rename");
    expect(after.raw).toContain("Partner tiers");
  });

  it("an exclusion never reads a pre-upgrade approved chunk cut under the draft's title (#239 round 1)", async () => {
    const f = await kb();
    await pool.query("UPDATE notes SET rel_path = 'Knowledge base/Pricing/Secret rename two.md', title = NULL WHERE id = $1", [f.old]);
    await pool.query("UPDATE note_chunk_state SET title = 'Secret rename two' WHERE doc_id = $1 AND reading = 'approved'", [f.old]);
    await pool.query(
      `UPDATE note_chunks SET heading_path = 'Secret rename two' || CASE WHEN heading_path = '' THEN '' ELSE ' › ' || heading_path END
        WHERE doc_id = $1 AND reading = 'approved'`,
      [f.old],
    );
    const ids = async (q: string) => {
      const r = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&limit=50`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(JSON.stringify(r.body)).not.toContain("Secret rename");
      return (r.body.items as any[]).map((i) => i.docId);
    };
    // Whether a word is in the DRAFT's title must not change the answer: the
    // legacy chunk is no candidate until it is re-cut, whatever is excluded.
    expect(await ids("-secret")).toEqual(await ids("-zzqx"));
    expect(await ids("-zzqx")).not.toContain(f.old);
    expect(await ids("-zzqx")).toContain(f.page);
    await chunkDoc(f.old);
    expect(await ids("-secret")).toContain(f.old);
  });

  it("reads a published-only page's hidden kind from its approved text, not the draft", async () => {
    const f = await kb();
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const seen = async () => {
      const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("silver margin")}&limit=20`);
      const legacy = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("silver margin")}&k=20`);
      const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "silver margin" });
      return {
        total: web.body.total as number,
        web: web.body.items.map((i: any) => i.docId) as string[],
        legacy: legacy.body.results.map((r: any) => r.docId) as string[],
        mcp: m.data.results.map((r: any) => r.docId) as string[],
      };
    };
    const before = await seen();
    expect(before.total).toBe(2);
    // A draft that turns the page into an index page changes nothing for this reader...
    await docWriter.setContent(f.vault, f.page, `---\nnoam_kind: index\n---\n${PUBLISHED}`);
    await indexDoc(f.page);
    expect(await seen()).toEqual(before);
    // ...until it is approved; then a draft that drops it again changes nothing either.
    await recordApproval({ docId: f.page, vaultId: f.vault, content: `---\nnoam_kind: index\n---\n${PUBLISHED}`, approvedBy: f.owner.userId });
    await chunkDoc(f.page);
    const hidden = await seen();
    expect(hidden.total).toBe(1);
    for (const ids of [hidden.web, hidden.legacy, hidden.mcp]) expect(ids).not.toContain(f.page);
    await docWriter.setContent(f.vault, f.page, PUBLISHED);
    await indexDoc(f.page);
    expect(await seen()).toEqual(hidden);
  });

  it("pages through every published-only match, however many passages each one matches", async () => {
    const f = await kb();
    const n = 400; // 3 matching passages each: past the 334 pages a 1000-chunk cap reached
    const { rows } = await pool.query<{ id: string; rel_path: string }>(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
       SELECT u, $1, $2, NULL, 'Knowledge base/Pricing/Bulk ' || g || '.md', u, $3
         FROM (SELECT g, gen_random_uuid()::text AS u FROM generate_series(1, $4) g) x
       RETURNING id, rel_path`,
      [f.vault, f.pricing, f.editor.userId, n],
    );
    const ids = rows.map((r) => r.id);
    await pool.query(
      `INSERT INTO note_approvals (doc_id, vault_id, revision, content, rel_path)
       SELECT id, $1, 'rev-' || id, 'Heron one. Heron two. Heron three.', rel_path FROM unnest($2::text[], $3::text[]) AS u(id, rel_path)`,
      [f.vault, ids, rows.map((r) => r.rel_path)],
    );
    await pool.query(
      `INSERT INTO note_chunk_state (doc_id, reading, vault_id, revision, title, chunker_version, chunk_count)
       SELECT id, 'approved', $1, 'rev-' || id, regexp_replace(regexp_replace(rel_path, '^.*/', ''), '\\.[^.]+$', ''), 1, 3
         FROM unnest($2::text[], $3::text[]) AS u(id, rel_path)`,
      [f.vault, ids, rows.map((r) => r.rel_path)],
    );
    await pool.query(
      `INSERT INTO note_chunks (doc_id, reading, chunk_id, vault_id, revision, ordinal, heading_path, text, content_hash, start_offset, end_offset)
       SELECT id, 'approved', 'h:' || o, $1, 'rev-' || id, o, 'Section', 'The heron count, part ' || o || '.', md5(id || o), 0, 0
         FROM unnest($2::text[]) AS u(id), generate_series(1, 3) o`,
      [f.vault, ids],
    );
    await pool.query("ANALYZE notes");
    await pool.query("ANALYZE note_chunks");
    await pool.query("ANALYZE note_approvals");
    const seen = new Set<string>();
    let cursor: string | null = null;
    let total = 0;
    for (let i = 0; i < 20; i++) {
      const res = await http(f.member, "GET", `/vaults/${f.vault}/search?q=heron&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      total = res.body.total;
      for (const it of res.body.items) seen.add(it.docId);
      cursor = res.body.nextCursor;
      if (!cursor) break;
    }
    expect(total).toBe(n);
    expect(seen.size).toBe(n);
    expect([...seen].every((id) => ids.includes(id))).toBe(true);
  });
});

describe("the query never reaches an external embedder a managed space forbids", () => {
  const EMB_MODEL = "emb-external";
  const EMB_URL = "https://embeddings.example.test/v1";
  const DIM = 64;

  async function managedFixture() {
    const f = await fixture();
    const hr = await seedFolder(f.vault, null, "HR", "HR");
    const remote = await f.note("HR/Remote work.md", "# Remote work\n\nCore hours are eleven to three. The heron stipend is six hundred.\n", hr);
    const sales = await f.note("Sales/Pricing.md", "# Pricing\n\nThe heron discount needs a lead's approval.\n");
    // The org approves both models; the HR space allows the Ask's model only.
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2), ($1, 'model', $3)", [f.org, MODEL, EMB_MODEL]);
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, allowed_models) VALUES ($1, $2, $3)", [hr, f.org, [MODEL]]);
    // An external embedder, ready (nothing needs to be embedded for the query to be sent).
    await pool.query(
      `INSERT INTO embedding_settings (org_id, enabled, adapter, model, base_url, dim, fingerprint, reembed_required)
       VALUES ($1, true, 'openai', $2, $3, $4, $5, false)
       ON CONFLICT (org_id) DO UPDATE SET enabled = true, adapter = 'openai', model = $2, base_url = $3, dim = $4,
         fingerprint = $5, reembed_required = false`,
      [f.org, EMB_MODEL, EMB_URL, DIM, fingerprintOf("openai", EMB_MODEL, DIM, EMB_URL)],
    );
    const sent: string[] = [];
    const external: EmbedderFactory = (spec) => {
      const inner = createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model, baseUrl: spec.baseUrl, isExternal: true });
      return { ...inner, embed: async (texts: string[], o?: EmbedOptions) => (sent.push(...texts), inner.embed(texts, o)) };
    };
    setQueryEmbedderFactory(external);
    return { ...f, hr, remote, sales, sent };
  }

  it("an Ask about a managed page's selection searches by keyword and never calls the external embedder", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await managedFixture();
    // Control first, as another person (no managed taint yet): an unmanaged open note IS embedded.
    const control = await http(f.editor, "POST", `/orgs/${f.org}/ask`, {
      question: "Explain this from Pricing: The heron discount needs a lead's approval.",
      vaultId: f.vault,
      docId: f.sales,
      selection: "The heron discount needs a lead's approval.",
    });
    expect(control.status, JSON.stringify(control.body)).toBe(200);
    expect(f.sent.length).toBe(1);

    f.sent.length = 0;
    const selection = "Core hours are eleven to three. The heron stipend is six hundred.";
    const res = await http(f.member, "POST", `/orgs/${f.org}/ask`, {
      question: `Explain this from Remote work: ${selection}`,
      vaultId: f.vault,
      docId: f.remote,
      selection,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(f.sent).toEqual([]);
    // Keyword retrieval still answered, from the managed page itself.
    expect(res.body.citations.map((c: any) => c.docId)).toContain(f.remote);
    const { rows } = await pool.query(
      "SELECT outcome, reason FROM egress_audit WHERE org_id = $1 AND action = 'embed' AND destination = $2",
      [f.org, `model:${EMB_MODEL}`],
    );
    expect(rows).toEqual([expect.objectContaining({ outcome: "refused", reason: "model_not_approved" })]);
  });

  it("an agent run that read a managed page keeps its searches off the external embedder", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await managedFixture();
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "agent");
    expect((await mcp(token, "search_notes", { vaultId: f.vault, query: "heron discount" })).isError).toBe(false);
    expect(f.sent.length).toBe(1);
    expect((await mcp(token, "read_note", { docId: f.remote })).isError).toBe(false);
    f.sent.length = 0;
    const after = await mcp(token, "search_notes", { vaultId: f.vault, query: "heron stipend core hours" });
    expect(after.isError, after.raw).toBe(false);
    expect(f.sent).toEqual([]);
    expect(after.data.results.map((h: any) => h.docId)).toContain(f.remote);
  });

  it("fails closed when a managed space the run read from has since been deleted", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await managedFixture();
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "agent");
    expect((await mcp(token, "read_note", { docId: f.remote })).isError).toBe(false);
    // The space (and its own model rules) goes; what the run read from it does not.
    expect((await http(f.owner, "DELETE", `/folders/${f.hr}`)).status).toBe(200);
    expect((await pool.query("SELECT 1 FROM managed_folders WHERE folder_id = $1", [f.hr])).rowCount).toBe(0);
    f.sent.length = 0;
    const after = await mcp(token, "search_notes", { vaultId: f.vault, query: "heron stipend core hours" });
    expect(after.isError, after.raw).toBe(false);
    expect(f.sent).toEqual([]);
    expect(after.data.results.map((h: any) => h.docId)).toContain(f.sales);
    const { rows } = await pool.query(
      "SELECT outcome, reason FROM egress_audit WHERE org_id = $1 AND action = 'embed' ORDER BY id DESC LIMIT 1",
      [f.org],
    );
    expect(rows).toEqual([{ outcome: "refused", reason: "managed_space_gone" }]);
  });

  it("a run that was only LISTED a managed page's name keeps that name off the external embedder", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await managedFixture();
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "agent");
    const listed = await mcp(token, "list_notes", { vaultId: f.vault });
    expect(listed.isError, listed.raw).toBe(false);
    expect(listed.raw).toContain("HR/Remote work.md");
    // Still no WRITE taint: a person's assistant may list a managed space and write elsewhere.
    expect((await pool.query("SELECT count(*)::int AS n FROM egress_taint")).rows[0].n).toBe(0);
    f.sent.length = 0;
    const search = await mcp(token, "search_notes", { vaultId: f.vault, query: "Remote work" });
    expect(search.isError, search.raw).toBe(false);
    expect(f.sent).toEqual([]);
    expect(search.data.results.map((h: any) => h.docId)).toContain(f.remote);
    // Another person's run, which was listed nothing, still embeds.
    const { token: other } = await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "other");
    await mcp(other, "search_notes", { vaultId: f.vault, query: "heron discount" });
    expect(f.sent.length).toBe(1);
  });
});

describe("an OAuth run's taint is judged by the workspace that owns it (#239)", () => {
  const EMB_MODEL = "emb-external";
  const EMB_URL = "https://embeddings.example.test/v1";
  const DIM = 64;

  async function externalEmbedder(org: string) {
    await pool.query(
      `INSERT INTO embedding_settings (org_id, enabled, adapter, model, base_url, dim, fingerprint, reembed_required)
       VALUES ($1, true, 'openai', $2, $3, $4, $5, false)
       ON CONFLICT (org_id) DO UPDATE SET enabled = true, adapter = 'openai', model = $2, base_url = $3, dim = $4,
         fingerprint = $5, reembed_required = false`,
      [org, EMB_MODEL, EMB_URL, DIM, fingerprintOf("openai", EMB_MODEL, DIM, EMB_URL)],
    );
  }

  async function twoWorkspaces() {
    // Workspace A: a managed HR space, and A approves only the Ask's model.
    const f = await fixture();
    const hr = await seedFolder(f.vault, null, "HR", "HR");
    const remote = await f.note("HR/Remote work.md", "# Remote work\n\nThe heron stipend is six hundred.\n", hr);
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2)", [f.org, MODEL]);
    await pool.query("INSERT INTO managed_folders (folder_id, org_id) VALUES ($1, $2)", [hr, f.org]);
    // Workspace B, the same person: it approves the external embedder and has no managed space.
    const orgB = await seedOrg("Other", `other-${randomUUID()}`);
    await seedMember(orgB, f.member.userId, "member");
    await seedVaultGrant(orgB, "edit");
    const vaultB = await seedVault(orgB);
    const docB = await seedNote(vaultB, null, "Heron notes.md", f.member.userId);
    await docWriter.setContent(vaultB, docB, "# Heron notes\n\nThe heron stipend question came up.\n");
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2)", [orgB, EMB_MODEL]);
    await externalEmbedder(orgB);
    const sent: string[] = [];
    const external: EmbedderFactory = (spec) => {
      const inner = createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model, baseUrl: spec.baseUrl, isExternal: true });
      return { ...inner, embed: async (texts: string[], o?: EmbedOptions) => (sent.push(...texts), inner.embed(texts, o)) };
    };
    // OAuth: no token id, so the run key is the PERSON's, whichever workspace the call is in.
    const oauth = (organizationId: string): McpAuth => ({ userId: f.member.userId, organizationId, kind: "user", participantId: null });
    const searchB = async () => {
      const { live } = await chunkReadingsFor(f.member.userId, vaultB);
      return hybridSearch({
        orgId: orgB,
        vaultId: vaultB,
        query: "heron stipend",
        k: 5,
        live,
        factory: external,
        mayEmbedQuery: (e) => mcpQueryEmbedCheck(oauth(orgB), [], e.model),
      });
    };
    return { ...f, hr, remote, orgB, vaultB, docB, sent, oauth, searchB };
  }

  it("a read in A's managed space keeps B's searches off an embedder A does not approve, and B's log never names A's space", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await twoWorkspaces();
    // Control: no taint yet, B's search is embedded.
    const before = await f.searchB();
    expect(before.vector).toBe("on");
    expect(f.sent.length).toBe(1);

    // The OAuth run reads A's managed page.
    await mcpRecordReturned(f.oauth(f.org), [f.remote], "read_note");
    f.sent.length = 0;
    const after = await f.searchB();
    expect(f.sent).toEqual([]);
    expect(after.vector).toBe("query_egress_blocked");
    expect(after.pages.map((p) => p.docId)).toEqual([f.docB]);

    const { rows: inB } = await pool.query("SELECT outcome, reason, managed_folder_ids FROM egress_audit WHERE org_id = $1", [f.orgB]);
    expect(inB).toEqual([{ outcome: "refused", reason: "managed_taint_other_workspace", managed_folder_ids: [] }]);
    expect(JSON.stringify(inB)).not.toContain(f.hr);
    const { rows: inA } = await pool.query(
      "SELECT outcome, reason, managed_folder_ids FROM egress_audit WHERE org_id = $1 AND action = 'embed'",
      [f.org],
    );
    expect(inA).toEqual([{ outcome: "refused", reason: "model_not_approved", managed_folder_ids: [f.hr] }]);
  });

  it("A approving the embedder lets B's search embed, logged as A's egress in A", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await twoWorkspaces();
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2)", [f.org, EMB_MODEL]);
    await mcpRecordReturned(f.oauth(f.org), [f.remote], "read_note");
    f.sent.length = 0;
    expect((await f.searchB()).vector).toBe("on");
    expect(f.sent.length).toBe(1);
    const { rows: inB } = await pool.query("SELECT managed_folder_ids FROM egress_audit WHERE org_id = $1", [f.orgB]);
    expect(JSON.stringify(inB)).not.toContain(f.hr);
    const { rows: inA } = await pool.query(
      "SELECT outcome, managed_folder_ids FROM egress_audit WHERE org_id = $1 AND action = 'embed'",
      [f.org],
    );
    expect(inA).toEqual([{ outcome: "allowed", managed_folder_ids: [f.hr] }]);
  });

  it("a query the embedder never sent (refused before the POST) writes no allowed row anywhere", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await twoWorkspaces();
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2)", [f.org, EMB_MODEL]);
    await mcpRecordReturned(f.oauth(f.org), [f.remote], "read_note");
    const refusing: EmbedderFactory = (spec) => ({
      ...createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model, baseUrl: spec.baseUrl, isExternal: true }),
      // As the OpenAI client does when the endpoint resolves to an address it will not call.
      embed: async () => Promise.reject(new EmbedderError("invalid_endpoint")),
    });
    const { live } = await chunkReadingsFor(f.member.userId, f.vaultB);
    const r = await hybridSearch({
      orgId: f.orgB,
      vaultId: f.vaultB,
      query: "heron stipend",
      k: 5,
      live,
      factory: refusing,
      mayEmbedQuery: (e) => mcpQueryEmbedCheck(f.oauth(f.orgB), [], e.model),
    });
    expect(r.vector).toBe("embedder_error");
    expect(r.pages.map((p) => p.docId)).toEqual([f.docB]);
    const { rows } = await pool.query("SELECT org_id FROM egress_audit WHERE outcome = 'allowed' AND action = 'embed'");
    expect(rows).toEqual([]);
  });

  it("a space deleted in A fails B's search closed without naming it in B", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await twoWorkspaces();
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2)", [f.org, EMB_MODEL]);
    await mcpRecordReturned(f.oauth(f.org), [f.remote], "read_note");
    expect((await http(f.owner, "DELETE", `/folders/${f.hr}`)).status).toBe(200);
    f.sent.length = 0;
    expect((await f.searchB()).vector).toBe("query_egress_blocked");
    expect(f.sent).toEqual([]);
    const { rows: inB } = await pool.query("SELECT reason, managed_folder_ids FROM egress_audit WHERE org_id = $1", [f.orgB]);
    expect(inB).toEqual([{ reason: "managed_taint_other_workspace", managed_folder_ids: [] }]);
    const { rows: inA } = await pool.query("SELECT reason, managed_folder_ids FROM egress_audit WHERE org_id = $1 AND action = 'embed'", [f.org]);
    expect(inA).toEqual([{ reason: "managed_space_gone", managed_folder_ids: [f.hr] }]);
  });
});

describe("a managed space deleted mid-check never falls back to the workspace list (#239)", () => {
  const EMB_MODEL = "emb-external";

  async function managed() {
    const f = await fixture();
    const hr = await seedFolder(f.vault, null, "HR", "HR");
    const remote = await f.note("HR/Remote work.md", "# Remote work\n\nThe heron stipend is six hundred.\n", hr);
    // The workspace approves the embedder; the HR space does not.
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2), ($1, 'model', $3)", [f.org, MODEL, EMB_MODEL]);
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, allowed_models) VALUES ($1, $2, $3)", [hr, f.org, [MODEL]]);
    const auth: McpAuth = { userId: f.member.userId, organizationId: f.org, kind: "user", participantId: null };
    return { ...f, hr, remote, auth };
  }
  const audits = async (org: string) =>
    (await pool.query("SELECT outcome, reason FROM egress_audit WHERE org_id = $1 AND action = 'embed' ORDER BY id", [org])).rows;

  it("the delete landing between the taint read and the allowlist check is refused, never audited allowed", async () => {
    const f = await managed();
    await mcpRecordReturned(f.auth, [f.remote], "read_note");
    // Delete the space right after the gate has read the run's taint (the folder still existed then).
    let deleted = false;
    const racing = {
      query: async (...args: Parameters<typeof pool.query>) => {
        const res = await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
        if (!deleted && String(args[0]).includes("egress_listed_taint")) {
          deleted = true;
          expect((await http(f.owner, "DELETE", `/folders/${f.hr}`)).status).toBe(200);
        }
        return res;
      },
    } as unknown as typeof pool;
    expect(await mcpQueryEmbedCheck(f.auth, [], EMB_MODEL, racing)).toBeNull();
    expect(deleted).toBe(true);
    expect(await audits(f.org)).toEqual([{ outcome: "refused", reason: "model_not_approved" }]);
  });

  it("egressCheck refuses a space whose folder is already gone instead of reading it as having no rule", async () => {
    const f = await managed();
    expect((await http(f.owner, "DELETE", `/folders/${f.hr}`)).status).toBe(200);
    const principal = { kind: "mcp" as const, auth: f.auth };
    const d = await egressCheck(principal, [], { type: "model", name: EMB_MODEL }, { action: "embed", managedFolderIds: [f.hr] });
    expect(d.allowed).toBe(false);
    expect(await audits(f.org)).toEqual([{ outcome: "refused", reason: "model_not_approved" }]);
  });
});

describe("explicit search operators constrain every list (#239)", () => {
  async function pages() {
    const f = await fixture();
    const onlyAlpha = await f.note("Only alpha.md", "# Only alpha\n\nThe alpha report is ready.\n");
    // Two passages: one says alpha, the OTHER says beta.
    const split = await f.note("Split.md", "# Split\n\n## First\n\nThe alpha report draft.\n\n## Second\n\nThe beta numbers follow.\n");
    const phrase = await f.note("Phrase.md", "# Phrase\n\nThe alpha beta rollout starts monday.\n");
    const apart = await f.note("Apart.md", "# Apart\n\nalpha went first. Much later the beta came.\n");
    return { ...f, onlyAlpha, split, phrase, apart };
  }
  const web = async (f: Awaited<ReturnType<typeof pages>>, q: string) => {
    const r = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&limit=20`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body.items as any[]).map((i) => i.docId).sort();
  };
  const direct = async (f: Awaited<ReturnType<typeof pages>>, q: string, passagesPerPage = 3) => {
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    return hybridSearch({ orgId: f.org, vaultId: f.vault, query: q, k: 20, live, passagesPerPage, operators: true });
  };

  it("`alpha -beta` leaves out every page that says beta, and `\"alpha beta\"` needs the words side by side, meaning search off and on", async () => {
    const f = await pages();
    const check = async () => {
      expect(await web(f, "alpha -beta")).toEqual([f.onlyAlpha]);
      expect(await web(f, '"alpha beta"')).toEqual([f.phrase]);
      expect(await web(f, '"alpha beta" -rollout')).toEqual([]);
      expect(await web(f, 'alpha -"beta numbers"')).toEqual([f.apart, f.onlyAlpha, f.phrase].sort());
      for (const per of [1, 3]) {
        expect((await direct(f, "alpha -beta", per)).pages.map((p) => p.docId)).toEqual([f.onlyAlpha]);
        expect((await direct(f, '"alpha beta"', per)).pages.map((p) => p.docId)).toEqual([f.phrase]);
      }
      // A plain question still ORs its words: every page that says either.
      expect(await web(f, "alpha report")).toEqual([f.apart, f.onlyAlpha, f.phrase, f.split].sort());
      // The Ask and MCP send questions, whose quotes are words to rank by, not filters.
      const { live } = await chunkReadingsFor(f.member.userId, f.vault);
      const asked = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: 'What does "alpha beta" mean?', k: 20, live });
      expect(asked.pages.map((p) => p.docId).sort()).toEqual([f.apart, f.onlyAlpha, f.phrase, f.split].sort());
    };
    await check();
    expect((await direct(f, "alpha")).vector).toBe("disabled");
    await embedAll(f.org);
    if (pgv) {
      const on = await direct(f, "alpha -beta");
      expect(on.vector).toBe("on");
      expect(on.total).toBe(1);
    }
    await check();
  });
});

describe("quoted phrases keep their `-` and `or` alternatives keep their phrases (#239 round 1)", () => {
  it('`"run -flag"` needs the phrase and `"alpha beta" OR "gamma delta"` needs one of them, meaning search off and on', async () => {
    const f = await fixture();
    const phrase = await f.note("Phrase.md", "# Phrase\n\nThe alpha beta rollout starts monday.\n");
    const gd = await f.note("Gamma.md", "# Gamma\n\nThe gamma delta review is on friday.\n");
    const onlyAlpha = await f.note("Only alpha.md", "# Only alpha\n\nThe alpha report is ready.\n");
    const flags = await f.note("Flags.md", "# Flags\n\nUse run -flag to start the job.\n");
    const apart = await f.note("Apart.md", "# Apart\n\nRun it, then raise the flag.\n");
    const web = async (q: string) => {
      const r = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent(q)}&limit=20`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.items as any[]).map((i) => i.docId).sort();
    };
    const direct = async (q: string) => {
      const { live } = await chunkReadingsFor(f.member.userId, f.vault);
      return (await hybridSearch({ orgId: f.org, vaultId: f.vault, query: q, k: 20, live, operators: true })).pages.map((p) => p.docId).sort();
    };
    const check = async () => {
      for (const run of [web, direct]) {
        expect(await run('"run -flag"')).toEqual([flags]);
        expect(await run('"alpha beta" OR "gamma delta"')).toEqual([phrase, gd].sort());
        expect(await run('"alpha beta" or "gamma delta" -friday')).toEqual([phrase]);
      }
    };
    await check();
    // An alternative with no phrase asks for nothing: the question's words rank as usual.
    expect(await direct('"alpha beta" or report')).toEqual([phrase, onlyAlpha].sort());
    await embedAll(f.org);
    await check();
  });
});

describe("the vector list (#239)", () => {
  it("reaches at most 100 distinct pages, however many passages each page may keep", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector");
    const f = await fixture();
    for (let i = 0; i < 130; i++) await f.note(`Page ${i}.md`, `Short page number ${i} about otters.\n`);
    await embedAll(f.org);
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    for (const passagesPerPage of [1, 3]) {
      // Words no page holds: only the vector list ranks anything.
      const r = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "zebra quartz lantern", k: 200, live, passagesPerPage });
      expect(r.vector).toBe("on");
      expect(r.pages.filter((p) => p.vectorRank !== null).length).toBe(100);
      expect(r.total).toBe(100);
    }
  });

  it("keeps each of the 100 nearest pages' 3 passages, however near other pages' single chunks are (#239 round 1)", async (ctx) => {
    if (!pgv) ctx.skip("needs pgvector");
    const f = await fixture();
    await embedAll(f.org);
    const fp = (await pool.query<{ fingerprint: string; dim: number }>("SELECT fingerprint, dim FROM embedding_settings WHERE org_id = $1", [f.org])).rows[0];
    const query = "zebra quartz lantern";
    const emb = standIn({ adapter: "local", model: "Xenova/all-MiniLM-L6-v2", baseUrl: null, apiKey: null, dim: fp.dim });
    const [q] = await emb.embed([query]);
    const [e] = await emb.embed(["unrelated otter harbour"]);
    const mix = (a: number) => {
      const v = q.map((x, i) => x + a * e[i]);
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    // 100 pages whose FIRST passage is the query itself and whose two others are far;
    // 250 one-passage pages nearer than those two. A cut at 300 chunks would keep
    // the 100 first passages and 200 one-passage pages, and drop every second and third.
    const make = async (n: number, prefix: string) =>
      (
        await pool.query<{ id: string }>(
          `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
           SELECT u, $1, NULL, NULL, $2 || g || '.md', u, $3
             FROM (SELECT g, gen_random_uuid()::text AS u FROM generate_series(1, $4) g) x
           RETURNING id`,
          [f.vault, prefix, f.owner.userId, n],
        )
      ).rows.map((r) => r.id);
    const top = await make(100, "Top/Page ");
    const filler = await make(250, "Filler/Page ");
    const chunks = async (ids: string[], ordinal: number, vec: number[]) =>
      pool.query(
        `INSERT INTO note_chunks (doc_id, reading, chunk_id, vault_id, revision, ordinal, heading_path, text, content_hash,
                                  start_offset, end_offset, embedder_id, embedding, embedding_state)
         SELECT id, 'live', 'h:' || $3::int, $1, 'r', $3::int, 'Part ' || $3::int, 'plain words', md5(id || $3::int), 0, 0, $4, $5::jsonb, 'embedded'
           FROM unnest($2::text[]) AS u(id)`,
        [f.vault, ids, ordinal, fp.fingerprint, JSON.stringify(vec)],
      );
    await chunks(top, 0, q);
    await chunks(top, 1, mix(3));
    await chunks(top, 2, mix(3));
    await chunks(filler, 0, mix(0.5));
    await pool.query("ANALYZE notes");
    await pool.query("ANALYZE note_chunks");
    expect(await ensureVectorIndex(fp.fingerprint, fp.dim, pool)).toBe(true);
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    // The exact scan, and the index scan with a budget (150 chunks) the 100
    // first passages and 50 one-passage pages fill before any second passage.
    for (const strategy of ["exact", "ann"] as const) {
      const r = await hybridSearch({
        orgId: f.org,
        vaultId: f.vault,
        query,
        k: 200,
        live,
        passagesPerPage: 3,
        strategy,
        annMaxFetch: 150,
      });
      expect(r.vector).toBe("on");
      expect(r.strategy).toBe(strategy);
      const vec = r.pages.filter((p) => p.vectorRank !== null);
      expect(new Set(vec.map((p) => p.docId))).toEqual(new Set(top));
      expect(vec.every((p) => p.passages.length === 3), strategy).toBe(true);
      expect(r.total).toBe(100);
    }
  });
});

describe("fusion", () => {
  it("one long page cannot crowd out the others, even past the passage depth (vectors off)", async () => {
    const f = await fixture();
    // 60 matching sections in ONE page: more than the 50 chunks the old depth fetched.
    const sections = Array.from({ length: 60 }, (_, i) => `## Kestrel part ${i}\n\nThe kestrel budget line ${i} kestrel kestrel kestrel.\n`).join("\n");
    const long = await f.note("Kestrel handbook.md", `# Kestrel handbook\n\n${sections}`);
    const short: string[] = [];
    for (let i = 0; i < 5; i++) short.push(await f.note(`Short ${i}.md`, `# Short ${i}\n\nOne line on the kestrel budget, item ${i}.\n`));
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    // Uncapped, the long page takes all of the first 50 chunks.
    const uncapped = await searchChunks({ vaultId: f.vault, query: "kestrel budget", k: 50, live });
    expect(new Set(uncapped.map((h) => h.docId))).toEqual(new Set([long]));
    // Capped per page in SQL before the limit: every page gets in.
    const capped = await searchChunks({ vaultId: f.vault, query: "kestrel budget", k: 50, live, perPage: 3 });
    expect(new Set(capped.map((h) => h.docId))).toEqual(new Set([long, ...short]));
    const r = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "kestrel budget", k: 6, live });
    expect(r.vector).toBe("disabled");
    expect(r.pages.map((p) => p.docId).sort()).toEqual([long, ...short].sort());
    expect(r.total).toBe(6);
    const page = r.pages.find((p) => p.docId === long)!;
    expect(page.passages.length).toBe(3);
    expect(page.passages.every((p) => p.headingPath.includes("Kestrel part"))).toBe(true);
  });

  it("counts every matching page in `total`, past the passage depth", async () => {
    const f = await fixture();
    const n = 1100; // past the 1000 chunks one passage list returns
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
       SELECT u, $1, NULL, NULL, 'Bulk/Page ' || g || '.md', u, $2
         FROM (SELECT g, gen_random_uuid()::text AS u FROM generate_series(1, $3) g) x
       RETURNING id`,
      [f.vault, f.owner.userId, n],
    );
    await pool.query(
      `INSERT INTO note_chunks (doc_id, reading, chunk_id, vault_id, revision, ordinal, heading_path, text, content_hash, start_offset, end_offset)
       SELECT id, 'live', 'h:1', $1, 'r', 0, 'Page', 'The heron count for this page.', md5(id), 0, 0 FROM unnest($2::text[]) AS u(id)`,
      [f.vault, rows.map((r) => r.id)],
    );
    // A bulk load, as autovacuum would follow it: without stats the planner
    // takes these tables for one row each and nests loops over them.
    await pool.query("ANALYZE notes");
    await pool.query("ANALYZE note_chunks");
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    const small = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "heron", k: 10, live });
    expect(small.pages.length).toBe(10);
    expect(small.total).toBe(n);
    const big = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "heron", k: HYBRID_MAX_PAGES, live });
    expect(big.pages.length).toBe(HYBRID_MAX_PAGES);
    expect(big.total).toBe(n);
    const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=heron&limit=5`);
    expect(web.body.total).toBe(n);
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
