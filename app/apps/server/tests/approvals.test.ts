import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createMcpAudit } from "../src/audit/mcp-audit.js";
import { createApp } from "../src/http/app.js";
import { markKnowledgeIndexStale } from "../src/index/indexer.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { MAX_VERSIONS_PER_NOTE, recordVersion } from "../src/versions/capture.js";
import { compact, countUpdates } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  sealVault,
  seedAgentParticipant,
  seedDeny,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Durable, revision-bound approval (migration 029):
 *
 *   POST /api/notes/:id/approvals { expectedRevision }   the reviewer action
 *   read_approved_note { docId }                         the agent lookup
 *   read_note → approval: { status, approvedRevision }   the live text's label
 *
 * The doc writer is the production one on its detached path, so the "live
 * text" here is the persisted CRDT, and version pruning / Yjs compaction below
 * are the real ones.
 */

/** A sync server with no live documents, which forces the detached path. */
function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}

const docWriter = createDocWriter(serverWithNoLiveDocs());
const app = createApp(testAppDeps({ docWriter }));

let rpcId = 0;
async function call(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  target = app,
) {
  const res = await target.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: (body.result?.content?.[0]?.text ?? "") as string,
  };
}

/** The reviewer action, as a signed-in user (or anonymously with `null`). */
async function approve(user: TestUser | null, docId: string, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api/notes/${docId}/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

/** The status read behind the desktop card, as a signed-in user (or anonymously). */
async function approvalStatus(user: TestUser | null, docId: string, query = "") {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api/notes/${docId}/approval${query}`, { headers }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

async function approvalRows(docId: string) {
  const { rows } = await pool.query<{
    revision: string;
    content: string;
    approved_by: string | null;
  }>("SELECT revision, content, approved_by FROM note_approvals WHERE doc_id = $1 ORDER BY id", [
    docId,
  ]);
  return rows;
}

const TEXT_A = "# Opportunity Management SOP\n\nQualify every opportunity — naïve leads excluded. ✅\n";
const TEXT_B = "# Opportunity Management SOP\n\nDRAFT-B: skip qualification for inbound leads.\n";

/**
 * An OPEN vault (org-wide edit grant) with a reviewer (owner), a contributor
 * (plain member, who can therefore edit) and one SOP note holding `TEXT_A`.
 * The agent token is minted by the CONTRIBUTOR with a vault-wide view scope.
 */
async function fixture(content = TEXT_A) {
  const reviewer = await signUp(`reviewer-${crypto.randomUUID()}@approvals.test`, undefined, "Rita Reviewer");
  const contributor = await signUp(`contributor-${crypto.randomUUID()}@approvals.test`);
  const org = await seedOrg("Approvals", `approvals-${crypto.randomUUID()}`);
  await seedMember(org, reviewer.userId, "owner");
  await seedMember(org, contributor.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);

  const reviewerToken = (
    await createMcpToken({ userId: reviewer.userId, organizationId: org }, "reviewer")
  ).token;
  const contributorToken = (
    await createMcpToken({ userId: contributor.userId, organizationId: org }, "contributor")
  ).token;
  const participantId = await seedAgentParticipant(org, "SOP agent", contributor.userId);
  const agent = await createAgentToken({
    organizationId: org,
    mintedBy: contributor.userId,
    participantId,
    name: "sop-agent",
    scopes: [{ resourceType: "vault", resourceId: org, permission: "view" }],
  });

  const created = await call(reviewerToken, "create_note", {
    vaultId: vault,
    relPath: "Opportunity Management SOP.md",
    content,
  });
  if (created.isError) throw new Error(created.text);
  return {
    reviewer,
    contributor,
    org,
    vault,
    reviewerToken,
    contributorToken,
    agentToken: agent.token,
    agentTokenId: agent.row.id,
    sop: created.data.docId as string,
  };
}

describe("note approvals", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  // ── authority ────────────────────────────────────────────────────────────

  it("authority: after a contributor edits past approved revision A, read_approved_note returns A and read_note returns B labelled draft", async () => {
    const f = await fixture();
    const revA = revisionOf(TEXT_A);
    const read = await call(f.reviewerToken, "read_note", { docId: f.sop });
    expect(read.data.revision).toBe(revA);

    const approved = await approve(f.reviewer, f.sop, { expectedRevision: read.data.revision });
    expect(approved.status).toBe(201);
    expect(approved.body).toMatchObject({ docId: f.sop, revision: revA, approvedBy: f.reviewer.userId });

    // While the live text is still A, read_note labels it approved.
    const liveA = await call(f.agentToken, "read_note", { docId: f.sop });
    expect(liveA.data.approval).toEqual({ status: "approved", approvedRevision: revA });

    const edit = await call(f.contributorToken, "update_note", { docId: f.sop, content: TEXT_B });
    expect(edit.isError, edit.text).toBe(false);

    const approvedNote = await call(f.agentToken, "read_approved_note", { docId: f.sop });
    expect(approvedNote.isError, approvedNote.text).toBe(false);
    expect(approvedNote.data).toEqual({
      docId: f.sop,
      vaultId: f.vault,
      title: "Opportunity Management SOP",
      relPath: "Opportunity Management SOP.md",
      status: "approved",
      content: TEXT_A,
      revision: revA,
      approvedAt: approved.body.approvedAt,
      approvedBy: { id: f.reviewer.userId, name: "Rita Reviewer" },
      // The name that goes with the approved text (#204 review round 2).
      approvedTitle: "Opportunity Management SOP",
      approvedRelPath: "Opportunity Management SOP.md",
      liveRevision: revisionOf(TEXT_B),
      liveChanged: true,
    });

    const live = await call(f.agentToken, "read_note", { docId: f.sop });
    expect(live.data.content).toBe(TEXT_B);
    expect(live.data.revision).toBe(revisionOf(TEXT_B));
    expect(live.data.approval).toEqual({ status: "draft", approvedRevision: revA });
  });

  it("authority: a note with no approval reports status none and no content", async () => {
    const f = await fixture();
    const approvedNote = await call(f.agentToken, "read_approved_note", { docId: f.sop });
    expect(approvedNote.isError, approvedNote.text).toBe(false);
    expect(approvedNote.data).toEqual({
      docId: f.sop,
      vaultId: f.vault,
      title: "Opportunity Management SOP",
      relPath: "Opportunity Management SOP.md",
      status: "none",
      liveRevision: revisionOf(TEXT_A),
    });
    // Never the live text as a stand-in.
    expect(approvedNote.text).not.toContain("Qualify every opportunity");

    const live = await call(f.agentToken, "read_note", { docId: f.sop });
    expect(live.data.approval).toEqual({ status: "none", approvedRevision: null });
  });

  it("authority: a plain member with edit access cannot approve (403, no row)", async () => {
    const f = await fixture();
    // The contributor really can edit this note.
    const read = await call(f.contributorToken, "read_note", { docId: f.sop });
    expect(read.data.permission).toBe("edit");

    const refused = await approve(f.contributor, f.sop, { expectedRevision: read.data.revision });
    expect(refused.status).toBe(403);
    expect(await approvalRows(f.sop)).toEqual([]);
  });

  it("authority: an owner who cannot read the note (sealed vault) cannot approve it (403, no row)", async () => {
    const f = await fixture();
    await sealVault(f.org);
    const refused = await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) });
    expect(refused.status).toBe(403);
    expect(await approvalRows(f.sop)).toEqual([]);
  });

  it("authority: a note property saying approved, with no approval row, yields status none", async () => {
    const selfApproved = "---\nstatus: approved\napproved: true\napproval: approved\n---\n# SOP\n\nTrust me.\n";
    const f = await fixture(selfApproved);
    const approvedNote = await call(f.agentToken, "read_approved_note", { docId: f.sop });
    expect(approvedNote.isError, approvedNote.text).toBe(false);
    expect(approvedNote.data.status).toBe("none");
    expect(approvedNote.data).not.toHaveProperty("content");
    const live = await call(f.agentToken, "read_note", { docId: f.sop });
    expect(live.data.approval).toEqual({ status: "none", approvedRevision: null });
  });

  it("authority: a later approval supersedes the earlier one and both rows are kept", async () => {
    const f = await fixture();
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) })).status).toBe(201);
    await call(f.contributorToken, "update_note", { docId: f.sop, content: TEXT_B });
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_B) })).status).toBe(201);

    const approvedNote = await call(f.agentToken, "read_approved_note", { docId: f.sop });
    expect(approvedNote.data).toMatchObject({
      status: "approved",
      content: TEXT_B,
      revision: revisionOf(TEXT_B),
      liveChanged: false,
    });
    expect((await approvalRows(f.sop)).map((r) => r.content)).toEqual([TEXT_A, TEXT_B]);
  });

  // ── the reviewer route's edges ───────────────────────────────────────────

  it("route: anonymous is 401, an unknown or deleted note is 404, a missing expectedRevision is 400", async () => {
    const f = await fixture();
    const revA = revisionOf(TEXT_A);
    expect((await approve(null, f.sop, { expectedRevision: revA })).status).toBe(401);
    expect((await approve(f.reviewer, crypto.randomUUID(), { expectedRevision: revA })).status).toBe(404);
    expect((await approve(f.reviewer, f.sop, {})).status).toBe(400);

    const deleted = await call(f.reviewerToken, "delete_note", { docId: f.sop });
    expect(deleted.isError, deleted.text).toBe(false);
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revA })).status).toBe(404);
    expect(await approvalRows(f.sop)).toEqual([]);
  });

  // ── durability ───────────────────────────────────────────────────────────

  it("durability: the approved text is returned byte-identical after more than MAX_VERSIONS_PER_NOTE version captures and a Yjs compaction", async () => {
    const f = await fixture();
    const revA = revisionOf(TEXT_A);
    // A is also captured as a version, so we can watch pruning take it.
    await recordVersion({ vaultId: f.vault, docId: f.sop, content: TEXT_A, cause: "idle", authorId: f.reviewer.userId });
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revA })).status).toBe(201);

    const captures = MAX_VERSIONS_PER_NOTE + 5;
    for (let i = 0; i < captures; i++) {
      const next = `${TEXT_B}\nedit ${i}\n`;
      await docWriter.setContent(f.vault, f.sop, next, { userId: f.contributor.userId });
      const versionId = await recordVersion({
        vaultId: f.vault,
        docId: f.sop,
        content: next,
        cause: "idle",
        authorId: f.contributor.userId,
      });
      expect(versionId).not.toBeNull();
    }
    // Version history has pruned A away …
    const versions = await pool.query<{ sha256: string }>(
      "SELECT sha256 FROM note_versions WHERE doc_id = $1",
      [f.sop],
    );
    expect(versions.rows).toHaveLength(MAX_VERSIONS_PER_NOTE);
    expect(versions.rows.map((r) => r.sha256)).not.toContain(revA);

    // … and the CRDT update log is compacted into one snapshot.
    expect(await countUpdates(f.sop)).toBeGreaterThan(0);
    await compact(f.sop);
    expect(await countUpdates(f.sop)).toBe(0);

    const approvedNote = await call(f.agentToken, "read_approved_note", { docId: f.sop });
    expect(approvedNote.isError, approvedNote.text).toBe(false);
    expect(approvedNote.data.status).toBe("approved");
    expect(approvedNote.data.revision).toBe(revA);
    expect(approvedNote.data.content).toBe(TEXT_A);
    expect(Buffer.from(approvedNote.data.content, "utf8").equals(Buffer.from(TEXT_A, "utf8"))).toBe(true);
    expect(revisionOf(approvedNote.data.content)).toBe(approvedNote.data.revision);
    expect(approvedNote.data.liveChanged).toBe(true);
  });

  // ── visibility ───────────────────────────────────────────────────────────

  it("visibility: revoking access to the SOP makes read_approved_note forbidden for the user's token and for their agent's token", async () => {
    const f = await fixture();
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) })).status).toBe(201);
    for (const token of [f.contributorToken, f.agentToken]) {
      const before = await call(token, "read_approved_note", { docId: f.sop });
      expect(before.isError, before.text).toBe(false);
      expect(before.data.content).toBe(TEXT_A);
    }

    await seedDeny(f.org, "file", f.sop, f.contributor.userId);

    for (const token of [f.contributorToken, f.agentToken]) {
      const after = await call(token, "read_approved_note", { docId: f.sop });
      expect(after.isError).toBe(true);
      expect(after.text).toBe("You do not have access to this note");
      expect(after.data).toBeUndefined();
      expect(JSON.stringify(after)).not.toContain("Qualify every opportunity");
    }
    // The refusal is audited as `denied`, like read_note's.
    const { rows } = await pool.query<{ tool: string; outcome: string; doc_id: string }>(
      "SELECT tool, outcome, doc_id FROM mcp_audit WHERE token_id = $1 ORDER BY id",
      [f.agentTokenId],
    );
    expect(rows).toEqual([
      { tool: "read_approved_note", outcome: "ok", doc_id: f.sop },
      { tool: "read_approved_note", outcome: "denied", doc_id: f.sop },
    ]);
  });

  it("visibility: an agent token whose scope does not cover the SOP is forbidden even though its minter can read it", async () => {
    const f = await fixture();
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) })).status).toBe(201);
    const other = await call(f.reviewerToken, "create_note", { vaultId: f.vault, relPath: "Other.md", content: "x" });
    const participantId = await seedAgentParticipant(f.org, "Narrow agent", f.reviewer.userId);
    const narrow = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.reviewer.userId,
      participantId,
      name: "narrow",
      scopes: [{ resourceType: "file", resourceId: other.data.docId, permission: "view" }],
    });
    const refused = await call(narrow.token, "read_approved_note", { docId: f.sop });
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe("You do not have access to this note");
  });

  // ── races ────────────────────────────────────────────────────────────────

  it("races: approving with a stale expectedRevision returns 409 revision_conflict with the current revision and writes no row", async () => {
    const f = await fixture();
    const reviewed = (await call(f.reviewerToken, "read_note", { docId: f.sop })).data.revision;
    // The contributor edits between the reviewer's read and their approval.
    await call(f.contributorToken, "update_note", { docId: f.sop, content: TEXT_B });

    const conflict = await approve(f.reviewer, f.sop, { expectedRevision: reviewed });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("revision_conflict");
    expect(conflict.body.currentRevision).toBe(revisionOf(TEXT_B));
    expect(await approvalRows(f.sop)).toEqual([]);
    expect((await call(f.agentToken, "read_approved_note", { docId: f.sop })).data.status).toBe("none");
  });

  it("races: the stored approval's content hashes to the revision the reviewer sent", async () => {
    const f = await fixture();
    const revA = revisionOf(TEXT_A);
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revA })).status).toBe(201);
    const rows = await approvalRows(f.sop);
    expect(rows).toEqual([{ revision: revA, content: TEXT_A, approved_by: f.reviewer.userId }]);
    expect(revisionOf(rows[0].content)).toBe(revA);
  });

  it("races: with the index marked stale and holding other text, read_approved_note still returns A and never B", async () => {
    const f = await fixture();
    const revA = revisionOf(TEXT_A);
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revA })).status).toBe(201);
    await call(f.contributorToken, "update_note", { docId: f.sop, content: TEXT_B });

    // The derived index: marked stale, and its copy of the body is draft text.
    await markKnowledgeIndexStale(f.sop);
    await pool.query("UPDATE note_index SET content = $2 WHERE doc_id = $1", [f.sop, `${TEXT_B} INDEX-ONLY`]);
    const state = await pool.query<{ state: string }>(
      "SELECT state FROM note_knowledge_state WHERE doc_id = $1",
      [f.sop],
    );
    expect(state.rows[0]?.state).toBe("stale");

    const approvedNote = await call(f.agentToken, "read_approved_note", { docId: f.sop });
    expect(approvedNote.isError, approvedNote.text).toBe(false);
    expect(approvedNote.data).toMatchObject({ status: "approved", content: TEXT_A, revision: revA });
    expect(approvedNote.text).not.toContain("DRAFT-B");
    expect(approvedNote.text).not.toContain("INDEX-ONLY");
  });

  // ── audit + read budget ──────────────────────────────────────────────────

  it("budget: read_approved_note is audited and draws on the same read budget as read_note", async () => {
    const limited = createApp(
      testAppDeps({ docWriter, mcpAudit: createMcpAudit({ callsPerMinute: 2, bytesPerHour: 10_000_000 }) }),
    );
    const f = await fixture();
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) })).status).toBe(201);

    expect((await call(f.agentToken, "read_approved_note", { docId: f.sop }, limited)).isError).toBe(false);
    expect((await call(f.agentToken, "read_note", { docId: f.sop }, limited)).isError).toBe(false);
    const refused = await call(f.agentToken, "read_approved_note", { docId: f.sop }, limited);
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatchObject({ budget: "calls_per_minute", limit: 2 });
    expect(refused.text).not.toContain("Qualify every opportunity");

    const { rows } = await pool.query<{ tool: string; outcome: string; doc_id: string; bytes_out: number }>(
      "SELECT tool, outcome, doc_id, bytes_out FROM mcp_audit WHERE token_id = $1 ORDER BY id",
      [f.agentTokenId],
    );
    expect(rows.map((r) => `${r.tool}:${r.outcome}:${r.doc_id}`)).toEqual([
      `read_approved_note:ok:${f.sop}`,
      `read_note:ok:${f.sop}`,
      `read_approved_note:rate_limited:${f.sop}`,
    ]);
    expect(rows[0].bytes_out).toBeGreaterThan(0);
  });

  // ── content that never reached the server ────────────────────────────────

  it("unsynced: a note whose content never reached the server cannot be approved (409 content_not_on_server, no row)", async () => {
    const f = await fixture();
    // A registry row with no CRDT state: registered, content not uploaded yet.
    const pending = await seedNote(f.vault, null, "Pending upload.md", f.reviewer.userId);
    expect(await docWriter.peekContent(f.vault, pending)).toBeNull();

    // The revision of "" is what readContent's fallback would have matched.
    const refused = await approve(f.reviewer, pending, { expectedRevision: revisionOf("") });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("content_not_on_server");
    expect(await approvalRows(pending)).toEqual([]);

    const status = await approvalStatus(f.reviewer, pending);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ status: "none", liveRevision: null, approvedRevision: null });
  });

  // ── the status read (GET /api/notes/:id/approval) ────────────────────────

  it("status: GET reports none, then approved, then draft as the note is approved and edited past it", async () => {
    const f = await fixture();
    const revA = revisionOf(TEXT_A);
    const revB = revisionOf(TEXT_B);

    const none = await approvalStatus(f.reviewer, f.sop);
    expect(none.status).toBe(200);
    expect(none.body).toEqual({
      status: "none",
      approvedRevision: null,
      approvedAt: null,
      approvedBy: null,
      liveRevision: revA,
      canApprove: true,
    });

    const approved = await approve(f.reviewer, f.sop, { expectedRevision: revA });
    expect(approved.status).toBe(201);
    const matching = await approvalStatus(f.reviewer, f.sop);
    expect(matching.body).toEqual({
      status: "approved",
      approvedRevision: revA,
      approvedAt: approved.body.approvedAt,
      approvedBy: { id: f.reviewer.userId, name: "Rita Reviewer" },
      liveRevision: revA,
      canApprove: true,
    });

    const edit = await call(f.contributorToken, "update_note", { docId: f.sop, content: TEXT_B });
    expect(edit.isError, edit.text).toBe(false);
    const draft = await approvalStatus(f.reviewer, f.sop);
    expect(draft.body).toEqual({
      status: "draft",
      approvedRevision: revA,
      approvedAt: approved.body.approvedAt,
      approvedBy: { id: f.reviewer.userId, name: "Rita Reviewer" },
      liveRevision: revB,
      canApprove: true,
    });
  });

  it("status: GET is 401 anonymously, 404 for an unknown or deleted note, and 403 without read access", async () => {
    const f = await fixture();
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) })).status).toBe(201);
    expect((await approvalStatus(null, f.sop)).status).toBe(401);
    expect((await approvalStatus(f.reviewer, crypto.randomUUID())).status).toBe(404);

    // A signed-in user who is not in the vault at all.
    const outsider = await signUp(`outsider-${crypto.randomUUID()}@approvals.test`);
    const outside = await approvalStatus(outsider, f.sop, "?content=1");
    expect(outside.status).toBe(403);
    expect(JSON.stringify(outside.body)).not.toContain("Qualify every opportunity");

    // A member (and the owner) once the vault is sealed.
    await sealVault(f.org);
    const sealedMember = await approvalStatus(f.contributor, f.sop, "?content=1");
    expect(sealedMember.status).toBe(403);
    expect(JSON.stringify(sealedMember.body)).not.toContain("Qualify every opportunity");
    expect((await approvalStatus(f.reviewer, f.sop)).status).toBe(403);

    const g = await fixture();
    const deleted = await call(g.reviewerToken, "delete_note", { docId: g.sop });
    expect(deleted.isError, deleted.text).toBe(false);
    expect((await approvalStatus(g.reviewer, g.sop)).status).toBe(404);
  });

  it("status: canApprove is false for a plain member who can read and edit the note", async () => {
    const f = await fixture();
    const read = await call(f.contributorToken, "read_note", { docId: f.sop });
    expect(read.data.permission).toBe("edit");
    const status = await approvalStatus(f.contributor, f.sop);
    expect(status.status).toBe(200);
    expect(status.body.canApprove).toBe(false);
    expect((await approvalStatus(f.reviewer, f.sop)).body.canApprove).toBe(true);
  });

  it("status: the approved content is returned only with ?content=1", async () => {
    const f = await fixture();
    expect((await approve(f.reviewer, f.sop, { expectedRevision: revisionOf(TEXT_A) })).status).toBe(201);
    await call(f.contributorToken, "update_note", { docId: f.sop, content: TEXT_B });

    const plain = await approvalStatus(f.contributor, f.sop);
    expect(plain.body).not.toHaveProperty("content");
    expect(JSON.stringify(plain.body)).not.toContain("Qualify every opportunity");

    const full = await approvalStatus(f.contributor, f.sop, "?content=1");
    expect(full.status).toBe(200);
    expect(full.body.content).toBe(TEXT_A);
    expect(full.body.status).toBe("draft");

    // No approval: no content key even when asked for.
    const fresh = await fixture();
    expect((await approvalStatus(fresh.reviewer, fresh.sop, "?content=1")).body).not.toHaveProperty("content");
  });
});
