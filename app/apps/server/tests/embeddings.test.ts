import { randomUUID } from "node:crypto";
import type { Server } from "@hocuspocus/server";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordApproval } from "../src/approvals/store.js";
import { config } from "../src/config.js";
import { createApp } from "../src/http/app.js";
import { chunkReadingsFor } from "../src/index/chunk-search.js";
import { searchChunkVectors } from "../src/index/chunk-vector-search.js";
import { createHashedEmbedder } from "../src/index/embedders/hashed.js";
import { createOpenAiEmbedder } from "../src/index/embedders/openai.js";
import { EmbedderError, fingerprintOf } from "../src/index/embedders/types.js";
import { decryptKey, updateEmbeddingSettings, type EmbedderFactory } from "../src/index/embedding-settings.js";
import { embeddingStatus } from "../src/index/embedding-status.js";
import { createEmbeddingWorker, readEmbeddingPolicyKey, type EmbeddingWorkerOptions } from "../src/index/embedding-worker.js";
import { ensureVectorIndex, pgvectorAvailable, resetPgvectorCache, vectorIndexName } from "../src/index/vector-index.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { createServiceIdentity, mintServiceToken } from "../src/mcp/service-tokens.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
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
 * Meaning search (issue #201): the admin settings and their routes, the
 * embedding worker (lease, batches, backoff, egress, re-embed, purge), vector
 * search over the passage index, and the MCP health tool. Every embedder here
 * is the hashed stand-in, so nothing is downloaded or called. Runs with and
 * without pgvector: the vector-search assertions follow `pgvectorAvailable()`.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}
const docWriter = createDocWriter(serverWithNoLiveDocs());
const app = createApp(testAppDeps({ docWriter }));

async function http(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: res.status, body: json, text };
}

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown> = {}) {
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

/** The worker's stand-in: hashed vectors under the configured embedder's own name and size. */
const standIn: EmbedderFactory = (spec) =>
  createHashedEmbedder({
    dim: spec.dim,
    adapter: spec.adapter,
    model: spec.model,
    baseUrl: spec.baseUrl,
    isExternal: spec.adapter === "openai",
  });

/** A stand-in that records every text it was sent. */
function recording(): { factory: EmbedderFactory; sent: string[] } {
  const sent: string[] = [];
  const factory: EmbedderFactory = (spec) => {
    const inner = standIn(spec);
    return { ...inner, embed: async (texts: string[]) => (sent.push(...texts), inner.embed(texts)) };
  };
  return { factory, sent };
}

const workers: Array<ReturnType<typeof createEmbeddingWorker>> = [];
function worker(opts: EmbeddingWorkerOptions = {}) {
  const w = createEmbeddingWorker({
    workerId: `w-${randomUUID().slice(0, 8)}`,
    factory: standIn,
    probe: async () => 64,
    batchSize: 8,
    batchPauseMs: 0,
    heartbeat: false,
    ...opts,
  });
  workers.push(w);
  return w;
}

const LOCAL_FP = "local:Xenova/all-MiniLM-L6-v2:384";
const BGE_FP = "local:Xenova/bge-small-en-v1.5:384";

const filler = (topic: string) =>
  Array.from({ length: 5 }, (_, i) => `Line ${i} about ${topic} with enough words to read like a policy page.`).join(" ");
const LEAVE = [
  "# Leave policy",
  "",
  `Intro. ${filler("the basics")}`,
  "",
  "## Parental leave",
  "",
  `New parents get sixteen weeks. ${filler("parental leave")}`,
  "",
  "## Sick leave",
  "",
  `Sick days are unlimited. ${filler("sick days")}`,
  "",
].join("\n");
const SALARY = "# Salary bands\n\nThe confidential salary bands for engineers are listed here. Band four pays the most.\n";

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@embed.test`, undefined, "Olive Owner");
  const admin = await signUp(`admin-${randomUUID()}@embed.test`, undefined, "Ada Admin");
  const member = await signUp(`member-${randomUUID()}@embed.test`, undefined, "Mo Member");
  const outsider = await signUp(`outsider-${randomUUID()}@embed.test`);
  const org = await seedOrg("Embeddings", `embed-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const note = async (relPath: string, text: string, folderId: string | null = null) => {
    const id = await seedNote(vault, folderId, relPath, owner.userId);
    await pool.query("UPDATE notes SET title = NULL WHERE id = $1", [id]);
    await docWriter.setContent(vault, id, text);
    return id;
  };
  return { owner, admin, member, outsider, org, vault, note };
}

interface ChunkRow {
  doc_id: string;
  chunk_id: string;
  embedding_state: string;
  embedder_id: string | null;
  embedding: number[] | null;
  embedding_error: string | null;
  embedding_next_retry_at: Date | null;
  embedding_attempts: number;
}
async function chunksOf(vault: string, docId?: string): Promise<ChunkRow[]> {
  const { rows } = await pool.query<ChunkRow>(
    `SELECT doc_id, chunk_id, embedding_state, embedder_id, embedding, embedding_error, embedding_next_retry_at, embedding_attempts
       FROM note_chunks WHERE vault_id = $1 AND ($2::text IS NULL OR doc_id = $2) ORDER BY doc_id, reading, ordinal`,
    [vault, docId ?? null],
  );
  return rows;
}

async function turnOn(org: string, patch: Record<string, unknown> = {}, by = "test") {
  return updateEmbeddingSettings(org, { enabled: true, adapter: "local", ...patch }, by);
}

let pgv = false;

describe("meaning search", () => {
  beforeEach(async () => {
    await resetDb();
    resetPgvectorCache();
    pgv = await pgvectorAvailable();
  });
  afterEach(async () => {
    for (const w of workers.splice(0)) await w.stop();
  });
  afterAll(async () => {
    await pool.end();
  });

  describe("admin settings", () => {
    it("owner/admin only: anonymous 401, outsider 404, member 403", async () => {
      const f = await fixture();
      for (const path of [`/orgs/${f.org}/embeddings/settings`, `/orgs/${f.org}/embeddings/status`]) {
        expect((await http(null, "GET", path)).status).toBe(401);
        expect((await http(f.outsider, "GET", path)).status).toBe(404);
        expect((await http(f.member, "GET", path)).status).toBe(403);
        expect((await http(f.admin, "GET", path)).status).toBe(200);
        expect((await http(f.owner, "GET", path)).status).toBe(200);
      }
      expect((await http(f.member, "PUT", `/orgs/${f.org}/embeddings/settings`, { enabled: true, adapter: "local" })).status).toBe(403);
      expect((await http(f.outsider, "PUT", `/orgs/${f.org}/embeddings/settings`, { enabled: true, adapter: "local" })).status).toBe(404);
      const { rows } = await pool.query("SELECT 1 FROM embedding_settings WHERE org_id = $1", [f.org]);
      expect(rows).toEqual([]);

      // A second workspace on the server: the settings stay the workspace admin's,
      // but the status counts every note, so it is a server admin's (as Settings › System's).
      await seedOrg("Another", `embed-other-${randomUUID()}`);
      expect((await http(f.admin, "GET", `/orgs/${f.org}/embeddings/settings`)).status).toBe(200);
      const status = await http(f.admin, "GET", `/orgs/${f.org}/embeddings/status`);
      expect(status.status).toBe(403);
      expect(status.body.error).toBe("system_admin_required");
      const { token } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");
      expect((await mcp(token, "get_index_health")).isError).toBe(true);
    });

    it("starts off with no embedder, and refuses settings that do not hold", async () => {
      const f = await fixture();
      const got = await http(f.admin, "GET", `/orgs/${f.org}/embeddings/settings`);
      expect(got.body).toMatchObject({
        enabled: false,
        adapter: "none",
        model: null,
        hasApiKey: false,
        fingerprint: null,
        pgvectorAvailable: pgv,
        reembedRequired: false,
        vectorsPurgeAfter: null,
      });
      const put = (body: unknown) => http(f.admin, "PUT", `/orgs/${f.org}/embeddings/settings`, body);
      expect((await put({ enabled: true })).body.error).toBe("adapter_required");
      expect((await put({ adapter: "openai", model: "m1" })).body.error).toBe("base_url_required");
      expect((await put({ adapter: "openai", baseUrl: "https://e.test/v1" })).body.error).toBe("model_required");
      expect((await put({ adapter: "openai", baseUrl: "https://u:p@e.test/v1", model: "m1" })).body.error).toBe("credentials_in_url");
      expect((await put({ adapter: "openai", baseUrl: "http://169.254.169.254/v1", model: "m1" })).body.error).toBe("link_local_address");
      expect((await put({ adapter: "local", model: "someone/huge" })).body.error).toBe("unknown_local_model");
      expect((await put({ adapter: "local", baseUrl: "https://e.test/v1" })).body.error).toBe("base_url_not_used");
      expect((await put({ adapter: "openai", baseUrl: "https://e.test/v1", model: "m 1" })).body.error).toBe("invalid_model");
      expect((await put({ adapter: "openai", baseUrl: "https://e.test/v1", model: "m1", dim: 5000 })).body.error).toBe("invalid_dim");
      expect((await put({ adapter: "openai", baseUrl: "https://e.test/v1", model: "m1", apiKey: "short" })).body.error).toBe("invalid_api_key");
      expect((await put({ surprise: 1 })).body.error).toBe("unknown_field");
      expect((await put([1])).status).toBe(400);
      const big = await http(f.admin, "PUT", `/orgs/${f.org}/embeddings/settings`, { model: "x".repeat(9000) });
      expect(big.status).toBe(413);
      // A platform the ONNX runtime has no build for (musl Linux) is told so up front.
      await expect(
        updateEmbeddingSettings(f.org, { adapter: "local" }, "t", { localRuntimeProblem: () => "local_model_unsupported" }),
      ).rejects.toMatchObject({ code: "local_model_unsupported" });
      expect(got.body.localModelSupported).toBe(true);
      expect(got.body.purgeGraceHours).toBe(168);
    });

    it("stores the key encrypted, never returns it, keeps it when other fields change, and audits each change", async () => {
      const f = await fixture();
      const KEY = "test-embed-key-0123456789SECRET";
      const put = (body: unknown) => http(f.admin, "PUT", `/orgs/${f.org}/embeddings/settings`, body);
      const first = await put({ adapter: "openai", baseUrl: "https://embed.example.test/v1", model: "text-embed-3", apiKey: KEY, dim: 64 });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ adapter: "openai", hasApiKey: true, isExternal: true, dim: 64, fingerprint: fingerprintOf("openai", "text-embed-3", 64, "https://embed.example.test/v1") });
      expect(first.text).not.toContain(KEY);
      const { rows } = await pool.query<{ api_key_enc: string }>("SELECT api_key_enc FROM embedding_settings WHERE org_id = $1", [f.org]);
      expect(rows[0].api_key_enc.startsWith("v1:")).toBe(true);
      expect(rows[0].api_key_enc).not.toContain(KEY);
      expect(decryptKey(rows[0].api_key_enc, f.org)).toBe(KEY);
      // Bound to this workspace: the same ciphertext does not open for another.
      expect(decryptKey(rows[0].api_key_enc, "another-org")).toBeNull();

      const second = await put({ enabled: true });
      expect(second.body).toMatchObject({ enabled: true, hasApiKey: true });
      const kept = await pool.query<{ api_key_enc: string }>("SELECT api_key_enc FROM embedding_settings WHERE org_id = $1", [f.org]);
      expect(decryptKey(kept.rows[0].api_key_enc, f.org)).toBe(KEY);
      for (const path of ["settings", "status"]) {
        expect((await http(f.owner, "GET", `/orgs/${f.org}/embeddings/${path}`)).text).not.toContain(KEY);
      }
      const third = await put({ apiKey: null });
      expect(third.body.hasApiKey).toBe(false);

      const audit = await pool.query<{ action: string; summary: string; details: unknown }>(
        "SELECT action, summary, details FROM admin_audit WHERE org_id = $1 ORDER BY id",
        [f.org],
      );
      expect(audit.rows.map((r) => r.action)).toEqual(["embeddings.update", "embeddings.update", "embeddings.update"]);
      expect(audit.rows.map((r) => r.summary)).toEqual([
        "Changed the meaning search embedder to “text-embed-3”",
        "Turned on meaning search with an external endpoint “text-embed-3”",
        "Removed the meaning search API key",
      ]);
      expect(JSON.stringify(audit.rows)).not.toContain(KEY);
    });
  });

  describe("the worker", () => {
    it("embeds nothing until an admin turns it on and picks an embedder, then everything once", async () => {
      const f = await fixture();
      const leave = await f.note("HR/Leave policy.md", LEAVE);
      await f.note("Eng/Salary bands.md", SALARY);
      const rec = recording();
      const w = worker({ factory: rec.factory });
      expect(await w.runOnce()).toBe("idle");
      await updateEmbeddingSettings(f.org, { adapter: "local" }, f.admin.userId);
      expect(await w.runOnce()).toBe("idle");
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending")).toBe(true);
      expect(rec.sent).toEqual([]);

      await turnOn(f.org);
      const status0 = await embeddingStatus(f.org);
      expect(status0).toMatchObject({ enabled: true, semanticReady: false, reembedRequired: true });
      await w.drain();
      const rows = await chunksOf(f.vault);
      expect(rows.length).toBeGreaterThan(3);
      for (const r of rows) {
        expect(r.embedding_state).toBe("embedded");
        expect(r.embedder_id).toBe(LOCAL_FP);
        expect(r.embedding).toHaveLength(384);
      }
      // What the embedder sees: the heading path, then the chunk.
      expect(rec.sent.some((t) => t.startsWith("Leave policy › Parental leave\n\nNew parents get sixteen weeks."))).toBe(true);
      const status = await embeddingStatus(f.org);
      expect(status.chunks).toMatchObject({ total: rows.length, embedded: rows.length, pending: 0, egressBlocked: 0, failed: 0 });
      expect(status.reembedRequired).toBe(false);
      expect(status.progress).toBe(1);
      expect(status.semanticReady).toBe(pgv);
      expect(status.semanticReason).toBe(pgv ? null : "pgvector_unavailable");
      expect(status.provider).toEqual({ adapter: "local", model: "Xenova/all-MiniLM-L6-v2", dim: 384, fingerprint: LOCAL_FP, isExternal: false });

      // An edit re-queues the changed chunk only; the rest keep their vectors.
      rec.sent.length = 0;
      await docWriter.setContent(f.vault, leave, LEAVE.replace("Sick days are unlimited.", "Sick days are capped at ten."));
      const after = await chunksOf(f.vault, leave);
      expect(after.filter((c) => c.embedding_state === "pending")).toHaveLength(1);
      await w.drain();
      expect(rec.sent).toHaveLength(1);
      expect(rec.sent[0]).toContain("capped at ten");
      expect((await chunksOf(f.vault)).every((c) => c.embedding_state === "embedded")).toBe(true);
    });

    it("learns an endpoint's size when the admin left it unset, before storing anything", async () => {
      const f = await fixture();
      await f.note("A.md", SALARY);
      let probes = 0;
      const w = worker({ probe: async () => (probes++, 48) });
      await updateEmbeddingSettings(f.org, { enabled: true, adapter: "openai", baseUrl: "https://e.test/v1", model: "m-small" }, "t");
      expect((await embeddingStatus(f.org)).semanticReason).toBe("dimension_unknown");
      await w.drain();
      expect(probes).toBe(1);
      const s = await embeddingStatus(f.org);
      const fp = fingerprintOf("openai", "m-small", 48, "https://e.test/v1");
      expect(fp).toMatch(/^openai:m-small:48@[0-9a-f]{12}$/);
      expect(s.provider).toMatchObject({ dim: 48, fingerprint: fp });
      const rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedder_id === fp && r.embedding!.length === 48)).toBe(true);
    });

    it("a model change clears every old vector and search stays keyword-only until the re-embed is done", async () => {
      const f = await fixture();
      const leave = await f.note("Leave policy.md", LEAVE);
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await worker().drain();
      const total = (await chunksOf(f.vault)).length;

      const change = await updateEmbeddingSettings(f.org, { model: "Xenova/bge-small-en-v1.5" }, f.admin.userId);
      expect(change.cleared).toBe(total);
      expect(change.view).toMatchObject({ fingerprint: BGE_FP, reembedRequired: true });
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedder_id === null && c.embedding_state === "pending")).toBe(true);
      const { live } = await chunkReadingsFor(f.member.userId, f.vault);
      const search = () => searchChunkVectors({ orgId: f.org, vaultId: f.vault, query: "parental leave weeks", k: 5, live, factory: standIn });
      expect((await search()).off).toBe(pgv ? "reembed_in_progress" : "pgvector_unavailable");

      // Half way: still keyword-only, never a mix of two models.
      await worker({ batchSize: 2, maxBatches: 1 }).runOnce();
      const half = await chunksOf(f.vault);
      expect(half.some((c) => c.embedder_id === BGE_FP)).toBe(true);
      expect(half.some((c) => c.embedding_state === "pending")).toBe(true);
      expect((await search()).hits).toEqual([]);
      expect((await embeddingStatus(f.org)).semanticReady).toBe(false);

      await worker().drain();
      expect((await chunksOf(f.vault)).every((c) => c.embedder_id === BGE_FP)).toBe(true);
      expect((await embeddingStatus(f.org)).reembedRequired).toBe(false);
      if (pgv) {
        const { hits, off } = await search();
        expect(off).toBeNull();
        expect(hits[0].docId).toBe(leave);
      }
    });

    it("at startup, a vector of another embedder is cleared and re-embedded", async () => {
      const f = await fixture();
      const doc = await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await worker().drain();
      // As if the model had changed while this server was down.
      await pool.query("UPDATE note_chunks SET embedder_id = 'local:old-model:384' WHERE doc_id = $1", [doc]);
      await pool.query("UPDATE embedding_settings SET reembed_required = false WHERE org_id = $1", [f.org]);
      const w = worker();
      await w.runOnce();
      const rows = await chunksOf(f.vault, doc);
      expect(rows.every((r) => r.embedder_id === LOCAL_FP && r.embedding_state === "embedded")).toBe(true);
      expect((await embeddingStatus(f.org)).reembedRequired).toBe(false);
    });

    it("turning it off stops embedding and deletes the vectors after the grace period; on again before then keeps them", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await worker().drain();
      const off = await updateEmbeddingSettings(f.org, { enabled: false }, "t");
      const purgeAt = new Date(off.view.vectorsPurgeAfter!).getTime();
      expect(purgeAt - Date.now()).toBeGreaterThan((config.embeddingsPurgeGraceHours - 1) * 3_600_000);
      const later = await f.note("Later.md", "# Later\n\nWritten while meaning search was off.\n");
      const rec = recording();
      await worker({ factory: rec.factory }).drain();
      expect(rec.sent).toEqual([]);
      expect((await chunksOf(f.vault, later)).every((c) => c.embedding === null)).toBe(true);
      expect((await chunksOf(f.vault)).filter((c) => c.embedding !== null).length).toBeGreaterThan(0);

      // Back on within the grace period: nothing lost, only the new page is embedded.
      const on = await turnOn(f.org);
      expect(on.view.vectorsPurgeAfter).toBeNull();
      expect(on.cleared).toBe(0);
      await worker({ factory: rec.factory }).drain();
      expect(rec.sent).toHaveLength(1);
      expect(rec.sent[0]).toContain("Written while meaning search was off");

      // Off with no grace: the next pass deletes every vector.
      await updateEmbeddingSettings(f.org, { enabled: false }, "t", { purgeGraceHours: 0 });
      await worker().runOnce();
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedder_id === null)).toBe(true);
      expect((await embeddingStatus(f.org)).vectorsPurgeAfter).toBeNull();
    });

    it("a rate limit backs the workspace off and the chunks retry; a wrong key waits for the settings", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      let mode: "rate" | "auth" | "ok" = "rate";
      const flaky: EmbedderFactory = (spec) => {
        const inner = standIn(spec);
        return {
          ...inner,
          embed: async (texts: string[]) => {
            if (mode === "rate") throw new EmbedderError("rate_limited", 429);
            if (mode === "auth") throw new EmbedderError("unauthorized", 401);
            return inner.embed(texts);
          },
        };
      };
      const w = worker({ factory: flaky });
      expect(await w.runOnce()).toBe("backoff");
      let rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedding_state === "failed" && r.embedding_attempts === 1 && r.embedding_error === "rate_limited")).toBe(true);
      expect(rows.every((r) => r.embedding_next_retry_at!.getTime() > Date.now())).toBe(true);
      const job = await pool.query<{ next_run_at: Date; backoff_count: number }>(
        "SELECT next_run_at, backoff_count FROM embedding_jobs WHERE org_id = $1",
        [f.org],
      );
      expect(job.rows[0].next_run_at.getTime()).toBeGreaterThan(Date.now());
      expect(job.rows[0].backoff_count).toBe(1);
      // Backed off: nothing is claimed until the time passes.
      expect(await w.runOnce()).toBe("idle");
      const st = await embeddingStatus(f.org);
      expect(st.chunks.failed).toBe(rows.length);
      expect(st.chunks.retrying).toBe(rows.length);
      expect(st.lastError).toBe("rate_limited");

      // Time passes; now the key is wrong: recorded once on the settings, chunks untouched.
      await pool.query("UPDATE embedding_jobs SET next_run_at = now() WHERE org_id = $1", [f.org]);
      await pool.query("UPDATE note_chunks SET embedding_next_retry_at = now() WHERE vault_id = $1", [f.vault]);
      mode = "auth";
      expect(await w.runOnce()).toBe("settings_error");
      rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedding_attempts === 1)).toBe(true);
      expect((await embeddingStatus(f.org)).lastError).toBe("unauthorized");

      // A settings change starts everything over.
      mode = "ok";
      await updateEmbeddingSettings(f.org, { apiKey: "test-embed-key-new-123456" }, "t");
      expect((await embeddingStatus(f.org)).lastError).toBeNull();
      await w.drain();
      rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedding_state === "embedded" && r.embedding_attempts === 0 && r.embedding_error === null)).toBe(true);
    });

    it("gives up on a chunk after its attempts, until the settings change", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      const refusing: EmbedderFactory = (spec) => ({ ...standIn(spec), embed: async () => Promise.reject(new EmbedderError("bad_request", 400)) });
      const w = worker({ factory: refusing, maxAttempts: 2 });
      await w.runOnce();
      await pool.query("UPDATE note_chunks SET embedding_next_retry_at = now() WHERE vault_id = $1", [f.vault]);
      await w.runOnce();
      const rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedding_state === "failed" && r.embedding_attempts === 2 && r.embedding_next_retry_at === null)).toBe(true);
      expect(await w.runOnce()).toBe("idle");
      await updateEmbeddingSettings(f.org, { model: "Xenova/bge-small-en-v1.5" }, "t");
      expect((await chunksOf(f.vault)).every((r) => r.embedding_state === "pending" && r.embedding_attempts === 0)).toBe(true);
    });
  });

  describe("egress", () => {
    async function managedFixture() {
      const f = await fixture();
      const hr = await seedFolder(f.vault, null, "HR", "HR", f.owner.userId);
      await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, f.org, f.owner.userId]);
      const managed = await f.note("HR/Salary bands.md", SALARY, hr);
      const open = await f.note("Leave policy.md", LEAVE);
      return { ...f, hr, managed, open };
    }
    const openAiOn = (org: string) =>
      updateEmbeddingSettings(org, { enabled: true, adapter: "openai", baseUrl: "https://embed.example.test/v1", model: "acme-embed", dim: 64 }, "t");

    it("an external embedder never receives a managed page whose space does not allow its model", async () => {
      const f = await managedFixture();
      await openAiOn(f.org);
      const rec = recording();
      const w = worker({ factory: rec.factory });
      await w.drain();
      expect(rec.sent.some((t) => t.includes("salary bands"))).toBe(false);
      const managed = await chunksOf(f.vault, f.managed);
      expect(managed.every((c) => c.embedding_state === "egress_blocked" && c.embedding === null && c.embedding_error === "model_not_approved")).toBe(true);
      expect((await chunksOf(f.vault, f.open)).every((c) => c.embedding_state === "embedded")).toBe(true);
      const audit = await pool.query(
        "SELECT actor_kind, actor_id, action, destination, doc_ids, managed_folder_ids, outcome, reason FROM egress_audit WHERE org_id = $1",
        [f.org],
      );
      expect(audit.rows).toEqual([
        {
          actor_kind: "system",
          actor_id: "embedding_worker",
          action: "embed",
          destination: "model:acme-embed",
          doc_ids: [f.managed],
          managed_folder_ids: [f.hr],
          outcome: "refused",
          reason: "model_not_approved",
        },
      ]);
      expect(JSON.stringify(audit.rows)).not.toContain("salary");
      const st = await embeddingStatus(f.org);
      expect(st.chunks.egressBlocked).toBe(managed.length);
      expect(st.progress).toBe(1);
      // Readiness is not held up by a page that may never go.
      expect(st.reembedRequired).toBe(false);

      // No spinning: another pass sends nothing and audits nothing new.
      rec.sent.length = 0;
      expect(await w.runOnce()).toBe("idle");
      expect(rec.sent).toEqual([]);
      expect((await pool.query("SELECT 1 FROM egress_audit WHERE org_id = $1", [f.org])).rowCount).toBe(1);

      // The admin approves the model: the next pass sends the page, audited as allowed.
      await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'acme-embed')", [f.org]);
      await w.drain();
      expect((await chunksOf(f.vault, f.managed)).every((c) => c.embedding_state === "embedded")).toBe(true);
      expect(rec.sent.some((t) => t.includes("salary bands"))).toBe(true);
      const allowed = await pool.query("SELECT outcome FROM egress_audit WHERE org_id = $1 ORDER BY id", [f.org]);
      expect(allowed.rows.map((r) => r.outcome)).toEqual(["refused", "allowed"]);

      // A space can only narrow: its own list without the model blocks it again.
      await pool.query("UPDATE managed_folders SET allowed_models = ARRAY['another-model'] WHERE folder_id = $1", [f.hr]);
      await docWriter.setContent(f.vault, f.managed, SALARY.replace("Band four", "Band five"));
      rec.sent.length = 0;
      await w.drain();
      expect(rec.sent.some((t) => t.includes("Band five"))).toBe(false);
      expect((await chunksOf(f.vault, f.managed)).some((c) => c.embedding_state === "egress_blocked")).toBe(true);
    });

    it("the built-in model runs on the server: managed pages are embedded and nothing is audited", async () => {
      const f = await managedFixture();
      await turnOn(f.org);
      await worker().drain();
      expect((await chunksOf(f.vault)).every((c) => c.embedding_state === "embedded")).toBe(true);
      expect((await pool.query("SELECT 1 FROM egress_audit WHERE org_id = $1", [f.org])).rowCount).toBe(0);
    });
  });

  describe("the lease and its fences", () => {
    /** An embedder whose next call waits until `release()`; `entered` resolves when it is waiting. */
    function gated() {
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const inside = new Promise<void>((r) => (entered = r));
      const factory: EmbedderFactory = (spec) => {
        const inner = standIn(spec);
        return {
          ...inner,
          embed: async (texts: string[]) => {
            entered();
            await gate;
            return inner.embed(texts);
          },
        };
      };
      return { factory, release, inside };
    }

    it("one worker per workspace; a worker that lost its lease writes nothing; an expired lease is taken over", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      const g = gated();
      const a = worker({ factory: g.factory });
      const running = a.runOnce();
      await g.inside;
      const b = worker();
      expect(await b.runOnce()).toBe("idle");
      // Another instance took the workspace over (A's lease ran out while it hung).
      await pool.query("UPDATE embedding_jobs SET lease_owner = 'another-instance' WHERE org_id = $1", [f.org]);
      g.release();
      expect(await running).toBe("lost_lease");
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null)).toBe(true);

      // That instance died: once its lease expires, B takes the workspace over.
      expect(await b.runOnce()).toBe("idle");
      await pool.query("UPDATE embedding_jobs SET lease_expires_at = now() - interval '1 second' WHERE org_id = $1", [f.org]);
      await b.drain();
      expect((await chunksOf(f.vault)).every((c) => c.embedding_state === "embedded")).toBe(true);
    });

    it("a settings change mid-batch, or an edit of the chunk, means the stale vector is never written", async () => {
      const f = await fixture();
      const doc = await f.note("Leave policy.md", LEAVE);
      await turnOn(f.org);
      const g1 = gated();
      const a = worker({ factory: g1.factory, batchSize: 50 });
      const first = a.runOnce();
      await g1.inside;
      await updateEmbeddingSettings(f.org, { model: "Xenova/bge-small-en-v1.5" }, "t");
      g1.release();
      await first;
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null)).toBe(true);

      const g2 = gated();
      const b = worker({ factory: g2.factory, batchSize: 50, maxBatches: 1 });
      const second = b.runOnce();
      await g2.inside;
      await docWriter.setContent(f.vault, doc, LEAVE.replace("Sick days are unlimited.", "Sick days are capped at ten."));
      g2.release();
      await second;
      const rows = await chunksOf(f.vault, doc);
      const changed = rows.filter((r) => r.embedding_state !== "embedded");
      expect(changed).toHaveLength(1);
      expect(changed[0].embedding).toBeNull();
      expect(rows.filter((r) => r.embedding_state === "embedded").every((r) => r.embedder_id === BGE_FP)).toBe(true);
    });

    it("an old embedder's last failure never marks the chunks a model switch started over", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const inside = new Promise<void>((r) => (entered = r));
      const failing: EmbedderFactory = (spec) => ({
        ...standIn(spec),
        embed: async () => {
          entered();
          await gate;
          throw new EmbedderError("bad_request", 400);
        },
      });
      const a = worker({ factory: failing, maxAttempts: 1 });
      const running = a.runOnce();
      await inside;
      await updateEmbeddingSettings(f.org, { model: "Xenova/bge-small-en-v1.5" }, "t");
      release();
      await running;
      const rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedding_state === "pending" && r.embedding_attempts === 0 && r.embedding_error === null)).toBe(true);
    });

    it("a worker whose lease expired writes nothing, even before another worker takes over", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      const g = gated();
      const a = worker({ factory: g.factory });
      const running = a.runOnce();
      await g.inside;
      // Still this worker's name on the lease, but its time is up.
      await pool.query("UPDATE embedding_jobs SET lease_expires_at = now() - interval '1 second' WHERE org_id = $1", [f.org]);
      g.release();
      expect(await running).toBe("lost_lease");
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending")).toBe(true);
    });

    it("switching off or to another endpoint between two batches sends nothing more to the old one", async () => {
      const f = await fixture();
      await f.note("Leave policy.md", LEAVE);
      const A = "https://old-embed.example.test/v1";
      const B = "https://new-embed.example.test/v1";
      await updateEmbeddingSettings(f.org, { enabled: true, adapter: "openai", baseUrl: A, model: "m", dim: 64 }, "t");
      const calls: string[] = [];
      let change: (() => Promise<unknown>) | null = null;
      let changed: Promise<unknown> = Promise.resolve();
      const counting: EmbedderFactory = (spec) => {
        const inner = standIn(spec);
        return {
          ...inner,
          embed: async (texts: string[]) => {
            calls.push(spec.baseUrl!);
            const run = change;
            change = null;
            // The change lands DURING the pause after this batch is written, not during the call.
            if (run) changed = new Promise((r) => setTimeout(r, 40)).then(run);
            return inner.embed(texts);
          },
        };
      };
      const paced = () => worker({ factory: counting, batchSize: 1, maxBatches: 10, batchPauseMs: 250 });
      // Off during the pause: the first batch was A's last.
      change = () => updateEmbeddingSettings(f.org, { enabled: false }, "t");
      await paced().drain();
      await changed;
      expect(calls).toEqual([A]);
      expect((await chunksOf(f.vault)).filter((c) => c.embedding_state === "embedded")).toHaveLength(1);

      // On again, then switched to B during the next pause: A gets that one batch and no more.
      await updateEmbeddingSettings(f.org, { enabled: true }, "t");
      change = () => updateEmbeddingSettings(f.org, { baseUrl: B }, "t");
      await paced().drain();
      await changed;
      expect(calls.filter((u) => u === A)).toHaveLength(2);
      expect(calls.slice(2).every((u) => u === B)).toBe(true);
      // B learned its size (the stand-in probe answers 64) and embedded everything.
      const fpB = fingerprintOf("openai", "m", 64, B);
      expect((await chunksOf(f.vault)).every((c) => c.embedder_id === fpB && c.embedding_state === "embedded")).toBe(true);
    });
  });

  describe("fix round 2: one check per request, locks, the release fence", () => {
    /** Wait until some backend is blocked on a lock while running a statement matching `pattern`. */
    async function blockedOn(pattern: string) {
      for (let i = 0; i < 200; i++) {
        const { rows } = await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $1 AND pid <> pg_backend_pid()`,
          [`%${pattern}%`],
        );
        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`nothing blocked on ${pattern}`);
    }
    function gate() {
      let open!: () => void;
      let entered!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      const inside = new Promise<void>((r) => (entered = r));
      return { open, entered, opened, inside };
    }

    it("a switch during the first request of a big batch sends no second request to the old endpoint", async () => {
      const f = await fixture();
      await f.note("Leave policy.md", LEAVE);
      await f.note("Salary bands.md", SALARY);
      expect((await chunksOf(f.vault)).length).toBeGreaterThan(2);
      const A = "https://old-embed.example.test/v1";
      const B = "https://new-embed.example.test/v1";
      await updateEmbeddingSettings(f.org, { enabled: true, adapter: "openai", baseUrl: A, model: "m", dim: 64 }, "t");
      const posts: string[] = [];
      const g = gate();
      const vectors = createHashedEmbedder({ dim: 64 });
      const endpoint = (async (input: RequestInfo | URL, init?: RequestInit) => {
        posts.push(String(input));
        if (posts.length === 1) {
          g.entered();
          await g.opened;
        }
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        const data = (await vectors.embed(body.input)).map((embedding, index) => ({ index, embedding }));
        return new Response(JSON.stringify({ data }), { status: 200 });
      }) as typeof fetch;
      // The real client, two texts per request, behind a fake endpoint; the worker asks for 128 chunks.
      const real: EmbedderFactory = (spec) =>
        createOpenAiEmbedder({
          baseUrl: spec.baseUrl!,
          model: spec.model,
          dim: spec.dim,
          batchSize: 2,
          fetch: endpoint,
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        });
      const running = worker({ factory: real, batchSize: 128 }).runOnce();
      await g.inside;
      await updateEmbeddingSettings(f.org, { baseUrl: B }, "t");
      g.open();
      await running;
      expect(posts.filter((u) => u.startsWith(A))).toHaveLength(1);
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null)).toBe(true);
    });

    it("an old failure waits for a settings change that is resetting the chunks, then writes nothing", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      const g = gate();
      const failing: EmbedderFactory = (spec) => ({
        ...standIn(spec),
        embed: async () => {
          g.entered();
          await g.opened;
          throw new EmbedderError("bad_request", 400);
        },
      });
      const running = worker({ factory: failing, maxAttempts: 1 }).runOnce();
      await g.inside;
      // A settings change in flight: its row locked, the chunks reset, not committed yet.
      const change = await pool.connect();
      try {
        await change.query("BEGIN");
        await change.query("SELECT 1 FROM embedding_settings WHERE org_id = $1 FOR UPDATE", [f.org]);
        await change.query(
          `UPDATE note_chunks SET embedding_state = 'pending', embedding_attempts = 0, embedding_error = NULL
            WHERE vault_id = $1`,
          [f.vault],
        );
        await change.query("UPDATE embedding_settings SET generation = generation + 1 WHERE org_id = $1", [f.org]);
        g.open();
        // The worker's failure write is now waiting on this change.
        await blockedOn("embedding_settings");
        await change.query("COMMIT");
      } finally {
        change.release();
      }
      await running;
      const rows = await chunksOf(f.vault);
      expect(rows.every((r) => r.embedding_state === "pending" && r.embedding_attempts === 0 && r.embedding_error === null)).toBe(true);
    });

    it("a stale 401 after the admin fixed the settings, or after the lease ran out, writes no backoff", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await updateEmbeddingSettings(
        f.org,
        { enabled: true, adapter: "openai", baseUrl: "https://embed.example.test/v1", model: "m", dim: 64, apiKey: "test-wrong-key-1" },
        "t",
      );
      const job = async () =>
        (
          await pool.query<{ due: boolean; backoff_count: number; lease_owner: string | null; last_error: string | null }>(
            `SELECT next_run_at <= now() AS due, backoff_count, lease_owner, last_error FROM embedding_jobs WHERE org_id = $1`,
            [f.org],
          )
        ).rows[0];
      const refusing = (g: ReturnType<typeof gate>): EmbedderFactory => (spec) => ({
        ...standIn(spec),
        embed: async () => {
          g.entered();
          await g.opened;
          throw new EmbedderError("unauthorized", 401);
        },
      });

      // The admin puts in the right key while the old one is being refused.
      const g1 = gate();
      const first = worker({ factory: refusing(g1) }).runOnce();
      await g1.inside;
      await updateEmbeddingSettings(f.org, { apiKey: "test-right-key-2" }, "t");
      g1.open();
      expect(await first).toBe("settings_error");
      expect(await job()).toEqual({ due: true, backoff_count: 0, lease_owner: null, last_error: null });
      expect((await pool.query("SELECT last_error FROM embedding_settings WHERE org_id = $1", [f.org])).rows[0].last_error).toBeNull();

      // The lease runs out while the request hangs: the lease is cleared, no backoff is written.
      const g2 = gate();
      const second = worker({ factory: refusing(g2) }).runOnce();
      await g2.inside;
      await pool.query("UPDATE embedding_jobs SET lease_expires_at = now() - interval '1 second' WHERE org_id = $1", [f.org]);
      g2.open();
      await second;
      expect(await job()).toEqual({ due: true, backoff_count: 0, lease_owner: null, last_error: null });

      // A current refusal still backs off, as before.
      const g3 = gate();
      const third = worker({ factory: refusing(g3) }).runOnce();
      await g3.inside;
      g3.open();
      expect(await third).toBe("settings_error");
      expect(await job()).toMatchObject({ due: false, backoff_count: 1, lease_owner: null, last_error: "unauthorized" });
    });

    it("a chunk whose text changed since the batch was read is never marked egress_blocked by that batch", async () => {
      const f = await fixture();
      const hr = await seedFolder(f.vault, null, "HR", "HR", f.owner.userId);
      await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, f.org, f.owner.userId]);
      const page = (text: string) => `# Salary bands\n\n${text} ^bands\n`;
      const doc = await f.note("HR/Salary bands.md", page("Band four pays the most."), hr);
      const before = await pool.query<{ chunk_id: string }>("SELECT chunk_id FROM note_chunks WHERE doc_id = $1 AND reading = 'live'", [doc]);
      expect(before.rows.map((r) => r.chunk_id)).toContain("b:bands");
      await updateEmbeddingSettings(f.org, { enabled: true, adapter: "openai", baseUrl: "https://embed.example.test/v1", model: "acme-embed", dim: 64 }, "t");
      const rec = recording();
      // The refusal's audit row waits on this lock, between the decision and the mark.
      const hold = await pool.connect();
      let running: Promise<unknown>;
      try {
        await hold.query("BEGIN");
        await hold.query("LOCK TABLE egress_audit IN SHARE MODE");
        running = worker({ factory: rec.factory, maxBatches: 3 }).runOnce();
        await blockedOn("egress_audit");
        // Meanwhile the page stops being managed and its text changes (same ^id, new hash).
        await pool.query("DELETE FROM managed_folders WHERE folder_id = $1", [hr]);
        await docWriter.setContent(f.vault, doc, page("Band five pays the most."));
        await hold.query("COMMIT");
      } finally {
        hold.release();
      }
      await running!;
      const chunk = (await chunksOf(f.vault, doc)).find((c) => c.chunk_id === "b:bands")!;
      expect(chunk.embedding_state).not.toBe("egress_blocked");
      await worker({ factory: rec.factory }).drain();
      expect((await chunksOf(f.vault, doc)).every((c) => c.embedding_state === "embedded")).toBe(true);
      expect(rec.sent.some((t) => t.includes("Band five"))).toBe(true);
    });

    it("a settings change answers on a pool of one connection", async () => {
      const f = await fixture();
      const one = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
      try {
        const change = updateEmbeddingSettings(f.org, { enabled: true, adapter: "local" }, "t", { db: one });
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("stalled on a pool of one")), 5_000));
        const out = (await Promise.race([change, timeout])) as Awaited<typeof change>;
        expect(out.view).toMatchObject({ enabled: true, adapter: "local" });
      } finally {
        await one.end();
      }
    });

    describe("round 3 (#233): the generation, the clock, the policy key and the answer", () => {
      const job = async (org: string) =>
        (
          await pool.query<{ due: boolean; backoff_count: number; lease_owner: string | null; last_error: string | null }>(
            `SELECT next_run_at <= now() AS due, backoff_count, lease_owner, last_error FROM embedding_jobs WHERE org_id = $1`,
            [org],
          )
        ).rows[0];
      const managedOpenAi = async () => {
        const f = await fixture();
        const hr = await seedFolder(f.vault, null, "HR", "HR", f.owner.userId);
        await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, f.org, f.owner.userId]);
        const doc = await f.note("HR/Salary bands.md", SALARY, hr);
        await updateEmbeddingSettings(
          f.org,
          { enabled: true, adapter: "openai", baseUrl: "https://embed.example.test/v1", model: "acme-embed", dim: 64 },
          "t",
        );
        return { ...f, hr, doc };
      };
      /** Run `during` while the worker's egress audit row waits: after the decision, before the mark or the send. */
      async function betweenDecisionAndUse(run: () => Promise<unknown>, during: () => Promise<unknown>) {
        const hold = await pool.connect();
        let running: Promise<unknown>;
        try {
          await hold.query("BEGIN");
          await hold.query("LOCK TABLE egress_audit IN SHARE MODE");
          running = run();
          await blockedOn("egress_audit");
          await during();
          await hold.query("COMMIT");
        } finally {
          hold.release();
        }
        return running!;
      }

      it("a size probe that fails after an admin changed the settings records no error and no backoff on the new ones", async () => {
        const f = await fixture();
        await f.note("Salary bands.md", SALARY);
        // No `dim`: the worker has to ask the endpoint for its size first.
        await updateEmbeddingSettings(
          f.org,
          { enabled: true, adapter: "openai", baseUrl: "https://embed.example.test/v1", model: "m", apiKey: "test-wrong-key-1" },
          "t",
        );
        const g = gate();
        const probe = async () => {
          g.entered();
          await g.opened;
          throw new EmbedderError("unauthorized", 401);
        };
        const running = worker({ probe }).runOnce();
        await g.inside;
        await updateEmbeddingSettings(f.org, { apiKey: "test-right-key-2" }, "t");
        g.open();
        await running;
        const s = await pool.query("SELECT last_error, dim FROM embedding_settings WHERE org_id = $1", [f.org]);
        expect(s.rows[0]).toEqual({ last_error: null, dim: null });
        expect(await job(f.org)).toEqual({ due: true, backoff_count: 0, lease_owner: null, last_error: null });
      });

      it("a lease that runs out while a vector write waits on the settings lock writes no vector", async () => {
        const f = await fixture();
        await f.note("Salary bands.md", SALARY);
        await turnOn(f.org);
        const g = gate();
        const slow: EmbedderFactory = (spec) => {
          const inner = standIn(spec);
          return {
            ...inner,
            embed: async (texts: string[]) => {
              g.entered();
              await g.opened;
              return inner.embed(texts);
            },
          };
        };
        const running = worker({ factory: slow }).runOnce();
        await g.inside;
        const hold = await pool.connect();
        try {
          await hold.query("BEGIN");
          await hold.query("SELECT 1 FROM embedding_settings WHERE org_id = $1 FOR UPDATE", [f.org]);
          g.open();
          await blockedOn("embedding_settings");
          // The write's transaction began before this: its lease runs out while it waits.
          await pool.query("UPDATE embedding_jobs SET lease_expires_at = clock_timestamp() WHERE org_id = $1", [f.org]);
          await hold.query("COMMIT");
        } finally {
          hold.release();
        }
        expect(await running).toBe("lost_lease");
        expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending")).toBe(true);
      });

      it("a lease that runs out while the release waits on the settings lock writes no backoff", async () => {
        const f = await fixture();
        await f.note("Salary bands.md", SALARY);
        await turnOn(f.org);
        const refusing: EmbedderFactory = (spec) => ({
          ...standIn(spec),
          embed: async () => {
            throw new EmbedderError("unauthorized", 401);
          },
        });
        const hold = await pool.connect();
        let locked!: () => void;
        const isLocked = new Promise<void>((r) => (locked = r));
        // Right after the worker records the error, a settings change takes the row, so the release waits for it.
        const db = {
          connect: () => pool.connect(),
          query: async (text: string, values?: unknown[]) => {
            const out = await pool.query(text, values);
            if (text.includes("SET last_error = $3")) {
              await hold.query("BEGIN");
              await hold.query("SELECT 1 FROM embedding_settings WHERE org_id = $1 FOR UPDATE", [f.org]);
              locked();
            }
            return out;
          },
        } as unknown as NonNullable<EmbeddingWorkerOptions["db"]>;
        let running: Promise<unknown>;
        try {
          running = worker({ factory: refusing, db }).runOnce();
          await isLocked;
          await blockedOn("embedding_settings");
          await pool.query("UPDATE embedding_jobs SET lease_expires_at = clock_timestamp() WHERE org_id = $1", [f.org]);
          await hold.query("COMMIT");
        } finally {
          hold.release();
        }
        await running!;
        expect(await job(f.org)).toEqual({ due: true, backoff_count: 0, lease_owner: null, last_error: null });
      });

      it("a model approved between a refusal and its mark leaves the page to be decided again, not blocked under the new rules", async () => {
        const f = await managedOpenAi();
        const rec = recording();
        await betweenDecisionAndUse(
          () => worker({ factory: rec.factory, maxBatches: 1 }).runOnce(),
          () => pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'acme-embed')", [f.org]),
        );
        expect((await chunksOf(f.vault, f.doc)).some((c) => c.embedding_state === "egress_blocked")).toBe(false);
        await worker({ factory: rec.factory }).drain();
        expect((await chunksOf(f.vault, f.doc)).every((c) => c.embedding_state === "embedded")).toBe(true);
      });

      it("a model withdrawn between the approval and the send never receives the page", async () => {
        const f = await managedOpenAi();
        await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'acme-embed')", [f.org]);
        const rec = recording();
        await betweenDecisionAndUse(
          () => worker({ factory: rec.factory, maxBatches: 3 }).runOnce(),
          () => pool.query("DELETE FROM egress_allowlist WHERE org_id = $1", [f.org]),
        );
        expect(rec.sent.some((t) => t.includes("salary bands"))).toBe(false);
        expect((await chunksOf(f.vault, f.doc)).every((c) => c.embedding_state === "egress_blocked" && c.embedding === null)).toBe(true);
      });

      /** The worker's database, calling `after(text)` once each statement it sends has answered. */
      function hookedDb(after: (text: string) => Promise<void>) {
        const run = async (send: () => Promise<unknown>, text: string) => {
          const out = await send();
          await after(text);
          return out;
        };
        return {
          query: (text: string, values?: unknown[]) => run(() => pool.query(text, values), text),
          connect: async () => {
            const c = await pool.connect();
            return {
              query: (text: string, values?: unknown[]) => run(() => c.query(text, values), text),
              release: (err?: Error) => c.release(err),
            };
          },
        } as unknown as NonNullable<EmbeddingWorkerOptions["db"]>;
      }

      it("the egress policy key tells a space that follows the allowlist from one that lists only \"*\"", async () => {
        const f = await managedOpenAi();
        const keyWith = async (models: string[] | null) => {
          await pool.query("UPDATE managed_folders SET allowed_models = $2 WHERE folder_id = $1", [f.hr, models]);
          return readEmbeddingPolicyKey(f.org);
        };
        const keys = [await keyWith(null), await keyWith(["*"]), await keyWith([]), await keyWith(["a,b"]), await keyWith(["a", "b"])];
        expect(new Set(keys).size).toBe(keys.length);
        await keyWith(null);
        const allowlistKey = async (names: string[]) => {
          await pool.query("DELETE FROM egress_allowlist WHERE org_id = $1", [f.org]);
          for (const n of names) await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', $2)", [f.org, n]);
          return readEmbeddingPolicyKey(f.org);
        };
        expect(await allowlistKey(["a,b"])).not.toBe(await allowlistKey(["a", "b"]));
      });

      it("a space narrowed from following the allowlist to only \"*\" before the send never receives the page", async () => {
        const f = await managedOpenAi();
        await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'acme-embed')", [f.org]);
        const rec = recording();
        await betweenDecisionAndUse(
          () => worker({ factory: rec.factory, maxBatches: 3 }).runOnce(),
          () => pool.query("UPDATE managed_folders SET allowed_models = ARRAY['*'] WHERE folder_id = $1", [f.hr]),
        );
        expect(rec.sent.some((t) => t.includes("salary bands"))).toBe(false);
        expect((await chunksOf(f.vault, f.doc)).every((c) => c.embedding_state === "egress_blocked")).toBe(true);
      });

      it("a model refused, then approved for the decision, then withdrawn again (ABA) never receives the page", async () => {
        const f = await managedOpenAi();
        let phase = 0;
        // Refused when the key is read, approved by the time the decision reads the allowlist,
        // withdrawn again once its audit row is written: the rules end as they began.
        const db = hookedDb(async (text) => {
          if (phase === 0 && text.includes(" AS key")) {
            phase = 1;
            await pool.query("INSERT INTO egress_allowlist (org_id, kind, name) VALUES ($1, 'model', 'acme-embed')", [f.org]);
          } else if (phase === 1 && text.includes("INSERT INTO egress_audit")) {
            phase = 2;
            await pool.query("DELETE FROM egress_allowlist WHERE org_id = $1", [f.org]);
          }
        });
        const rec = recording();
        await worker({ factory: rec.factory, db, maxBatches: 3 }).runOnce();
        expect(phase).toBe(2);
        expect(rec.sent.some((t) => t.includes("salary bands"))).toBe(false);
        expect((await chunksOf(f.vault, f.doc)).every((c) => c.embedding_state === "egress_blocked")).toBe(true);
      });

      it("a lease that runs out while the release waits on the job row writes no backoff", async () => {
        const f = await fixture();
        await f.note("Salary bands.md", SALARY);
        await turnOn(f.org);
        const refusing: EmbedderFactory = (spec) => ({
          ...standIn(spec),
          embed: async () => {
            throw new EmbedderError("unauthorized", 401);
          },
        });
        const hold = await pool.connect();
        let locked!: () => void;
        const isLocked = new Promise<void>((r) => (locked = r));
        const db = hookedDb(async (text) => {
          if (!text.includes("SET last_error = $3")) return;
          await hold.query("BEGIN");
          await hold.query("SELECT 1 FROM embedding_jobs WHERE org_id = $1 FOR UPDATE", [f.org]);
          locked();
        });
        let running: Promise<unknown>;
        try {
          running = worker({ factory: refusing, db }).runOnce();
          await isLocked;
          await blockedOn("embedding_jobs");
          await hold.query("UPDATE embedding_jobs SET lease_expires_at = clock_timestamp() WHERE org_id = $1", [f.org]);
          await hold.query("COMMIT");
        } finally {
          hold.release();
        }
        await running!;
        expect(await job(f.org)).toEqual({ due: true, backoff_count: 0, lease_owner: null, last_error: null });
      });

      it("a lease that runs out while the claim's insert waits is taken over by that claim", async () => {
        const f = await fixture();
        await f.note("Salary bands.md", SALARY);
        await turnOn(f.org);
        await pool.query(
          "UPDATE embedding_jobs SET lease_owner = 'another-instance', lease_expires_at = clock_timestamp() + interval '150 milliseconds' WHERE org_id = $1",
          [f.org],
        );
        let waited = false;
        const db = hookedDb(async (text) => {
          if (waited || !text.includes("ON CONFLICT (org_id) DO NOTHING")) return;
          waited = true;
          await new Promise((r) => setTimeout(r, 400));
        });
        expect(await worker({ db }).runOnce()).toBe("embedded");
        expect((await chunksOf(f.vault)).every((c) => c.embedding_state === "embedded")).toBe(true);
      });

      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

      it("a heartbeat that waits on the job row past the lease's end does not bring the lease back", async () => {
        const f = await fixture();
        await turnOn(f.org);
        const w = worker();
        await pool.query(
          "UPDATE embedding_jobs SET lease_owner = $2, lease_expires_at = clock_timestamp() + interval '300 milliseconds' WHERE org_id = $1",
          [f.org, w.id],
        );
        // A chunk write's FOR SHARE on the job row, held until the lease has run out.
        const hold = await pool.connect();
        let renewing: Promise<boolean>;
        try {
          await hold.query("BEGIN");
          await hold.query("SELECT 1 FROM embedding_jobs WHERE org_id = $1 FOR SHARE", [f.org]);
          renewing = w.renew(f.org);
          await blockedOn("embedding_jobs");
          await pause(500);
          await hold.query("COMMIT");
        } finally {
          hold.release();
        }
        expect(await renewing!).toBe(false);
        const lease = await pool.query("SELECT lease_expires_at <= clock_timestamp() AS expired FROM embedding_jobs WHERE org_id = $1", [f.org]);
        expect(lease.rows[0].expired).toBe(true);
      });

      it("a chunk the indexer holds until the lease has run out never gets the stale vector", async () => {
        const f = await fixture();
        await f.note("Salary bands.md", SALARY);
        await turnOn(f.org);
        const g = gate();
        const slow: EmbedderFactory = (spec) => {
          const inner = standIn(spec);
          return {
            ...inner,
            embed: async (texts: string[]) => {
              g.entered();
              await g.opened;
              return inner.embed(texts);
            },
          };
        };
        const running = worker({ factory: slow }).runOnce();
        await g.inside;
        await pool.query("UPDATE embedding_jobs SET lease_expires_at = clock_timestamp() + interval '300 milliseconds' WHERE org_id = $1", [f.org]);
        // The indexer rewriting the same chunks (same text), holding them past the lease's end.
        const hold = await pool.connect();
        try {
          await hold.query("BEGIN");
          await hold.query("SELECT 1 FROM note_chunks WHERE vault_id = $1 FOR UPDATE", [f.vault]);
          g.open();
          await pause(600);
          await hold.query("COMMIT");
        } finally {
          hold.release();
        }
        await running;
        expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending")).toBe(true);
      });

      it("two settings changes at once each answer with their own settings", async () => {
        const f = await fixture();
        await turnOn(f.org);
        let committed!: () => void;
        const aCommitted = new Promise<void>((r) => (committed = r));
        let resume!: () => void;
        const aResumes = new Promise<void>((r) => (resume = r));
        // A's connection pauses right after its COMMIT, so B commits before A answers.
        const paused = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
        paused.on("connect", (client) => {
          const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
          (client as unknown as { query: unknown }).query = async (...args: unknown[]) => {
            const out = await query(...args);
            if (args[0] === "COMMIT") {
              committed();
              await aResumes;
            }
            return out;
          };
        });
        try {
          const a = updateEmbeddingSettings(f.org, { model: "Xenova/bge-small-en-v1.5" }, "a", { db: paused });
          await aCommitted;
          const b = await updateEmbeddingSettings(f.org, { model: "Xenova/all-MiniLM-L6-v2" }, "b");
          resume();
          expect((await a).view).toMatchObject({ model: "Xenova/bge-small-en-v1.5", fingerprint: BGE_FP });
          expect(b.view).toMatchObject({ model: "Xenova/all-MiniLM-L6-v2", fingerprint: LOCAL_FP });
        } finally {
          await paused.end();
        }
      });
    });
  });

  describe("lock contention (#236): a chunk the indexer holds is no failure", () => {
    async function jobOf(org: string) {
      const { rows } = await pool.query<{
        backoff_count: number;
        last_error: string | null;
        lease_owner: string | null;
        wait_ms: number;
      }>(
        `SELECT backoff_count, last_error, lease_owner, (extract(epoch FROM next_run_at - now()) * 1000)::float8 AS wait_ms
           FROM embedding_jobs WHERE org_id = $1`,
        [org],
      );
      return rows[0];
    }
    async function settingsErrorOf(org: string) {
      const { rows } = await pool.query<{ last_error: string | null }>(`SELECT last_error FROM embedding_settings WHERE org_id = $1`, [org]);
      return rows[0].last_error;
    }
    /** A workspace that was backing off after a rate limit before this pass. */
    async function backingOff(org: string) {
      await pool.query(
        `INSERT INTO embedding_jobs (org_id, backoff_count, last_error) VALUES ($1, 3, 'rate_limited')
         ON CONFLICT (org_id) DO UPDATE SET backoff_count = 3, last_error = 'rate_limited', next_run_at = now()`,
        [org],
      );
      await pool.query(`UPDATE embedding_settings SET last_error = 'rate_limited', last_error_at = now() WHERE org_id = $1`, [org]);
    }
    /** The pause has passed: the workspace may be claimed again. */
    const pauseOver = (org: string) =>
      pool.query("UPDATE embedding_jobs SET next_run_at = now() - interval '1 second' WHERE org_id = $1", [org]);
    /** Fails instead of hanging when `p` never settles. */
    const within = <T,>(p: Promise<T>, what: string, ms = 10_000) =>
      Promise.race([
        p,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms)),
      ]);
    /** A connection holding locks like the indexer; always rolled back and returned. */
    async function holding<T>(fn: (hold: pg.PoolClient) => Promise<T>): Promise<T> {
      const hold = await pool.connect();
      try {
        await hold.query("BEGIN");
        return await fn(hold);
      } finally {
        await hold.query("ROLLBACK").catch(() => {});
        hold.release();
      }
    }
    async function blockedOnJobRow() {
      for (let i = 0; i < 500; i++) {
        const { rows } = await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query ILIKE '%FROM embedding_jobs WHERE org_id = $1 AND lease_owner = $2 FOR UPDATE%'`,
        );
        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("the release never waited on the job row");
    }
    /**
     * A db whose FIRST `release` stops on the job row, held by `jobHold`
     * (taken right after the release locked the settings row); `locked`
     * resolves once it is held. `stop()` keeps a late release from touching
     * `jobHold` once the test is tearing down.
     */
    function releaseWaitsOn(org: string, jobHold: pg.PoolClient) {
      let fired = false;
      let isLocked!: () => void;
      const locked = new Promise<void>((r) => (isLocked = r));
      const after = async (text: string) => {
        if (fired || !text.includes("AND generation = $2 FOR SHARE")) return;
        fired = true;
        await jobHold.query("BEGIN");
        await jobHold.query("SELECT 1 FROM embedding_jobs WHERE org_id = $1 FOR UPDATE", [org]);
        isLocked();
      };
      const run = async (send: () => Promise<unknown>, text: string) => {
        const out = await send();
        await after(text);
        return out;
      };
      const db = {
        query: (text: string, values?: unknown[]) => run(() => pool.query(text, values), text),
        connect: async () => {
          const c = await pool.connect();
          return {
            query: (text: string, values?: unknown[]) => run(() => c.query(text, values), text),
            release: (err?: Error) => c.release(err),
          };
        },
      } as unknown as NonNullable<EmbeddingWorkerOptions["db"]>;
      return { db, locked, stop: () => void (fired = true) };
    }

    it("held chunks are never sent while held, the rest of the workspace moves on, and they embed once released", async () => {
      const f = await fixture();
      const salary = await f.note("Salary bands.md", SALARY);
      const leave = await f.note("Leave policy.md", LEAVE);
      await turnOn(f.org);
      // Backing off before: this pass embeds the leave page, a success, so both reset.
      await backingOff(f.org);
      const rec = recording();
      const w = worker({ factory: rec.factory, contendedPauseMs: 60_000 });
      await holding(async (hold) => {
        // The indexer rewriting the salary page, for longer than several worker ticks.
        await hold.query("SELECT 1 FROM note_chunks WHERE doc_id = $1 FOR UPDATE", [salary]);
        expect(await w.runOnce()).toBe("contended");
        for (let i = 0; i < 5; i++) expect(await w.runOnce()).toBe("idle");

        expect(rec.sent.some((t) => t.includes("salary bands"))).toBe(false);
        expect((await chunksOf(f.vault, leave)).every((c) => c.embedding_state === "embedded")).toBe(true);
        const held = await chunksOf(f.vault, salary);
        expect(held.length).toBeGreaterThan(0);
        expect(held.every((c) => c.embedding_state === "pending" && c.embedding_attempts === 0 && c.embedding_error === null)).toBe(true);
        const job = await jobOf(f.org);
        expect(job).toMatchObject({ backoff_count: 0, last_error: null, lease_owner: null });
        expect(job.wait_ms).toBeGreaterThan(50_000);
        expect(await settingsErrorOf(f.org)).toBeNull();
      });
      await pauseOver(f.org);
      await w.drain();
      expect((await chunksOf(f.vault, salary)).every((c) => c.embedding_state === "embedded")).toBe(true);
      expect(rec.sent.filter((t) => t.includes("salary bands"))).toHaveLength(1);
      expect(await jobOf(f.org)).toMatchObject({ backoff_count: 0, last_error: null });
    });

    it("a batch whose chunks the indexer takes during the embed call pauses instead of re-sending in a loop, keeping the backoff and error it had", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await backingOff(f.org);
      let calls = 0;
      let open!: () => void;
      let entered!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      const inside = new Promise<void>((r) => (entered = r));
      const counting: EmbedderFactory = (spec) => {
        const inner = standIn(spec);
        return {
          ...inner,
          embed: async (texts: string[]) => {
            calls++;
            entered();
            await opened;
            return inner.embed(texts);
          },
        };
      };
      const w = worker({ factory: counting, contendedPauseMs: 60_000 });
      let running: Promise<unknown> | null = null;
      try {
        await holding(async (hold) => {
          running = w.runOnce();
          await within(inside, "the embed call");
          // The indexer takes the batch's chunks while the request is out, and keeps them.
          await hold.query("SELECT 1 FROM note_chunks WHERE vault_id = $1 FOR UPDATE", [f.vault]);
          open();
          expect(await within(running, "the pass")).toBe("contended");
          for (let i = 0; i < 5; i++) expect(await w.runOnce()).toBe("idle");
          expect(calls).toBe(1);
          expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending" && c.embedding_attempts === 0)).toBe(true);
          // Nothing was embedded: the backoff and the error it had stay exactly as they were.
          const job = await jobOf(f.org);
          expect(job).toMatchObject({ backoff_count: 3, last_error: "rate_limited", lease_owner: null });
          expect(job.wait_ms).toBeGreaterThan(50_000);
          expect(await settingsErrorOf(f.org)).toBe("rate_limited");
        });
      } finally {
        open();
        await (running as Promise<unknown> | null)?.catch(() => {});
      }
      await pauseOver(f.org);
      await w.drain();
      expect((await chunksOf(f.vault)).every((c) => c.embedding_state === "embedded")).toBe(true);
      expect(calls).toBe(2);
    });

    it("a pass that finds only held chunks keeps the backoff and error, and pauses from when the release got its locks", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await backingOff(f.org);
      const jobHold = await pool.connect();
      const { db, locked, stop } = releaseWaitsOn(f.org, jobHold);
      let running: Promise<unknown> | undefined;
      try {
        await holding(async (hold) => {
          await hold.query("SELECT 1 FROM note_chunks WHERE vault_id = $1 FOR UPDATE", [f.vault]);
          running = worker({ db, contendedPauseMs: 1_000 }).runOnce();
          await within(locked, "the job row lock");
          await blockedOnJobRow();
          // The release waits longer than the pause it is about to write.
          await new Promise((r) => setTimeout(r, 1_500));
          await jobHold.query("COMMIT");
          expect(await within(running!, "the pass")).toBe("contended");
          const job = await jobOf(f.org);
          expect(job).toMatchObject({ backoff_count: 3, last_error: "rate_limited", lease_owner: null });
          // Timed from the clock after the wait, not the transaction's start (that one would be past already).
          expect(job.wait_ms).toBeGreaterThan(500);
          expect(await worker().runOnce()).toBe("idle");
          expect(await settingsErrorOf(f.org)).toBe("rate_limited");
        });
      } finally {
        // Locks go first (the chunk hold is already rolled back by `holding`), then
        // the pass is let finish before its client goes back to the pool: no worker
        // call may outlive the test.
        stop();
        await jobHold.query("ROLLBACK").catch(() => {});
        await running?.catch(() => {});
        jobHold.release();
      }
    });

    it("a lease that runs out while the contended release waits is reported lost, and writes no pause", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await backingOff(f.org);
      const jobHold = await pool.connect();
      const { db, locked, stop } = releaseWaitsOn(f.org, jobHold);
      let running: Promise<unknown> | undefined;
      try {
        await holding(async (hold) => {
          await hold.query("SELECT 1 FROM note_chunks WHERE vault_id = $1 FOR UPDATE", [f.vault]);
          running = worker({ db, contendedPauseMs: 60_000 }).runOnce();
          await within(locked, "the job row lock");
          await blockedOnJobRow();
          await jobHold.query("UPDATE embedding_jobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE org_id = $1", [f.org]);
          await jobHold.query("COMMIT");
          expect(await within(running!, "the pass")).toBe("lost_lease");
          const job = await jobOf(f.org);
          expect(job).toMatchObject({ backoff_count: 3, last_error: "rate_limited", lease_owner: null });
          // No pause was written: the schedule is still the one before the pass.
          expect(job.wait_ms).toBeLessThanOrEqual(0);
        });
      } finally {
        // Locks go first (the chunk hold is already rolled back by `holding`), then
        // the pass is let finish before its client goes back to the pool: no worker
        // call may outlive the test.
        stop();
        await jobHold.query("ROLLBACK").catch(() => {});
        await running?.catch(() => {});
        jobHold.release();
      }
    });
  });

  describe("endpoint identity and keys", () => {
    it("two endpoints serving one model name and size never share vectors: a new endpoint re-embeds everything", async () => {
      const f = await fixture();
      await f.note("Leave policy.md", LEAVE);
      await f.note("Salary bands.md", SALARY);
      const A = "https://embed-a.example.test/v1";
      const B = "https://embed-b.example.test/v1";
      await updateEmbeddingSettings(f.org, { enabled: true, adapter: "openai", baseUrl: A, model: "same-model", dim: 64 }, "t");
      await worker().drain();
      const total = (await chunksOf(f.vault)).length;
      expect(fingerprintOf("openai", "same-model", 64, A)).not.toBe(fingerprintOf("openai", "same-model", 64, B));

      const change = await updateEmbeddingSettings(f.org, { baseUrl: B }, "t");
      expect(change.cleared).toBe(total);
      // A new endpoint's size is learned again (it may differ), so no fingerprint until the worker asks.
      expect(change.view).toMatchObject({ fingerprint: null, reembedRequired: true, dim: null });
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending")).toBe(true);
      const rec = recording();
      await worker({ factory: rec.factory }).drain();
      expect(rec.sent).toHaveLength(total);
      expect((await chunksOf(f.vault)).every((c) => c.embedder_id === fingerprintOf("openai", "same-model", 64, B))).toBe(true);
      expect((await embeddingStatus(f.org)).reembedRequired).toBe(false);
    });

    it("a stored key never follows the settings to another origin", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      const KEY = "test-embed-key-for-origin-a";
      const a = await updateEmbeddingSettings(
        f.org,
        { enabled: true, adapter: "openai", baseUrl: "https://embed-a.example.test/v1", model: "m", dim: 64, apiKey: KEY },
        "t",
      );
      expect(a.view.hasApiKey).toBe(true);
      // Same origin, another path: the key stays with its endpoint.
      const samePlace = await updateEmbeddingSettings(f.org, { baseUrl: "https://embed-a.example.test/v2" }, "t");
      expect(samePlace.view.hasApiKey).toBe(true);
      // Another origin and no new key: the old one is removed, never sent there.
      const moved = await updateEmbeddingSettings(f.org, { baseUrl: "https://embed-b.example.test/v1" }, "t");
      expect(moved.view.hasApiKey).toBe(false);
      expect(moved.changed.key).toBe("removed");
      const seen: Array<{ baseUrl: string | null; apiKey: string | null }> = [];
      const capturing: EmbedderFactory = (spec) => (seen.push({ baseUrl: spec.baseUrl, apiKey: spec.apiKey }), standIn(spec));
      await worker({ factory: capturing }).drain();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((s) => s.baseUrl === "https://embed-b.example.test/v1" && s.apiKey === null)).toBe(true);
      // A new key given with the move is the one used.
      await updateEmbeddingSettings(f.org, { baseUrl: "https://embed-c.example.test/v1", apiKey: "test-embed-key-for-origin-c" }, "t");
      seen.length = 0;
      await worker({ factory: capturing }).drain();
      expect(seen.every((s) => s.apiKey === "test-embed-key-for-origin-c")).toBe(true);
      // Leaving the endpoint adapter drops the key too.
      const local = await updateEmbeddingSettings(f.org, { adapter: "local", baseUrl: null, model: null }, "t");
      expect(local.view.hasApiKey).toBe(false);
    });
  });

  describe("purge deadline", () => {
    it("re-enabling after the grace period ran out (worker down) deletes the expired vectors and embeds again", async () => {
      const f = await fixture();
      await f.note("Leave policy.md", LEAVE);
      await turnOn(f.org);
      await worker().drain();
      const total = (await chunksOf(f.vault)).length;
      await updateEmbeddingSettings(f.org, { enabled: false }, "t");
      // The deadline passed while no worker ran maintenance.
      await pool.query("UPDATE embedding_settings SET vectors_purge_after = now() - interval '1 minute' WHERE org_id = $1", [f.org]);
      const on = await turnOn(f.org);
      expect(on.cleared).toBe(total);
      expect(on.view).toMatchObject({ vectorsPurgeAfter: null, reembedRequired: true });
      expect((await chunksOf(f.vault)).every((c) => c.embedding === null && c.embedding_state === "pending")).toBe(true);
      const rec = recording();
      await worker({ factory: rec.factory }).drain();
      expect(rec.sent).toHaveLength(total);
    });
  });

  describe("vector index", () => {
    it("two simultaneous builds of one fingerprint's index both succeed, with no deadlock", async () => {
      if (!pgv) return;
      const fp = `local:concurrency-test-${randomUUID().slice(0, 8)}:8`;
      resetPgvectorCache();
      const results = await Promise.all([ensureVectorIndex(fp, 8), ensureVectorIndex(fp, 8), ensureVectorIndex(fp, 8)]);
      expect(results).toEqual([true, true, true]);
      const name = vectorIndexName(fp);
      const { rows } = await pool.query<{ valid: boolean }>(
        "SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid WHERE c.relname = $1",
        [name],
      );
      expect(rows).toEqual([{ valid: true }]);
      await pool.query(`DROP INDEX IF EXISTS ${name}`);
    });
  });

  describe("vectors are content", () => {
    it("never returned by a route or tool, and gone with the note and the vault", async () => {
      const f = await fixture();
      const doc = await f.note("Salary bands.md", SALARY);
      await f.note("Leave policy.md", LEAVE);
      await turnOn(f.org);
      await worker().drain();
      const { token } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "owner");
      const bodies = [
        (await http(f.admin, "GET", `/orgs/${f.org}/embeddings/settings`)).text,
        (await http(f.admin, "GET", `/orgs/${f.org}/embeddings/status`)).text,
        (await mcp(token, "get_index_health")).raw,
      ];
      for (const b of bodies) {
        expect(b).not.toMatch(/\[\s*-?\d+\.\d+\s*,\s*-?\d+\.\d+/);
        expect(b).not.toContain("salary bands");
        expect(b).not.toContain("Salary bands");
      }
      expect((await http(f.owner, "DELETE", `/notes/${doc}`)).status).toBe(200);
      expect(await chunksOf(f.vault, doc)).toEqual([]);
      await pool.query("DELETE FROM vaults WHERE id = $1", [f.vault]);
      expect(await chunksOf(f.vault)).toEqual([]);
    });
  });

  describe("vector search", () => {
    it("starts from the readable set, reads the current approval, and never compares another model's vectors", async () => {
      const f = await fixture();
      const open = await f.note("Leave policy.md", LEAVE);
      const secret = await f.note("Private/Salary bands.md", SALARY);
      await seedItemPrivate(f.org, "file", secret);
      // Private takes it from the team; the owner reads it through a share by name.
      await seedShare(f.org, "file", secret, f.owner.userId, "view");
      await turnOn(f.org);
      await worker().drain();
      if (!pgv) {
        const { live } = await chunkReadingsFor(f.owner.userId, f.vault);
        const r = await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query: "salary bands", k: 5, live, factory: standIn });
        expect(r).toEqual({ hits: [], off: "pgvector_unavailable" });
        return;
      }
      const as = async (userId: string, query: string, approvedFirst = false) => {
        const { live, approved } = await chunkReadingsFor(userId, f.vault);
        return searchChunkVectors({ orgId: f.org, vaultId: f.vault, query, k: 10, live, approved, approvedFirst, factory: standIn });
      };
      const owner = await as(f.owner.userId, "confidential salary bands for engineers");
      expect(owner.hits[0].docId).toBe(secret);
      const member = await as(f.member.userId, "confidential salary bands for engineers");
      expect(member.hits.map((h) => h.docId)).not.toContain(secret);
      expect(member.hits.map((h) => h.docId)).toContain(open);
      expect(member.hits.every((h) => !h.text.includes("salary"))).toBe(true);

      // Approved first: a page with an approval is searched in its approved words.
      await recordApproval({ docId: open, vaultId: f.vault, content: LEAVE, approvedBy: f.owner.userId });
      const { chunkDoc } = await import("../src/index/chunks.js");
      await chunkDoc(open);
      await worker().drain();
      const approvedHits = await as(f.member.userId, "parental leave sixteen weeks", true);
      expect(approvedHits.hits.filter((h) => h.docId === open).every((h) => h.reading === "approved")).toBe(true);

      // A row of another embedder is never a candidate, even with a perfect match.
      const [q] = await standIn({ adapter: "local", model: "x", baseUrl: null, apiKey: null, dim: 384 }).embed(["zebra"]);
      await pool.query(
        "UPDATE note_chunks SET embedder_id = 'local:other:384', embedding = $2::jsonb WHERE doc_id = $1 AND reading = 'live'",
        [open, JSON.stringify(q)],
      );
      const mixed = await as(f.member.userId, "zebra");
      expect(mixed.hits.filter((h) => h.docId === open && h.reading === "live")).toEqual([]);
    });
  });

  describe("without pgvector", () => {
    const saved = config.embeddingsPgvector;
    afterEach(() => {
      (config as { embeddingsPgvector: boolean }).embeddingsPgvector = saved;
      resetPgvectorCache();
    });

    it("embeds and reports progress, but semantic search stays off and says why", async () => {
      (config as { embeddingsPgvector: boolean }).embeddingsPgvector = false;
      resetPgvectorCache();
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await worker().drain();
      const st = await embeddingStatus(f.org);
      expect(st).toMatchObject({ pgvectorAvailable: false, semanticReady: false, semanticReason: "pgvector_unavailable", progress: 1 });
      const { live } = await chunkReadingsFor(f.owner.userId, f.vault);
      expect(await searchChunkVectors({ orgId: f.org, vaultId: f.vault, query: "salary", k: 5, live, factory: standIn })).toEqual({
        hits: [],
        off: "pgvector_unavailable",
      });
    });
  });

  describe("MCP get_index_health", () => {
    it("answers a workspace admin with counts only, and refuses members, scoped agents and service identities", async () => {
      const f = await fixture();
      await f.note("Salary bands.md", SALARY);
      await turnOn(f.org);
      await worker().drain();
      const { token: admin } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");
      const ok = await mcp(admin, "get_index_health");
      expect(ok.isError, ok.raw).toBe(false);
      expect(ok.data.meaningSearch).toMatchObject({
        enabled: true,
        provider: { adapter: "local", model: "Xenova/all-MiniLM-L6-v2", dim: 384, external: false },
        pgvectorAvailable: pgv,
        semanticReady: pgv,
        chunks: { egressBlocked: 0, failed: 0, pending: 0 },
      });
      expect(ok.data.meaningSearch.chunks.embedded).toBeGreaterThan(0);
      expect(ok.data.passageIndex.notes).toBe(1);

      const { token: member } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "member");
      expect((await mcp(member, "get_index_health")).isError).toBe(true);
      const folder = await seedFolder(f.vault, null, "Eng", "Eng", f.owner.userId);
      const agent = await seedAgentParticipant(f.org, "Scoped helper", f.owner.userId);
      const { token: scoped } = await createAgentToken({
        organizationId: f.org,
        mintedBy: f.owner.userId,
        participantId: agent,
        name: "scoped",
        scopes: [{ resourceType: "folder", resourceId: folder, permission: "view" }],
      });
      expect((await mcp(scoped, "get_index_health")).isError).toBe(true);
      const identity = await createServiceIdentity({
        organizationId: f.org,
        createdBy: f.owner.userId,
        name: "Indexer bot",
        maxPermission: "view",
        folderIds: [folder],
      });
      const { token: svc } = await mintServiceToken({ organizationId: f.org, identityId: identity.id, createdBy: f.owner.userId, model: "m" });
      expect((await mcp(svc, "get_index_health")).isError).toBe(true);
    });
  });
});
