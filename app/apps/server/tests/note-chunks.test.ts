import type { Server } from "@hocuspocus/server";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { CHUNKER_VERSION, chunkMarkdown } from "@noam/contracts/chunks";
import { recordApproval } from "../src/approvals/store.js";
import { config } from "../src/config.js";
import { createApp } from "../src/http/app.js";
import {
  drainChunkBackfills,
  enqueueChunkBackfill,
  kickChunkBackfills,
  needsChunking,
  resumeChunkBackfills,
  runChunkBackfill,
} from "../src/index/chunk-backfill.js";
import { chunkReadingsFor, docsByBestChunk, searchChunks } from "../src/index/chunk-search.js";
import { indexDoc } from "../src/index/indexer.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedItemPrivate, seedMember, seedShare, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * The passage index (issue #200, migration 062): live and approved chunks per
 * note, diffed on every re-index, purged with the note, a resumable backfill
 * with its status on Settings › System, and keyword search over chunks that
 * starts from the readable set.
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
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

interface ChunkRow {
  chunk_id: string;
  reading: string;
  heading_path: string;
  text: string;
  embedding: unknown;
  embedder_id: string | null;
  revision: string;
}
async function chunks(docId: string, reading: "live" | "approved" = "live"): Promise<ChunkRow[]> {
  const { rows } = await pool.query<ChunkRow>(
    `SELECT chunk_id, reading, heading_path, text, embedding, embedder_id, revision
       FROM note_chunks WHERE doc_id = $1 AND reading = $2 ORDER BY ordinal`,
    [docId, reading],
  );
  return rows;
}

const filler = (topic: string, n = 6) =>
  Array.from({ length: n }, (_, i) => `Line ${i} about ${topic} with enough words to read like a policy.`).join(" ");
const POLICY = [
  "---",
  "type: Policy",
  "tags: [hr, leave]",
  "---",
  "# Leave policy",
  "",
  `Intro. ${filler("the basics")}`,
  "",
  "## Parental leave",
  "",
  `New parents get sixteen weeks. ${filler("parental leave")}`,
  "",
  "## Sick leave ^sick",
  "",
  `Sick days are unlimited. ${filler("sick days")}`,
  "",
  "## Carry over",
  "",
  `Unused days carry over to March. ${filler("carry over")}`,
  "",
].join("\n");

async function fixture() {
  const owner = await signUp(`owner-${crypto.randomUUID()}@chunks.test`, undefined, "Olive Owner");
  const member = await signUp(`member-${crypto.randomUUID()}@chunks.test`, undefined, "Mo Member");
  const outsider = await signUp(`outsider-${crypto.randomUUID()}@chunks.test`);
  const org = await seedOrg("Chunks", `chunks-${crypto.randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const note = async (relPath: string, text: string, createdBy = owner.userId) => {
    const id = await seedNote(vault, null, relPath, createdBy);
    // seedNote stores the path as the title; a real note's title is unset, so
    // the index names it by its file name.
    await pool.query("UPDATE notes SET title = NULL WHERE id = $1", [id]);
    await docWriter.setContent(vault, id, text);
    return id;
  };
  return { owner, member, outsider, org, vault, note };
}

describe("passage index", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  it("chunks the live text on index, with heading paths, metadata and no embedding", async () => {
    const f = await fixture();
    const doc = await f.note("HR/Leave policy.md", POLICY);
    const rows = await chunks(doc);
    expect(rows.map((r) => r.heading_path)).toEqual([
      "Leave policy",
      "Leave policy › Parental leave",
      "Leave policy › Sick leave",
      "Leave policy › Carry over",
    ]);
    expect(rows.find((r) => r.heading_path.endsWith("Sick leave"))!.chunk_id).toBe("b:sick");
    expect(rows.every((r) => r.embedding === null && r.embedder_id === null)).toBe(true);
    expect(rows.every((r) => r.revision === revisionOf(POLICY))).toBe(true);
    expect(rows.some((r) => r.text.includes("type: Policy"))).toBe(false);
    const { rows: meta } = await pool.query("SELECT DISTINCT note_type, tags FROM note_chunks WHERE doc_id = $1", [doc]);
    expect(meta).toEqual([{ note_type: "Policy", tags: ["hr", "leave"] }]);
    expect(await chunks(doc, "approved")).toEqual([]);
  });

  it("keeps an unchanged chunk's embedding across an edit and clears a changed one", async () => {
    const f = await fixture();
    const doc = await f.note("Leave policy.md", POLICY);
    await pool.query("UPDATE note_chunks SET embedding = '[0.1, 0.2]'::jsonb, embedder_id = 'test-embedder' WHERE doc_id = $1", [doc]);
    const before = await chunks(doc);

    const edited = POLICY.replace("carry over to March", "carry over to April").replace(
      "## Carry over",
      "## Remote work\n\nWork from anywhere two days a week.\n\n## Carry over",
    );
    await docWriter.setContent(f.vault, doc, edited);
    const after = await chunks(doc);

    const byId = new Map(before.map((r) => [r.chunk_id, r]));
    for (const r of after) {
      const old = byId.get(r.chunk_id);
      const same = old && old.text === r.text && old.heading_path === r.heading_path;
      if (same) {
        expect(r.embedding, r.heading_path).toEqual([0.1, 0.2]);
        expect(r.embedder_id).toBe("test-embedder");
      } else {
        expect(r.embedding, r.heading_path).toBeNull();
        expect(r.embedder_id).toBeNull();
      }
      expect(r.revision).toBe(revisionOf(edited));
    }
    const kept = after.filter((r) => r.embedding !== null).map((r) => r.heading_path);
    expect(kept).toEqual(["Leave policy", "Leave policy › Parental leave", "Leave policy › Sick leave"]);
    expect(after.find((r) => r.heading_path.endsWith("Remote work"))?.embedding).toBeNull();
    // The old Carry over chunk is gone, not left beside the new one.
    expect(after.filter((r) => r.heading_path.endsWith("Carry over"))).toHaveLength(1);
    expect(after.some((r) => r.text.includes("March"))).toBe(false);
    // A rename keeps every id but changes what the embedder sees, so it clears.
    await pool.query("UPDATE notes SET title = NULL, rel_path = 'Time off.md' WHERE id = $1", [doc]);
    await indexDoc(doc);
    const renamed = await chunks(doc);
    expect(renamed.map((r) => r.chunk_id)).toEqual(after.map((r) => r.chunk_id));
    expect(renamed[1].heading_path).toBe("Time off › Leave policy › Parental leave");
    expect(renamed.every((r) => r.embedding === null)).toBe(true);
  });

  it("stores the approved reading apart and moves it only on approval", async () => {
    const f = await fixture();
    const doc = await f.note("Leave policy.md", POLICY);
    const approve = (text: string) => http(f.owner, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf(text) });
    expect((await approve(POLICY)).status).toBe(201);
    const approvedA = await chunks(doc, "approved");
    expect(approvedA.map((r) => r.text)).toEqual((await chunks(doc)).map((r) => r.text));
    expect(approvedA.every((r) => r.revision === revisionOf(POLICY))).toBe(true);

    const draft = POLICY.replace("sixteen weeks", "twenty weeks");
    await docWriter.setContent(f.vault, doc, draft);
    expect((await chunks(doc)).some((r) => r.text.includes("twenty weeks"))).toBe(true);
    const stillA = await chunks(doc, "approved");
    expect(stillA).toEqual(approvedA);
    expect(stillA.some((r) => r.text.includes("twenty weeks"))).toBe(false);

    // A rename since the approval: the approved reading keeps the approved name.
    await pool.query("UPDATE notes SET title = NULL, rel_path = 'Renamed policy.md' WHERE id = $1", [doc]);
    await indexDoc(doc);
    expect((await chunks(doc))[0].heading_path).toBe("Renamed policy › Leave policy");
    expect((await chunks(doc, "approved"))[0].heading_path).toBe("Leave policy");

    expect((await approve(draft)).status).toBe(201);
    const approvedB = await chunks(doc, "approved");
    expect(approvedB.some((r) => r.text.includes("twenty weeks"))).toBe(true);
    expect(approvedB.every((r) => r.revision === revisionOf(draft))).toBe(true);
    expect(approvedB[0].heading_path).toBe("Renamed policy › Leave policy");
  });

  it("leaves no chunk behind a soft delete, a hard delete or a vault delete", async () => {
    const f = await fixture();
    const a = await f.note("A.md", POLICY);
    const b = await f.note("B.md", POLICY);
    const c = await f.note("C.md", POLICY);
    await http(f.owner, "POST", `/notes/${a}/approvals`, { expectedRevision: revisionOf(POLICY) });
    expect((await chunks(a, "approved")).length).toBeGreaterThan(0);
    const orphans = async () =>
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM note_chunks c LEFT JOIN notes n ON n.id = c.doc_id
            WHERE n.id IS NULL OR n.deleted_at IS NOT NULL`,
        )
      ).rows[0].n +
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM note_chunk_state s LEFT JOIN notes n ON n.id = s.doc_id
            WHERE n.id IS NULL OR n.deleted_at IS NOT NULL`,
        )
      ).rows[0].n;

    // Soft delete through the real route.
    expect((await http(f.owner, "DELETE", `/notes/${a}`)).status).toBeLessThan(300);
    expect(await chunks(a)).toEqual([]);
    expect(await chunks(a, "approved")).toEqual([]);
    expect(await orphans()).toBe(0);
    // A re-index of a deleted note does not bring them back.
    await indexDoc(a);
    expect(await chunks(a)).toEqual([]);

    await pool.query("DELETE FROM notes WHERE id = $1", [b]);
    expect(await chunks(b)).toEqual([]);
    expect(await orphans()).toBe(0);

    expect((await chunks(c)).length).toBeGreaterThan(0);
    await pool.query("DELETE FROM vaults WHERE id = $1", [f.vault]);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM note_chunks UNION ALL SELECT count(*)::int FROM note_chunk_state");
    expect(rows.map((r) => r.n)).toEqual([0, 0]);
  });

  it("backfills a vault in batches, resumes after a stop, and skips what is current", async () => {
    const f = await fixture();
    const docs: string[] = [];
    for (let i = 0; i < 7; i++) docs.push(await f.note(`Note ${i}.md`, `# Note ${i}\n\n${filler(`topic ${i}`)}\n`));
    await recordApproval({ docId: docs[2], vaultId: f.vault, content: `# Note 2\n\nApproved words.\n`, approvedBy: f.owner.userId });
    const expected = new Map<string, string[]>();
    for (const d of docs) expected.set(d, (await chunks(d)).map((r) => r.chunk_id));
    // An existing workspace from before the passage index: nothing chunked.
    await pool.query("DELETE FROM note_chunks");
    await pool.query("DELETE FROM note_chunk_state");

    expect(await enqueueChunkBackfill([f.vault])).toEqual([f.vault]);
    expect(await runChunkBackfill(f.vault, { batchSize: 3, maxBatches: 1, pauseMs: 0 })).toBe("stopped");
    const job = async () => (await pool.query("SELECT * FROM chunk_backfill WHERE vault_id = $1", [f.vault])).rows[0];
    let j = await job();
    expect(j).toMatchObject({ status: "running", processed: 3, chunked: 3, failed: 0, total: 7 });
    const sorted = [...docs].sort();
    expect(j.cursor).toBe(sorted[2]);
    const chunkedDocs = async () =>
      (await pool.query<{ doc_id: string }>("SELECT DISTINCT doc_id FROM note_chunk_state WHERE reading = 'live' ORDER BY doc_id")).rows.map((r) => r.doc_id);
    expect(await chunkedDocs()).toEqual(sorted.slice(0, 3));

    // Queueing again while it is mid-way keeps the cursor (a resume, not a restart).
    expect(await enqueueChunkBackfill([f.vault])).toEqual([]);
    // Another process holding the vault: this one leaves it alone.
    const other = await pool.connect();
    await other.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`chunk_backfill:${f.vault}`]);
    expect(await runChunkBackfill(f.vault, { pauseMs: 0 })).toBe("busy");
    await other.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`chunk_backfill:${f.vault}`]);
    other.release();

    expect(await runChunkBackfill(f.vault, { batchSize: 3, pauseMs: 0 })).toBe("done");
    j = await job();
    expect(j).toMatchObject({ status: "done", processed: 7, chunked: 7, failed: 0 });
    expect(await chunkedDocs()).toEqual(sorted);
    for (const d of docs) expect((await chunks(d)).map((r) => r.chunk_id)).toEqual(expected.get(d));
    expect((await chunks(docs[2], "approved")).map((r) => r.text)).toEqual(["Approved words."]);
    const { rows: dup } = await pool.query("SELECT count(*)::int AS n FROM note_chunks GROUP BY doc_id, reading, chunk_id HAVING count(*) > 1");
    expect(dup).toEqual([]);

    // A second full run finds everything current and decodes nothing.
    expect(await enqueueChunkBackfill([f.vault])).toEqual([f.vault]);
    expect(await runChunkBackfill(f.vault, { batchSize: 3, pauseMs: 0 })).toBe("done");
    expect(await job()).toMatchObject({ status: "done", processed: 7, chunked: 0 });
    // A finished vault is idle until it is queued again.
    expect(await runChunkBackfill(f.vault, { pauseMs: 0 })).toBe("idle");

    // A new approval makes that one note stale again, and only it.
    await recordApproval({ docId: docs[4], vaultId: f.vault, content: "Approved four.\n", approvedBy: f.owner.userId });
    await enqueueChunkBackfill([f.vault]);
    await runChunkBackfill(f.vault, { pauseMs: 0 });
    expect(await job()).toMatchObject({ processed: 7, chunked: 1 });
    expect((await chunks(docs[4], "approved")).map((r) => r.text)).toEqual(["Approved four."]);

    // Boot: a note chunked by an older chunker version queues its vault again.
    expect(await resumeChunkBackfills({ pauseMs: 0 })).toBe(0);
    await pool.query("UPDATE note_chunk_state SET chunker_version = 0 WHERE doc_id = $1 AND reading = 'live'", [docs[5]]);
    expect(await resumeChunkBackfills({ pauseMs: 0 })).toBe(1);
    expect(await job()).toMatchObject({ status: "done", processed: 7, chunked: 1 });
  });

  it("decides what is stale without decoding a note", () => {
    const base = {
      id: "d",
      vault_id: "v",
      title: null,
      rel_path: "A.md",
      source_revision: "r1",
      live_rev: "r1",
      live_title: "A",
      live_ver: CHUNKER_VERSION,
      appr_rev: null,
      appr_path: null,
      aps_rev: null,
      aps_title: null,
      aps_ver: null,
      orphan: false,
    };
    expect(needsChunking(base)).toBe(false);
    expect(needsChunking({ ...base, orphan: true })).toBe(true);
    expect(needsChunking({ ...base, live_rev: null })).toBe(true);
    expect(needsChunking({ ...base, source_revision: "r2" })).toBe(true);
    expect(needsChunking({ ...base, live_ver: CHUNKER_VERSION - 1 })).toBe(true);
    expect(needsChunking({ ...base, rel_path: "B.md" })).toBe(true);
    expect(needsChunking({ ...base, appr_rev: "a1", appr_path: "A.md" })).toBe(true);
    expect(needsChunking({ ...base, appr_rev: "a1", appr_path: "A.md", aps_rev: "a1", aps_title: "A", aps_ver: CHUNKER_VERSION })).toBe(false);
    expect(needsChunking({ ...base, aps_rev: "a1", aps_title: "A", aps_ver: CHUNKER_VERSION })).toBe(true);
  });

  it("reports progress on Settings › System to server admins only, and starts the backfill", async () => {
    const f = await fixture();
    const a = await f.note("A.md", POLICY);
    await f.note("B.md", "# B\n\nShort.\n");
    await http(f.owner, "POST", `/notes/${a}/approvals`, { expectedRevision: revisionOf(POLICY) });
    await pool.query("DELETE FROM note_chunks");
    await pool.query("DELETE FROM note_chunk_state");

    expect((await http(f.member, "GET", `/orgs/${f.org}/system/passage-index`)).status).toBe(403);
    expect((await http(f.outsider, "GET", `/orgs/${f.org}/system/passage-index`)).status).toBe(404);
    expect((await http(null, "GET", `/orgs/${f.org}/system/passage-index`)).status).toBe(401);
    expect((await http(f.member, "POST", `/orgs/${f.org}/system/passage-index/backfill`)).status).toBe(403);
    expect((await http(f.outsider, "POST", `/orgs/${f.org}/system/passage-index/backfill`)).status).toBe(404);
    expect((await pool.query("SELECT count(*)::int AS n FROM chunk_backfill")).rows[0].n).toBe(0);

    const before = await http(f.owner, "GET", `/orgs/${f.org}/system/passage-index`);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ notes: 2, liveChunked: 0, approvedNotes: 1, approvedChunked: 0, pending: 3, status: "pending" });
    expect(before.body.vaults).toEqual([expect.objectContaining({ vaultId: f.vault, backfill: null })]);
    expect(JSON.stringify(before.body)).not.toMatch(/Leave|policy|A\.md/);

    const started = await http(f.owner, "POST", `/orgs/${f.org}/system/passage-index/backfill`);
    expect(started.status).toBe(202);
    expect(started.body.queued).toBe(1);
    await kickChunkBackfills();
    const after = await http(f.owner, "GET", `/orgs/${f.org}/system/passage-index`);
    expect(after.body).toMatchObject({ notes: 2, liveChunked: 2, approvedChunked: 1, pending: 0, status: "current", embeddedChunks: 0 });
    expect(after.body.chunks).toBeGreaterThan(0);
    expect(after.body.vaults[0].backfill).toMatchObject({ status: "done", total: 2, processed: 2, chunked: 2, failed: 0 });
    const { rows: audit } = await pool.query("SELECT action FROM admin_audit WHERE org_id = $1 AND action = 'passage_index.backfill'", [f.org]);
    expect(audit).toHaveLength(1);
    // A finished backfill is queued again on request (and finds nothing to do).
    expect((await http(f.owner, "POST", `/orgs/${f.org}/system/passage-index/backfill`)).body.queued).toBe(1);
    await kickChunkBackfills();
  });

  it("keyword chunk search starts from the readable set and its readings", async () => {
    const f = await fixture();
    const open = await f.note("Kestrel budget.md", "# Kestrel budget\n\nThe kestrel budget is ninety thousand.\n");
    const secret = await f.note("Kestrel reorg.md", "# Kestrel reorg\n\nThe kestrel reorg moves the falcon team.\n");
    await seedItemPrivate(f.org, "file", secret);
    // Private takes it from the team; the owner reads it through a share by name.
    await seedShare(f.org, "file", secret, f.owner.userId, "view");
    const published = await f.note("Pricing rules.md", "# Pricing rules\n\nDiscounts need approval within two days.\n");
    await recordApproval({
      docId: published,
      vaultId: f.vault,
      content: "# Pricing rules\n\nDiscounts need approval within three days.\n",
      approvedBy: f.owner.userId,
    });
    await indexDoc(published);
    const never = await f.note("Unpublished.md", "# Unpublished\n\nDiscounts kestrel draft only.\n");
    const otherOrg = await seedOrg("Other", `other-${crypto.randomUUID()}`);
    const otherVault = await seedVault(otherOrg);
    const foreign = await seedNote(otherVault, null, "Foreign.md");
    await docWriter.setContent(otherVault, foreign, "# Foreign\n\nKestrel kestrel kestrel.\n");

    const docsFor = async (user: TestUser, q: string, opts: { approvedFirst?: boolean } = {}) => {
      const readings = await chunkReadingsFor(user.userId, f.vault);
      return docsByBestChunk(await searchChunks({ vaultId: f.vault, query: q, k: 20, ...readings, ...opts }));
    };
    // The member is not let into the Private note; the owner, shared by name, is.
    expect(await docsFor(f.member, "What does the kestrel reorg move?")).not.toContain(secret);
    expect(await docsFor(f.member, "kestrel")).toEqual(expect.arrayContaining([open]));
    expect((await docsFor(f.owner, "What does the kestrel reorg move?"))[0]).toBe(secret);
    // An id outside the vault, or of a deleted note, scores nothing even if passed.
    const hits = await searchChunks({ vaultId: f.vault, query: "kestrel", k: 20, live: [open, foreign] });
    expect(docsByBestChunk(hits)).toEqual([open]);
    await http(f.owner, "DELETE", `/notes/${open}`);
    expect(await searchChunks({ vaultId: f.vault, query: "kestrel", k: 20, live: [open] })).toEqual([]);

    // Readings: live finds the draft's words, approved-first and approved-only the approved ones.
    const q2 = "How many days do discounts need for approval?";
    const live = await searchChunks({ vaultId: f.vault, query: "two days", k: 5, live: [published] });
    expect(live.map((h) => [h.docId, h.reading])).toEqual([[published, "live"]]);
    const first = await searchChunks({ vaultId: f.vault, query: q2, k: 5, live: [published, never], approvedFirst: true });
    const firstPub = first.filter((h) => h.docId === published);
    expect(firstPub.map((h) => h.reading)).toEqual(["approved"]);
    expect(firstPub[0].text).toContain("three days");
    expect(first.some((h) => h.docId === never && h.reading === "live")).toBe(true);
    // Published-only: only approved chunks, and a never-approved page finds nothing.
    const pubOnly = await searchChunks({ vaultId: f.vault, query: "discounts", k: 5, live: [], approved: [published, never] });
    expect(pubOnly.map((h) => [h.docId, h.reading])).toEqual([[published, "approved"]]);
    expect(pubOnly.some((h) => h.text.includes("two days"))).toBe(false);
    expect(await searchChunks({ vaultId: f.vault, query: "draft", k: 5, live: [], approved: [never] })).toEqual([]);
    // Every chunk searched here has no embedding yet.
    expect((await pool.query("SELECT count(*)::int AS n FROM note_chunks WHERE embedding IS NOT NULL")).rows[0].n).toBe(0);
    // Stopwords alone still search; nothing searchable returns nothing.
    expect(docsByBestChunk(await searchChunks({ vaultId: f.vault, query: "the", k: 5, live: [secret] }))).toEqual([secret]);
    expect(await searchChunks({ vaultId: f.vault, query: "?!", k: 5, live: [secret] })).toEqual([]);
    expect(chunkMarkdown("").chunks).toEqual([]);
  });

  it("keeps an untouched duplicate section's embedding when the other copy is edited", async () => {
    const f = await fixture();
    const twin = `# Twins\n\n## Same\n\nRepeated words about the office.\n\n## Same\n\nRepeated words about the office.\n`;
    const doc = await f.note("Twins.md", twin);
    const before = await chunks(doc);
    const same = before.filter((r) => r.heading_path.endsWith("Same"));
    expect(same.map((r) => r.chunk_id)).toEqual([same[0].chunk_id, `${same[0].chunk_id}~2`]);
    await pool.query("UPDATE note_chunks SET embedding = '[1]'::jsonb, embedder_id = 'e1' WHERE doc_id = $1 AND chunk_id = $2", [doc, same[0].chunk_id]);
    await pool.query("UPDATE note_chunks SET embedding = '[2]'::jsonb, embedder_id = 'e2' WHERE doc_id = $1 AND chunk_id = $2", [doc, same[1].chunk_id]);

    await docWriter.setContent(f.vault, doc, twin.replace("Repeated words about the office.", "Edited words about the office."));
    const after = (await chunks(doc)).filter((r) => r.heading_path.endsWith("Same"));
    const untouched = after.find((r) => r.text === "Repeated words about the office.")!;
    const edited = after.find((r) => r.text === "Edited words about the office.")!;
    // The untouched section's id lost its ~2, but its embedding came with it.
    expect(untouched.chunk_id).toBe(same[0].chunk_id);
    expect(untouched.embedding).not.toBeNull();
    expect(untouched.embedder_id).toMatch(/^e[12]$/);
    expect(edited.embedding).toBeNull();
    expect(edited.embedder_id).toBeNull();
  });

  it("never searches a superseded or removed approval, and boot recovery redoes it", async () => {
    const f = await fixture();
    const a = await f.note("Pricing.md", "# Pricing\n\nDiscounts need approval within two days.\n");
    const b = await f.note("Travel.md", "# Travel\n\nBook trains with the travel desk.\n");
    for (const d of [a, b]) {
      const text = await docWriter.readContent(f.vault, d);
      expect((await http(f.owner, "POST", `/notes/${d}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);
    }
    const pub = (q: string, docs: string[]) => searchChunks({ vaultId: f.vault, query: q, k: 10, live: [], approved: docs });
    const first = (q: string, docs: string[]) => searchChunks({ vaultId: f.vault, query: q, k: 10, live: docs, approvedFirst: true });
    expect(docsByBestChunk(await pub("two days", [a]))).toEqual([a]);

    // (a) Approval B lands but the process dies before its chunks are written.
    await recordApproval({ docId: a, vaultId: f.vault, content: "# Pricing\n\nDiscounts need approval within five days.\n", approvedBy: f.owner.userId });
    expect((await chunks(a, "approved"))[0].text).toContain("two days"); // the stale rows are still there
    expect(await pub("two days", [a])).toEqual([]);
    expect(await first("two days", [a])).toEqual([]);
    // (b) The approval row is gone while its chunks remain.
    await pool.query("DELETE FROM note_approvals WHERE doc_id = $1", [b]);
    expect((await chunks(b, "approved")).length).toBeGreaterThan(0);
    expect(await pub("travel desk", [b])).toEqual([]);
    // Approved-first falls back to the live words once there is no approval.
    expect((await first("travel desk", [b])).map((h) => h.reading)).toEqual(["live"]);

    // Boot finds both vaults' readings stale and redoes them.
    await pool.query("UPDATE chunk_backfill SET status = 'done'");
    await resumeChunkBackfills({ pauseMs: 0 });
    expect((await chunks(a, "approved")).map((r) => r.text)).toEqual(["Discounts need approval within five days."]);
    expect(docsByBestChunk(await pub("five days", [a]))).toEqual([a]);
    expect(await chunks(b, "approved")).toEqual([]);
    expect((await pool.query("SELECT 1 FROM note_chunk_state WHERE doc_id = $1 AND reading = 'approved'", [b])).rowCount).toBe(0);
  });

  it("never reports more processed notes than the vault holds after a delete mid-run", async () => {
    const f = await fixture();
    const docs: string[] = [];
    for (let i = 0; i < 3; i++) docs.push(await f.note(`N${i}.md`, `# N${i}\n\nText ${i}.\n`));
    await pool.query("DELETE FROM note_chunk_state");
    await enqueueChunkBackfill([f.vault]);
    expect(await runChunkBackfill(f.vault, { batchSize: 2, maxBatches: 1, pauseMs: 0 })).toBe("stopped");
    const job = async () => (await pool.query("SELECT status, total, processed FROM chunk_backfill WHERE vault_id = $1", [f.vault])).rows[0];
    expect(await job()).toMatchObject({ total: 3, processed: 2 });
    const [firstDone] = [...docs].sort();
    expect((await http(f.owner, "DELETE", `/notes/${firstDone}`)).status).toBeLessThan(300);
    expect(await runChunkBackfill(f.vault, { batchSize: 2, pauseMs: 0 })).toBe("done");
    expect(await job()).toEqual({ status: "done", total: 2, processed: 2 });
  });

  it("runs a vault queued while another vault's backfill is in flight, and one queued again", async () => {
    const f = await fixture();
    const vaultB = await seedVault(f.org, "Second");
    for (let i = 0; i < 4; i++) {
      await f.note(`A${i}.md`, `# A${i}\n\nAlpha ${i}.\n`);
      const id = await seedNote(vaultB, null, `B${i}.md`, f.owner.userId);
      await docWriter.setContent(vaultB, id, `# B${i}\n\nBeta ${i}.\n`);
    }
    await pool.query("DELETE FROM note_chunk_state");
    const status = async (v: string) => (await pool.query("SELECT status FROM chunk_backfill WHERE vault_id = $1", [v])).rows[0]?.status;
    const until = async (ok: () => Promise<boolean>) => {
      for (let i = 0; i < 400 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 10));
    };
    const opts = { batchSize: 1, pauseMs: 40 };
    await enqueueChunkBackfill([f.vault]);
    const drain = kickChunkBackfills(opts);
    await until(async () => (await status(f.vault)) === "running");
    // B is queued while A runs (the drain snapshot did not hold it).
    expect(await enqueueChunkBackfill([vaultB])).toEqual([vaultB]);
    expect(kickChunkBackfills(opts)).toBe(drain);
    await until(async () => (await status(vaultB)) === "running");
    // A, already done in this drain, is queued again while B runs.
    expect(await status(f.vault)).toBe("done");
    expect(await enqueueChunkBackfill([f.vault])).toEqual([f.vault]);
    expect(kickChunkBackfills(opts)).toBe(drain);
    await drain;
    expect(await status(vaultB)).toBe("done");
    expect(await status(f.vault)).toBe("done");
    const { rows } = await pool.query("SELECT vault_id, processed, total FROM chunk_backfill ORDER BY vault_id");
    for (const r of rows) expect(r.processed).toBe(r.total);
  });

  it("takes the copy's embedding when the surviving duplicate's own row had none", async () => {
    const f = await fixture();
    const twin = `# Twins\n\n## Same\n\nRepeated words about the office.\n\n## Same\n\nRepeated words about the office.\n`;
    const doc = await f.note("Twins.md", twin);
    const same = (await chunks(doc)).filter((r) => r.heading_path.endsWith("Same"));
    // Only the second copy (~2) has an embedding.
    await pool.query("UPDATE note_chunks SET embedding = '[2]'::jsonb, embedder_id = 'e2' WHERE doc_id = $1 AND chunk_id = $2", [doc, same[1].chunk_id]);
    await docWriter.setContent(f.vault, doc, twin.replace("Repeated words about the office.", "Edited words about the office."));
    const untouched = (await chunks(doc)).find((r) => r.text === "Repeated words about the office.")!;
    expect(untouched.chunk_id).toBe(same[0].chunk_id);
    expect(untouched.embedding).toEqual([2]);
    expect(untouched.embedder_id).toBe("e2");
  });

  it("boot repairs a note gone stale behind a stopped backfill's cursor", async () => {
    const f = await fixture();
    const docs: string[] = [];
    for (let i = 0; i < 5; i++) docs.push(await f.note(`S${i}.md`, `# S${i}\n\nText ${i}.\n`));
    await pool.query("DELETE FROM note_chunk_state");
    await pool.query("DELETE FROM note_chunks");
    await enqueueChunkBackfill([f.vault]);
    expect(await runChunkBackfill(f.vault, { batchSize: 2, maxBatches: 1, pauseMs: 0 })).toBe("stopped");
    const [behind] = [...docs].sort();
    const { rows: before } = await pool.query("SELECT cursor FROM chunk_backfill WHERE vault_id = $1", [f.vault]);
    expect(before[0].cursor > behind).toBe(true);
    // The process stops; meanwhile a note the walk already passed gets an approval.
    await recordApproval({ docId: behind, vaultId: f.vault, content: "# S\n\nApproved behind the cursor.\n", approvedBy: f.owner.userId });
    await resumeChunkBackfills({ pauseMs: 0 });
    expect((await chunks(behind, "approved")).map((r) => r.text)).toEqual(["Approved behind the cursor."]);
    const { rows } = await pool.query("SELECT status, processed, total FROM chunk_backfill WHERE vault_id = $1", [f.vault]);
    expect(rows[0]).toEqual({ status: "done", processed: 5, total: 5 });
    for (const d of docs) expect((await chunks(d)).length).toBeGreaterThan(0);
  });

  it("boot clears approved chunks left with no state row and no approval", async () => {
    const f = await fixture();
    const doc = await f.note("Orphan.md", "# Orphan\n\nApproved once.\n");
    expect((await http(f.owner, "POST", `/notes/${doc}/approvals`, { expectedRevision: revisionOf(await docWriter.readContent(f.vault, doc)) })).status).toBe(201);
    expect((await chunks(doc, "approved")).length).toBeGreaterThan(0);
    await enqueueChunkBackfill([f.vault]);
    await runChunkBackfill(f.vault, { pauseMs: 0 });
    // A partial state: the approval and its state row are gone, its chunks are not.
    await pool.query("DELETE FROM note_approvals WHERE doc_id = $1", [doc]);
    await pool.query("DELETE FROM note_chunk_state WHERE doc_id = $1 AND reading = 'approved'", [doc]);
    expect((await chunks(doc, "approved")).length).toBeGreaterThan(0);
    await resumeChunkBackfills({ pauseMs: 0 });
    expect(await chunks(doc, "approved")).toEqual([]);
    expect((await chunks(doc)).length).toBeGreaterThan(0);
  });

  it("ranks a padded chunk below a concise one: BM25 length counts every term, not distinct ones (#230)", async () => {
    const f = await fixture();
    const padded = await f.note("Padded.md", `target target ${Array(200).fill("filler").join(" ")}\n`);
    const concise = await f.note("Concise.md", "target filler\n");
    const hits = await searchChunks({ vaultId: f.vault, query: "target", k: 10, live: [padded, concise] });
    expect(docsByBestChunk(hits)).toEqual([concise, padded]);
    const score = (d: string) => hits.find((h) => h.docId === d)!.score;
    expect(score(concise)).toBeGreaterThan(score(padded));
  });

  it("runs a vault requeued while another instance still holds its lock after marking it done (#230)", async () => {
    const f = await fixture();
    const docs: string[] = [];
    for (let i = 0; i < 3; i++) docs.push(await f.note(`R${i}.md`, `# R${i}\n\nText ${i}.\n`));
    await pool.query("DELETE FROM note_chunk_state");
    await enqueueChunkBackfill([f.vault]);
    // Instance B: its own pool, so its advisory lock attempt is another session.
    const poolB = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    let bResult: number | null = null;
    let statusSeenByB: string | null = null;
    let fired = false;
    // Instance A: right after its "done" write, while it still holds the lock,
    // a note goes stale and B requeues the vault, finds it busy and gives up.
    const dbA = {
      connect: () => pool.connect(),
      query: (async (...args: unknown[]) => {
        const r = await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
        const sql = String(args[0]);
        if (!fired && /SET status = 'done'/.test(sql)) {
          fired = true;
          await poolB.query("DELETE FROM note_chunk_state WHERE doc_id = $1", [docs[0]]);
          await poolB.query("DELETE FROM note_chunks WHERE doc_id = $1", [docs[0]]);
          expect(await enqueueChunkBackfill([f.vault], poolB)).toEqual([f.vault]);
          bResult = await drainChunkBackfills({ db: poolB, pauseMs: 0 });
          statusSeenByB = (await poolB.query("SELECT status FROM chunk_backfill WHERE vault_id = $1", [f.vault])).rows[0].status;
        }
        return r;
      }) as pg.Pool["query"],
    };
    try {
      await drainChunkBackfills({ db: dbA, pauseMs: 0 });
    } finally {
      await poolB.end();
    }
    expect(fired).toBe(true);
    expect(bResult).toBe(0);
    expect(statusSeenByB).toBe("pending");
    const { rows } = await pool.query("SELECT status, processed, total FROM chunk_backfill WHERE vault_id = $1", [f.vault]);
    expect(rows[0]).toEqual({ status: "done", processed: 3, total: 3 });
    expect((await chunks(docs[0])).length).toBeGreaterThan(0);
    expect((await pool.query("SELECT 1 FROM note_chunk_state WHERE doc_id = $1 AND reading = 'live'", [docs[0]])).rowCount).toBe(1);
  });

  it("boot recovery renames the approved heading of a page re-approved unchanged behind the cursor (#230)", async () => {
    const f = await fixture();
    const docs: string[] = [];
    for (let i = 0; i < 5; i++) docs.push(await f.note(`P${i}.md`, `Words of page ${i}.\n`));
    const [behind] = [...docs].sort();
    await pool.query("UPDATE notes SET rel_path = 'Original.md' WHERE id = $1", [behind]);
    const text = await docWriter.readContent(f.vault, behind);
    expect((await http(f.owner, "POST", `/notes/${behind}/approvals`, { expectedRevision: revisionOf(text) })).status).toBe(201);
    expect((await chunks(behind, "approved")).map((r) => r.heading_path)).toEqual(["Original"]);
    // A backfill stops mid-way with its cursor past the page.
    await pool.query("DELETE FROM note_chunk_state WHERE reading = 'live'");
    await enqueueChunkBackfill([f.vault]);
    expect(await runChunkBackfill(f.vault, { batchSize: 2, maxBatches: 1, pauseMs: 0 })).toBe("stopped");
    const { rows: before } = await pool.query("SELECT cursor FROM chunk_backfill WHERE vault_id = $1", [f.vault]);
    expect(before[0].cursor > behind).toBe(true);
    // The process stops; the page is renamed and re-approved with the same text,
    // and nothing re-chunks its approved reading.
    await pool.query("UPDATE notes SET rel_path = 'Renamed.md' WHERE id = $1", [behind]);
    await recordApproval({ docId: behind, vaultId: f.vault, content: text, approvedBy: f.owner.userId });
    await resumeChunkBackfills({ pauseMs: 0 });
    expect((await chunks(behind, "approved")).map((r) => r.heading_path)).toEqual(["Renamed"]);
    const { rows } = await pool.query("SELECT status FROM chunk_backfill WHERE vault_id = $1", [f.vault]);
    expect(rows[0].status).toBe("done");
  });

  it("shows passage index counts only to server admins, so an owner cannot count a member's My notes (#230)", async () => {
    const f = await fixture();
    const saved = config.systemAdminEmails;
    (config as any).systemAdminEmails = undefined;
    try {
      // Another workspace on the server: its owners are not the server's admins.
      await seedOrg("Other", `chunks-other-${crypto.randomUUID()}`);
      const space = await http(f.member, "POST", `/vaults/${f.vault}/personal-space`);
      expect(space.status).toBeLessThan(300);
      const before = await http(f.owner, "GET", `/orgs/${f.org}/system/passage-index`);
      expect(before.status).toBe(403);
      expect(before.body).toEqual({ error: "system_admin_required", reason: expect.any(String) });
      const id = await seedNote(f.vault, space.body.folderId, `${space.body.path}/Private.md`, f.member.userId);
      await docWriter.setContent(f.vault, id, "# Private\n\nOnly mine.\n");
      const after = await http(f.owner, "GET", `/orgs/${f.org}/system/passage-index`);
      expect(after.status).toBe(403);
      expect(JSON.stringify(after.body)).not.toMatch(/"notes"/);
      const started = await http(f.owner, "POST", `/orgs/${f.org}/system/passage-index/backfill`);
      expect(started.status).toBe(403);
      expect((await pool.query("SELECT count(*)::int AS n FROM chunk_backfill")).rows[0].n).toBe(0);
      // A listed server admin still sees them.
      (config as any).systemAdminEmails = [f.owner.email.toLowerCase()];
      await pool.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [f.owner.userId]);
      expect((await http(f.owner, "GET", `/orgs/${f.org}/system/passage-index`)).status).toBe(200);
    } finally {
      (config as any).systemAdminEmails = saved;
    }
  });

  it("never loses a kick that lands just as a drain is finishing", async () => {
    // Fake drains, so a kick can be placed at every microtask after the
    // first pass returns: each must lead to a second pass, from the same
    // drain or a new one.
    for (let depth = 0; depth < 12; depth++) {
      let calls = 0;
      let late: Promise<number> | null = null;
      const drain = async () => {
        calls++;
        if (calls === 1) {
          let p: Promise<unknown> = Promise.resolve();
          for (let i = 0; i < depth; i++) p = p.then(() => undefined);
          void p.then(() => {
            late = kickChunkBackfills({}, drain);
          });
        }
        return 0;
      };
      await kickChunkBackfills({}, drain);
      for (let i = 0; i < 20 && !late; i++) await Promise.resolve();
      expect(late, `depth ${depth}: the late kick ran`).not.toBeNull();
      await late;
      expect(calls, `depth ${depth}: a second pass ran`).toBe(2);
    }
  });
});
