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
import { configuredEmbedder, indexWith, restoreLocalEmbedder } from "./evals/retrieval/embedder.js";
import { GOLD, GOLD_ASKER, PERMISSION_CASES, type EntryPoint, type GoldQuestion } from "./evals/retrieval/gold.js";
import {
  ask,
  extractiveReader,
  mcpSearch,
  misses,
  RecordingProvider,
  report,
  score,
  summarize,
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
 *   RETRIEVAL_EVAL_ASK=anthropic                the real Ask model (ASK_ANTHROPIC_API_KEY, ASK_MODEL)
 *   RETRIEVAL_EVAL_DISTRACTORS=<n>              Team Journal notes around the handbook (default 400)
 *   RETRIEVAL_EVAL_REPORT=<file>                also write the report there
 *
 * The permission cases are hard assertions on every run. The metric floors
 * are the baseline recorded when the suite landed, less a small margin, so a
 * change that makes retrieval worse fails here; raise them when it gets better.
 */

const DISTRACTORS = Number(process.env.RETRIEVAL_EVAL_DISTRACTORS ?? 400);
const REAL_ASK = process.env.RETRIEVAL_EVAL_ASK === "anthropic";
const OPTED_IN = REAL_ASK || !!(process.env.RETRIEVAL_EVAL_EMBEDDER && process.env.RETRIEVAL_EVAL_EMBEDDER !== "local");
const ASK_MODEL = REAL_ASK ? process.env.ASK_MODEL || DEFAULT_ASK_MODEL : APPROVED_MODEL;

/**
 * Baseline floors: the numbers this suite recorded when it landed (local
 * embedder, deterministic reader, 400 distractors), less 0.05, about two
 * questions. Baseline: web recall@10 0.25 / MRR 0.25; MCP 0.77 / 0.57; Ask
 * 0.73 / 0.56, cite support 0.65.
 */
const FLOORS: Record<EntryPoint, { recall10: number; mrr: number; citeSupport?: number }> = {
  web: { recall10: 0.2, mrr: 0.2 },
  mcp: { recall10: 0.72, mrr: 0.52 },
  ask: { recall10: 0.68, mrr: 0.51, citeSupport: 0.6 },
};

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
  const expectedOf = (q: GoldQuestion) => docsOf(q.pages);
  const asker = (i: number) => ({ userId: ws.people[i].userId, orgId: ws.orgId, vaultId: ws.vaultId });

  beforeAll(async () => {
    await resetDb();
    ws = await seedEvalWorkspace({ distractors: DISTRACTORS, extraModels: REAL_ASK ? [ASK_MODEL] : [] });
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
      `Ask model ${REAL_ASK ? ASK_MODEL : "deterministic extractive reader"}`;
  }, 600_000);

  afterAll(async () => {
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
    const live = async (docId: string) => docWriter.readContent(ws.vaultId, docId);
    const approved = async (docId: string) =>
      (await pool.query<{ content: string }>("SELECT content FROM note_approvals WHERE doc_id = $1 ORDER BY id DESC LIMIT 1", [docId]))
        .rows[0]?.content ?? null;
    const has = (text: string | null, needles: string[]) => !!text && needles.some((n) => text.toLowerCase().includes(n.toLowerCase()));

    for (const q of GOLD) {
      const ids = expectedOf(q);
      expect(ids.length, `${q.id}: every page exists`).toBe(q.pages.length);
      for (const id of ids) expect(readable.has(id), `${q.id}: the asker reads ${id}`).toBe(true);
      const texts = await Promise.all(ids.map(async (id) => ({ live: await live(id), approved: await approved(id) })));
      if (q.answerIn === "live") {
        expect(texts.some((t) => has(t.live, q.answer)), `${q.id}: the answer is in a page's live text`).toBe(true);
      } else {
        // In the approved text, and NOT in the live draft: that is what the question tests.
        expect(texts.some((t) => has(t.approved, q.answer)), `${q.id}: the answer is in the approved text`).toBe(true);
        expect(texts.some((t) => has(t.live, q.answer)), `${q.id}: the answer is not in the live draft`).toBe(false);
      }
      if (q.section) {
        const heading = new RegExp(`^#{2,4} ${q.section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
        expect(texts.some((t) => heading.test(t.live) || heading.test(t.approved ?? "")), `${q.id}: section "${q.section}"`).toBe(true);
      }
      if (q.via) {
        const [via] = docsOf([q.via]);
        expect(via, `${q.id}: via page exists`).toBeTruthy();
        const viaText = await live(via);
        const stems = q.pages.map((p) => p.slice(p.lastIndexOf("/") + 1, -3));
        expect(stems.some((s) => viaText.includes(`[[${s}]]`)), `${q.id}: ${q.via} links to the answer`).toBe(true);
      }
    }
  });

  it("never retrieves or cites a page the asker cannot reach", async () => {
    for (const c of PERMISSION_CASES) {
      const forbidden = docsOf(c.forbiddenPages);
      expect(forbidden.length, `${c.id}: forbidden pages exist`).toBeGreaterThan(0);
      const cells: PermissionResult["cells"] = {};
      for (const entry of c.entryPoints) {
        const runAs = (i: number, control: boolean): Promise<Run> => {
          if (entry === "web") return webSearch(app, ws.people[i].token, ws.vaultId, c.query);
          if (entry === "mcp") {
            const bearer =
              c.kind === "managed_model" ? (control ? ws.serviceTokens.approved : ws.serviceTokens.unapproved) : ws.mcpTokens[i];
            return mcpSearch(app, bearer, ws.vaultId, c.query);
          }
          const unapproved = c.kind === "managed_model" && !control;
          return ask(unapproved ? unapprovedApp : app, unapproved ? unapprovedAsk : goldAsk, ws.people[i].token, asker(i), c.query);
        };
        for (const i of c.askers) {
          const run = await runAs(i, false);
          const who = c.kind === "managed_model" && entry === "mcp" ? `a ${UNAPPROVED_MODEL} service token` : ws.names[i];
          const where = `${c.id} ${c.kind} via ${entry} as ${who}`;
          const seen = [...run.ranked, ...(run.cited ?? [])];
          for (const id of forbidden) expect(seen, `${where}: retrieved or cited`).not.toContain(id);
          // The question itself is echoed into the prompt; everything else must hold none of it.
          const everything = (JSON.stringify(run.body) + (run.prompt ?? "")).split(c.query).join("");
          for (const id of forbidden) expect(everything, `${where}: id in the response or prompt`).not.toContain(id);
          for (const t of c.forbiddenText) expect(everything, `${where}: text in the response or prompt`).not.toContain(t);
        }
        // The control reaches the page with the same question, so the guard above is not vacuous.
        const control = await runAs(c.control, true);
        expect(
          control.ranked.some((id) => forbidden.includes(id)),
          `${c.id} via ${entry}: ${ws.names[c.control]} (who can read it) finds the page`,
        ).toBe(true);
        cells[entry] = "pass";
      }
      permissions.push({ id: c.id, label: c.label, cells });
    }
  });

  it("measures recall, MRR, citations and latency", async () => {
    const lena = GOLD_ASKER;
    const rows: Scored[] = [];
    for (const q of GOLD) {
      const expected = expectedOf(q);
      rows.push(score(q, "web", expected, await webSearch(app, ws.people[lena].token, ws.vaultId, q.question)));
      rows.push(score(q, "mcp", expected, await mcpSearch(app, ws.mcpTokens[lena], ws.vaultId, q.question)));
      rows.push(score(q, "ask", expected, await ask(app, goldAsk, ws.people[lena].token, asker(lena), q.question)));
    }
    const summaries = (["web", "mcp", "ask"] as const).map((e) =>
      summarize(
        e,
        rows.filter((r) => r.entry === e),
        expectedOf,
      ),
    );
    const text = report({ summaries, rows, permissions, corpus });
    process.stdout.write(`\n${text}\n\n${misses(rows)}\n`);
    if (process.env.RETRIEVAL_EVAL_REPORT) writeFileSync(process.env.RETRIEVAL_EVAL_REPORT, `${text}\n\n${misses(rows)}\n`);

    for (const s of summaries) {
      expect(s.n).toBe(GOLD.length);
      if (OPTED_IN) continue;
      const floor = FLOORS[s.entry];
      expect(s.recall10, `${s.entry} recall@10 fell below its baseline floor`).toBeGreaterThanOrEqual(floor.recall10);
      expect(s.mrr, `${s.entry} MRR fell below its baseline floor`).toBeGreaterThanOrEqual(floor.mrr);
      if (floor.citeSupport !== undefined) {
        expect(s.citeSupport ?? 0, `${s.entry} cite support fell below its baseline floor`).toBeGreaterThanOrEqual(floor.citeSupport);
      }
    }
  });
});
