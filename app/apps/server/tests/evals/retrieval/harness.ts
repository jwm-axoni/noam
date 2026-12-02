import { pool } from "../../../src/db/pool.js";
import type { AskModelRequest, AskProvider } from "../../../src/ask/provider.js";
import { defaultAskLimits, runAsk } from "../../../src/ask/service.js";
import type { DocWriter } from "../../../src/mcp/doc-writer.js";
import { searchNotes } from "../../../src/mcp/service.js";
import { chunkReadingsFor, docsByBestChunk, searchChunks } from "../../../src/index/chunk-search.js";
import { searchChunkVectors } from "../../../src/index/chunk-vector-search.js";
import type { EmbedderFactory } from "../../../src/index/embedding-settings.js";
import { hiddenNotesAmong } from "../../../src/registry/note-kinds.js";
import type { EntryPoint, GoldKind, GoldQuestion } from "./gold.js";

/**
 * The three ways a question reaches retrieval today, each driven through the
 * real HTTP app (`createApp`, in process), so the gate, the readable set and
 * every filter in between run exactly as they do in production:
 *
 *   web   `GET /api/vaults/:id/search?q=&limit=10`   (hybrid, `index/hybrid-search.ts`)
 *   mcp   `POST /api/mcp` tools/call `search_notes`  (hybrid, approved-first)
 *   ask   `POST /api/orgs/:orgId/ask`                (search_notes k=6, then read_note)
 *   chunks  keyword-only search over the passage index (#200, one half of the hybrid):
 *           the asker's readable set and published-only set, hidden kinds
 *           dropped as the web search drops them, approved-first, ranked by
 *           each page's best chunk
 *   vectors vector-only search over the same chunks (#201, the other half): the
 *           same readable sets and rules, nearest by the workspace's
 *           embedder (`embedder.ts` in this folder picks which)
 *
 * The Ask's model is an {@link AskProvider}. In CI it is the deterministic
 * {@link extractiveReader}; the provider only ever sees what the server sent
 * it, so the sources (and their order) are the server's retrieval, untouched.
 */

export type Fetcher = { fetch: (req: Request) => Response | Promise<Response> };

export interface Run {
  /** Doc ids in rank order (web/mcp: the results; ask: the sources it sent). */
  ranked: string[];
  ms: number;
  /** The raw response body, for leak checks. */
  body: unknown;
  /** Ask only: cited doc ids, and the text each cited source carried (all of it, as before #204). */
  cited?: string[];
  citedText?: string[];
  /** Ask only: the text of the passages each citation names (the whole source when it names none). */
  citedPassageText?: string[];
  /** Ask only: the heading path of every cited passage. */
  citedHeadings?: string[];
  /** Ask only: the answer's text. */
  answer?: string;
  /** Ask only: characters sent to the model (system prompt and messages). */
  promptChars?: number;
  /** Ask only: note text sent, as `ask_audit.context_chars` records it. */
  noteChars?: number;
  /** Ask only: the text the model was given for each source sent, by doc id. */
  sentText?: Record<string, string>;
  /** Ask only: everything the model was sent. */
  prompt?: string;
}

const DEPTH = 10;

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - t0 };
}

export async function webSearch(app: Fetcher, sessionToken: string, vaultId: string, q: string): Promise<Run> {
  const url = `http://local/api/vaults/${vaultId}/search?q=${encodeURIComponent(q.slice(0, 200))}&limit=${DEPTH}`;
  const { value, ms } = await timed(async () => {
    const res = await app.fetch(new Request(url, { headers: { authorization: `Bearer ${sessionToken}` } }));
    return { status: res.status, body: (await res.json()) as { items?: Array<{ docId: string }> } };
  });
  if (value.status !== 200) throw new Error(`web search ${value.status}: ${JSON.stringify(value.body)}`);
  return { ranked: (value.body.items ?? []).map((i) => i.docId), ms, body: value.body };
}

export async function chunkSearch(user: { userId: string; vaultId: string }, q: string): Promise<Run> {
  const { value, ms } = await timed(async () => {
    const { live, approved } = await chunkReadingsFor(user.userId, user.vaultId);
    const hidden = await hiddenNotesAmong([...live, ...approved], user.vaultId);
    const keep = (ids: Set<string>) => [...ids].filter((id) => !hidden.has(id));
    return searchChunks({
      vaultId: user.vaultId,
      query: q.slice(0, 200),
      k: DEPTH * 5,
      live: keep(live),
      approved: keep(approved),
      approvedFirst: true,
    });
  });
  return { ranked: docsByBestChunk(value).slice(0, DEPTH), ms, body: value };
}

/** Meaning search over the passage index, as `chunkSearch` but nearest by vector. */
export async function vectorSearch(
  user: { userId: string; orgId: string; vaultId: string },
  q: string,
  factory?: EmbedderFactory,
): Promise<Run> {
  const { value, ms } = await timed(async () => {
    const { live, approved } = await chunkReadingsFor(user.userId, user.vaultId);
    const hidden = await hiddenNotesAmong([...live, ...approved], user.vaultId);
    const keep = (ids: Set<string>) => [...ids].filter((id) => !hidden.has(id));
    return searchChunkVectors({
      orgId: user.orgId,
      vaultId: user.vaultId,
      query: q.slice(0, 200),
      k: DEPTH * 5,
      live: keep(live),
      approved: keep(approved),
      approvedFirst: true,
      factory,
    });
  });
  if (value.off) throw new Error(`vector search is off: ${value.off}`);
  return { ranked: docsByBestChunk(value.hits).slice(0, DEPTH), ms, body: value.hits };
}

let rpcId = 0;
export async function mcpSearch(app: Fetcher, bearer: string, vaultId: string, q: string): Promise<Run> {
  const { value, ms } = await timed(async () => {
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++rpcId,
          method: "tools/call",
          params: { name: "search_notes", arguments: { vaultId, query: q, k: DEPTH } },
        }),
      }),
    );
    return { status: res.status, body: (await res.json()) as any };
  });
  const result = value.body?.result;
  if (value.status !== 200 || !result || result.isError) {
    throw new Error(`search_notes ${value.status}: ${JSON.stringify(value.body)}`);
  }
  const hits = (result.structuredContent?.results ?? []) as Array<{ docId: string }>;
  return { ranked: hits.map((h) => h.docId), ms, body: value.body };
}

/** Wraps a provider and keeps every request, so a run can read back what the model was sent. */
export class RecordingProvider implements AskProvider {
  requests: AskModelRequest[] = [];
  /** The raw reply to each request, in order (the ids the model cited are read from it). */
  replies: string[] = [];
  constructor(readonly inner: AskProvider) {}
  get model(): string {
    return this.inner.model;
  }
  async complete(req: AskModelRequest) {
    this.requests.push(req);
    const reply = await this.inner.complete(req);
    this.replies[this.requests.length - 1] = reply.text;
    return reply;
  }
}

/**
 * The text a source's citation stands for, by the ids the model cited: a passage
 * id is that passage alone (never the other passages under the same heading), a
 * source id its best passage, or the whole source when it was sent whole.
 */
export function citedPassageTextOf(s: PromptSource, citedIds: string[]): string {
  const parts = citedIds.flatMap((id) => {
    const [key] = id.split(".");
    if (key !== s.key) return [];
    if (key === id) return s.passages.length ? [s.passages[0].text] : [s.text];
    return s.passages.filter((p) => p.key === id).map((p) => p.text);
  });
  return [...new Set(parts)].join("\n\n");
}

interface PromptPassage {
  key: string;
  heading: string;
  text: string;
}

export interface PromptSource {
  key: string;
  title: string;
  /** Its note text: its properties and passages without their tags, or the whole note. */
  text: string;
  /** Its frontmatter properties, when it was sent as passages. */
  properties: string;
  passages: PromptPassage[];
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The sources and question of an Ask prompt (`ask/service.ts renderMessage`). */
export function parsePrompt(content: string): { sources: PromptSource[]; question: string } {
  const sources = [...content.matchAll(/<source-([0-9a-f]+) id="(S\d+)" title="([^"]*)"[^>]*>\n([\s\S]*?)\n<\/source-\1>/g)].map(
    (m) => {
      const passages = [...m[4].matchAll(/<passage-([0-9a-f]+) id="(S\d+\.\d+)" heading="([^"]*)"[^>]*>\n([\s\S]*?)\n<\/passage-\1>/g)].map(
        (p) => ({ key: p[2], heading: unescape(p[3]), text: p[4] }),
      );
      const properties = /<properties-([0-9a-f]+)>\n([\s\S]*?)\n<\/properties-\1>/.exec(m[4])?.[2] ?? "";
      const text = passages.length ? [properties, ...passages.map((p) => p.text)].filter(Boolean).join("\n\n") : m[4];
      return { key: m[2], title: m[3], text, properties, passages };
    },
  );
  const q = /<question-([0-9a-f]+)>\n([\s\S]*?)\n<\/question-\1>/.exec(content);
  return { sources, question: q?.[2] ?? "" };
}

const STOP = new Set(
  "a an and are as at be by can do does for from get go how i if in is it me my of on or our per so that the their them there they this to up we what when where which who why will with you your".split(
    " ",
  ),
);
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9$%]+(?:[.,][0-9]+)*/g) ?? []).filter((w) => !STOP.has(w));

/** A question's parts: "How do I book a flight, and what is the card limit?" is two. */
function clausesOf(question: string): string[] {
  const parts = question
    .split(/\?|,\s*and\s+|\s+and\s+(?=(?:how|what|when|who|where|which|why|do|does|is|are|can|by)\b)/i)
    .map((p) => p.trim())
    .filter((p) => words(p).length >= 2);
  return parts.length ? parts : [question];
}

/**
 * A deterministic stand-in for the model: for each part of the question
 * (`clausesOf`) it takes the source line that shares the most words with it,
 * answers with those lines and cites their sources (for a one-part question,
 * also a second source scoring at least 80% as well). It cites the passage
 * that holds the line when the page was sent as passages.
 *
 * It knows nothing of the gold set; like a model, it sees only the prompt the
 * server built.
 */
export function extractiveReader(model: string): AskProvider {
  return {
    model,
    async complete(req) {
      const { sources, question } = parsePrompt(req.messages.at(-1)?.content ?? "");
      const best = (part: string) => {
        const q = new Set(words(part));
        const scored = sources
          .map((s) => {
            let score = 0;
            let line = "";
            let key = s.key;
            const parts = s.passages.length ? [{ key: s.key, text: s.properties }, ...s.passages] : [{ key: s.key, text: s.text }];
            for (const p of parts) {
              for (const l of p.text.split("\n")) {
                const hit = new Set(words(l).filter((w) => q.has(w))).size;
                if (hit > score) [score, line, key] = [hit, l, p.key];
              }
            }
            const titleHit = new Set(words(s.title).filter((w) => q.has(w))).size;
            return { key, score: score + 0.5 * titleHit, line };
          })
          .filter((s) => s.score > 0)
          .sort((a, b) => b.score - a.score);
        return { scored };
      };
      const parts = clausesOf(question);
      const picks = parts.map(best);
      const lines: string[] = [];
      const cited: string[] = [];
      for (const { scored } of picks) {
        const top = scored[0];
        if (!top) continue;
        if (!lines.includes(top.line.trim())) lines.push(top.line.trim());
        cited.push(top.key);
        if (parts.length === 1 && scored[1] && scored[1].score >= 0.8 * top.score) cited.push(scored[1].key);
      }
      const answer = lines.length ? lines.join(" ") : "The notes do not say.";
      return { text: JSON.stringify({ answer, cited: [...new Set(cited)], suggestions: [] }), usage: { inputTokens: 0, outputTokens: 0 } };
    },
  };
}

export async function ask(
  app: Fetcher,
  provider: RecordingProvider,
  sessionToken: string,
  user: { userId: string; orgId: string; vaultId: string },
  question: string,
  history?: Array<{ role: "user" | "assistant"; content: string }>,
): Promise<Run> {
  const before = provider.requests.length;
  const { value, ms } = await timed(async () => {
    const res = await app.fetch(
      new Request(`http://local/api/orgs/${user.orgId}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ question, vaultId: user.vaultId, ...(history ? { history } : {}) }),
      }),
    );
    return { status: res.status, body: (await res.json()) as any };
  });
  if (value.status !== 200) throw new Error(`ask ${value.status}: ${JSON.stringify(value.body)}`);
  // What was sent, in order, as the Ask recorded it (S1, S2, … are this order).
  const { rows } = await pool.query<{ doc_ids: string[]; context_chars: number }>(
    "SELECT doc_ids, context_chars FROM ask_audit WHERE user_id = $1 AND org_id = $2 ORDER BY id DESC LIMIT 1",
    [user.userId, user.orgId],
  );
  const sent = rows[0]?.doc_ids ?? [];
  const reqs = provider.requests.slice(before);
  const req = reqs.at(-1);
  const prompt = req ? JSON.stringify(req) : "";
  const byDoc = new Map<string, PromptSource>();
  if (req) {
    for (const s of parsePrompt(req.messages.at(-1)?.content ?? "").sources) {
      const doc = sent[Number(s.key.slice(1)) - 1];
      if (doc) byDoc.set(doc, s);
    }
  }
  const citations = (value.body.citations ?? []) as Array<{ docId: string; passages?: Array<{ headingPath: string }> }>;
  const cited = citations.map((c) => c.docId);
  // What a citation points at, by the ids the model cited (as the server reads
  // them): a passage id is that passage alone, a source id its best passage, or
  // the whole source when it was sent whole. Never every passage under a heading.
  let citedIds: string[] = [];
  try {
    const reply = JSON.parse(provider.replies[provider.requests.length - 1] ?? "{}") as { cited?: unknown };
    if (Array.isArray(reply.cited)) citedIds = reply.cited.filter((x): x is string => typeof x === "string");
  } catch {
    /* no reply to read: nothing cited */
  }
  const citedPassageText = cited.map((docId) => {
    const s = byDoc.get(docId);
    return s ? citedPassageTextOf(s, citedIds) : "";
  });
  return {
    ranked: sent,
    ms,
    body: value.body,
    cited,
    citedText: cited.map((d) => byDoc.get(d)?.text ?? ""),
    citedPassageText,
    citedHeadings: citations.flatMap((c) => (c.passages ?? []).map((p) => p.headingPath)),
    answer: String(value.body.answer ?? ""),
    noteChars: rows[0]?.context_chars ?? 0,
    promptChars: reqs.reduce((n, r) => n + r.system.length + r.messages.reduce((a, m) => a + m.content.length, 0), 0),
    sentText: Object.fromEntries([...byDoc].map(([d, s]) => [d, s.text])),
    prompt,
  };
}

/**
 * What the Ask's own retrieval step returned, before any note is read: the
 * real `runAsk` with the real `searchNotes`, observed (never changed) through
 * the `reads` seam. `ask_audit` only lists what survived `read_note`, so a hit
 * the search should never have returned would not show there; this does.
 */
export async function askCandidates(
  deps: { provider: AskProvider; docWriter: DocWriter },
  caller: { userId: string; orgId: string; vaultId: string },
  question: string,
  /** Test the guard only: add these ids to what the search returned, as a broken filter would. */
  opts: { inject?: string[] } = {},
): Promise<string[]> {
  const seen: string[] = [];
  await runAsk(
    {
      provider: deps.provider,
      docWriter: deps.docWriter,
      limits: { ...defaultAskLimits(), perMinute: 100_000 },
      reads: {
        searchNotes: async (...args: Parameters<typeof searchNotes>) => {
          const hits = await searchNotes(...args);
          const leaked = (opts.inject ?? []).map((docId) => ({ docId, title: "injected", relPath: "injected.md", score: 1 }));
          for (const h of [...hits, ...leaked]) seen.push(h.docId);
          return [...hits, ...leaked];
        },
      },
    },
    { userId: caller.userId, orgId: caller.orgId },
    { question, vaultId: caller.vaultId },
  );
  return seen;
}

// ── guards ───────────────────────────────────────────────────────────────────

/**
 * Every way a forbidden page could have got out of one run: as a ranked hit,
 * an Ask search candidate, a citation, its id anywhere in the response or the
 * prompt, or its text there. The question is echoed into the prompt, so it is
 * removed before the text checks. Empty = no leak.
 */
export function leaks(
  run: Run,
  forbidden: { ids: string[]; text: string[] },
  query: string,
  candidates: string[] = [],
): string[] {
  const out: string[] = [];
  for (const id of forbidden.ids) {
    if (run.ranked.includes(id)) out.push(`retrieved ${id}`);
    if (candidates.includes(id)) out.push(`search candidate ${id}`);
    if ((run.cited ?? []).includes(id)) out.push(`cited ${id}`);
  }
  const everything = (JSON.stringify(run.body) + (run.prompt ?? "")).split(query).join("");
  for (const id of forbidden.ids) if (everything.includes(id)) out.push(`id ${id} in the response or prompt`);
  for (const t of forbidden.text) if (everything.includes(t)) out.push(`text "${t}" in the response or prompt`);
  return out;
}

/**
 * For an approved-only question: every source the Ask sent for one of its
 * pages (as `ask_audit` records it, `run.ranked`) must carry the approved
 * answer and none of the draft's own text, and must be found in the prompt: a
 * sent page whose block could not be read fails, never skips. Empty = it
 * answered from the approved version (or did not retrieve the page, which
 * recall already counts).
 */
export function draftLeaks(question: GoldQuestion, pageIds: string[], run: Run): string[] {
  const out: string[] = [];
  const lower = (t: string) => t.toLowerCase();
  for (const id of pageIds) {
    if (!run.ranked.includes(id)) continue;
    const text = run.sentText?.[id];
    if (text === undefined) {
      out.push(`${question.id}: sent ${id} but its source block is not in the prompt`);
      continue;
    }
    const answers = question.facts.flatMap((f) => f.answer);
    if (!answers.some((a) => lower(text).includes(lower(a)))) out.push(`${question.id}: sent ${id} without the approved answer`);
    for (const d of question.draftOnly ?? []) {
      if (lower(text).includes(lower(d))) out.push(`${question.id}: sent ${id} with draft-only text "${d}"`);
    }
  }
  return out;
}

// ── metrics ──────────────────────────────────────────────────────────────────

export interface Scored {
  question: GoldQuestion;
  entry: EntryPoint;
  run: Run;
  r5: number;
  r10: number;
  rr: number;
}

/** Share of the question's facts with at least one of their pages in the top `k`. */
function recallAt(factDocs: string[][], ranked: string[], k: number): number {
  const top = new Set(ranked.slice(0, k));
  return factDocs.filter((docs) => docs.some((d) => top.has(d))).length / factDocs.length;
}

/** `factDocs[i]` = the doc ids that hold `question.facts[i]`. */
export function score(question: GoldQuestion, entry: EntryPoint, factDocs: string[][], run: Run): Scored {
  const all = factDocs.flat();
  const first = run.ranked.slice(0, DEPTH).findIndex((d) => all.includes(d));
  return {
    question,
    entry,
    run,
    r5: recallAt(factDocs, run.ranked, 5),
    r10: recallAt(factDocs, run.ranked, DEPTH),
    rr: first === -1 ? 0 : 1 / (first + 1),
  };
}

/**
 * Share of a question's facts that some cited source states: citing one page
 * of a two-page answer scores 0.5, not 1.
 */
export function citeSupport(question: GoldQuestion, citedText: string[]): number {
  const texts = citedText.map((t) => t.toLowerCase());
  const stated = question.facts.filter((f) => f.answer.some((a) => texts.some((t) => t.includes(a.toLowerCase()))));
  return stated.length / question.facts.length;
}

/** Share of a question's facts the answer's own text states. */
export function answerRecall(question: GoldQuestion, answer: string): number {
  const a = answer.toLowerCase();
  return question.facts.filter((f) => f.answer.some((x) => a.includes(x.toLowerCase()))).length / question.facts.length;
}

/** For a question with a `section`: 1 when a cited passage is that section (its heading path ends in it), else 0. */
export function sectionCited(question: GoldQuestion, headings: string[]): number | null {
  if (!question.section) return null;
  const want = question.section.toLowerCase();
  return headings.some((h) => h.toLowerCase().split(" › ").at(-1) === want) ? 1 : 0;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Nearest-rank percentile. */
export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

export interface Summary {
  entry: EntryPoint;
  n: number;
  recall5: number;
  recall10: number;
  mrr: number;
  p50: number;
  p95: number;
  /** Ask only. Cited pages that are gold pages, over all cited pages. */
  citePrecision?: number;
  /** Ask only. Asks where a cited source's text holds the answer. */
  citeSupport?: number;
  /** Ask only. As cite support, over the cited passages' text only (the section the citation names). */
  passageSupport?: number;
  /** Ask only. Share of each question's facts the answer itself states. */
  answerRecall?: number;
  /** Ask only, over questions with a section: share whose citations name that section. */
  sectionCited?: number;
  /** Ask only. Median characters sent to the model per ask. */
  promptChars?: number;
  /** Ask only. Median note text sent per ask. */
  noteChars?: number;
}

export function summarize(entry: EntryPoint, rows: Scored[], expectedOf: (q: GoldQuestion) => string[]): Summary {
  const s: Summary = {
    entry,
    n: rows.length,
    recall5: mean(rows.map((r) => r.r5)),
    recall10: mean(rows.map((r) => r.r10)),
    mrr: mean(rows.map((r) => r.rr)),
    p50: percentile(rows.map((r) => r.run.ms), 50),
    p95: percentile(rows.map((r) => r.run.ms), 95),
  };
  if (entry === "ask") {
    let cited = 0;
    let good = 0;
    for (const r of rows) {
      const expected = expectedOf(r.question);
      cited += r.run.cited?.length ?? 0;
      good += (r.run.cited ?? []).filter((d) => expected.includes(d)).length;
    }
    s.citePrecision = cited ? good / cited : 0;
    s.citeSupport = mean(rows.map((r) => citeSupport(r.question, r.run.citedText ?? [])));
    s.passageSupport = mean(rows.map((r) => citeSupport(r.question, r.run.citedPassageText ?? [])));
    s.answerRecall = mean(rows.map((r) => answerRecall(r.question, r.run.answer ?? "")));
    s.sectionCited = mean(rows.map((r) => sectionCited(r.question, r.run.citedHeadings ?? [])).filter((x): x is number => x !== null));
    s.promptChars = percentile(rows.map((r) => r.run.promptChars ?? 0), 50);
    s.noteChars = percentile(rows.map((r) => r.run.noteChars ?? 0), 50);
  }
  return s;
}

// ── report ───────────────────────────────────────────────────────────────────

const ENTRY_LABEL: Record<EntryPoint, string> = {
  web: "Web `/api/vaults/:id/search`",
  mcp: "MCP `search_notes`",
  ask: "Ask retrieval",
  chunks: "Chunks, keyword only (#200)",
  vectors: "Chunks, vectors only (#201)",
};
const f2 = (x: number | undefined) => (x === undefined ? "–" : x.toFixed(2));
const ms = (x: number) => `${Math.round(x)}`;

export interface PermissionResult {
  id: string;
  label: string;
  cells: Partial<Record<EntryPoint, "pass" | "FAIL">>;
}

export function report(input: {
  summaries: Summary[];
  rows: Scored[];
  permissions: PermissionResult[];
  corpus: string;
}): string {
  const out: string[] = [];
  out.push(`### Retrieval eval (${input.corpus})`, "");
  out.push(
    "| Entry point | Questions | recall@5 | recall@10 | MRR@10 | Cite precision | Cite support | Passage support | Answer recall | Section cited | Note chars p50 | Prompt chars p50 | p50 ms | p95 ms |",
  );
  out.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const s of input.summaries) {
    out.push(
      `| ${ENTRY_LABEL[s.entry]} | ${s.n} | ${f2(s.recall5)} | ${f2(s.recall10)} | ${f2(s.mrr)} | ${f2(s.citePrecision)} | ${f2(s.citeSupport)} | ` +
        `${f2(s.passageSupport)} | ${f2(s.answerRecall)} | ${f2(s.sectionCited)} | ${s.noteChars === undefined ? "–" : Math.round(s.noteChars)} | ${s.promptChars === undefined ? "–" : Math.round(s.promptChars)} | ${ms(s.p50)} | ${ms(s.p95)} |`,
    );
  }
  out.push("");
  out.push("recall@10 by kind of question:", "");
  const kinds: GoldKind[] = ["exact", "paraphrase", "multi", "linked", "approved"];
  out.push(`| Entry point | ${kinds.join(" | ")} |`);
  out.push(`| --- | ${kinds.map(() => "---:").join(" | ")} |`);
  for (const s of input.summaries) {
    const cells = kinds.map((k) => {
      const rs = input.rows.filter((r) => r.entry === s.entry && r.question.kind === k);
      return `${f2(mean(rs.map((r) => r.r10)))} (${rs.length})`;
    });
    out.push(`| ${ENTRY_LABEL[s.entry]} | ${cells.join(" | ")} |`);
  }
  out.push("");
  out.push("MRR@10 by kind of question:", "");
  out.push(`| Entry point | ${kinds.join(" | ")} |`);
  out.push(`| --- | ${kinds.map(() => "---:").join(" | ")} |`);
  for (const s of input.summaries) {
    const cells = kinds.map((k) => f2(mean(input.rows.filter((r) => r.entry === s.entry && r.question.kind === k).map((r) => r.rr))));
    out.push(`| ${ENTRY_LABEL[s.entry]} | ${cells.join(" | ")} |`);
  }
  out.push("");
  out.push("Permission regression cases (the page must never be retrieved or cited):", "");
  out.push("| Case | Web | MCP | Ask | Chunks | Vectors |");
  out.push("| --- | --- | --- | --- | --- | --- |");
  for (const p of input.permissions) {
    const c = (e: EntryPoint) => p.cells[e] ?? "n/a";
    out.push(`| ${p.id} ${p.label} | ${c("web")} | ${c("mcp")} | ${c("ask")} | ${c("chunks")} | ${c("vectors")} |`);
  }
  out.push("");
  out.push(
    "Ask retrieval sends at most 6 sources plus up to 3 pages they link to, so its recall@10 is recall over every source sent. " +
      "Recall counts facts: a two-page answer with one page found scores 0.5. " +
      "Cite precision = cited pages that are gold pages / all cited pages; cite support = share of each answer's facts that a cited source's text states " +
      "(all of it); passage support = the same over the cited passages' text only; answer recall = share of each question's facts the answer itself states; " +
      "section cited = share of the questions that name a section whose citations name that section; prompt chars = characters sent to the model per ask, every call. " +
      "Latency is in-process (no network), per request.",
  );
  return out.join("\n");
}

/** Per-question misses, for a reader looking at what to fix next. */
export function misses(rows: Scored[]): string {
  const lines = ["| Question | Kind | Missed by (recall@10 < 1) |", "| --- | --- | --- |"];
  const ids = [...new Set(rows.map((r) => r.question.id))];
  for (const id of ids) {
    const rs = rows.filter((r) => r.question.id === id && r.r10 < 1);
    if (rs.length) lines.push(`| ${id} ${rs[0].question.question} | ${rs[0].question.kind} | ${rs.map((r) => r.entry).join(", ")} |`);
  }
  return lines.join("\n");
}
