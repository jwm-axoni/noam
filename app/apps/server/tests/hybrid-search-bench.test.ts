import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chunkReadingsFor } from "../src/index/chunk-search.js";
import { createHashedEmbedder } from "../src/index/embedders/hashed.js";
import { updateEmbeddingSettings, type EmbedderFactory } from "../src/index/embedding-settings.js";
import { hybridSearch } from "../src/index/hybrid-search.js";
import { ensureVectorIndex, pgvectorAvailable, vectorExpr, vectorIndexName, vectorLiteral } from "../src/index/vector-index.js";
import { signUp } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Opt-in latency benchmark for hybrid retrieval (issue #202) on a synthetic
 * 10,000-page workspace in Postgres. Not part of `pnpm test`:
 *
 *   HYBRID_BENCH=1 pnpm run bench:hybrid           (wipes the test DB)
 *   HYBRID_BENCH_PAGES=20000 HYBRID_BENCH_REPORT=/tmp/bench.md …
 *
 * Pages are three passages of words drawn from a fixed vocabulary (seeded, so
 * every run builds the same workspace), embedded by the hashed stand-in at the
 * built-in model's size (384), and written straight into the passage index
 * with the HNSW index built. A member reads every page. Each mode runs the
 * same queries after a warm-up; latency is wall time per call, in process.
 */

const RUN = process.env.HYBRID_BENCH === "1";
const PAGES = Number(process.env.HYBRID_BENCH_PAGES ?? 10_000);
const QUERIES = 60;
const DIM = 384;

const standIn: EmbedderFactory = (spec) => createHashedEmbedder({ dim: spec.dim, adapter: spec.adapter, model: spec.model });

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
/** Topic words, then a long tail of made-up ones: pages draw them Zipf-like, as real text does. */
const TOPICS = (
  "budget travel leave salary laptop vendor invoice contract renewal discount partner margin quote approval review " +
  "policy holiday office desk badge phishing password release sprint roadmap migration warehouse beta crash rate " +
  "onboarding glossary expense receipt hotel flight train card limit signing authority payroll benefit pension " +
  "insurance security incident escalation customer churn pipeline forecast region lead routing accrual close calendar " +
  "deadline template checklist meeting retro planning hiring referral bonus interview offer contractor equipment " +
  "shipping license subscription audit compliance privacy retention backup restore outage monitoring alert"
).split(" ");
const VOCAB = [...TOPICS, ...Array.from({ length: 20_000 }, (_, i) => `term${i}`)];
/** Zipf(1) over VOCAB by inverse transform on the harmonic sums. */
const CUM = (() => {
  const out: number[] = [];
  let acc = 0;
  for (let r = 1; r <= VOCAB.length; r++) out.push((acc += 1 / r));
  return out.map((x) => x / acc);
})();
function zipfWord(u: number): string {
  let lo = 0;
  let hi = CUM.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (CUM[mid] < u) lo = mid + 1;
    else hi = mid;
  }
  return VOCAB[lo];
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};

describe.skipIf(!RUN)("hybrid search latency (opt-in)", () => {
  let org = "";
  let vault = "";
  let userId = "";
  let fingerprint = "";
  const report: string[] = [];

  beforeAll(async () => {
    await resetDb();
    const owner = await signUp(`bench-${randomUUID()}@bench.test`);
    userId = owner.userId;
    org = await seedOrg("Bench", `bench-${randomUUID()}`);
    await seedMember(org, owner.userId, "member");
    await seedVaultGrant(org, "view");
    vault = await seedVault(org);
    const view = (await updateEmbeddingSettings(org, { enabled: true, adapter: "local" }, "bench")).view as { fingerprint: string };
    fingerprint = view.fingerprint;
    const embedder = standIn({ adapter: "local", model: "Xenova/all-MiniLM-L6-v2", baseUrl: null, apiKey: null, dim: DIM });
    expect(embedder.id).toBe(fingerprint);

    const rand = rng(202);
    const words = (n: number) => Array.from({ length: n }, () => zipfWord(rand())).join(" ");
    const BATCH = 500;
    for (let start = 0; start < PAGES; start += BATCH) {
      const ids: string[] = [];
      const paths: string[] = [];
      const c: { doc: string[]; id: string[]; ord: number[]; head: string[]; text: string[]; emb: string[] } = {
        doc: [], id: [], ord: [], head: [], text: [], emb: [],
      };
      for (let i = start; i < Math.min(PAGES, start + BATCH); i++) {
        const id = randomUUID();
        const title = `Page ${i} ${words(2)}`;
        ids.push(id);
        paths.push(`Bench/${title}.md`);
        for (let o = 0; o < 3; o++) {
          c.doc.push(id);
          c.id.push(`h:${i}-${o}`);
          c.ord.push(o);
          c.head.push(`${title} › Section ${o}`);
          c.text.push(words(60));
        }
      }
      const vecs = await embedder.embed(c.head.map((h, i) => `${h}\n\n${c.text[i]}`));
      for (const v of vecs) c.emb.push(JSON.stringify(v));
      await pool.query(
        `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id) SELECT u.id, $1, NULL, NULL, u.p, u.id
           FROM unnest($2::text[], $3::text[]) AS u(id, p)`,
        [vault, ids, paths],
      );
      await pool.query(
        `INSERT INTO note_chunks (doc_id, reading, chunk_id, vault_id, revision, ordinal, heading_path, text, content_hash,
                                  start_offset, end_offset, embedding, embedder_id, embedding_state)
         SELECT u.doc, 'live', u.id, $1, 'r-' || u.doc, u.ord, u.head, u.text, md5(u.text), 0, 0, u.emb::jsonb, $2, 'embedded'
           FROM unnest($3::text[], $4::text[], $5::int[], $6::text[], $7::text[], $8::text[]) AS u(doc, id, ord, head, text, emb)`,
        [vault, fingerprint, c.doc, c.id, c.ord, c.head, c.text, c.emb],
      );
      await pool.query(
        `INSERT INTO note_chunk_state (doc_id, reading, vault_id, revision, title, chunker_version, chunk_count)
         SELECT id, 'live', $1, 'r-' || id, 'x', 1, 3 FROM unnest($2::text[]) AS u(id)`,
        [vault, ids],
      );
    }
    // Every chunk is embedded by the active embedder: what the worker would leave.
    await pool.query("UPDATE embedding_settings SET reembed_required = false WHERE org_id = $1", [org]);
    await pool.query("ANALYZE note_chunks");
    await pool.query("ANALYZE notes");
    if (await pgvectorAvailable()) expect(await ensureVectorIndex(fingerprint, DIM)).toBe(true);
  }, 1_800_000);

  afterAll(async () => {
    const text = report.join("\n");
    process.stdout.write(`\n${text}\n`);
    if (process.env.HYBRID_BENCH_REPORT) writeFileSync(process.env.HYBRID_BENCH_REPORT, `${text}\n`);
    await resetDb();
  });

  it(
    `p50 / p95 over ${PAGES} pages`,
    async () => {
      const rand = rng(7);
      // A topic word and two from the middle of the tail, like a typed question's content words.
      const queries = Array.from({ length: QUERIES }, () =>
        [TOPICS[Math.floor(rand() * TOPICS.length)], `term${100 + Math.floor(rand() * 2000)}`, `term${100 + Math.floor(rand() * 2000)}`].join(" "),
      );
      const pgv = await pgvectorAvailable();
      const modes: Array<{ name: string; run: (q: string) => Promise<unknown> }> = [
        {
          name: "readable set (`chunkReadingsFor`)",
          run: (q) => chunkReadingsFor(userId, vault).then(() => q),
        },
        {
          name: "hybrid, keyword only (meaning search off)",
          run: async (q) => {
            const { live, approved } = await chunkReadingsFor(userId, vault);
            // A workspace with no embedding settings: the vector side is off.
            const r = await hybridSearch({ orgId: "no-such-org", vaultId: vault, query: q, k: 10, live, approved });
            expect(r.vector).toBe("disabled");
            return r;
          },
        },
      ];
      if (pgv) {
        modes.push(
          {
            name: "hybrid, vector side exact scan",
            run: async (q) => {
              const { live, approved } = await chunkReadingsFor(userId, vault);
              const r = await hybridSearch({ orgId: org, vaultId: vault, query: q, k: 10, live, approved, factory: standIn, strategy: "exact" });
              expect(r.strategy).toBe("exact");
              return r;
            },
          },
          {
            name: "hybrid, vector side HNSW iterative scan (`auto` at this size)",
            run: async (q) => {
              const { live, approved } = await chunkReadingsFor(userId, vault);
              const r = await hybridSearch({ orgId: org, vaultId: vault, query: q, k: 10, live, approved, factory: standIn });
              expect(r.strategy).toBe("ann");
              return r;
            },
          },
          {
            name: "hybrid, approved-first (the MCP / Ask path), HNSW",
            run: async (q) => {
              const { live, approved } = await chunkReadingsFor(userId, vault);
              const r = await hybridSearch({ orgId: org, vaultId: vault, query: q, k: 10, live, approved, approvedFirst: true, factory: standIn });
              expect(r.strategy).toBe("ann");
              return r;
            },
          },
        );
      }
      report.push(`### Hybrid search latency, ${PAGES} pages (${PAGES * 3} passages, ${DIM}-dim vectors)`, "");
      report.push(`pgvector ${pgv ? "on" : "off"}; ${QUERIES} queries per mode after 5 warm-up calls; each call includes the readable-set lookup unless noted.`, "");
      report.push("| Mode | p50 ms | p95 ms |", "| --- | ---: | ---: |");
      for (const m of modes) {
        for (const q of queries.slice(0, 5)) await m.run(q);
        const ms: number[] = [];
        for (const q of queries) {
          const t0 = performance.now();
          await m.run(q);
          ms.push(performance.now() - t0);
        }
        report.push(`| ${m.name} | ${pct(ms, 50).toFixed(1)} | ${pct(ms, 95).toFixed(1)} |`);
      }
      if (pgv) {
        // The index scan really is an index scan.
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
          const [q] = await standIn({ adapter: "local", model: "x", baseUrl: null, apiKey: null, dim: DIM }).embed([queries[0]]);
          const expr = vectorExpr(DIM, "c");
          const { rows } = await client.query<{ "QUERY PLAN": string }>(
            `EXPLAIN SELECT c.doc_id FROM note_chunks c
              WHERE c.embedder_id = '${fingerprint}' AND c.vault_id = $1 AND c.embedding_state = 'embedded'
              ORDER BY ${expr} <=> $2::halfvec(${DIM}) LIMIT 40`,
            [vault, vectorLiteral(q)],
          );
          await client.query("COMMIT");
          const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
          expect(plan).toContain(vectorIndexName(fingerprint));
          report.push("", `ANN plan: \`${rows[0]["QUERY PLAN"].trim()}\` … uses \`${vectorIndexName(fingerprint)}\`.`);
        } finally {
          client.release();
        }
      }
    },
    1_800_000,
  );
});
