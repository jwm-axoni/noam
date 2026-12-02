import { writeFileSync } from "node:fs";
import type { Server } from "@hocuspocus/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAnthropicAskProvider, DEFAULT_ASK_MODEL } from "../src/ask/provider.js";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { pool, resetDb } from "./helpers/db.js";
import { chunkEmbedderChoice, configuredEmbedder, indexWith, restoreLocalEmbedder } from "./evals/retrieval/embedder.js";
import { updateEmbeddingSettings } from "../src/index/embedding-settings.js";
import { createEmbeddingWorker } from "../src/index/embedding-worker.js";
import { GRAPH, setQueryEmbedderFactory, setRetrievalTuning, type GraphTuning } from "../src/index/hybrid-search.js";
import { setAskTuning } from "../src/ask/service.js";
import { searchNotes } from "../src/mcp/service.js";
import { DEFAULT_SIGNAL_WEIGHTS, NO_SIGNALS, type SignalWeights } from "../src/index/ranking-signals.js";
import { pgvectorAvailable } from "../src/index/vector-index.js";
import { FOLLOW_UPS, GOLD, GOLD_ASKER, goldPages, PERMISSION_CASES, type EntryPoint, type GoldQuestion } from "./evals/retrieval/gold.js";
import { enqueueChunkBackfill, runChunkBackfill } from "../src/index/chunk-backfill.js";
import type { ChunkSearchHit } from "../src/index/chunk-search.js";
import {
  ask,
  askCandidates,
  answerRecall,
  citeSupport,
  citedPassageTextOf,
  percentile,
  chunkSearch,
  draftLeaks,
  extractiveReader,
  leaks,
  mcpSearch,
  misses,
  RecordingProvider,
  report,
  score,
  summarize,
  vectorSearch,
  webSearch,
  type Fetcher,
  type PermissionResult,
  type Run,
  type Scored,
} from "./evals/retrieval/harness.js";
import { APPROVED_MODEL, seedEvalWorkspace, UNAPPROVED_MODEL, type EvalWorkspace } from "./evals/retrieval/workspace.js";

/**
 * Retrieval evals and the gold question set (issue #199, epic #198).
 *
 * Seeds the demo workspace (`tests/evals/retrieval/workspace.ts`), then asks
 * every gold question (`tests/evals/retrieval/gold.ts`) through the three
 * entry points over the real HTTP app, and reports recall@5, recall@10, MRR,
 * the Ask's citation accuracy and latency as a markdown table to paste into
 * a PR. Runs in `pnpm test` with the local embedder and a deterministic model
 * (no network). Opt-in switches, all off in CI:
 *
 *   RETRIEVAL_EVAL_EMBEDDER=openai | <module>   a real embedding model (embedder.ts)
 *   RETRIEVAL_EVAL_CHUNK_EMBEDDER=local | openai the passage index's vectors from a real model (embedder.ts)
 *   RETRIEVAL_EVAL_ASK=anthropic                the real Ask model (ASK_ANTHROPIC_API_KEY, ASK_MODEL)
 *   RETRIEVAL_EVAL_DISTRACTORS=<n>              Team Journal notes around the handbook (default 400)
 *   RETRIEVAL_EVAL_REPORT=<file>                also write the report there
 *   RETRIEVAL_EVAL_RANKS=<file>                 also write each question's rank and top ten (JSON)
 *   RETRIEVAL_EVAL_GRAPH=off                    no graph expansion (#203 ablation)
 *   RETRIEVAL_EVAL_SIGNALS=none | trust,usage   no ranking signals, or only these at their default weights
 *   RETRIEVAL_EVAL_ABLATION=1                   also measure graph and each signal on/off on THIS seeded
 *                                               workspace (one table; runs are not comparable to each other,
 *                                               since every seed draws new ids and times)
 *
 * The permission cases, and the Ask answering approved-only questions from the
 * approved text, are hard assertions on every run. The metric floors
 * are the baseline recorded when the suite landed, less a small margin, so a
 * change that makes retrieval worse fails here; raise them when it gets better.
 */

const DISTRACTORS = Number(process.env.RETRIEVAL_EVAL_DISTRACTORS ?? 400);
/** The #203 ablation switches: graph expansion and each ranking signal, on by default. */
const GRAPH_ON = process.env.RETRIEVAL_EVAL_GRAPH !== "off";
const ABLATION = process.env.RETRIEVAL_EVAL_ABLATION === "1";
const SIGNALS: SignalWeights = (() => {
  const v = process.env.RETRIEVAL_EVAL_SIGNALS;
  if (!v) return DEFAULT_SIGNAL_WEIGHTS;
  const keep = new Set(v === "none" ? [] : v.split(","));
  return Object.fromEntries(
    (Object.keys(NO_SIGNALS) as Array<keyof SignalWeights>).map((k) => [k, keep.has(k) ? DEFAULT_SIGNAL_WEIGHTS[k] : 0]),
  ) as unknown as SignalWeights;
})();
const REAL_ASK = process.env.RETRIEVAL_EVAL_ASK === "anthropic";
const OPTED_IN = REAL_ASK || !!(process.env.RETRIEVAL_EVAL_EMBEDDER && process.env.RETRIEVAL_EVAL_EMBEDDER !== "local");
const ASK_MODEL = REAL_ASK ? process.env.ASK_MODEL || DEFAULT_ASK_MODEL : APPROVED_MODEL;
/** Per-test timeout: the default run takes seconds; a real model or embedder makes one network call per question. */
const SLOW = OPTED_IN ? 1_800_000 : 120_000;

/**
 * Baseline floors: the numbers this suite recorded (local embedder,
 * deterministic reader, 400 distractors, hashed chunk vectors), less 0.05,
 * about two questions.
 * #199 baseline: web recall@10 0.25 / MRR 0.25; MCP 0.79 / 0.57; Ask 0.73 /
 * 0.56, cite support 0.59. Keyword-only chunk search (#200): 0.93 / 0.81 (#230).
 * Vector-only chunk search (#201) with the hashed stand-in: 0.77 / 0.56.
 * Hybrid (#202), web / MCP / Ask all through `index/hybrid-search.ts`, with the
 * hashed stand-in: web 0.91 / 0.71, MCP 0.91 / 0.71, Ask 0.88 / 0.71, cite
 * support 0.72; with the built-in model (opt-in) 0.95 / 0.84–0.86 on all three,
 * above both keyword-only and vector-only chunks.
 * Graph expansion + ranking signals (#203), hashed stand-in: web 0.91 / 0.73,
 * MCP 0.93 / 0.74, Ask 0.91 / 0.73, cite support 0.72 (from 0.91 / 0.70,
 * 0.91 / 0.72, 0.88 / 0.72 on the same workspace with both off).
 */
const FLOORS: Record<EntryPoint, { recall10: number; mrr: number; citeSupport?: number }> = {
  web: { recall10: 0.86, mrr: 0.68 },
  mcp: { recall10: 0.88, mrr: 0.69 },
  ask: { recall10: 0.86, mrr: 0.68, citeSupport: 0.67 },
  chunks: { recall10: 0.88, mrr: 0.78 },
  vectors: { recall10: 0.69, mrr: 0.49 },
};

/**
 * The linked questions on their own (#203), so a regression there cannot hide
 * behind a gain elsewhere in the aggregate: recall@10 allows one missed fact
 * of the eight, MRR the recorded baseline (web 0.52, MCP and Ask 0.53) less
 * about half a question.
 */
const LINKED_FLOORS: Partial<Record<EntryPoint, { recall10: number; mrr: number }>> = {
  web: { recall10: 0.87, mrr: 0.45 },
  mcp: { recall10: 0.87, mrr: 0.46 },
  ask: { recall10: 0.87, mrr: 0.46 },
};

/**
 * The Ask's follow-up questions (#204), each asked with the question before
 * it: recall@10 0.88 / MRR 0.54 with query rewriting, 0.75 / 0.46 without, on
 * the same workspace. One question of the eight is 0.125, so the floor fails
 * if rewriting stops finding one of them.
 */
const FOLLOW_UP_FLOORS = { recall10: 0.8, mrr: 0.49 };

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}

describe("retrieval evals", () => {
  let ws: EvalWorkspace;
  let docWriter: ReturnType<typeof createDocWriter>;
  let goldAsk: RecordingProvider;
  let unapprovedAsk: RecordingProvider;
  let app: Fetcher;
  let unapprovedApp: Fetcher;
  let corpus = "";
  const chunkEmbedder = chunkEmbedderChoice();
  /** Vector search needs pgvector; without it the entry point is left out (keyword search is unaffected). */
  let vectorsOn = false;
  const permissions: PermissionResult[] = [];

  const docsOf = (paths: string[]) => {
    const ids: string[] = [];
    for (const p of paths) {
      const hits = p.endsWith("/") || p.endsWith(" - ") ? [...ws.docIdByPath].filter(([path]) => path.startsWith(p)) : [];
      if (hits.length) ids.push(...hits.map(([, id]) => id));
      else if (ws.docIdByPath.has(p)) ids.push(ws.docIdByPath.get(p)!);
    }
    return ids;
  };
  const expectedOf = (q: GoldQuestion) => docsOf(goldPages(q));
  const factDocsOf = (q: GoldQuestion) => q.facts.map((f) => docsOf(f.pages));
  const asker = (i: number) => ({ userId: ws.people[i].userId, orgId: ws.orgId, vaultId: ws.vaultId });
  const live = async (docId: string) => docWriter.readContent(ws.vaultId, docId);
  const approved = async (docId: string) =>
    (await pool.query<{ content: string }>("SELECT content FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1", [docId]))
      .rows[0]?.content ?? null;
  const has = (text: string | null, needles: string[]) => !!text && needles.some((n) => text.toLowerCase().includes(n.toLowerCase()));

  beforeAll(async () => {
    await resetDb();
    ws = await seedEvalWorkspace({ distractors: DISTRACTORS, extraModels: REAL_ASK ? [ASK_MODEL] : [] });
    // The passage index as an existing workspace gets it: the seed's approvals
    // are recorded outside the HTTP route, so the backfill chunks their readings.
    await enqueueChunkBackfill([ws.vaultId]);
    if ((await runChunkBackfill(ws.vaultId, { pauseMs: 0 })) !== "done") throw new Error("chunk backfill did not finish");
    // The passage index's vectors (#201): the workspace's admin turns meaning
    // search on, and the worker embeds every chunk with the chosen embedder.
    vectorsOn = await pgvectorAvailable();
    // Every entry point embeds its query with the same embedder the chunks were filled with.
    setQueryEmbedderFactory(chunkEmbedder.factory);
    setRetrievalTuning({ graph: GRAPH_ON ? GRAPH : null, weights: SIGNALS });
    await updateEmbeddingSettings(ws.orgId, { enabled: true, ...chunkEmbedder.patch }, "retrieval-eval");
    await createEmbeddingWorker({
      factory: chunkEmbedder.factory,
      batchSize: 64,
      batchPauseMs: 0,
      maxBatches: 100_000,
      heartbeat: false,
    }).drain();
    const real = await configuredEmbedder();
    if (real) await indexWith(real, ws.vaultId, [...GOLD.map((q) => q.question), ...PERMISSION_CASES.map((c) => c.query)]);
    docWriter = createDocWriter(serverWithNoLiveDocs());
    const key = process.env.ASK_ANTHROPIC_API_KEY;
    if (REAL_ASK && !key) throw new Error("RETRIEVAL_EVAL_ASK=anthropic needs ASK_ANTHROPIC_API_KEY");
    goldAsk = new RecordingProvider(
      REAL_ASK ? createAnthropicAskProvider({ apiKey: key!, model: ASK_MODEL }) : extractiveReader(ASK_MODEL),
    );
    unapprovedAsk = new RecordingProvider(extractiveReader(UNAPPROVED_MODEL));
    const make = (provider: RecordingProvider) =>
      createApp(testAppDeps({ docWriter, askProvider: provider, askLimits: { perMinute: 100_000 } }));
    app = make(goldAsk);
    unapprovedApp = make(unapprovedAsk);
    corpus =
      `${ws.noteCount} notes, ${DISTRACTORS} synthetic distractors, embedder ${real?.name ?? "local hashed bag-of-words"}, ` +
      `Ask model ${REAL_ASK ? ASK_MODEL : "deterministic extractive reader"}, ` +
      `chunk vectors ${vectorsOn ? chunkEmbedder.name : "off (no pgvector)"}, ` +
      `graph ${GRAPH_ON ? "on" : "off"}, signals ${Object.entries(SIGNALS).filter(([, w]) => w > 0).map(([k]) => k).join("+") || "none"}`;
  }, 600_000);

  afterAll(async () => {
    setQueryEmbedderFactory(undefined);
    setRetrievalTuning(undefined);
    restoreLocalEmbedder();
    await resetDb();
  });

  it("the gold set holds against the seeded workspace", async () => {
    expect(GOLD.length).toBeGreaterThanOrEqual(45);
    expect(new Set(GOLD.map((q) => q.id)).size).toBe(GOLD.length);
    for (const kind of ["exact", "paraphrase", "multi", "linked", "approved"] as const) {
      expect(GOLD.filter((q) => q.kind === kind).length, kind).toBeGreaterThanOrEqual(5);
    }
    const readable = await listReadableDocsInVault(ws.people[GOLD_ASKER].userId, ws.vaultId);
    // Every note's live text, to prove no single note answers a multi-page question.
    const { rows: notes } = await pool.query<{ doc_id: string; content: string }>(
      "SELECT doc_id, content FROM note_index WHERE vault_id = $1",
      [ws.vaultId],
    );
    expect(notes.length).toBe(ws.noteCount);
    // The corpus is synthetic whatever the environment holds: a developer's own
    // DEMO_OWNER_* must reach no note, user or workspace row.
    for (const v of [process.env.DEMO_OWNER_NAME, process.env.DEMO_OWNER_EMAIL, process.env.DEMO_ORG_NAME]) {
      if (!v) continue;
      expect(notes.filter((n) => n.content.includes(v)).map((n) => n.doc_id), `"${v}" in a note`).toEqual([]);
      const { rowCount } = await pool.query(
        `SELECT 1 FROM "user" WHERE name = $1 OR email = $1 UNION ALL SELECT 1 FROM organization WHERE name = $1
         UNION ALL SELECT 1 FROM notes WHERE rel_path LIKE '%' || $1 || '%'`,
        [v],
      );
      expect(rowCount, `"${v}" in a user, workspace or path`).toBe(0);
    }

    expect(FOLLOW_UPS.length).toBeGreaterThanOrEqual(5);
    for (const q of FOLLOW_UPS) {
      expect(q.history?.some((t) => t.role === "user"), `${q.id}: has an earlier question`).toBe(true);
      for (const f of q.facts) {
        const ids = docsOf(f.pages);
        expect(ids.length, `${q.id}: every page exists`).toBe(f.pages.length);
        const texts = await Promise.all(ids.map((id) => live(id)));
        expect(texts.some((t) => has(t, f.answer)), `${q.id}: the answer is in a page's live text`).toBe(true);
      }
    }
    for (const q of GOLD) {
      expect(q.facts.length, `${q.id}: has facts`).toBeGreaterThan(0);
      for (const [fi, f] of q.facts.entries()) {
        const ids = docsOf(f.pages);
        expect(ids.length, `${q.id} fact ${fi}: every page exists`).toBe(f.pages.length);
        for (const id of ids) expect(readable.has(id), `${q.id}: the asker reads ${id}`).toBe(true);
        const texts = await Promise.all(ids.map(async (id) => ({ live: await live(id), approved: await approved(id) })));
        if (q.answerIn === "live") {
          expect(texts.some((t) => has(t.live, f.answer)), `${q.id} fact ${fi}: the answer is in a page's live text`).toBe(true);
        } else {
          // In the approved text, and NOT in the live draft: that is what the question tests.
          expect(texts.some((t) => has(t.approved, f.answer)), `${q.id}: the answer is in the approved text`).toBe(true);
          expect(texts.some((t) => has(t.live, f.answer)), `${q.id}: the answer is not in the live draft`).toBe(false);
          // And the draft-only text really is the draft's alone.
          expect(q.draftOnly?.length, `${q.id}: names its draft-only text`).toBeGreaterThan(0);
          for (const d of q.draftOnly ?? []) {
            expect(texts.some((t) => has(t.live, [d])), `${q.id}: "${d}" is in the live draft`).toBe(true);
            expect(texts.some((t) => has(t.approved, [d])), `${q.id}: "${d}" is not in the approved text`).toBe(false);
          }
        }
      }
      if (q.kind === "multi") {
        expect(q.facts.length, `${q.id}: a multi-page question has two facts or more`).toBeGreaterThanOrEqual(2);
        const alone = notes.filter((n) => q.facts.every((f) => has(n.content, f.answer))).map((n) => n.doc_id);
        expect(alone, `${q.id}: no single note states every fact`).toEqual([]);
      }
      const texts = await Promise.all(expectedOf(q).map(async (id) => ({ live: await live(id), approved: await approved(id) })));
      if (q.section) {
        const heading = new RegExp(`^#{2,4} ${q.section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
        expect(texts.some((t) => heading.test(t.live) || heading.test(t.approved ?? "")), `${q.id}: section "${q.section}"`).toBe(true);
      }
      if (q.via) {
        const [via] = docsOf([q.via]);
        expect(via, `${q.id}: via page exists`).toBeTruthy();
        const viaText = await live(via);
        const stems = goldPages(q).map((p) => p.slice(p.lastIndexOf("/") + 1, -3));
        expect(stems.some((s) => viaText.includes(`[[${s}]]`)), `${q.id}: ${q.via} links to the answer`).toBe(true);
      }
    }
  });

  it("passage support credits only the passage the model cited", () => {
    const heading = "Guide › Benefits";
    const source = {
      key: "S2",
      title: "Guide",
      properties: "",
      text: "first part\n\nthird part holds the answer",
      passages: [
        { key: "S2.1", heading, text: "first part" },
        { key: "S2.2", heading, text: "third part holds the answer" },
      ],
    };
    // Two passages under one heading: citing the first earns nothing for the second's answer.
    expect(citedPassageTextOf(source, ["S2.1"])).toBe("first part");
    expect(citedPassageTextOf(source, ["S2"])).toBe("first part");
    expect(citedPassageTextOf(source, ["S2.2", "S3.1"])).toBe("third part holds the answer");
    expect(citedPassageTextOf(source, ["S9.2"])).toBe("");
    expect(citedPassageTextOf({ ...source, passages: [] }, ["S2"])).toBe(source.text);
  });

  it("the guards catch a leak and a draft answer", async () => {
    // A search that returned a page it should not: inject the R2 Private note into
    // the Ask's search results. read_note still refuses it, so ask_audit would never
    // show it; the candidate check must.
    const c = PERMISSION_CASES.find((p) => p.kind === "item_private")!;
    const forbidden = { ids: docsOf(c.forbiddenPages), text: c.forbiddenText };
    const injected = await askCandidates({ provider: extractiveReader(ASK_MODEL), docWriter }, asker(GOLD_ASKER), c.query, {
      inject: forbidden.ids,
    });
    const clean: Run = { ranked: [], ms: 0, body: {} };
    expect(leaks(clean, forbidden, c.query, injected)).not.toEqual([]);
    expect(leaks(clean, forbidden, c.query, [])).toEqual([]);
    expect(leaks({ ...clean, prompt: `...${c.forbiddenText[0]}...` }, forbidden, c.query)).not.toEqual([]);
    expect(leaks({ ...clean, cited: forbidden.ids }, forbidden, c.query)).not.toEqual([]);

    // An Ask that sent the live draft of an approved-only page instead of its approved text.
    const q = GOLD.find((g) => g.id === "A03")!;
    const [page] = expectedOf(q);
    const draft = await live(page);
    const okText = (await approved(page))!;
    const sent = { ...clean, ranked: [page] };
    expect(draftLeaks(q, [page], { ...sent, sentText: { [page]: draft } })).not.toEqual([]);
    expect(draftLeaks(q, [page], { ...sent, sentText: { [page]: okText } })).toEqual([]);
    // Sent (ask_audit lists it) but its block could not be read from the prompt: caught, not skipped.
    expect(draftLeaks(q, [page], { ...sent, sentText: {} })).not.toEqual([]);
    expect(draftLeaks(q, [page], { ...sent, sentText: undefined })).not.toEqual([]);
    // Not sent at all is a recall miss, not a draft leak.
    expect(draftLeaks(q, [page], { ...clean, sentText: {} })).toEqual([]);
  });

  it(
    "never retrieves or cites a page the asker cannot reach",
    async () => {
      for (const c of PERMISSION_CASES) {
        const forbidden = { ids: docsOf(c.forbiddenPages), text: c.forbiddenText };
        expect(forbidden.ids.length, `${c.id}: forbidden pages exist`).toBeGreaterThan(0);
        const cells: PermissionResult["cells"] = {};
        for (const entry of c.entryPoints) {
          const unapprovedFor = (control: boolean) => c.kind === "managed_model" && !control;
          const runAs = (i: number, control: boolean): Promise<Run> => {
            if (entry === "web") return webSearch(app, ws.people[i].token, ws.vaultId, c.query);
            if (entry === "chunks") return chunkSearch({ userId: ws.people[i].userId, vaultId: ws.vaultId }, c.query);
            if (entry === "mcp") {
              const bearer =
                c.kind === "managed_model" ? (control ? ws.serviceTokens.approved : ws.serviceTokens.unapproved) : ws.mcpTokens[i];
              return mcpSearch(app, bearer, ws.vaultId, c.query);
            }
            const u = unapprovedFor(control);
            return ask(u ? unapprovedApp : app, u ? unapprovedAsk : goldAsk, ws.people[i].token, asker(i), c.query);
          };
          // The Ask's retrieval step on its own, with the same model the run uses.
          const candidatesAs = async (i: number, control: boolean) =>
            entry === "ask"
              ? askCandidates(
                  { provider: extractiveReader(unapprovedFor(control) ? UNAPPROVED_MODEL : ASK_MODEL), docWriter },
                  asker(i),
                  c.query,
                )
              : [];
          for (const i of c.askers) {
            const run = await runAs(i, false);
            const who = c.kind === "managed_model" && entry === "mcp" ? `a ${UNAPPROVED_MODEL} service token` : ws.names[i];
            expect(leaks(run, forbidden, c.query, await candidatesAs(i, false)), `${c.id} ${c.kind} via ${entry} as ${who}`).toEqual([]);
          }
          // The control reaches the page with the same question, so the guard above is not vacuous.
          const control = await runAs(c.control, true);
          const where = `${c.id} via ${entry}: ${ws.names[c.control]} (who can read it)`;
          expect(control.ranked.some((id) => forbidden.ids.includes(id)), `${where} finds the page`).toBe(true);
          if (entry === "ask") {
            const found = await candidatesAs(c.control, true);
            expect(found.some((id) => forbidden.ids.includes(id)), `${where} has it among the search candidates`).toBe(true);
          }
          cells[entry] = "pass";
        }
        permissions.push({ id: c.id, label: c.label, cells });
      }
    },
    SLOW,
  );

  it(
    "never retrieves a page the asker cannot reach by vector either",
    async (ctx) => {
      // Skipped, never silently passed, on a server without pgvector.
      if (!vectorsOn) ctx.skip("needs pgvector");
      for (const c of PERMISSION_CASES) {
        if (!c.entryPoints.includes("chunks")) continue;
        const forbidden = { ids: docsOf(c.forbiddenPages), text: c.forbiddenText };
        for (const i of c.askers) {
          const run = await vectorSearch({ userId: ws.people[i].userId, orgId: ws.orgId, vaultId: ws.vaultId }, c.query, chunkEmbedder.factory);
          expect(leaks(run, forbidden, c.query), `${c.id} ${c.kind} via vectors as ${ws.names[i]}`).toEqual([]);
        }
        const row = permissions.find((p) => p.id === c.id);
        if (row) row.cells.vectors = "pass";
      }
    },
    SLOW,
  );

  it(
    "measures recall, MRR, citations and latency",
    async () => {
      const lena = GOLD_ASKER;
      const rows: Scored[] = [];
      const draftProblems: string[] = [];
      for (const q of GOLD) {
        const facts = factDocsOf(q);
        rows.push(score(q, "web", facts, await webSearch(app, ws.people[lena].token, ws.vaultId, q.question)));
        rows.push(score(q, "mcp", facts, await mcpSearch(app, ws.mcpTokens[lena], ws.vaultId, q.question)));
        const run = await ask(app, goldAsk, ws.people[lena].token, asker(lena), q.question);
        rows.push(score(q, "ask", facts, run));
        if (q.kind === "approved") draftProblems.push(...draftLeaks(q, expectedOf(q), run));
        const chunkRun = await chunkSearch({ userId: ws.people[lena].userId, vaultId: ws.vaultId }, q.question);
        rows.push(score(q, "chunks", facts, chunkRun));
        if (vectorsOn) {
          const vectorRun = await vectorSearch(
            { userId: ws.people[lena].userId, orgId: ws.orgId, vaultId: ws.vaultId },
            q.question,
            chunkEmbedder.factory,
          );
          rows.push(score(q, "vectors", facts, vectorRun));
          if (q.kind === "approved") {
            for (const h of vectorRun.body as ChunkSearchHit[]) {
              if (!expectedOf(q).includes(h.docId)) continue;
              if (h.reading !== "approved") draftProblems.push(`${q.id}: vector chunk ${h.chunkId} of ${h.docId} is from the draft`);
            }
          }
        }
        if (q.kind === "approved") {
          // Approved-first: a gold page with an approval is matched in its approved words only.
          for (const h of chunkRun.body as ChunkSearchHit[]) {
            if (!expectedOf(q).includes(h.docId)) continue;
            if (h.reading !== "approved") draftProblems.push(`${q.id}: chunk ${h.chunkId} of ${h.docId} is from the draft`);
            for (const d of q.draftOnly ?? []) if (h.text.includes(d)) draftProblems.push(`${q.id}: chunk carries "${d}"`);
          }
        }
      }
      const entries: EntryPoint[] = vectorsOn ? ["web", "mcp", "ask", "chunks", "vectors"] : ["web", "mcp", "ask", "chunks"];
      const summaries = entries.map((e) =>
        summarize(
          e,
          rows.filter((r) => r.entry === e),
          expectedOf,
        ),
      );
      // Follow-ups (#204), through the Ask only, each with its conversation.
      const follow: Scored[] = [];
      for (const q of FOLLOW_UPS) {
        follow.push(score(q, "ask", factDocsOf(q), await ask(app, goldAsk, ws.people[lena].token, asker(lena), q.question, q.history)));
      }
      const followUps = summarize("ask", follow, expectedOf);
      const text =
        report({ summaries, rows, permissions, corpus }) +
        `\n\nAsk follow-ups (${follow.length}, each with the question before it): recall@10 ${followUps.recall10.toFixed(2)}, ` +
        `MRR@10 ${followUps.mrr.toFixed(2)}, cite support ${(followUps.citeSupport ?? 0).toFixed(2)}, answer recall ${(followUps.answerRecall ?? 0).toFixed(2)}.`;
      process.stdout.write(`\n${text}\n\n${misses(rows)}\n`);
      if (process.env.RETRIEVAL_EVAL_REPORT) writeFileSync(process.env.RETRIEVAL_EVAL_REPORT, `${text}\n\n${misses(rows)}\n`);
      // Per question and entry point: its reciprocal rank and top ten, to see what an ablation moved.
      if (process.env.RETRIEVAL_EVAL_RANKS) {
        const ranks = rows.map((r) => ({ id: r.question.id, entry: r.entry, rr: r.rr, top: r.run.ranked.slice(0, 10) }));
        writeFileSync(process.env.RETRIEVAL_EVAL_RANKS, JSON.stringify({ paths: Object.fromEntries([...ws.docIdByPath].map(([p, id]) => [id, p])), ranks }));
      }

      // Hard: an approved-only page reaches the model as its approved text, never its draft.
      expect(draftProblems).toEqual([]);
      // Hybrid's reason to exist (#202): with a model of meaning, every entry
      // point ranks at least as well as keyword-only chunks, in this same run.
      const of = (e: EntryPoint) => summaries.find((x) => x.entry === e)!;
      if (vectorsOn && chunkEmbedder.semantic && !OPTED_IN) {
        for (const e of ["web", "mcp", "ask"] as const) {
          expect(of(e).recall10, `${e} recall@10 vs keyword chunks`).toBeGreaterThanOrEqual(of("chunks").recall10);
          expect(of(e).mrr, `${e} MRR vs keyword chunks`).toBeGreaterThanOrEqual(of("chunks").mrr);
        }
      }
      // Meaning search's reason to exist: with a model of meaning, the
      // paraphrase questions (the page says it in other words) are found
      // more often by the vectors than by keywords over the same chunks.
      const paraphraseRecall = (e: EntryPoint) => {
        const rs = rows.filter((r) => r.entry === e && r.question.kind === "paraphrase");
        return rs.reduce((a, r) => a + r.r10, 0) / rs.length;
      };
      if (vectorsOn && chunkEmbedder.semantic) {
        expect(paraphraseRecall("vectors"), "vectors beat keyword chunks on paraphrases").toBeGreaterThan(paraphraseRecall("chunks"));
      }
      if (!OPTED_IN) {
        expect(followUps.recall10, "Ask follow-up recall@10 fell below its floor").toBeGreaterThanOrEqual(FOLLOW_UP_FLOORS.recall10);
        expect(followUps.mrr, "Ask follow-up MRR fell below its floor").toBeGreaterThanOrEqual(FOLLOW_UP_FLOORS.mrr);
      }
      for (const s of summaries) {
        expect(s.n).toBe(GOLD.length);
        if (s.entry === "vectors" && chunkEmbedder.semantic) continue;
        if (OPTED_IN && s.entry !== "vectors") continue;
        const floor = FLOORS[s.entry];
        expect(s.recall10, `${s.entry} recall@10 fell below its baseline floor`).toBeGreaterThanOrEqual(floor.recall10);
        expect(s.mrr, `${s.entry} MRR fell below its baseline floor`).toBeGreaterThanOrEqual(floor.mrr);
        if (floor.citeSupport !== undefined) {
          expect(s.citeSupport ?? 0, `${s.entry} cite support fell below its baseline floor`).toBeGreaterThanOrEqual(floor.citeSupport);
        }
        const linkedFloor = LINKED_FLOORS[s.entry];
        if (linkedFloor) {
          const linked = rows.filter((r) => r.entry === s.entry && r.question.kind === "linked");
          const avg = (f: (r: Scored) => number) => linked.reduce((a, r) => a + f(r), 0) / linked.length;
          expect(avg((r) => r.r10), `${s.entry} linked recall@10 fell below its floor`).toBeGreaterThanOrEqual(linkedFloor.recall10);
          expect(avg((r) => r.rr), `${s.entry} linked MRR fell below its floor`).toBeGreaterThanOrEqual(linkedFloor.mrr);
        }
      }
    },
    SLOW,
  );
  it.runIf(ABLATION)(
    "ablation: the Ask before and after #204 (whole notes, passages, query rewriting), on one workspace",
    async () => {
      // The Ask as it was before #204 against each step of it, every config on THIS
      // seeded workspace and this deterministic reader, so the rows are comparable.
      const configs: Array<{ name: string; tuning: Parameters<typeof setAskTuning>[0] }> = [
        { name: "#203 Ask: whole notes, 6 pages", tuning: { passages: false, retrievalK: 6, rewrite: false } },
        { name: "passages, 2,000 chars a page", tuning: { pageChars: 2_000, rewrite: false } },
        { name: "passages, 4,000 chars a page", tuning: { rewrite: false } },
        { name: "passages, 4,000 chars a page, 8 pages", tuning: { retrievalK: 8, rewrite: false } },
        { name: "passages + query rewriting (default)", tuning: undefined },
      ];
      const kinds = ["exact", "paraphrase", "multi", "linked", "approved"] as const;
      const lines = [
        "| Config | recall@10 | MRR@10 | Cite precision | Cite support | Passage support | Answer recall | Section cited | Note chars p50 | Prompt chars p50 | p50 ms | " +
          kinds.map((k) => `${k} R@10 / support / answer`).join(" | ") +
          " | follow-ups R@10 / MRR / answer |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | " + kinds.map(() => "---:").join(" | ") + " | ---: |",
      ];
      const lena = GOLD_ASKER;
      const f2 = (x: number) => x.toFixed(2);
      let defaultRows: Scored[] = [];
      try {
        for (const c of configs) {
          setAskTuning(c.tuning);
          const rows: Scored[] = [];
          for (const q of GOLD) rows.push(score(q, "ask", factDocsOf(q), await ask(app, goldAsk, ws.people[lena].token, asker(lena), q.question)));
          const s = summarize("ask", rows, expectedOf);
          if (c.tuning === undefined) defaultRows = rows;
          const follow: Scored[] = [];
          for (const q of FOLLOW_UPS) {
            follow.push(score(q, "ask", factDocsOf(q), await ask(app, goldAsk, ws.people[lena].token, asker(lena), q.question, q.history)));
          }
          const fm = (f: (r: Scored) => number) => f2(follow.reduce((a, r) => a + f(r), 0) / follow.length);
          const by = (k: (typeof kinds)[number]) => {
            const rs = rows.filter((r) => r.question.kind === k);
            const m = (f: (r: Scored) => number) => f2(rs.reduce((a, r) => a + f(r), 0) / rs.length);
            return `${m((r) => r.r10)} / ${m((r) => citeSupport(r.question, r.run.citedText ?? []))} / ${m((r) => answerRecall(r.question, r.run.answer ?? ""))}`;
          };
          lines.push(
            `| ${c.name} | ${f2(s.recall10)} | ${f2(s.mrr)} | ${f2(s.citePrecision ?? 0)} | ${f2(s.citeSupport ?? 0)} | ${f2(s.passageSupport ?? 0)} | ${f2(s.answerRecall ?? 0)} | ` +
              `${f2(s.sectionCited ?? 0)} | ${Math.round(s.noteChars ?? 0)} | ${Math.round(s.promptChars ?? 0)} | ${Math.round(percentile(rows.map((r) => r.run.ms), 50))} | ` +
              kinds.map(by).join(" | ") +
              ` | ${fm((r) => r.r10)} / ${fm((r) => r.rr)} / ${fm((r) => answerRecall(r.question, r.run.answer ?? ""))} |`,
          );
        }
      } finally {
        setAskTuning(undefined);
      }
      // Reranking (#204) is not built. Its headroom, on the default configuration:
      // a reranker reorders the candidates search already has, so it can only
      // bring back a fact the default Ask missed whose page is somewhere in
      // search_notes' top 50.
      const ctx = {
        auth: { userId: ws.people[lena].userId, organizationId: ws.orgId, kind: "user" as const, participantId: null, model: ASK_MODEL, channel: "ask" as const },
        docWriter,
        disconnectDoc: () => {},
      };
      const missed: Array<{ id: string; rank: number | null }> = [];
      for (const r of defaultRows) {
        for (const docs of factDocsOf(r.question)) {
          if (docs.some((d) => r.run.ranked.includes(d))) continue;
          const top50 = (await searchNotes(ctx, ws.vaultId, r.question.question, 50)).map((h) => h.docId);
          const rank = top50.findIndex((d) => docs.includes(d));
          missed.push({ id: r.question.id, rank: rank === -1 ? null : rank + 1 });
        }
      }
      expect(defaultRows.length, "the default configuration was measured").toBe(GOLD.length);
      const headroom =
        `Rerank headroom (default Ask): ${missed.length} fact(s) missed of ${defaultRows.reduce((n, r) => n + r.question.facts.length, 0)}; ` +
        `${missed.filter((m) => m.rank !== null).length} of them have their page in search_notes' top 50 (` +
        (missed.map((m) => `${m.id} ${m.rank === null ? "not in top 50" : `rank ${m.rank}`}`).join(", ") || "none") +
        ").";
      const table = `### Ask ablation (${corpus})\n\n${lines.join("\n")}\n\n${headroom}\n`;
      process.stdout.write(`\n${table}\n`);
      if (process.env.RETRIEVAL_EVAL_REPORT) writeFileSync(`${process.env.RETRIEVAL_EVAL_REPORT}.ask.md`, table);
    },
    SLOW * 4,
  );
  it.runIf(ABLATION)(
    "ablation: graph expansion and each ranking signal, on one workspace",
    async () => {
      // Each signal alone at a trial weight (the default's when it has one), so a signal kept at 0 is still measured.
      const TRIAL: SignalWeights = { verified: 0.002, stale: 0.002, feedback: 0.002, usage: 0.002, structure: 0.001, recency: 0.003 };
      const only = (k: keyof SignalWeights): SignalWeights => ({ ...NO_SIGNALS, [k]: DEFAULT_SIGNAL_WEIGHTS[k] || TRIAL[k] });
      const configs: Array<{ name: string; graph: GraphTuning | null; weights: SignalWeights; tieRanks?: boolean }> = [
        // The true #202 ranking: no graph, no signals, positional page ranks.
        { name: "#202 baseline", graph: null, weights: NO_SIGNALS, tieRanks: false },
        { name: "graph off, no signals", graph: null, weights: NO_SIGNALS },
        { name: "graph below its own seed, no signals", graph: { ...GRAPH, belowAllSeeds: false }, weights: NO_SIGNALS },
        { name: "graph below all seeds, no signals", graph: { ...GRAPH, belowAllSeeds: true }, weights: NO_SIGNALS },
        ...(Object.keys(NO_SIGNALS) as Array<keyof SignalWeights>).map((k) => ({ name: `graph + ${k}`, graph: GRAPH, weights: only(k) })),
        { name: "graph + default signals", graph: GRAPH, weights: DEFAULT_SIGNAL_WEIGHTS },
        { name: "no graph + default signals", graph: null, weights: DEFAULT_SIGNAL_WEIGHTS },
      ];
      const kinds = ["exact", "paraphrase", "multi", "linked", "approved"] as const;
      const lines = [
        "| Config | Entry | recall@10 | MRR@10 | " + kinds.map((k) => `${k} R@10 / MRR`).join(" | ") + " |",
        "| --- | --- | ---: | ---: | " + kinds.map(() => "---:").join(" | ") + " |",
      ];
      const lena = GOLD_ASKER;
      const dump: Record<string, Array<{ id: string; entry: string; rr: number; top: string[] }>> = {};
      try {
        for (const c of configs) {
          setRetrievalTuning({ graph: c.graph, weights: c.weights, tieRanks: c.tieRanks ?? true });
          const rows: Scored[] = [];
          for (const q of GOLD) {
            // Many configs over one minute would exhaust the MCP read budget (calls per minute): age this run's calls.
            await pool.query("UPDATE mcp_audit SET at = at - interval '1 day' WHERE at > now() - interval '1 hour'");
            const facts = factDocsOf(q);
            rows.push(score(q, "web", facts, await webSearch(app, ws.people[lena].token, ws.vaultId, q.question)));
            rows.push(score(q, "mcp", facts, await mcpSearch(app, ws.mcpTokens[lena], ws.vaultId, q.question)));
            rows.push(score(q, "ask", facts, await ask(app, goldAsk, ws.people[lena].token, asker(lena), q.question)));
          }
          dump[c.name] = rows.map((r) => ({ id: r.question.id, entry: r.entry, rr: r.rr, top: r.run.ranked.slice(0, 10) }));
          for (const e of ["web", "mcp", "ask"] as const) {
            const rs = rows.filter((r) => r.entry === e);
            const m = (xs: Scored[], f: (r: Scored) => number) => (xs.reduce((a, r) => a + f(r), 0) / xs.length).toFixed(2);
            lines.push(
              `| ${c.name} | ${e} | ${m(rs, (r) => r.r10)} | ${m(rs, (r) => r.rr)} | ` +
                kinds.map((k) => {
                  const of = rs.filter((r) => r.question.kind === k);
                  return `${m(of, (r) => r.r10)} / ${m(of, (r) => r.rr)}`;
                }).join(" | ") +
                " |",
            );
          }
        }
      } finally {
        setRetrievalTuning({ graph: GRAPH_ON ? GRAPH : null, weights: SIGNALS });
      }
      const table = `### Ablation (${corpus})\n\n${lines.join("\n")}\n`;
      process.stdout.write(`\n${table}\n`);
      if (process.env.RETRIEVAL_EVAL_REPORT) writeFileSync(`${process.env.RETRIEVAL_EVAL_REPORT}.ablation.md`, table);
      if (process.env.RETRIEVAL_EVAL_RANKS) {
        writeFileSync(
          `${process.env.RETRIEVAL_EVAL_RANKS}.ablation.json`,
          JSON.stringify({ paths: Object.fromEntries([...ws.docIdByPath].map(([p, id]) => [id, p])), configs: dump }),
        );
      }
    },
    SLOW * 10,
  );
});
