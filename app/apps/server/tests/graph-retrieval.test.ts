import { randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskModelRequest, AskProvider } from "../src/ask/provider.js";
import { ASK_PAGE_CHARS, defaultAskLimits, runAsk } from "../src/ask/service.js";
import { searchNotes } from "../src/mcp/service.js";
import { createApp } from "../src/http/app.js";
import { rankHashOf } from "../src/http/routes/search.js";
import { chunkReadingsFor } from "../src/index/chunk-search.js";
import { createHashedEmbedder } from "../src/index/embedders/hashed.js";
import { fingerprintOf, type EmbedOptions } from "../src/index/embedders/types.js";
import type { EmbedderFactory } from "../src/index/embedding-settings.js";
import { expandOneHop, LINK_CANDIDATES_PER_NAME, linkKey, resolveLinkKeys } from "../src/index/graph-expansion.js";
import { GRAPH, hybridSearch, publishedFace, setQueryEmbedderFactory, setRetrievalTuning, topK } from "../src/index/hybrid-search.js";
import {
  DEFAULT_SIGNAL_WEIGHTS,
  NO_SIGNALS,
  readSignals,
  SIGNAL_CAP,
  signalFactor,
  type SignalWeights,
} from "../src/index/ranking-signals.js";
import { pgvectorAvailable, resetPgvectorCache } from "../src/index/vector-index.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { parseKnowledgeArgs, TOOLS } from "../src/mcp/tools.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
  seedFolder,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Graph-aware retrieval (issue #203): one hop along wikilinks, link-valued
 * properties and typed relationships from the top direct hits, scored below
 * the page that led there; the capped ranking signals; and MCP
 * `query_knowledge({ near })`. Every check runs keyword-only unless it says
 * otherwise (no embeddings are turned on), so ranks are deterministic.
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
    return { text: JSON.stringify({ answer: "From the notes.", cited: [], suggestions: [] }), usage: { inputTokens: 1, outputTokens: 1 } };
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

/** Every signal read, whatever the defaults keep (readSignals skips a signal weighted 0). */
const EVERY_SIGNAL: SignalWeights = { verified: 1, stale: 1, feedback: 1, usage: 1, structure: 1, recency: 1 };

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@graph.test`, undefined, "Olive Owner");
  const editor = await signUp(`editor-${randomUUID()}@graph.test`, undefined, "Dana Ruiz");
  const member = await signUp(`member-${randomUUID()}@graph.test`, undefined, "Mo Member");
  const org = await seedOrg("Graph", `graph-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, editor.userId, "member");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const note = async (relPath: string, text: string, folderId: string | null = null, by = owner.userId) => {
    const id = await seedNote(vault, folderId, relPath, by);
    await pool.query("UPDATE notes SET title = NULL WHERE id = $1", [id]);
    await docWriter.setContent(vault, id, text);
    return id;
  };
  return { owner, editor, member, org, vault, note };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function searchAs(f: Fixture, user: TestUser, query: string, opts: { graph?: boolean; signals?: boolean; k?: number } = {}) {
  const { live, approved } = await chunkReadingsFor(user.userId, f.vault);
  return hybridSearch({
    orgId: f.org,
    vaultId: f.vault,
    query,
    k: opts.k ?? 20,
    live,
    approved,
    graph: opts.graph ?? true,
    signals: opts.signals ?? false,
  });
}

beforeEach(async () => {
  await resetDb();
  resetPgvectorCache();
  setRetrievalTuning(undefined);
  provider.requests.length = 0;
});
afterEach(() => {
  setRetrievalTuning(undefined);
  setQueryEmbedderFactory(undefined);
});
afterAll(async () => {
  await resetDb();
});

/** A page about the zephyr launch that points at three pages none of which say "zephyr". */
async function linkedPages(f: Fixture) {
  const seed = await f.note(
    "Zephyr launch plan.md",
    [
      "---",
      'related_to: ["[[Budget sheet]]"]',
      'noam_relationships: ["depends_on:doc-vendors"]',
      "---",
      "# Zephyr launch plan",
      "",
      "The zephyr launch starts on Monday. Follow [[Runbook]] for the steps.",
      "",
    ].join("\n"),
  );
  const runbook = await f.note("Runbook.md", "# Runbook\n\nStep one: open the console and check the queue.\n");
  const budget = await f.note("Budget sheet.md", "# Budget sheet\n\nTotals by quarter, in euros.\n");
  const vendors = await f.note("Vendors.md", "---\nnoam_document_id: doc-vendors\n---\n# Vendors\n\nThe list of suppliers we pay.\n");
  const other = await f.note("Zephyr retro.md", "# Zephyr retro\n\nWhat went well in the zephyr launch.\n");
  const unlinked = await f.note("Orchard.md", "# Orchard\n\nApples and pears.\n");
  return { seed, runbook, budget, vendors, other, unlinked };
}

describe("link resolution", () => {
  it("path, then file name, then title; of two pages with the name, the one nearest the linking page", () => {
    const faces = new Map([
      ["gtm", { relPath: "Sales/GTM Ops/Templates/Deal desk request.md", title: "Deal desk request" }],
      ["kb", { relPath: "Sales/Knowledge base/Templates/Deal desk request.md", title: "Deal desk request" }],
      ["titled", { relPath: "Misc/x.md", title: "Office guide" }],
    ]);
    const keys = ["deal desk request", "sales/gtm ops/templates/deal desk request", "office guide", "missing"].map(linkKey);
    const fromKb = resolveLinkKeys(keys, faces, "Sales/Knowledge base/Quotes/Quote checklist.md");
    expect(fromKb.get("deal desk request")).toBe("kb");
    // A full path names its page wherever the link is.
    expect(fromKb.get("sales/gtm ops/templates/deal desk request")).toBe("gtm");
    expect(fromKb.get("office guide")).toBe("titled");
    expect(fromKb.has("missing")).toBe(false);
    expect(resolveLinkKeys(keys, faces, "Sales/GTM Ops/Quote checklist.md").get("deal desk request")).toBe("gtm");
    // Nothing nearer: the first by path.
    expect(resolveLinkKeys(keys, faces, "Elsewhere.md").get("deal desk request")).toBe("gtm");
    expect(linkKey("Runbook.md|the runbook")).toBe("runbook");
    expect(linkKey(" Runbook#Steps ")).toBe("runbook");
  });
});

describe("one hop from the top direct hits", () => {
  it("follows a wikilink, a link-valued property and a typed relationship, each scored below its seed", async () => {
    const f = await fixture();
    const p = await linkedPages(f);
    const r = await searchAs(f, f.member, "zephyr launch plan");
    const ids = r.pages.map((x) => x.docId);
    expect(ids[0]).toBe(p.seed);
    const seedScore = r.pages[0].score;
    const via = Object.fromEntries(r.pages.filter((x) => x.graph).map((x) => [x.docId, x.graph]));
    expect(via[p.runbook]).toEqual({ fromDocId: p.seed, via: "link", linkedOnly: true });
    expect(via[p.budget]).toEqual({ fromDocId: p.seed, via: "link", linkedOnly: true });
    expect(via[p.vendors]).toEqual({ fromDocId: p.seed, via: "relationship", linkedOnly: true });
    for (const id of [p.runbook, p.budget, p.vendors]) {
      const page = r.pages.find((x) => x.docId === id)!;
      expect(page.score).toBeLessThan(seedScore);
      expect(page.score).toBeLessThanOrEqual(seedScore * GRAPH.belowSeed);
      expect(page.passages).toEqual([]);
    }
    // A page nothing links to and nothing matched is never added.
    expect(ids).not.toContain(p.unlinked);
    // A direct hit keeps its own place and carries no graph mark.
    expect(r.pages.find((x) => x.docId === p.other)?.graph).toBeUndefined();

    // Off, the linked pages are not found at all: the hop is what found them.
    const off = await searchAs(f, f.member, "zephyr launch plan", { graph: false });
    for (const id of [p.runbook, p.budget, p.vendors]) expect(off.pages.map((x) => x.docId)).not.toContain(id);
  });

  it("keeps the top seeds in place and bounds the fan-out", async () => {
    const f = await fixture();
    const targets = await Promise.all(
      Array.from({ length: 8 }, (_, i) => f.note(`Target ${i}.md`, `# Target ${i}\n\nUnrelated words number ${i}.\n`)),
    );
    const hub = await f.note(
      "Quasar hub.md",
      `# Quasar hub\n\nThe quasar hub page.\n\n${targets.map((_, i) => `- [[Target ${i}]]`).join("\n")}\n`,
    );
    const second = await f.note("Quasar notes.md", "# Quasar notes\n\nMore about the quasar.\n");
    // A weaker direct hit: a hub's neighbors still never pass it (every seed keeps its place).
    const third = await f.note("Quasar log.md", `# Quasar log\n\n${"Log lines. ".repeat(40)}One quasar entry.\n`);
    const r = await searchAs(f, f.member, "quasar hub");
    const neighbors = r.pages.filter((x) => x.graph);
    expect(neighbors.length).toBe(GRAPH.perSeed);
    // Link order: the hub's first links.
    expect(neighbors.map((x) => x.docId).sort()).toEqual(targets.slice(0, GRAPH.perSeed).sort());
    // Every direct hit (the seeds) stays above every neighbor.
    expect(r.pages.slice(0, 3).map((x) => x.docId).sort()).toEqual([hub, second, third].sort());
    for (const n of neighbors) expect(n.score).toBeLessThan(Math.min(...r.pages.slice(0, 3).map((x) => x.score)));

    // A caller with few slots (the Ask): neighbors come on top of k, never in a direct hit's place.
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const base = { orgId: f.org, vaultId: f.vault, query: "quasar hub", live, approved, graph: true };
    const four = await hybridSearch({ ...base, k: 4 });
    expect(four.pages.filter((x) => !x.graph).length).toBe(3);
    expect(four.pages.length).toBe(4);
    const beyond = await hybridSearch({ ...base, k: 4, neighborsBeyondK: 2 });
    expect(beyond.pages.filter((x) => !x.graph).map((x) => x.docId).sort()).toEqual([hub, second, third].sort());
    // Only three direct hits match, so all of them stay; at most two neighbors come on top, never more.
    expect(beyond.pages.filter((x) => x.graph).length).toBe(2);
    // Neighbors ranked after the k-th direct hit never join.
    const two = await hybridSearch({ ...base, k: 2, neighborsBeyondK: 2 });
    expect(two.pages.map((x) => x.docId)).toEqual(r.pages.slice(0, 2).map((x) => x.docId));
  });

  it("reaches the linked page through web search, MCP search_notes and the Ask", async () => {
    const f = await fixture();
    const p = await linkedPages(f);
    const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("zephyr launch plan")}`);
    expect(web.status).toBe(200);
    expect(web.body.items.map((i: any) => i.docId)).toContain(p.runbook);
    // An explicit operator still holds for neighbors: a linked page that says "console" is excluded.
    const excluded = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("zephyr launch -console")}`);
    expect(excluded.body.items.map((i: any) => i.docId)).not.toContain(p.runbook);
    expect(excluded.body.items.map((i: any) => i.docId)).toContain(p.budget);

    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "zephyr launch plan" });
    expect(m.isError, m.raw).toBe(false);
    expect(m.data.results.find((h: any) => h.docId === p.runbook)).toMatchObject({ linkedFrom: p.seed, via: "link" });

    const ask = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "zephyr launch plan steps", vaultId: f.vault });
    expect(ask.status, JSON.stringify(ask.body)).toBe(200);
    expect(JSON.stringify(provider.requests)).toContain("open the console");
  });
});

describe("traversal never reaches a page the caller cannot read", () => {
  async function guarded(f: Fixture) {
    const secret = await f.note("Secret plan.md", "# Secret plan\n\nThe walrus merger closes in May.\n", null, f.owner.userId);
    await seedItemPrivate(f.org, "file", secret);
    const space = await ensurePersonalSpace(f.vault, f.org, f.editor.userId);
    if (!space.ok) throw new Error("no personal space");
    const mine = await f.note(`${space.path}/Call prep.md`, "# Call prep\n\nThe walrus customer wants a discount.\n", space.folderId, f.editor.userId);
    const folder = await seedFolder(f.vault, null, "Board", "Board");
    await seedItemPrivate(f.org, "folder", folder);
    await seedShare(f.org, "folder", folder, f.editor.userId, "view");
    const board = await f.note("Board/Board minutes.md", "# Board minutes\n\nThe walrus vote passed.\n", folder);
    const seed = await f.note(
      "Gazelle overview.md",
      "---\nrelated_to: [\"[[Board minutes]]\"]\n---\n# Gazelle overview\n\nThe gazelle program. See [[Secret plan]] and [[Call prep]].\n",
    );
    return { secret, mine, board, seed };
  }

  it("as a member who reads none of the targets: no id, title or text of them anywhere", async () => {
    const f = await fixture();
    const g = await guarded(f);
    const r = await searchAs(f, f.member, "gazelle program");
    expect(r.pages[0].docId).toBe(g.seed);
    for (const id of [g.secret, g.mine, g.board]) expect(r.pages.map((x) => x.docId)).not.toContain(id);

    const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=gazelle`);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "gazelle program" });
    const ask = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "gazelle program", vaultId: f.vault });
    expect(ask.status).toBe(200);
    const seen = JSON.stringify([web.body, m.data, ask.body, provider.requests]);
    for (const id of [g.secret, g.mine, g.board]) expect(seen).not.toContain(id);
    expect(seen).not.toContain("walrus");
  });

  it("the person each page is shared with reaches it the same way (the guard is not vacuous)", async () => {
    const f = await fixture();
    const g = await guarded(f);
    const editor = await searchAs(f, f.editor, "gazelle program");
    const ids = editor.pages.map((x) => x.docId);
    expect(ids).toContain(g.board);
    expect(ids).toContain(g.mine);
    expect(ids).not.toContain(g.secret);
    // Shared with the owner by name: now it is theirs to reach.
    await seedShare(f.org, "file", g.secret, f.owner.userId, "view");
    const owner = await searchAs(f, f.owner, "gazelle program");
    expect(owner.pages.map((x) => x.docId)).toContain(g.secret);
  });
});

describe("published-only knowledge base readers", () => {
  const SEED_PUBLISHED = "# Partner pricing\n\nSilver partners get a 12% margin. See [[Office guide]].\n";
  const SEED_DRAFT = "# Partner pricing\n\nSilver partners get a 15% margin, plum. See [[Office guide]] and [[Roadmap]] and [[Gold tier]].\n";

  async function kb() {
    const f = await fixture();
    await pool.query("DELETE FROM shares WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);
    await seedVaultGrant(f.org, "view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    const kbFolder = made.body.folderId as string;
    await seedShare(f.org, "folder", kbFolder, f.editor.userId, "edit");
    const approve = async (id: string, text: string) =>
      expect((await http(f.owner, "POST", `/notes/${id}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);
    const OFFICE = "# Office guide\n\nThe main office is on the third floor.\n";
    const office = await f.note("Knowledge base/Office guide.md", OFFICE, kbFolder, f.editor.userId);
    await approve(office, OFFICE);
    const ROADMAP = "# Roadmap\n\nQ3 ships the thing.\n";
    const roadmap = await f.note("Knowledge base/Roadmap.md", ROADMAP, kbFolder, f.editor.userId);
    await approve(roadmap, ROADMAP);
    const gold = await f.note("Knowledge base/Gold tier.md", "# Gold tier\n\nUnpublished tangerine.\n", kbFolder, f.editor.userId);
    const page = await f.note("Knowledge base/Partner pricing.md", SEED_PUBLISHED, kbFolder, f.editor.userId);
    await approve(page, SEED_PUBLISHED);
    await docWriter.setContent(f.vault, page, SEED_DRAFT);
    // The office page's draft moved on too: a reader still sees its approved text and name.
    await docWriter.setContent(f.vault, office, `${OFFICE}\nDraft: moving to the fifth floor, damson.\n`);
    return { ...f, page, office, roadmap, gold };
  }

  it("follows the approved text's links only, never a link the draft added", async () => {
    const f = await kb();
    const r = await searchAs(f, f.member, "silver partners margin");
    expect(r.pages[0]).toMatchObject({ docId: f.page, access: "published" });
    const office = r.pages.find((x) => x.docId === f.office);
    expect(office).toMatchObject({ access: "published", reading: "approved", graph: { fromDocId: f.page, via: "link" } });
    const ids = r.pages.map((x) => x.docId);
    expect(ids).not.toContain(f.roadmap);
    expect(ids).not.toContain(f.gold);

    // The editor reads the draft live and follows its links.
    const editor = await searchAs(f, f.editor, "silver partners margin");
    expect(editor.pages.map((x) => x.docId)).toContain(f.roadmap);
  });

  it("shows no draft text, title or time through web search, MCP or the Ask", async () => {
    const f = await kb();
    const web = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${encodeURIComponent("silver partners margin")}`);
    const item = web.body.items.find((i: any) => i.docId === f.office);
    expect(item).toMatchObject({ relPath: "Knowledge base/Office guide.md", approval: "approved", freshness: null });
    expect(item.snippet.text).toContain("third floor");
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "silver partners margin" });
    expect(m.data.results.find((h: any) => h.docId === f.office)).toMatchObject({ access: "published", linkedFrom: f.page });
    const ask = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "silver partners margin", vaultId: f.vault });
    expect(ask.status).toBe(200);
    const seen = JSON.stringify([web.body, m.data, ask.body, provider.requests]);
    for (const d of ["15%", "plum", "damson", "fifth floor", "tangerine", f.roadmap, f.gold]) expect(seen).not.toContain(d);
  });

  it("dates a published-only page by its approval, never the draft's last edit", async () => {
    const f = await kb();
    await pool.query("UPDATE note_approvals SET approved_at = now() - interval '200 days' WHERE doc_id = $1", [f.office]);
    await pool.query("UPDATE notes SET last_edited_at = now() WHERE id = $1", [f.office]);
    const page = (access: "live" | "published") => [{ docId: f.office, access, reading: "approved" as const, relPath: "Knowledge base/Office guide.md", title: "Office guide" }];
    const read = async (access: "live" | "published") =>
      (await readSignals({ vaultId: f.vault, orgId: f.org, query: "latest office news", pages: page(access), live: new Set(), weights: EVERY_SIGNAL, db: pool })).get(f.office)!;
    expect((await read("published")).recency).toBeLessThan(0.01);
    expect((await read("live")).recency).toBeGreaterThan(0.99);
  });
});

describe("ranking signals", () => {
  const ALL: SignalWeights = { verified: 1, stale: 1, feedback: 1, usage: 1, structure: 1, recency: 1 };

  it("cap every adjustment at SIGNAL_CAP of the page's relevance", () => {
    expect(signalFactor({ verified: 1, stale: 0, feedback: 1, usage: 1, structure: 1, recency: 1 }, ALL)).toBe(1 + SIGNAL_CAP);
    expect(signalFactor({ verified: 0, stale: -1, feedback: -1, usage: 0, structure: 0, recency: 0 }, ALL)).toBe(1 - SIGNAL_CAP);
    // Graph neighbors never reach their seed, whatever their signals and its.
    expect(GRAPH.belowSeed * (1 + SIGNAL_CAP)).toBeLessThan(1 - SIGNAL_CAP);
  });

  it("a popular, much-linked, well-rated page never outranks the page that matches better", async () => {
    const f = await fixture();
    const best = await f.note("Quokka care.md", "# Quokka care\n\nQuokka care: feed the quokka twice a day.\n");
    const popular = await f.note("Zoo handbook.md", `# Zoo handbook\n\n${"General zoo rules and opening hours. ".repeat(30)}A quokka lives here.\n`);
    const nothing = await f.note("Penguins.md", "# Penguins\n\nFish at noon.\n");
    // Everything for the weaker page and the one that does not match at all.
    for (let i = 0; i < 15; i++) await f.note(`Ref ${i}.md`, `# Ref ${i}\n\nSee [[Zoo handbook]] and [[Penguins]].\n`);
    for (const doc of [popular, nothing]) {
      await pool.query(
        `INSERT INTO page_view_days (doc_id, user_id, vault_id, day, views)
         SELECT $1, u, $2, current_date - d, 50 FROM unnest($3::text[]) u, generate_series(0, 20) d`,
        [doc, f.vault, [f.owner.userId, f.editor.userId, f.member.userId]],
      );
      await pool.query(
        `INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful) SELECT $1, u, $2, true FROM unnest($3::text[]) u`,
        [doc, f.vault, [f.owner.userId, f.editor.userId, f.member.userId]],
      );
    }
    await pool.query(
      `INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful) SELECT $1, u, $2, false FROM unnest($3::text[]) u`,
      [best, f.vault, [f.owner.userId, f.editor.userId, f.member.userId]],
    );
    // Every signal at full weight: the most the cap allows, for the weaker page and against the better one.
    setRetrievalTuning({ graph: null, weights: EVERY_SIGNAL });
    const r = await searchAs(f, f.member, "quokka care", { signals: true });
    const ids = r.pages.map((x) => x.docId);
    expect(ids.indexOf(best)).toBeLessThan(ids.indexOf(popular));
    // Signals never retrieve: the page with no matching word is not in the results.
    expect(ids).not.toContain(nothing);
    const plain = await searchAs(f, f.member, "quokka care", { signals: false });
    expect(plain.pages.map((x) => x.docId)).toEqual(ids);
  });

  it("break a relevance tie: not helpful and stale go below, helpful and approved above", async () => {
    const f = await fixture();
    const text = (n: string) => `# Ibex ${n}\n\nThe ibex guide covers the ibex trail.\n`;
    const make = async (n: string) => f.note(`${n}/Ibex guide.md`, text(n), await seedFolder(f.vault, null, n, n));
    const a = await make("A");
    const b = await make("B");
    // Identical text, so identical relevance; check the tie first.
    const tie = await searchAs(f, f.member, "ibex trail", { graph: false });
    expect(tie.pages.find((x) => x.docId === a)!.score).toBe(tie.pages.find((x) => x.docId === b)!.score);
    // The docId tie-break would put the smaller id first: make the signals disagree with it.
    const [first, second] = a < b ? [a, b] : [b, a];
    setRetrievalTuning({ graph: null, weights: { ...NO_SIGNALS, feedback: 0.002 } });
    await pool.query(
      `INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful) SELECT $1, u, $2, false FROM unnest($3::text[]) u`,
      [first, f.vault, [f.owner.userId, f.editor.userId]],
    );
    let r = await searchAs(f, f.member, "ibex trail", { signals: true, graph: false });
    expect(r.pages.map((x) => x.docId).slice(0, 2)).toEqual([second, first]);

    await pool.query("DELETE FROM page_feedback");
    setRetrievalTuning({ graph: null, weights: { ...NO_SIGNALS, stale: 0.002 } });
    await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [f.org]);
    await pool.query(
      `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reasons) VALUES ($1, $2, $3, 'stale', '{no_edit}')`,
      [first, f.org, f.vault],
    );
    r = await searchAs(f, f.member, "ibex trail", { signals: true, graph: false });
    expect(r.pages.map((x) => x.docId).slice(0, 2)).toEqual([second, first]);

    // Approved (live text = the approval) lifts the other way.
    await pool.query("DELETE FROM note_freshness");
    setRetrievalTuning({ graph: null, weights: { ...NO_SIGNALS, verified: 0.002 } });
    expect((await http(f.owner, "POST", `/notes/${second}/approvals`, { expectedRevision: revisionOf(text(second === a ? "A" : "B")) })).status).toBe(201);
    r = await searchAs(f, f.member, "ibex trail", { signals: true, graph: false });
    expect(r.pages.map((x) => x.docId).slice(0, 2)).toEqual([second, first]);
  });

  it("count only links from pages the caller reads live, and only what everyone did", async () => {
    const f = await fixture();
    const target = await f.note("Target.md", "# Target\n\nA target page.\n");
    const hidden = await f.note("Hidden.md", "# Hidden\n\n[[Target]]\n");
    await seedItemPrivate(f.org, "file", hidden);
    await seedShare(f.org, "file", hidden, f.owner.userId, "view");
    await f.note("Open.md", "# Open\n\n[[Target]]\n");
    const pages = [{ docId: target, access: "live" as const, reading: "live" as const, relPath: "Target.md", title: "Target" }];
    const as = async (user: TestUser) => {
      const { live } = await chunkReadingsFor(user.userId, f.vault);
      return (await readSignals({ vaultId: f.vault, orgId: f.org, query: "target", pages, live, weights: EVERY_SIGNAL, db: pool })).get(target)!;
    };
    const member = await as(f.member);
    const owner = await as(f.owner);
    expect(member.structure).toBeCloseTo(Math.log1p(1) / Math.log1p(20), 6);
    expect(owner.structure).toBeCloseTo(Math.log1p(2) / Math.log1p(20), 6);
  });

  it("skip recency unless the question is about time", async () => {
    const f = await fixture();
    const id = await f.note("Notes.md", "# Notes\n\nSome notes.\n");
    const pages = [{ docId: id, access: "live" as const, reading: "live" as const, relPath: "Notes.md", title: "Notes" }];
    const read = async (q: string) =>
      (await readSignals({ vaultId: f.vault, orgId: f.org, query: q, pages, live: new Set([id]), weights: EVERY_SIGNAL, db: pool })).get(id)!;
    expect((await read("what are the notes")).recency).toBe(0);
    expect((await read("what changed in the notes this week")).recency).toBeGreaterThan(0.9);
  });
});

describe("query_knowledge({ near })", () => {
  async function projects(f: Fixture) {
    const alpha = await f.note(
      "Alpha project.md",
      "---\ntype: project\nnoam_relationships: [\"depends_on:doc-eps\"]\n---\n# Alpha project\n\nThe kestrel migration plan. Owner notes in [[Gamma project]].\n",
    );
    const meeting = await f.note("Kestrel sync.md", "---\ntype: meeting\n---\n# Kestrel sync\n\nKestrel migration notes from the sync.\n");
    const gamma = await f.note("Gamma project.md", "---\ntype: project\n---\n# Gamma project\n\nOrchard budget.\n");
    const delta = await f.note("Delta project.md", "---\ntype: project\n---\n# Delta project\n\nThe old kestrel migration, retired.\n");
    const eps = await f.note("Epsilon.md", "---\nnoam_document_id: doc-eps\ntype: project\n---\n# Epsilon\n\nKestrel checklist.\n");
    const zeta = await f.note("Zeta project.md", "---\ntype: project\n---\n# Zeta project\n\nKestrel side quest.\n");
    const secret = await f.note("Secret project.md", "---\ntype: project\n---\n# Secret project\n\nThe kestrel migration budget.\n");
    await seedItemPrivate(f.org, "file", secret);
    // Retired: governed workspace, the page is obsolete.
    await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1) ON CONFLICT DO NOTHING", [f.org]);
    await pool.query("INSERT INTO note_lifecycle (doc_id, org_id, state) VALUES ($1, $2, 'obsolete')", [delta, f.org]);
    return { alpha, meeting, gamma, delta, eps, zeta, secret };
  }
  const where = [{ propertyId: "type", op: "eq", value: "project" }];

  it("seeds from hybrid search, applies the filters and one hop, best first, and leaves obsolete and unreadable pages out", async () => {
    const f = await fixture();
    const p = await projects(f);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const r = await mcp(token, "query_knowledge", { vaultId: f.vault, near: "kestrel migration plan", where, consistency: "allow-stale" });
    expect(r.isError, r.raw).toBe(false);
    const ids = r.data.items.map((i: any) => i.docId);
    // Alpha matches best; Gamma is there only through Alpha's link.
    expect(ids[0]).toBe(p.alpha);
    expect(ids).toContain(p.gamma);
    expect(ids).not.toContain(p.meeting); // filtered by type
    expect(ids).not.toContain(p.delta); // obsolete
    expect(ids).not.toContain(p.secret); // unreadable
    expect(r.raw).not.toContain("retired");
    expect(r.data.count).toBe(ids.length);

    // Without near, the same filter lists every readable project in docId order.
    const all = await mcp(token, "query_knowledge", { vaultId: f.vault, where, consistency: "allow-stale" });
    expect(all.data.items.map((i: any) => i.docId)).toEqual([p.alpha, p.gamma, p.eps, p.zeta].sort());
  });

  it("narrows a traversal to the near candidates, and pages through them in rank order", async () => {
    const f = await fixture();
    const p = await projects(f);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const t = await mcp(token, "query_knowledge", {
      vaultId: f.vault,
      near: "kestrel",
      traverse: { fromDocId: p.alpha, relationshipIds: ["depends_on"], direction: "outgoing", maxDepth: 1 },
      consistency: "allow-stale",
    });
    expect(t.isError, t.raw).toBe(false);
    expect(t.data.items.map((i: any) => i.docId)).toEqual([p.eps]);

    const whole = await mcp(token, "query_knowledge", { vaultId: f.vault, near: "kestrel", where, consistency: "allow-stale" });
    expect(whole.data.items.length).toBeGreaterThan(2);
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await mcp(token, "query_knowledge", {
        vaultId: f.vault,
        near: "kestrel",
        where,
        limit: 1,
        consistency: "allow-stale",
        ...(cursor ? { cursor } : {}),
      });
      expect(page.isError, page.raw).toBe(false);
      paged.push(...page.data.items.map((i: any) => i.docId));
      cursor = page.data.nextCursor ?? undefined;
    } while (cursor);
    expect(paged).toEqual(whole.data.items.map((i: any) => i.docId));
  });

  it("keeps to the token's scope and workspace", async () => {
    const f = await fixture();
    const p = await projects(f);
    const folder = await seedFolder(f.vault, null, "Scoped", "Scoped");
    const inside = await f.note("Scoped/Kestrel scoped.md", "---\ntype: project\n---\n# Kestrel scoped\n\nKestrel migration inside the scope.\n", folder);
    const agent = await seedAgentParticipant(f.org, "Helper", f.member.userId);
    const { token } = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.member.userId,
      participantId: agent,
      name: "scoped",
      scopes: [{ resourceType: "folder", resourceId: folder, permission: "view" }],
    });
    const r = await mcp(token, "query_knowledge", { vaultId: f.vault, near: "kestrel migration plan", consistency: "allow-stale" });
    expect(r.isError, r.raw).toBe(false);
    expect(r.data.items.map((i: any) => i.docId)).toEqual([inside]);
    expect(r.raw).not.toContain(p.alpha);

    const other = await fixture();
    const { token: outsider } = await createMcpToken({ userId: other.member.userId, organizationId: other.org }, "outsider");
    const o = await mcp(outsider, "query_knowledge", { vaultId: f.vault, near: "kestrel", consistency: "allow-stale" });
    expect(o.isError).toBe(true);
    expect(o.raw).not.toContain(p.alpha);
  });

  it("is the MCP tool's alone: the HTTP route and other parsers refuse near", async () => {
    const f = await fixture();
    const res = await http(f.member, "POST", `/vaults/${f.vault}/knowledge/query`, { near: "kestrel" });
    expect(res.status).toBe(400);
    expect(() => parseKnowledgeArgs({ vaultId: "v", near: "kestrel" })).toThrow(/near/);
    expect(parseKnowledgeArgs({ vaultId: "v", near: "kestrel" }, { near: true }).query.near).toBe("kestrel");
    expect(() => parseKnowledgeArgs({ vaultId: "v", near: "   " }, { near: true })).toThrow(/near/);
    expect(() => parseKnowledgeArgs({ vaultId: "v", near: "x".repeat(1001) }, { near: true })).toThrow(/near/);
  });

  it("never sends a tainted run's query to an external embedder a managed space forbids", async (ctx) => {
    if (!(await pgvectorAvailable())) ctx.skip("needs pgvector (without it no query is ever embedded)");
    const f = await fixture();
    const EMB_MODEL = "emb-external";
    const EMB_URL = "https://embeddings.example.test/v1";
    const hr = await seedFolder(f.vault, null, "HR", "HR");
    const remote = await f.note("HR/Remote work.md", "---\ntype: policy\n---\n# Remote work\n\nThe heron stipend is six hundred.\n", hr);
    await f.note("Sales/Pricing.md", "---\ntype: policy\n---\n# Pricing\n\nThe heron discount needs approval.\n");
    await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2), ($1, 'model', $3)", [f.org, MODEL, EMB_MODEL]);
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, allowed_models) VALUES ($1, $2, $3)", [hr, f.org, [MODEL]]);
    await pool.query(
      `INSERT INTO embedding_settings (org_id, enabled, adapter, model, base_url, dim, fingerprint, reembed_required)
       VALUES ($1, true, 'openai', $2, $3, 64, $4, false)
       ON CONFLICT (org_id) DO UPDATE SET enabled = true, adapter = 'openai', model = $2, base_url = $3, dim = 64,
         fingerprint = $4, reembed_required = false`,
      [f.org, EMB_MODEL, EMB_URL, fingerprintOf("openai", EMB_MODEL, 64, EMB_URL)],
    );
    const sent: string[] = [];
    const external: EmbedderFactory = (spec) => {
      const inner = createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model, baseUrl: spec.baseUrl, isExternal: true });
      return { ...inner, embed: async (texts: string[], o?: EmbedOptions) => (sent.push(...texts), inner.embed(texts, o)) };
    };
    setQueryEmbedderFactory(external);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "agent");
    const near = { vaultId: f.vault, near: "heron policy", where: [{ propertyId: "type", op: "eq", value: "policy" }], consistency: "allow-stale" };
    // Untainted: the query is embedded (control).
    expect((await mcp(token, "query_knowledge", near)).isError).toBe(false);
    expect(sent.length).toBe(1);
    // After reading the managed page, the run's next query stays on keywords.
    expect((await mcp(token, "read_note", { docId: remote })).isError).toBe(false);
    sent.length = 0;
    const after = await mcp(token, "query_knowledge", near);
    expect(after.isError, after.raw).toBe(false);
    expect(sent).toEqual([]);
    expect(after.data.items.map((i: any) => i.docId)).toContain(remote);
    const { rows } = await pool.query(
      "SELECT outcome, reason, tool FROM egress_audit WHERE org_id = $1 AND action = 'embed' AND destination = $2",
      [f.org, `model:${EMB_MODEL}`],
    );
    expect(rows).toContainEqual(expect.objectContaining({ outcome: "refused", reason: "model_not_approved", tool: "query_knowledge" }));
  });
});

/** Review round 1 on #242: each test reproduces one finding. */
describe("review round 1", () => {
  const approve = async (f: Fixture, id: string, text: string) =>
    expect((await http(f.owner, "POST", `/notes/${id}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);

  /** A knowledge base the member reads as published only, with an approved seed that links to `targetText`. */
  async function publishedKb(seedText: string) {
    const f = await fixture();
    await pool.query("DELETE FROM shares WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);
    await seedVaultGrant(f.org, "view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    const kbFolder = made.body.folderId as string;
    await seedShare(f.org, "folder", kbFolder, f.editor.userId, "edit");
    const add = async (name: string, text: string) => {
      const id = await f.note(`Knowledge base/${name}.md`, text, kbFolder, f.editor.userId);
      await approve(f, id, text);
      return id;
    };
    const seed = await add("Partner pricing", seedText);
    return { ...f, kbFolder, add, seed };
  }
  const memberSearch = async (f: Fixture, q: string) => (await searchAs(f, f.member, q)).pages;

  it("1a: an unpublished rename never moves a published-only reader's links", async () => {
    const f = await publishedKb("# Partner pricing\n\nSilver partners get a 12% margin. See [[Office guide]].\n");
    const office = await f.add("Office guide", "# Office guide\n\nThird floor.\n");
    const roadmap = await f.add("Roadmap", "# Roadmap\n\nQ3 ships.\n");
    // Drafts only: the office page moves away and another page takes its name.
    await pool.query("UPDATE notes SET rel_path = 'Knowledge base/Office guide v2.md' WHERE id = $1", [office]);
    await pool.query("UPDATE notes SET rel_path = 'Knowledge base/Office guide.md' WHERE id = $1", [roadmap]);
    const pages = await memberSearch(f, "silver partners margin");
    expect(pages[0].docId).toBe(f.seed);
    expect(pages.find((p) => p.docId === office)?.graph).toEqual({ fromDocId: f.seed, via: "link", linkedOnly: true });
    expect(pages.map((p) => p.docId)).not.toContain(roadmap);
  });

  it("1b: no draft changes a published-only reader's relationships (published-only pages are never relationship targets)", async () => {
    const f = await publishedKb('---\nnoam_relationships: ["depends_on:doc-vendors"]\n---\n# Partner pricing\n\nSilver partners get a 12% margin.\n');
    const vendors = await f.add("Vendors", "---\nnoam_document_id: doc-vendors\n---\n# Vendors\n\nSuppliers.\n");
    const other = await f.add("Other", "# Other\n\nUnrelated.\n");
    // Unpublished drafts: another page claims the id, and the target's own draft drops it.
    await docWriter.setContent(f.vault, other, "---\nnoam_document_id: doc-vendors\n---\n# Other\n\nUnrelated.\n");
    await docWriter.setContent(f.vault, vendors, "# Vendors\n\nSuppliers, draft.\n");
    const pages = await memberSearch(f, "silver partners margin");
    expect(pages[0].docId).toBe(f.seed);
    expect(pages.find((p) => p.docId === vendors)?.graph).toBeUndefined();
    expect(pages.find((p) => p.docId === other)?.graph).toBeUndefined();
  });

  it("2: an approved-first seed follows its approved text's links, never a link only its draft has", async () => {
    const f = await fixture();
    const SEED = "# Heron guide\n\nThe heron guide. See [[Approved target]].\n";
    const seed = await f.note("Heron guide.md", SEED);
    await approve(f, seed, SEED);
    const approvedTarget = await f.note("Approved target.md", "# Approved target\n\nLinked in the approved text.\n");
    const draftTarget = await f.note("Draft target.md", "# Draft target\n\nLinked only by the draft: lapwing.\n");
    await docWriter.setContent(f.vault, seed, `${SEED}Draft adds [[Draft target]].\n`);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "heron guide" });
    expect(m.isError, m.raw).toBe(false);
    const ids = m.data.results.map((h: any) => h.docId);
    expect(ids[0]).toBe(seed);
    expect(m.data.results.find((h: any) => h.docId === approvedTarget)).toMatchObject({ linkedFrom: seed });
    expect(ids).not.toContain(draftTarget);
    const ask = await http(f.member, "POST", `/orgs/${f.org}/ask`, { question: "heron guide", vaultId: f.vault });
    expect(ask.status).toBe(200);
    expect(JSON.stringify(provider.requests)).not.toContain("lapwing");
  });

  it("3: query_knowledge says near covers only pages read live, and a published-only page is not in it", async () => {
    const f = await publishedKb("# Partner pricing\n\nSilver partners get a 12% margin.\n");
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const s = await mcp(token, "search_notes", { vaultId: f.vault, query: "silver partners margin" });
    expect(s.data.results.map((h: any) => h.docId)).toContain(f.seed);
    const q = await mcp(token, "query_knowledge", { vaultId: f.vault, near: "silver partners margin", consistency: "allow-stale" });
    expect(q.isError, q.raw).toBe(false);
    expect(q.data.items).toEqual([]);
    const tool = TOOLS.find((t) => t.name === "query_knowledge")!;
    const near = (tool.inputSchema as any).properties.near.description as string;
    expect(near).toMatch(/published/i);
    expect(tool.description).toMatch(/published/i);
  });

  it("4a: near records taint by itself: its own managed result keeps the run's next query off the external embedder", async (ctx) => {
    if (!(await pgvectorAvailable())) ctx.skip("needs pgvector");
    const f = await fixture();
    const m = await managedEmbedder(f);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "agent");
    const first = await mcp(token, "query_knowledge", m.near);
    expect(first.isError, first.raw).toBe(false);
    expect(m.sent.length).toBe(1);
    expect(first.data.items.map((i: any) => i.docId)).toContain(m.remote);
    m.sent.length = 0;
    // No read_note in between: near's own result is what taints the run.
    const again = await mcp(token, "query_knowledge", m.near);
    expect(again.isError, again.raw).toBe(false);
    expect(m.sent).toEqual([]);
  });

  it("4b: a near cursor from another ranking (the embedder off after a managed result) is refused, never skips", async (ctx) => {
    if (!(await pgvectorAvailable())) ctx.skip("needs pgvector");
    const f = await fixture();
    const m = await managedEmbedder(f);
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "agent");
    // The managed page ranks first, so page one taints the run and page two is ranked keyword-only.
    const first = await mcp(token, "query_knowledge", { ...m.near, near: "heron stipend six hundred", limit: 1 });
    expect(first.data.items.map((i: any) => i.docId)).toEqual([m.remote]);
    expect(first.isError, first.raw).toBe(false);
    expect(first.data.nextCursor).toBeTruthy();
    const next = await mcp(token, "query_knowledge", { ...m.near, near: "heron stipend six hundred", limit: 1, cursor: first.data.nextCursor });
    expect(m.sent.length).toBe(1);
    expect(next.isError).toBe(true);
    expect(next.raw).toMatch(/cursor_expired/);
  });

  it("4c: a near cursor is refused when the order changed between pages (a helpful vote breaks a tie)", async () => {
    const f = await fixture();
    const text = "---\ntype: guide\n---\n# Ibex guide\n\nThe ibex guide covers the ibex trail.\n";
    const a = await f.note("A/Ibex guide.md", text, await seedFolder(f.vault, null, "A", "A"));
    const b = await f.note("B/Ibex guide.md", text, await seedFolder(f.vault, null, "B", "B"));
    const [first, second] = a < b ? [a, b] : [b, a];
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
    const args = { vaultId: f.vault, near: "ibex trail", limit: 1, consistency: "allow-stale" };
    const one = await mcp(token, "query_knowledge", args);
    expect(one.data.items.map((i: any) => i.docId)).toEqual([first]);
    await pool.query(
      `INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful) SELECT $1, u, $2, true FROM unnest($3::text[]) u`,
      [second, f.vault, [f.owner.userId, f.editor.userId, f.member.userId]],
    );
    const two = await mcp(token, "query_knowledge", { ...args, cursor: one.data.nextCursor });
    expect(two.isError, `second page: ${two.raw}`).toBe(true);
    expect(two.raw).toMatch(/cursor_expired/);
  });

  it("5: web search pages hold still while time passes: recency is judged at the cursor's time", async () => {
    const f = await fixture();
    const text = (n: string) => `# Ibex ${n}\n\nThe latest ibex trail notes.\n`;
    const fresh = await f.note("A/Ibex.md", text("A"), await seedFolder(f.vault, null, "A", "A"));
    const old = await f.note("B/Ibex.md", text("B"), await seedFolder(f.vault, null, "B", "B"));
    await pool.query("UPDATE notes SET last_edited_at = now() - interval '200 days', updated_at = now() - interval '200 days' WHERE id = $1", [old]);
    await pool.query("UPDATE notes SET last_edited_at = now(), updated_at = now() WHERE id = $1", [fresh]);
    // The moment the recency query judges ages at, as the SQL receives it.
    const judged: unknown[] = [];
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((text: unknown, params?: unknown[]) => {
      if (typeof text === "string" && text.includes("AS age_days")) judged.push(params?.[2]);
      return original(text as string, params as unknown[]);
    }) as typeof pool.query);
    const clock = vi.spyOn(Date, "now");
    try {
      const q = encodeURIComponent("latest ibex trail");
      const one = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1`);
      expect(one.body.items.map((i: any) => i.docId)).toEqual([fresh]);
      expect(judged.at(-1)).toBeInstanceOf(Date);
      const first = (judged.at(-1) as Date).getTime();
      // Sixty days pass on the server between the two pages.
      clock.mockReturnValue(first + 60 * 86_400_000);
      const calls = judged.length;
      const two = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${one.body.nextCursor}`);
      // Page two ran its own recency query, and judged it at page one's moment.
      expect(judged.length).toBeGreaterThan(calls);
      expect((judged.at(-1) as Date).getTime()).toBe(first);
      expect(two.body.items.map((i: any) => i.docId)).toEqual([old]);
    } finally {
      spy.mockRestore();
      clock.mockRestore();
    }
  });

  it("6: the Ask's linked pages never take a direct hit's slot, however many neighbors rank among them", async () => {
    const f = await fixture();
    const targets = await Promise.all(
      Array.from({ length: 6 }, (_, i) => f.note(`Target ${i}.md`, `# Target ${i}\n\nUnrelated ${i}.\n`)),
    );
    const hubs = await Promise.all(
      [0, 1].map((h) =>
        f.note(`Quasar hub ${h}.md`, `# Quasar hub ${h}\n\nThe quasar hub.\n\n${[0, 1, 2].map((i) => `- [[Target ${h * 3 + i}]]`).join("\n")}\n`),
      ),
    );
    const third = await f.note("Quasar seed.md", "# Quasar seed\n\nThe quasar hub seed.\n");
    const direct = await Promise.all(
      Array.from({ length: 6 }, (_, i) => f.note(`Quasar ${i}.md`, `# Quasar ${i}\n\n${"Filler words. ".repeat(20 + i * 5)}quasar.\n`)),
    );
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const r = await hybridSearch({
      orgId: f.org,
      vaultId: f.vault,
      query: "quasar hub",
      k: 6,
      live,
      approved,
      graph: true,
      neighborsBeyondK: 3,
      // The seeds also lead a second list, so the neighbors rank between them and the weaker direct hits.
      pageLists: [[...hubs, third]],
    });
    const dir = r.pages.filter((p) => !p.graph);
    const nbs = r.pages.filter((p) => p.graph);
    expect(dir.length).toBe(6);
    expect(nbs.length).toBeLessThanOrEqual(3);
    expect(nbs.length).toBeGreaterThan(0);
    expect(dir.map((p) => p.docId)).toEqual(expect.arrayContaining([...hubs, third]));
    void targets;
    void direct;
  });

  it("7: a hub with thousands of links is read only as far as the fan-out needs", async () => {
    const f = await fixture();
    const links = Array.from({ length: 2000 }, (_, i) => `[[Missing page ${i}]]`).join(" ");
    const hub = await f.note("Hub.md", `# Hub\n\nThe hub page. ${links}\n\n${"x".repeat(30_000)} [[Far target]]\n`);
    const far = await f.note("Far target.md", "# Far target\n\nFar.\n");
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const rows: number[] = [];
    const counting = {
      query: async (text: string, params?: unknown[]) => {
        const res = await pool.query(text, params as unknown[]);
        rows.push(res.rows.length);
        return res;
      },
    } as unknown as typeof pool;
    const out = await expandOneHop({
      vaultId: f.vault,
      seeds: [{ docId: hub, access: "live", reading: "live", relPath: "Hub.md" }],
      live,
      approved,
      relevance: new Map(),
      perSeed: GRAPH.perSeed,
      max: GRAPH.max,
      publishFace: publishedFace,
      db: counting,
    });
    expect(out).toEqual([]);
    // No query hands back the hub's two thousand links (or more than a small multiple of the fan-out).
    expect(Math.max(...rows)).toBeLessThanOrEqual(100);
    // A link past the scanned head of a long page is not followed.
    expect(out.map((n) => n.docId)).not.toContain(far);
  });
});

/** A managed HR space whose rules refuse an external embedder the workspace otherwise uses. */
async function managedEmbedder(f: Fixture) {
  const EMB_MODEL = "emb-external";
  const EMB_URL = "https://embeddings.example.test/v1";
  const hr = await seedFolder(f.vault, null, "HR", "HR");
  const remote = await f.note("HR/Remote work.md", "---\ntype: policy\n---\n# Remote work\n\nThe heron stipend is six hundred.\n", hr);
  const pricing = await f.note("Sales/Pricing.md", "---\ntype: policy\n---\n# Pricing\n\nThe heron discount needs approval.\n");
  await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2), ($1, 'model', $3)", [f.org, MODEL, EMB_MODEL]);
  await pool.query("INSERT INTO managed_folders (folder_id, org_id, allowed_models) VALUES ($1, $2, $3)", [hr, f.org, [MODEL]]);
  await pool.query(
    `INSERT INTO embedding_settings (org_id, enabled, adapter, model, base_url, dim, fingerprint, reembed_required)
     VALUES ($1, true, 'openai', $2, $3, 64, $4, false)
     ON CONFLICT (org_id) DO UPDATE SET enabled = true, adapter = 'openai', model = $2, base_url = $3, dim = 64,
       fingerprint = $4, reembed_required = false`,
    [f.org, EMB_MODEL, EMB_URL, fingerprintOf("openai", EMB_MODEL, 64, EMB_URL)],
  );
  const sent: string[] = [];
  const external: EmbedderFactory = (spec) => {
    const inner = createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model, baseUrl: spec.baseUrl, isExternal: true });
    return { ...inner, embed: async (texts: string[], o?: EmbedOptions) => (sent.push(...texts), inner.embed(texts, o)) };
  };
  setQueryEmbedderFactory(external);
  const near = { vaultId: f.vault, near: "heron policy", where: [{ propertyId: "type", op: "eq", value: "policy" }], consistency: "allow-stale" };
  return { remote, pricing, sent, near };
}

/** Review round 2 on #242: each test reproduces one finding. */
describe("review round 2", () => {
  const approve = async (f: Fixture, id: string, text: string) =>
    expect((await http(f.owner, "POST", `/notes/${id}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);

  it("1a: a web search cursor whose time was changed is refused", async () => {
    const f = await fixture();
    for (const n of ["A", "B"]) await f.note(`${n}/Ibex.md`, `# Ibex ${n}\n\nThe latest ibex trail notes.\n`, await seedFolder(f.vault, null, n, n));
    const q = encodeURIComponent("latest ibex trail");
    const one = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1`);
    const cursor = one.body.nextCursor as string;
    expect(cursor).toBeTruthy();
    const [body, ...rest] = cursor.split(".");
    for (const n of ["1", "999999999999999", String(Date.now() + 86_400_000 * 365)]) {
      const payload = JSON.parse(Buffer.from(body!, "base64url").toString("utf8"));
      payload.n = n;
      const forged = [Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"), ...rest].join(".");
      const res = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${encodeURIComponent(forged)}`);
      expect(res.status, `n=${n}`).toBe(400);
      expect(res.body.code).toBe("invalid_cursor");
    }
    const ok = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${encodeURIComponent(cursor)}`);
    expect(ok.status).toBe(200);
  });

  it("1b: the usage signal reads a fixed window ending at the judged time, whatever time it is given", async () => {
    const f = await fixture();
    const id = await f.note("Notes.md", "# Notes\n\nSome notes.\n");
    await pool.query(
      `INSERT INTO page_view_days (doc_id, user_id, vault_id, day, views) VALUES ($1, $2, $3, current_date, 40), ($1, $2, $3, current_date - 400, 40)`,
      [id, f.member.userId, f.vault],
    );
    const pages = [{ docId: id, access: "live" as const, reading: "live" as const, relPath: "Notes.md", title: "Notes" }];
    const usage = async (now: number) =>
      (await readSignals({ vaultId: f.vault, orgId: f.org, query: "notes", pages, live: new Set([id]), weights: EVERY_SIGNAL, now, db: pool })).get(id)!.usage;
    const today = await usage(Date.now());
    expect(today).toBeGreaterThan(0);
    expect(today).toBeLessThanOrEqual(1);
    // Far past: nothing in its window; far future: today's views are past its lookback.
    expect(await usage(0)).toBe(0);
    expect(await usage(Date.now() + 5 * 365 * 86_400_000)).toBe(0);
  });

  it("2a: a direct match that a link also lifts never counts against the linked slots", async () => {
    const f = await fixture();
    const boosted = await Promise.all(
      Array.from({ length: 5 }, (_, i) => f.note(`Direct ${i}.md`, `# Direct ${i}\n\n${"Filler words. ".repeat(30)}One quasar mention.\n`)),
    );
    const seeds = await Promise.all(
      [0, 1, 2].map((h) =>
        f.note(`Quasar hub ${h}.md`, `# Quasar hub ${h}\n\nThe quasar hub.\n\n${boosted.map((_, i) => `- [[Direct ${i}]]`).slice(h * 2, h * 2 + 3).join("\n")}\n`),
      ),
    );
    await Promise.all(Array.from({ length: 6 }, (_, i) => f.note(`Weak ${i}.md`, `# Weak ${i}\n\n${"Other words. ".repeat(80)}quasar.\n`)));
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const r = await hybridSearch({
      orgId: f.org, vaultId: f.vault, query: "quasar hub", k: 8, live, approved, graph: true, neighborsBeyondK: 3, pageLists: [seeds],
    });
    const ids = r.pages.map((p) => p.docId);
    for (const id of [...seeds, ...boosted]) expect(ids, id).toContain(id);
    // The boosted ones are direct hits: none is marked as reached only by a link.
    expect(r.pages.filter((p) => boosted.includes(p.docId) && p.graph?.linkedOnly)).toEqual([]);
    // And no link pushed out a direct hit: the direct pages are the top 8 without the graph.
    const plain = await hybridSearch({ orgId: f.org, vaultId: f.vault, query: "quasar hub", k: 8, live, approved, pageLists: [seeds] });
    for (const p of plain.pages) expect(ids, `direct ${p.docId}`).toContain(p.docId);
  });

  it("2b: the Ask reads and budgets every direct hit before any linked page", async () => {
    const f = await fixture();
    const direct = await Promise.all(
      [1, 2, 3, 4].map((i) => f.note(`D${i}.md`, `# D${i}\n\nDirect marker d${i}-marker. ${"Direct words. ".repeat(30)}\n`)),
    );
    const linked = await f.note("Linked.md", `# Linked\n\nlinked-marker ${"Long linked page. ".repeat(400)}\n`);
    const before = provider.requests.length;
    const order = [direct[0], direct[1], direct[2], linked, direct[3]];
    const reads = {
      searchNotes: (async () =>
        order.map((docId) => ({ docId, access: "live", ...(docId === linked ? { linkedFrom: direct[0], via: "link" } : {}) }))) as unknown as typeof searchNotes,
    };
    await runAsk(
      { provider, docWriter, limits: { ...defaultAskLimits(), perMinute: 1000, maxContextChars: 2_500 }, reads },
      { userId: f.member.userId, orgId: f.org },
      { question: "direct words", vaultId: f.vault },
    );
    const sent = JSON.stringify(provider.requests.slice(before));
    for (const i of [1, 2, 3, 4]) expect(sent, `d${i}`).toContain(`d${i}-marker`);
    // The linked page comes last and gets only what is left.
    expect(sent.indexOf("d4-marker")).toBeLessThan(sent.indexOf("linked-marker") === -1 ? Infinity : sent.indexOf("linked-marker"));
  });

  it("3: the link and relationship queries read at most the per-seed cap, however big the hubs", async () => {
    const f = await fixture();
    // Every hub holds all 150 names, each hub's first 50 different: a query over
    // (any seed, any of the 150 first names) would hand out 3 × 150 rows.
    const names = Array.from({ length: 150 }, (_, i) => `[[Shared ${i}]]`);
    const hubs = await Promise.all(
      [0, 1, 2].map((h) => f.note(`Hub ${h}.md`, `# Hub ${h}\n\n${[...names.slice(h * 50), ...names.slice(0, h * 50)].join(" ")}\n`)),
    );
    const rels = Array.from({ length: 500 }, (_, i) => `"rel:doc-${i}"`).join(", ");
    const relHub = await f.note("Rel hub.md", `---\nnoam_relationships: [${rels}]\n---\n# Rel hub\n\nRelated.\n`);
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const client = await pool.connect();
    const rows: Array<{ text: string; n: number }> = [];
    try {
      await client.query("BEGIN");
      const counting = {
        query: async (text: string, params?: unknown[]) => {
          const res = await client.query(text, params as unknown[]);
          rows.push({ text, n: res.rows.length });
          return res;
        },
      } as unknown as typeof pool;
      await expandOneHop({
        vaultId: f.vault,
        seeds: [...hubs, relHub].map((docId, i) => ({ docId, access: "live", reading: "live", relPath: i < 3 ? `Hub ${i}.md` : "Rel hub.md" })),
        live,
        approved,
        relevance: new Map(),
        perSeed: GRAPH.perSeed,
        max: GRAPH.max,
        publishFace: publishedFace,
        db: counting,
      });
      const { rows: stats } = await client.query<{ relname: string; read: string }>(
        `SELECT relname, (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::text AS read
           FROM pg_stat_xact_user_tables WHERE relname IN ('note_relationships', 'note_links')`,
      );
      const read = Object.fromEntries(stats.map((r) => [r.relname, Number(r.read)]));
      // Four seeds, at most 50 links and 50 relationships each.
      expect(read.note_relationships ?? 0, "relationship rows read").toBeLessThanOrEqual(4 * 50);
      expect(read.note_links ?? 0, "link rows read").toBeLessThanOrEqual(4 * 50);
      for (const q of rows) expect(q.n, q.text.slice(0, 60)).toBeLessThanOrEqual(4 * 50);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  async function publishedOnly() {
    const f = await fixture();
    await pool.query("DELETE FROM shares WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);
    await seedVaultGrant(f.org, "view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    const kbFolder = made.body.folderId as string;
    const add = async (name: string, text: string) => {
      const id = await f.note(`Knowledge base/${name}.md`, text, kbFolder, f.owner.userId);
      await approve(f, id, text);
      return id;
    };
    return { ...f, add };
  }

  it("4: a published-only page is never a relationship target, however long its frontmatter", async () => {
    const f = await publishedOnly();
    const filler = (n: number) => Array.from({ length: n }, (_, i) => `field_${i}: some ordinary property value here`).join("\n");
    const seed = await f.add("Partner pricing", '---\nnoam_relationships: ["depends_on:doc-x", "depends_on:doc-y"]\n---\n# Partner pricing\n\nSilver partners get a 12% margin.\n');
    // doc-x: one holder whose frontmatter closes past 8 000 characters, one short one.
    const longX = await f.add("Long X", `---\nnoam_document_id: doc-x\n${filler(250)}\n---\n# Long X\n\nLong.\n`);
    const shortX = await f.add("Short X", "---\nnoam_document_id: doc-x\n---\n# Short X\n\nShort.\n");
    // doc-y: one holder whose frontmatter never closes inside the part that is read.
    const hugeY = await f.add("Huge Y", `---\nnoam_document_id: doc-y\n${filler(2000)}\n---\n# Huge Y\n\nHuge.\n`);
    const shortY = await f.add("Short Y", "---\nnoam_document_id: doc-y\n---\n# Short Y\n\nShort.\n");
    const pages = (await searchAs(f, f.member, "silver partners margin")).pages;
    expect(pages[0].docId).toBe(seed);
    for (const id of [longX, shortX, hugeY, shortY]) expect(pages.find((p) => p.docId === id)?.graph, id).toBeUndefined();
  });

  it("5: a relationship target deleted during the request never reaches the web results", async () => {
    for (const at of ["FROM note_knowledge_identities", "AS at_us"]) {
      await resetDb();
      const f = await fixture();
      await f.note("Plan.md", '---\nnoam_relationships: ["depends_on:doc-gone"]\n---\n# Gazelle plan\n\nThe gazelle plan.\n');
      const target = await f.note("Target.md", "---\nnoam_document_id: doc-gone\n---\n# Target\n\nwalrus secret words.\n");
      const control = await http(f.member, "GET", `/vaults/${f.vault}/search?q=gazelle`);
      expect(control.body.items.map((i: any) => i.docId), "control").toContain(target);
      const original = pool.query.bind(pool);
      let fired = false;
      const spy = vi.spyOn(pool, "query").mockImplementation((async (text: unknown, params?: unknown[]) => {
        if (!fired && typeof text === "string" && text.includes(at)) {
          fired = true;
          // The delete lands after the readable set was taken, before the index rows are purged.
          await original("UPDATE notes SET deleted_at = now() WHERE id = $1", [target]);
        }
        return original(text as string, params as unknown[]);
      }) as unknown as typeof pool.query);
      try {
        const res = await http(f.member, "GET", `/vaults/${f.vault}/search?q=gazelle`);
        expect(fired, at).toBe(true);
        expect(res.body.items.map((i: any) => i.docId), at).not.toContain(target);
        expect(JSON.stringify(res.body), at).not.toContain("walrus");
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("6: a legacy approval (no stored name) is no link target, by any name its text gives (#244)", async () => {
    const f = await publishedOnly();
    const seed = await f.add("Partner pricing", "# Partner pricing\n\nSilver partners get a 12% margin. See [[Untitled]] and [[Old note]].\n");
    const plain = await f.add("Old note", "Just some words with no heading.\n");
    await pool.query("UPDATE note_approvals SET rel_path = NULL WHERE doc_id = $1", [plain]);
    const pages = (await searchAs(f, f.member, "silver partners margin")).pages;
    expect(pages[0].docId).toBe(seed);
    expect(pages.find((p) => p.docId === plain)?.graph).toBeUndefined();
  });
});

/** Review round 3 on #242: each test reproduces one finding. */
describe("review round 3", () => {
  /** A knowledge base the member reads as published only. */
  async function publishedOnly() {
    const f = await fixture();
    await pool.query("DELETE FROM shares WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);
    await seedVaultGrant(f.org, "view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    const kbFolder = made.body.folderId as string;
    const add = async (name: string, text: string) => {
      const id = await f.note(`Knowledge base/${name}.md`, text, kbFolder, f.owner.userId);
      expect((await http(f.owner, "POST", `/notes/${id}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);
      return id;
    };
    return { ...f, add };
  }

  /** Runs `expandOneHop` in one transaction and reports the rows each table handed out (pg_stat_xact). */
  async function rowsRead(opts: Omit<Parameters<typeof expandOneHop>[0], "db">) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const counts = async () => {
        const { rows } = await client.query<{ relname: string; read: string }>(
          `SELECT relname, (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::text AS read FROM pg_stat_xact_user_tables`,
        );
        return new Map(rows.map((r) => [r.relname, Number(r.read)]));
      };
      const before = await counts();
      const db = { query: (text: string, params?: unknown[]) => client.query(text, params as unknown[]) } as unknown as typeof pool;
      const out = await expandOneHop({ ...opts, db });
      const after = await counts();
      await client.query("ROLLBACK");
      const read: Record<string, number> = {};
      for (const [k, v] of after) read[k] = v - (before.get(k) ?? 0);
      return { out, read };
    } finally {
      client.release();
    }
  }

  it("1-3: an approved seed reads its current approval only, and no other approval is read to resolve its relationships", async () => {
    const f = await publishedOnly();
    const ids = Array.from({ length: 50 }, (_, i) => `doc-${i}`);
    const rels = ids.map((d) => `"depends_on:${d}"`).join(", ");
    const SEED = `---\nnoam_relationships: [${rels}]\n---\n# Partner pricing\n\nSilver partners get a 12% margin.\n`;
    // A long approval history before the current one.
    const seed = await f.note("Knowledge base/Partner pricing.md", SEED, (await pool.query("SELECT folder_id FROM knowledge_bases LIMIT 1")).rows[0].folder_id, f.owner.userId);
    await pool.query(
      `INSERT INTO note_approvals (doc_id, vault_id, revision, content, rel_path)
       SELECT $1, $2, 'old-' || g, $3, 'Knowledge base/Partner pricing.md' FROM generate_series(1, 200) g`,
      [seed, f.vault, SEED],
    );
    expect((await http(f.owner, "POST", `/notes/${seed}/approvals`, { expectedRevision: revisionOf(SEED) })).status).toBe(201);
    // Published-only pages whose frontmatter the old SQL recognizer misread (a BOM, a `...` fence, none in 64 KB),
    // each naming every id.
    const huge = `field: ${"x".repeat(70_000)}`;
    for (let i = 0; i < 20; i++) {
      const fm = i % 3 === 0 ? `﻿---\nnoam_document_id: doc-${i}\n---\n` : i % 3 === 1 ? `---\nnoam_document_id: doc-${i}\n...\n` : `---\nnoam_document_id: doc-${i}\n${huge}\n`;
      await f.add(`Holder ${i}`, `${fm}# Holder ${i}\n\n${ids.join(" ")}\n`);
    }
    // One page the member reads live (outside the knowledge base) holds doc-49: it is the one relationship that resolves.
    const liveTarget = await f.note("Vendors.md", "---\nnoam_document_id: doc-49\n---\n# Vendors\n\nSuppliers.\n");
    await seedShare(f.org, "file", liveTarget, f.member.userId, "view");
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    expect(approved.has(seed)).toBe(true);
    expect(live.has(liveTarget)).toBe(true);
    const { out, read } = await rowsRead({
      vaultId: f.vault,
      seeds: [{ docId: seed, access: "published", reading: "approved", relPath: "Knowledge base/Partner pricing.md" }],
      live,
      approved,
      relevance: new Map(),
      perSeed: GRAPH.perSeed,
      max: GRAPH.max,
      publishFace: publishedFace,
    });
    // One current approval for the one seed: never its history, never another page's approval.
    expect(read.note_approvals ?? 0, "approval rows read").toBeLessThanOrEqual(1);
    // A published-only page is not a relationship target; the page read live is.
    expect(out).toEqual([{ docId: liveTarget, fromDocId: seed, via: "relationship" }]);
  });

  it("4: the Ask reads its six primary hits, in their own order, before a graph-promoted seventh", async () => {
    const f = await fixture();
    const text = (n: string, len: number) => `# ${n}\n\nstart-${n}-marker ${"Primary words. ".repeat(Math.floor(len / 15))} end-${n}-marker\n`;
    const primary = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => f.note(`P${i}.md`, text(`p${i}`, 7_000))));
    const promoted = await f.note("Promoted.md", text("promoted", 12_000));
    const before = provider.requests.length;
    // The ranking search_notes hands back: the promoted direct match lifted into fourth place.
    const order = [primary[0], primary[1], primary[2], promoted, primary[3], primary[4], primary[5]];
    const reads = {
      searchNotes: (async () =>
        order.map((docId) => ({ docId, access: "live", ...(docId === promoted ? {} : { primaryRank: primary.indexOf(docId) }) }))) as unknown as typeof searchNotes,
    };
    // Since #204 a page sends at most ASK_PAGE_CHARS of passages, so the budget is
    // set to six pages' worth: the six primary hits must take all of it, in order.
    await runAsk(
      { provider, docWriter, limits: { ...defaultAskLimits(), perMinute: 1000, maxContextChars: 6 * ASK_PAGE_CHARS }, reads },
      { userId: f.member.userId, orgId: f.org },
      { question: "primary words", vaultId: f.vault },
    );
    expect(provider.requests.length).toBe(before + 1);
    const { rows } = await pool.query<{ doc_ids: string[]; context_chars: number }>(
      "SELECT doc_ids, context_chars FROM ask_audit WHERE user_id = $1 ORDER BY id DESC LIMIT 1",
      [f.member.userId],
    );
    // The six primary hits first, in their own order; the promoted page only gets what they left.
    expect(rows[0].doc_ids.slice(0, 6)).toEqual(primary);
    expect(rows[0].doc_ids.slice(6).every((d) => d === promoted)).toBe(true);
    expect(rows[0].context_chars).toBeGreaterThan(6 * (ASK_PAGE_CHARS - 600));
    // What each source actually carried, read off the request: S1..S6 are the six
    // primary pages in their own order, each with its full page share of its own text.
    const msg = provider.requests.at(-1)!.messages.at(-1)!.content;
    const n = /^Tag suffix for this message: ([0-9a-f]+)$/m.exec(msg)![1];
    const sources = [...msg.matchAll(new RegExp(`<source-${n} id="(S\\d+)" title="([^"]*)"[^>]*>\\n([\\s\\S]*?)\\n</source-${n}>`, "g"))];
    expect(sources.slice(0, 6).map((m) => [m[1], m[2]])).toEqual([1, 2, 3, 4, 5, 6].map((i) => [`S${i}`, `P${i}`]));
    for (const [i, m] of sources.slice(0, 6).entries()) {
      const texts = [...m[3].matchAll(new RegExp(`<passage-${n} [^>]*heading="([^"]*)"[^>]*>\\n([\\s\\S]*?)\\n</passage-${n}>`, "g"))];
      expect(texts.length, `S${i + 1} has a passage`).toBeGreaterThan(0);
      const chars = m[2].length + texts.reduce((a, t) => a + t[1].length + t[2].length, 0);
      expect(chars, `S${i + 1} fills most of its page share`).toBeGreaterThan(ASK_PAGE_CHARS * 0.75);
      expect(chars, `S${i + 1} stays inside its page share`).toBeLessThanOrEqual(ASK_PAGE_CHARS);
      // Each page's own marker opens its text, and no other page's marker is in it.
      expect(texts[0][2].startsWith(`start-p${i + 1}-marker`), `S${i + 1} is its own page's text`).toBe(true);
      for (const j of [1, 2, 3, 4, 5, 6]) if (j !== i + 1) expect(m[3]).not.toContain(`start-p${j}-marker`);
    }
    expect(sources.slice(6).every((m) => m[2] === "Promoted")).toBe(true);
  });

  it("4: topK marks the primary hits with their own-relevance rank, and only them", async () => {
    const page = (docId: string, score: number, directScore: number, lifted: boolean) =>
      ({ docId, score, directScore, access: "live", reading: "live", passages: [], ...(lifted ? { graph: { fromDocId: "a", via: "link", linkedOnly: false } } : {}) }) as any;
    const ranked = [page("a", 10, 10, false), page("b", 9, 9, false), page("lift", 8.5, 1, true), page("c", 8, 8, false)];
    const out = topK(ranked, 3, 3);
    expect(out.map((p) => [p.docId, p.primaryRank])).toEqual([["a", 0], ["b", 1], ["lift", undefined], ["c", 2]]);
  });

  it("5a: the web cursor names the last row returned, never one deleted before it was shown", async () => {
    const f = await fixture();
    const ids = [];
    for (const [i, n] of ["one", "two", "three"].entries()) {
      ids.push(await f.note(`${n}.md`, `# Ocelot ${n}\n\n${"ocelot ".repeat(6 - i * 2)}trail.\n`));
    }
    const q = encodeURIComponent("ocelot trail");
    const control = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=2`);
    const [, second] = control.body.items.map((i: any) => i.docId);
    expect(second).toBeTruthy();
    const original = pool.query.bind(pool);
    let fired = false;
    const spy = vi.spyOn(pool, "query").mockImplementation((async (text: unknown, params?: unknown[]) => {
      if (!fired && typeof text === "string" && text.includes("approved_content")) {
        fired = true;
        await original("UPDATE notes SET deleted_at = now() WHERE id = $1", [second]);
      }
      return original(text as string, params as unknown[]);
    }) as unknown as typeof pool.query);
    try {
      const res = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=2`);
      expect(fired).toBe(true);
      expect(res.body.items.map((i: any) => i.docId)).not.toContain(second);
      expect(res.body.nextCursor).toBeTruthy();
      const body = JSON.parse(Buffer.from(String(res.body.nextCursor).split(".")[0]!, "base64url").toString("utf8"));
      expect(body.d).not.toBe(second);
      expect(JSON.stringify(res.body)).not.toContain(second);
    } finally {
      spy.mockRestore();
    }
  });

  it("5b: search_notes never names a seed it did not return, nor keeps a page only that seed led to", async () => {
    const f = await fixture();
    const { seed, runbook, budget, vendors } = await linkedPages(f);
    const targets = [runbook, budget, vendors];
    const original = pool.query.bind(pool);
    let fired = false;
    const spy = vi.spyOn(pool, "query").mockImplementation((async (text: unknown, params?: unknown[]) => {
      if (!fired && typeof text === "string" && text.includes("AS live_title")) {
        fired = true;
        await original("UPDATE notes SET deleted_at = now() WHERE id = $1", [seed]);
      }
      return original(text as string, params as unknown[]);
    }) as unknown as typeof pool.query);
    try {
      const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "reader");
      const m = await mcp(token, "search_notes", { vaultId: f.vault, query: "zephyr launch" });
      expect(fired).toBe(true);
      const ids = m.data.results.map((r: any) => r.docId);
      expect(ids).not.toContain(seed);
      for (const r of m.data.results) if (r.linkedFrom) expect(ids, r.docId).toContain(r.linkedFrom);
      for (const t of targets) expect(ids, t).not.toContain(t);
    } finally {
      spy.mockRestore();
    }
  });

  it("6: a web search cursor works only for the person and workspace it was handed to", async () => {
    const f = await fixture();
    for (const n of ["A", "B"]) await f.note(`${n}/Ibex.md`, `# Ibex ${n}\n\nThe latest ibex trail notes.\n`, await seedFolder(f.vault, null, n, n));
    const q = encodeURIComponent("latest ibex trail");
    const one = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1`);
    const cursor = encodeURIComponent(one.body.nextCursor as string);
    expect((await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${cursor}`)).status).toBe(200);
    const other = await http(f.editor, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${cursor}`);
    expect(other.status).toBe(400);
    expect(other.body.code).toBe("invalid_cursor");
  });

  it("thread: a web search cursor is refused when the ORDER changed between pages", async () => {
    const f = await fixture();
    const made = [];
    for (const n of ["A", "B"]) made.push(await f.note(`${n}/Ibex.md`, `# Ibex ${n}\n\nThe ibex trail notes.\n`, await seedFolder(f.vault, null, n, n)));
    const q = encodeURIComponent("ibex trail");
    const one = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1`);
    const shown = one.body.items[0].docId as string;
    // The page NOT shown yet is edited to match far better: it moves above the one shown, so the order changed.
    const other = made.find((id) => id !== shown)!;
    await docWriter.setContent(f.vault, other, `# Ibex trail\n\n${"The ibex trail. ".repeat(12)}\n`);
    const two = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${encodeURIComponent(one.body.nextCursor)}`);
    expect(two.status, JSON.stringify(two.body)).toBe(400);
    expect(two.body.code).toBe("invalid_cursor");
    void made;
  });
});

/** Review round 4 on #242: each test reproduces one finding. */
describe("review round 4", () => {
  /** Rows each table handed out while `run` used `db` (one transaction, pg_stat_xact deltas). */
  async function readsDuring<T>(run: (db: typeof pool) => Promise<T>) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const counts = async () => {
        const { rows } = await client.query<{ relname: string; read: string }>(
          `SELECT relname, (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::text AS read FROM pg_stat_xact_user_tables`,
        );
        return new Map(rows.map((r) => [r.relname, Number(r.read)]));
      };
      const returned: number[] = [];
      const db = {
        query: async (text: string, params?: unknown[]) => {
          const res = await client.query(text, params as unknown[]);
          returned.push(res.rows.length);
          return res;
        },
      } as unknown as typeof pool;
      const before = await counts();
      const out = await run(db);
      const after = await counts();
      await client.query("ROLLBACK");
      const read: Record<string, number> = {};
      for (const [k, v] of after) read[k] = v - (before.get(k) ?? 0);
      return { out, read, returned };
    } finally {
      client.release();
    }
  }

  it("1: a view that moves a score but not the order keeps web page two", async () => {
    const f = await fixture();
    const top = await f.note("Kestrel.md", "# Kestrel\n\nKestrel kestrel kestrel nesting kestrel notes.\n");
    const second = await f.note("Second.md", "# Second\n\nA kestrel was seen twice, another kestrel.\n");
    const third = await f.note("Third.md", "# Third\n\nOne kestrel.\n");
    const q = encodeURIComponent("kestrel");
    const one = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=2`);
    expect(one.body.items.map((i: any) => i.docId)).toEqual([top, second]);
    // A first view of the top hit: its usage score moves, the order does not.
    await pool.query(`INSERT INTO page_view_days (doc_id, user_id, vault_id, day, views) VALUES ($1, $2, $3, current_date, 1)`, [
      top,
      f.editor.userId,
      f.vault,
    ]);
    // A "not helpful" on the row the cursor names: ITS score drops below the
    // cursor's, still above the third. Only the cursor's position keeps it off
    // page two; the keyset alone would show it again.
    await pool.query(`INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful) VALUES ($1, $2, $3, false)`, [
      second,
      f.editor.userId,
      f.vault,
    ]);
    const two = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=2&cursor=${encodeURIComponent(one.body.nextCursor)}`);
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(two.body.items.map((i: any) => i.docId)).toEqual([third]);
  });

  it("2: a fresh linked page is checked for an approval with one probe, never its history", async () => {
    const f = await fixture();
    await f.note("Plover plan.md", "# Plover plan\n\nThe plover plan. See [[Target page]].\n");
    const target = await f.note("Target page.md", "# Target page\n\nUnrelated words.\n");
    await pool.query(
      `INSERT INTO note_approvals (doc_id, vault_id, revision, content, rel_path)
       SELECT $1, $2, 'r-' || g, 'old text', 'Target page.md' FROM generate_series(1, 300) g`,
      [target, f.vault],
    );
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const run = (graph: boolean) =>
      readsDuring((db) => hybridSearch({ orgId: f.org, vaultId: f.vault, query: "plover plan", k: 10, live, approved, graph, db }));
    const on = await run(true);
    const off = await run(false);
    expect(on.out.pages.map((p) => p.docId)).toContain(target);
    expect((on.read.note_approvals ?? 0) - (off.read.note_approvals ?? 0), "approval rows the graph read").toBeLessThanOrEqual(3);
  });

  it("3: thousands of same-named pages cost a capped number of candidates, and a crowded name resolves nothing", async () => {
    const f = await fixture();
    await pool.query(
      `WITH x AS (SELECT g, gen_random_uuid()::text AS id FROM generate_series(1, 3000) g)
       INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
       SELECT x.id, $1, NULL, NULL, 'F' || x.g || '/README.md', x.id, $2 FROM x`,
      [f.vault, f.owner.userId],
    );
    const docs = await f.note("Docs/README.md", "# Docs readme\n\nDocs.\n");
    const seed = await f.note("Hub.md", "# Hub\n\nSee [[README]] and [[Docs/README]].\n");
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    const started = Date.now();
    const { out, returned } = await readsDuring((db) =>
      expandOneHop({
        vaultId: f.vault,
        seeds: [{ docId: seed, access: "live", reading: "live", relPath: "Hub.md" }],
        live,
        approved,
        relevance: new Map(),
        perSeed: GRAPH.perSeed,
        max: GRAPH.max,
        publishFace: publishedFace,
        db,
      }),
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(Math.max(...returned), "rows any query handed back").toBeLessThanOrEqual(2 * (LINK_CANDIDATES_PER_NAME + 1));
    // The full path still resolves; the bare name shared by 3001 pages is not guessed.
    expect(out).toEqual([{ docId: docs, fromDocId: seed, via: "link" }]);
  });

  it("3: a name shared by a few pages still resolves to the copy nearest the linking page", () => {
    const faces = new Map([
      ["a", { relPath: "A/README.md", title: "README" }],
      ["b", { relPath: "B/README.md", title: "README" }],
    ]);
    expect(resolveLinkKeys(["readme"], faces, "B/Hub.md").get("readme")).toBe("b");
    expect(resolveLinkKeys(["readme"], faces, "B/Hub.md", new Set(["readme"])).get("readme")).toBeUndefined();
  });
});

/** Issue #243: follow-ups to #242. Each test reproduces one finding. */
describe("#243 follow-ups", () => {
  /** A knowledge base the member reads as published only; `add` publishes a page at `relPath` inside it. */
  async function publishedOnly() {
    const f = await fixture();
    await pool.query("DELETE FROM shares WHERE org_id = $1 AND resource_type = 'vault'", [f.org]);
    await seedVaultGrant(f.org, "view");
    const made = await http(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    const kbFolder = made.body.folderId as string;
    const folders = new Map<string, string>();
    /** `sub/Name` inside the knowledge base, approved as it is. */
    const add = async (inKb: string, text: string) => {
      const parts = inKb.split("/");
      let folder = kbFolder;
      if (parts.length > 1) {
        const sub = parts.slice(0, -1).join("/");
        if (!folders.has(sub)) folders.set(sub, await seedFolder(f.vault, kbFolder, sub, `Knowledge base/${sub}`));
        folder = folders.get(sub)!;
      }
      const id = await f.note(`Knowledge base/${inKb}.md`, text, folder, f.owner.userId);
      expect((await http(f.owner, "POST", `/notes/${id}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);
      return id;
    };
    return { ...f, add };
  }

  async function hop(f: Fixture, seed: string, relPath: string, access: "live" | "published" = "live", db: typeof pool = pool) {
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    return expandOneHop({
      vaultId: f.vault,
      seeds: [{ docId: seed, access, reading: access === "published" ? "approved" : "live", relPath }],
      live,
      approved,
      relevance: new Map(),
      perSeed: GRAPH.perSeed,
      max: GRAPH.max,
      publishFace: publishedFace,
      db,
    });
  }

  it("1: a first page whose only hit went away starts the next page at the top, even past a note whose id is ~", async () => {
    const f = await fixture();
    const make = async (id: string, name: string, words: string) => {
      await seedNote(f.vault, null, `${name}.md`, f.owner.userId, id);
      await pool.query("UPDATE notes SET title = NULL WHERE id = $1", [id]);
      await docWriter.setContent(f.vault, id, `# ${name}\n\nNotes: ${words}.\n`);
    };
    const first = randomUUID();
    const second = randomUUID();
    // More of the query's words rank higher: First, then Second, then the page whose id is ~.
    await make(first, "First", "marmot burrow den");
    await make(second, "Second", "marmot burrow");
    await make("~", "Tilde", "marmot");
    const q = encodeURIComponent("marmot burrow den");
    const control = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=3`);
    expect(control.body.items.map((i: any) => i.docId), JSON.stringify(control.body)).toEqual([first, second, "~"]);
    const original = pool.query.bind(pool);
    let fired = false;
    const spy = vi.spyOn(pool, "query").mockImplementation((async (text: unknown, params?: unknown[]) => {
      if (!fired && typeof text === "string" && text.includes("approved_content")) {
        fired = true;
        // The one row of page one goes between the time and detail queries.
        await original("UPDATE notes SET deleted_at = now() WHERE id = $1", [first]);
      }
      return original(text as string, params as unknown[]);
    }) as unknown as typeof pool.query);
    let one;
    try {
      one = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1`);
    } finally {
      spy.mockRestore();
    }
    expect(fired).toBe(true);
    expect(one.body.items).toEqual([]);
    expect(one.body.nextCursor).toBeTruthy();
    const two = await http(f.member, "GET", `/vaults/${f.vault}/search?q=${q}&limit=1&cursor=${encodeURIComponent(one.body.nextCursor)}`);
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(two.body.items.map((i: any) => i.docId)).toEqual([second]);
  });

  it("2: two different result lists never share a rank hash, whatever the ids hold", () => {
    expect(rankHashOf([{ d: "a" }, { d: "b\nc" }])).not.toBe(rankHashOf([{ d: "a\nb" }, { d: "c" }]));
    expect(rankHashOf([{ d: "a" }, { d: "b" }])).toBe(rankHashOf([{ d: "a" }, { d: "b" }]));
  });

  it("3: a full-path link reaches the exact published copy however many share its file name", async () => {
    const f = await publishedOnly();
    const ids: string[] = [];
    for (let i = 1; i <= LINK_CANDIDATES_PER_NAME + 1; i++) {
      const n = String(i).padStart(2, "0");
      ids.push(await f.add(`F${n}/README`, `# Readme ${n}\n\nCopy ${n}.\n`));
    }
    const last = ids[ids.length - 1]!;
    const seed = await f.add("Hub", "# Hub\n\nSee [[Knowledge base/F17/README]].\n");
    expect(await hop(f, seed, "Knowledge base/Hub.md", "published")).toEqual([{ docId: last, fromDocId: seed, via: "link" }]);
  });

  it("4: live and published-only pages are counted together when a name is crowded", async () => {
    const f = await publishedOnly();
    for (let i = 1; i <= LINK_CANDIDATES_PER_NAME; i++) {
      await f.note(`L${String(i).padStart(2, "0")}/README.md`, `# Readme\n\nLive copy ${i}.\n`);
    }
    await f.add("README", "# Readme\n\nThe published copy.\n");
    const seed = await f.note("Hub.md", "# Hub\n\nSee [[README]].\n");
    // 17 pages answer to README: none is guessed.
    expect(await hop(f, seed, "Hub.md")).toEqual([]);
  });

  it("5: legacy approvals crowding one name never stop another link from resolving", async () => {
    const f = await publishedOnly();
    const legacy: string[] = [];
    for (let i = 1; i <= LINK_CANDIDATES_PER_NAME + 1; i++) legacy.push(await f.add(`Old ${i}`, `Plain words ${i}, no heading.\n`));
    await pool.query("UPDATE note_approvals SET rel_path = NULL WHERE doc_id = ANY($1::text[])", [legacy]);
    // In a folder, so only its file name (not its full path) answers [[Manual]].
    const manual = await f.note("Docs/Manual.md", "# Manual\n\nHow it works.\n");
    const seed = await f.note("Hub.md", "# Hub\n\nSee [[Untitled]] and [[Manual]].\n");
    // Legacy approvals (no stored name) are no link targets: Untitled reaches nothing and never crowds Manual.
    expect(await hop(f, seed, "Hub.md")).toEqual([{ docId: manual, fromDocId: seed, via: "link" }]);
  });

  it("R1 P1: legacy approvals mentioning a name in their text never stop it resolving", async () => {
    const f = await publishedOnly();
    const legacy: string[] = [];
    for (let i = 1; i <= LINK_CANDIDATES_PER_NAME + 1; i++) legacy.push(await f.add(`Old ${i}`, `Plain words ${i}. See the Manual.\n`));
    await pool.query("UPDATE note_approvals SET rel_path = NULL WHERE doc_id = ANY($1::text[])", [legacy]);
    const manual = await f.note("Docs/Manual.md", "# Manual\n\nHow it works.\n");
    const seed = await f.note("Hub.md", "# Hub\n\nSee [[Manual]].\n");
    expect(await hop(f, seed, "Hub.md")).toEqual([{ docId: manual, fromDocId: seed, via: "link" }]);
  });

  it("R1 P1: an unpublished rename never changes what a published-only reader's links reach", async () => {
    const f = await publishedOnly();
    // 18 legacy approvals (no stored name) whose text mentions "pricing"; the target is named Pricing by its heading.
    const others: string[] = [];
    for (let i = 1; i <= LINK_CANDIDATES_PER_NAME + 1; i++) {
      others.push(await f.add(`B ${String(i).padStart(2, "0")}`, `# Other ${i}\n\nAbout pricing ${i}.\n`));
    }
    const target = await f.add("A target", "# Pricing\n\nThe price list.\n");
    await pool.query("UPDATE note_approvals SET rel_path = NULL WHERE doc_id = ANY($1::text[])", [[...others, target]]);
    const seed = await f.add("Hub", "# Hub\n\nSee [[Knowledge base/Pricing]].\n");
    const before = await hop(f, seed, "Knowledge base/Hub.md", "published");
    // A draft rename the reader cannot see moves the target's live file name to the end.
    await pool.query("UPDATE notes SET rel_path = 'Knowledge base/zz target.md' WHERE id = $1", [target]);
    const after = await hop(f, seed, "Knowledge base/Hub.md", "published");
    expect(after).toEqual(before);
    // A page whose approval predates stored names is no link target by name at all.
    expect(before).toEqual([]);
  });

  it("R1 P2: legacy approvals cost nothing per linked name", async () => {
    const f = await publishedOnly();
    const kb = (await pool.query("SELECT folder_id FROM knowledge_bases WHERE vault_id = $1", [f.vault])).rows[0].folder_id as string;
    const COPIES = 2_000;
    const names = Array.from({ length: 50 }, (_, i) => `name${i}`);
    const { rows } = await pool.query<{ id: string }>(
      `WITH x AS (SELECT g, gen_random_uuid()::text AS id FROM generate_series(1, $3::int) g),
       n AS (INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
             SELECT x.id, $1, $4, NULL, 'Knowledge base/L' || x.g || '.md', x.id, $2 FROM x RETURNING id)
       INSERT INTO note_approvals (doc_id, vault_id, revision, content, rel_path)
       SELECT n.id, $1, 'r', $5, NULL FROM n RETURNING doc_id AS id`,
      [f.vault, f.owner.userId, COPIES, kb, `Every name: ${names.join(" ")}.`],
    );
    const seed = await f.note("Hub.md", `# Hub\n\n${names.map((n) => `[[${n}]]`).join(" ")}\n`);
    const { live } = await chunkReadingsFor(f.member.userId, f.vault);
    // Rows every plan node looked at (kept + filtered out) × loops, over the published-only lookup.
    let examined = 0;
    const walk = (node: any) => {
      examined += (Number(node["Actual Rows"] ?? 0) + Number(node["Rows Removed by Filter"] ?? 0)) * Number(node["Actual Loops"] ?? 1);
      for (const child of node.Plans ?? []) walk(child);
    };
    const db = {
      query: async (text: string, params?: unknown[]) => {
        if (/note_approvals/.test(text) && /row_number\(\)/.test(text)) {
          const res = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params as unknown[]);
          walk((res.rows[0] as any)["QUERY PLAN"][0].Plan);
        }
        return pool.query(text, params as unknown[]);
      },
    } as unknown as typeof pool;
    const out = await expandOneHop({
      vaultId: f.vault,
      seeds: [{ docId: seed, access: "live", reading: "live", relPath: "Hub.md" }],
      live,
      approved: new Set(rows.map((r) => r.id)),
      relevance: new Map(),
      perSeed: GRAPH.perSeed,
      max: GRAPH.max,
      publishFace: publishedFace,
      db,
    });
    expect(out).toEqual([]);
    expect(examined, "rows examined").toBeGreaterThan(0);
    // One pass over the pages, never pages × names (2000 × 50 = 100 000).
    expect(examined, "rows examined").toBeLessThanOrEqual(10 * COPIES);
  });

  it("6: the candidate lookup's work does not multiply by the links that share a file name", async () => {
    const f = await fixture();
    const COPIES = 2_000;
    await pool.query(
      `WITH x AS (SELECT g, gen_random_uuid()::text AS id FROM generate_series(1, $3::int) g)
       INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
       SELECT x.id, $1, NULL, NULL, 'F' || x.g || '/README.md', x.id, $2 FROM x`,
      [f.vault, f.owner.userId, COPIES],
    );
    // Three seeds, 50 distinct path links each, every one ending in /README.
    const seeds: string[] = [];
    for (let s = 0; s < 3; s++) {
      const links = Array.from({ length: 50 }, (_, i) => `[[Elsewhere${s}x${i}/README]]`).join(" ");
      seeds.push(await f.note(`Hub${s}.md`, `# Hub ${s}\n\n${links}\n`));
    }
    const { live, approved } = await chunkReadingsFor(f.member.userId, f.vault);
    // The most rows any plan node of the candidate lookup produced (rows × loops).
    let widest = 0;
    const walk = (node: any) => {
      widest = Math.max(widest, Number(node["Actual Rows"] ?? 0) * Number(node["Actual Loops"] ?? 1));
      for (const child of node.Plans ?? []) walk(child);
    };
    const db = {
      query: async (text: string, params?: unknown[]) => {
        if (/row_number\(\)/.test(text)) {
          const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params as unknown[]);
          walk((rows[0] as any)["QUERY PLAN"][0].Plan);
        }
        return pool.query(text, params as unknown[]);
      },
    } as unknown as typeof pool;
    const out = await expandOneHop({
      vaultId: f.vault,
      seeds: seeds.map((docId, s) => ({ docId, access: "live" as const, reading: "live" as const, relPath: `Hub${s}.md` })),
      live,
      approved,
      relevance: new Map(),
      perSeed: GRAPH.perSeed,
      max: GRAPH.max,
      publishFace: publishedFace,
      db,
    });
    expect(out).toEqual([]);
    expect(widest, "rows a plan node produced").toBeGreaterThan(0);
    // Bounded by the pages that share the name, never by them × the links: 2000 × 150 would be 300 000.
    expect(widest, "rows a plan node produced").toBeLessThanOrEqual(2 * COPIES);
  });
});
