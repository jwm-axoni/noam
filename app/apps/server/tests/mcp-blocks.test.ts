import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { HocuspocusProvider } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createMcpAudit } from "../src/audit/mcp-audit.js";
import { createSyncServer, type SyncContext } from "../src/sync/hocuspocus.js";
import { formatDocName } from "../src/sync/doc-name.js";
import { mintSyncToken } from "../src/tokens/sync-token.js";
import { createDocWriter, type DocWriter, type TextOp } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { LIST_BLOCKS_EMBED_CAP } from "../src/mcp/service.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps, testAppDeps } from "./helpers/app.js";
import {
  seedAgentParticipant,
  seedFolder,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedUser,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * S2a: an agent works on a note block by block (`list_blocks`, `edit_block`,
 * `anchor_block`) while a human edits another part of the same note.
 *
 * Two apps: one over the in-memory doc writer for the gates, and one over a
 * REAL sync server for the concurrency proof, where a simulated human Yjs
 * client edits a later section while the agent rewrites the intro.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);
const mem = rec.docWriter;

let rpcId = 0;
async function callOn(a: ReturnType<typeof createApp>, token: string, name: string, args: Record<string, unknown>) {
  const res = await a.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: (body.result?.content?.[0]?.text ?? "") as string,
  };
}
afterAll(async () => {
  await pool.end();
});

const call = (token: string, name: string, args: Record<string, unknown>) => callOn(app, token, name, args);

async function tokenFor(userId: string, orgId: string): Promise<string> {
  return (await createMcpToken({ userId, organizationId: orgId }, "test")).token;
}

async function seedIndex(vaultId: string, docId: string, content: string): Promise<void> {
  await pool.query(
    `INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $3, $4)
     ON CONFLICT (doc_id) DO UPDATE SET content = EXCLUDED.content`,
    [docId, vaultId, docId, content],
  );
}

async function seedBlob(vaultId: string, orgId: string, relPath: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
     VALUES ($1, $2, $3, $4, 3, 'image/png', '\\x010203', $5, $6)`,
    [id, vaultId, orgId, id.replace(/-/g, ""), relPath, relPath.split("/").pop()],
  );
  return id;
}

const PLAYBOOK = [
  "# Sample Playbook",
  "",
  "## Intro ^intro",
  "",
  "Old intro paragraph.",
  "",
  "## Steps",
  "",
  "- first step",
  "- second step",
  "",
].join("\n");

describe("MCP block tools (gates, in-memory writer)", () => {
  let org: string;
  let owner: string;
  let viewer: string;
  let editor: string;
  let vault: string;
  let docId: string;
  let ownerToken: string;
  let viewerToken: string;
  let editorToken: string;

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    org = await seedOrg("Sample Org", `blocks-${randomUUID().slice(0, 8)}`);
    owner = await seedUser(`owner-${randomUUID()}@example.com`);
    viewer = await seedUser(`viewer-${randomUUID()}@example.com`);
    editor = await seedUser(`editor-${randomUUID()}@example.com`);
    await seedMember(org, owner, "owner");
    await seedMember(org, viewer, "member");
    await seedMember(org, editor, "member");
    vault = await seedVault(org);
    docId = await seedNote(vault, null, "Sample Playbook.md", owner);
    await seedShare(org, "file", docId, viewer, "view");
    await seedShare(org, "file", docId, editor, "edit");
    mem.store.set(docId, PLAYBOOK);
    ownerToken = await tokenFor(owner, org);
    viewerToken = await tokenFor(viewer, org);
    editorToken = await tokenFor(editor, org);
  });
  it("list_blocks returns each block's markdown, id, kind and the note revision", async () => {
    const r = await call(viewerToken, "list_blocks", { docId });
    expect(r.isError).toBe(false);
    expect(r.data.revision).toMatch(/^[0-9a-f]{64}$/);
    expect(r.data.blocks.map((b: any) => [b.index, b.kind, b.id, b.markdown])).toEqual([
      [0, "heading", null, "# Sample Playbook"],
      [1, "heading", "intro", "## Intro ^intro"],
      [2, "paragraph", null, "Old intro paragraph."],
      [3, "heading", null, "## Steps"],
      [4, "list", null, "- first step\n- second step"],
    ]);
    // The same revision read_note hands out.
    const read = await call(viewerToken, "read_note", { docId });
    expect(read.data.revision).toBe(r.data.revision);
    // Audited like read_note.
    const { rows } = await pool.query("SELECT tool, outcome, doc_id FROM mcp_audit WHERE tool = 'list_blocks'");
    expect(rows).toEqual([{ tool: "list_blocks", outcome: "ok", doc_id: docId }]);
  });

  it("list_blocks has read_note's gate: a member with no grant is refused", async () => {
    const stranger = await seedUser(`stranger-${randomUUID()}@example.com`);
    await seedMember(org, stranger, "member");
    const r = await call(await tokenFor(stranger, org), "list_blocks", { docId });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/do not have access/);
  });

  it("edit_block replaces only the intro section and keeps its id", async () => {
    const before = await call(editorToken, "list_blocks", { docId });
    const r = await call(editorToken, "edit_block", {
      docId,
      blockId: "intro",
      op: "replace",
      markdown: "## Intro\n\nA new intro written by the agent.",
      expectedRevision: before.data.revision,
    });
    expect(r.isError).toBe(false);
    expect(r.data.blockId).toBe("intro");
    expect(mem.store.get(docId)).toBe(PLAYBOOK.replace("Old intro paragraph.", "A new intro written by the agent."));
    // The write is attributed to the token's user.
    expect(mem.writes.at(-1)?.actor?.userId).toBe(editor);
  });

  it("insert_after and delete by id", async () => {
    await call(ownerToken, "edit_block", { docId, blockId: "^intro", op: "insert_after", markdown: "Added section." });
    expect(mem.store.get(docId)).toContain("Old intro paragraph.\n\nAdded section.\n\n## Steps");
    await call(ownerToken, "edit_block", { docId, blockId: "intro", op: "delete" });
    expect(mem.store.get(docId)).toBe("# Sample Playbook\n\n## Steps\n\n- first step\n- second step\n");
  });

  it("a stale expectedRevision is refused and nothing is written", async () => {
    const before = await call(editorToken, "list_blocks", { docId });
    mem.store.set(docId, PLAYBOOK.replace("second step", "second step (edited by a human)"));
    const writes = mem.writes.length;
    const r = await call(editorToken, "edit_block", {
      docId,
      blockId: "intro",
      op: "replace",
      markdown: "## Intro\n\nToo late.",
      expectedRevision: before.data.revision,
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Stale write/);
    expect(mem.writes.length).toBe(writes);
    expect(mem.store.get(docId)).not.toContain("Too late.");
  });

  it("an unknown blockId is a clear error", async () => {
    const r = await call(editorToken, "edit_block", { docId, blockId: "missing", op: "replace", markdown: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Unknown block \^missing/);
    expect(r.text).toMatch(/list_blocks/);
    expect(mem.store.get(docId)).toBe(PLAYBOOK);
    const { rows } = await pool.query("SELECT outcome FROM mcp_audit WHERE tool = 'edit_block'");
    expect(rows).toEqual([{ outcome: "error" }]);
  });

  it("view-only users cannot edit_block or anchor_block (edit_note's gate)", async () => {
    for (const [name, args] of [
      ["edit_block", { docId, blockId: "intro", op: "delete" }],
      ["anchor_block", { docId, index: 2 }],
      ["edit_note", { docId, edits: [{ type: "delete", find: "Old" }] }],
    ] as const) {
      const r = await call(viewerToken, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/read-only for you/);
    }
    expect(mem.store.get(docId)).toBe(PLAYBOOK);
    const { rows } = await pool.query(
      "SELECT tool, outcome FROM mcp_audit WHERE tool IN ('edit_block','anchor_block') ORDER BY id",
    );
    expect(rows).toEqual([
      { tool: "edit_block", outcome: "denied" },
      { tool: "anchor_block", outcome: "denied" },
    ]);
  });

  it("anchor_block adds an id by index or text and changes nothing else", async () => {
    const r = await call(editorToken, "anchor_block", { docId, text: "Old intro paragraph." });
    expect(r.isError).toBe(false);
    expect(r.data.created).toBe(true);
    expect(r.data.blockId).toMatch(/^[a-z0-9]{6}$/);
    expect(mem.store.get(docId)).toBe(PLAYBOOK.replace("Old intro paragraph.", `Old intro paragraph. ^${r.data.blockId}`));

    const list = await call(editorToken, "anchor_block", { docId, index: 4 });
    const text = mem.store.get(docId)!;
    expect(text).toContain(`- second step\n\n^${list.data.blockId}\n`);
    const blocks = (await call(editorToken, "list_blocks", { docId })).data.blocks;
    expect(blocks[4]).toMatchObject({ kind: "list", id: list.data.blockId });

    // Already anchored → returned as is, no write.
    const writes = mem.writes.length;
    const again = await call(editorToken, "anchor_block", { docId, index: 1 });
    expect(again.data).toMatchObject({ blockId: "intro", created: false });
    expect(mem.writes.length).toBe(writes);
  });
});

describe("MCP block tools: authorized embed references", () => {
  let org: string;
  let owner: string;
  let member: string;
  let vault: string;
  let playbook: string;
  let related: string;
  let ownerToken: string;
  let memberToken: string;
  let sharedBlob: string;
  let secretBlob: string;

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    await pool.query("DELETE FROM note_index");
    org = await seedOrg("Sample Org", `embeds-${randomUUID().slice(0, 8)}`);
    owner = await seedUser(`owner-${randomUUID()}@example.com`);
    member = await seedUser(`member-${randomUUID()}@example.com`);
    await seedMember(org, owner, "owner");
    await seedMember(org, member, "member");
    vault = await seedVault(org);
    playbook = await seedNote(vault, null, "Sample Playbook.md", owner);
    related = await seedNote(vault, null, "Related record.md", owner);
    const privateNote = await seedNote(vault, null, "Private record.md", owner);
    // The member reads the playbook and ONE of the two records it embeds.
    await seedShare(org, "file", playbook, member, "view");
    await seedShare(org, "file", related, member, "view");
    mem.store.set(
      playbook,
      [
        "# Sample Playbook",
        "",
        "![[Related record]]",
        "",
        "![[Private record#Budget]]",
        "",
        "![[No such record]]",
        "",
        "![chart](attachments/shared.png)",
        "",
        "![secret](attachments/secret.png)",
        "",
      ].join("\n"),
    );
    sharedBlob = await seedBlob(vault, org, "attachments/shared.png");
    secretBlob = await seedBlob(vault, org, "attachments/secret.png");
    // The blob gate (W5a `canReadAttachment`) reads the INDEXED references: the
    // playbook's index has the shared image, only the private record's has
    // the secret one.
    await seedIndex(vault, playbook, "![[Related record]]\n![chart](attachments/shared.png)\n");
    await seedIndex(vault, privateNote, "![secret](attachments/secret.png)\n");
    ownerToken = await tokenFor(owner, org);
    memberToken = await tokenFor(member, org);
  });

  const embedsOf = (data: any) => data.blocks.filter((b: any) => b.embeds).map((b: any) => b.embeds[0]);

  it("a related-record embed carries its docId only for a viewer who can read it", async () => {
    const asOwner = embedsOf((await call(ownerToken, "list_blocks", { docId: playbook })).data);
    const asMember = embedsOf((await call(memberToken, "list_blocks", { docId: playbook })).data);

    expect(asOwner[0]).toEqual({ kind: "note", docId: related, title: "Related record.md", relPath: "Related record.md", subpath: null });
    expect(asOwner[1]).toMatchObject({ kind: "note", relPath: "Private record.md", subpath: "Budget" });

    expect(asMember[0]).toMatchObject({ kind: "note", docId: related });
    // Unreadable and missing look exactly alike: no title, path or id.
    expect(asMember[1]).toEqual({ kind: "embed", restricted: true });
    expect(asMember[2]).toEqual({ kind: "embed", restricted: true });
    expect(asOwner[2]).toEqual({ kind: "embed", restricted: true });
    const raw = JSON.stringify(asMember);
    expect(raw).not.toContain("Private record.md");
  });

  it("a blob reference is reported only to a user the blob gate lets read it", async () => {
    const asOwner = embedsOf((await call(ownerToken, "list_blocks", { docId: playbook })).data);
    const asMember = embedsOf((await call(memberToken, "list_blocks", { docId: playbook })).data);

    expect(asOwner[3]).toEqual({ kind: "blob", blobId: sharedBlob, relPath: "attachments/shared.png", mime: "image/png", size: 3 });
    expect(asOwner[4]).toMatchObject({ kind: "blob", blobId: secretBlob });

    expect(asMember[3]).toMatchObject({ kind: "blob", blobId: sharedBlob });
    expect(asMember[4]).toEqual({ kind: "embed", restricted: true });
    expect(JSON.stringify(asMember)).not.toContain(secretBlob);
  });
});

describe("MCP block tools: agent-token scope and literal matching", () => {
  let org: string;
  let owner: string;
  let vault: string;
  let scratch: string;
  let hidden: string;
  let hiddenBlob: string;
  let okBlob: string;
  let ownerToken: string;
  let agent: string;

  /** One embed per line, so each is its own block, in this order. */
  const SCRATCH = [
    "![[%.png]]",
    "![[hidden-diagram.png]]",
    "![[Other/hidden-diagram.png]]",
    "![d](Other/hidden-diagram.png)",
    "![[_idden-diagram.png]]",
    "![[Hidden plan]]",
    "![[%]]",
    "![[Other/%]]",
    "![ok](attachments/ok.png)",
  ];

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    await pool.query("DELETE FROM note_index");
    org = await seedOrg("Sample Org", `agent-${randomUUID().slice(0, 8)}`);
    owner = await seedUser(`owner-${randomUUID()}@example.com`);
    await seedMember(org, owner, "owner");
    // Shared vault: the owner (the minter) reads every note and every blob.
    await seedVaultGrant(org, "edit");
    vault = await seedVault(org);
    const other = await seedFolder(vault, null, "Other", "Other", owner);
    scratch = await seedNote(vault, null, "Agent scratch.md", owner);
    hidden = await seedNote(vault, other, "Other/Hidden plan.md", owner);
    hiddenBlob = await seedBlob(vault, org, "Other/hidden-diagram.png");
    okBlob = await seedBlob(vault, org, "attachments/ok.png");
    // Only the out-of-scope note embeds the hidden diagram; the scratch note's
    // INDEXED content embeds only the ok image (the rest is what the agent
    // just wrote and the index has not seen).
    await seedIndex(vault, hidden, "![](Other/hidden-diagram.png)\n");
    await seedIndex(vault, scratch, "![ok](attachments/ok.png)\n");
    mem.store.set(scratch, SCRATCH.join("\n\n") + "\n");
    mem.store.set(hidden, "# Hidden plan\n");
    ownerToken = await tokenFor(owner, org);
    const participantId = await seedAgentParticipant(org, "Sample agent", owner);
    agent = (
      await createAgentToken({
        organizationId: org,
        mintedBy: owner,
        participantId,
        name: "agent",
        scopes: [{ resourceType: "file", resourceId: scratch, permission: "edit" }],
      })
    ).token;
  });

  const refs = async (token: string) =>
    (await call(token, "list_blocks", { docId: scratch })).data.blocks.map((b: any) => b.embeds[0]);

  it("a note-scoped agent gets no blob metadata — only the reference as written — by wildcard, name or path", async () => {
    const r = await refs(agent);
    const U = (ref: string) => ({ kind: "blob", ref, resolved: false });
    expect([r[0], r[1], r[2], r[3], r[4], r[8]]).toEqual([
      U("%.png"),
      U("hidden-diagram.png"),
      U("Other/hidden-diagram.png"),
      U("Other/hidden-diagram.png"),
      U("_idden-diagram.png"),
      // Even an image only its own note embeds: that reference could be its own.
      U("attachments/ok.png"),
    ]);
    const raw = JSON.stringify(r);
    for (const leak of [hiddenBlob, okBlob, "image/png", "blobId", "mime", "size", "relPath"]) {
      expect(raw).not.toContain(leak);
    }
  });

  it("the minter's own user token sees the blob by exact name and path, but a wildcard resolves to nothing", async () => {
    const r = await refs(ownerToken);
    const R = { kind: "embed", restricted: true };
    expect(r[0]).toEqual(R); // ![[%.png]] — `%` is literal, there is no `%.png`
    expect(r[1]).toMatchObject({ kind: "blob", blobId: hiddenBlob });
    expect(r[2]).toMatchObject({ kind: "blob", blobId: hiddenBlob });
    expect(r[3]).toMatchObject({ kind: "blob", blobId: hiddenBlob });
    expect(r[4]).toEqual(R); // ![[_idden-diagram.png]] — `_` is literal too
    expect(r[5]).toMatchObject({ kind: "note", docId: hidden });
    expect(r[6]).toEqual(R); // ![[%]] — not an arbitrary note
    expect(r[7]).toEqual(R); // ![[Other/%]]
  });

  it("a note embed gives the agent `restricted` for an out-of-scope note", async () => {
    const r = await refs(agent);
    expect(r[5]).toEqual({ kind: "embed", restricted: true });
    expect(r[6]).toEqual({ kind: "embed", restricted: true });
    expect(JSON.stringify(r)).not.toContain(hidden);
  });

  it(`resolves at most ${LIST_BLOCKS_EMBED_CAP} embeds per call and reports the rest as unresolved`, async () => {
    mem.store.set(scratch, `${"![[Hidden plan]] ".repeat(LIST_BLOCKS_EMBED_CAP + 50)}\n\n![[Hidden plan]]\n`);
    const data = (await call(ownerToken, "list_blocks", { docId: scratch })).data;
    expect(data.embedsTruncated).toBe(true);
    expect(data.blocks[0].embeds).toHaveLength(LIST_BLOCKS_EMBED_CAP);
    expect(data.blocks[0].unresolvedEmbeds).toBe(50);
    expect(data.blocks[1].embeds).toBeUndefined();
    expect(data.blocks[1].unresolvedEmbeds).toBe(1);
  });
});

describe("MCP block tools: an agent cannot widen its scope by writing a reference (real indexing)", () => {
  it("edit_block writes the path, the production indexer indexes it, list_blocks still returns no metadata", async () => {
    await resetDb();
    // The real doc writer on its detached path: it persists AND re-indexes
    // (`indexDoc`) after every write, exactly as in production.
    const writer = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);
    const realApp = createApp(testAppDeps({ docWriter: writer }));
    const org = await seedOrg("Sample Org", `widen-${randomUUID().slice(0, 8)}`);
    const owner = await seedUser(`owner-${randomUUID()}@example.com`);
    await seedMember(org, owner, "owner");
    await seedVaultGrant(org, "edit");
    const vault = await seedVault(org);
    const other = await seedFolder(vault, null, "Other", "Other", owner);
    const scratch = await seedNote(vault, null, "Agent scratch.md", owner);
    const hidden = await seedNote(vault, other, "Other/Hidden plan.md", owner);
    const blob = await seedBlob(vault, org, "Other/hidden-diagram.png");
    await writer.setContent(vault, hidden, "![](Other/hidden-diagram.png)\n");
    await writer.setContent(vault, scratch, "Intro. ^i\n");
    const mint = async (scopes: Array<{ resourceType: "file" | "vault"; resourceId: string; permission: "view" | "edit" }>) =>
      (
        await createAgentToken({
          organizationId: org,
          mintedBy: owner,
          participantId: await seedAgentParticipant(org, `Agent ${randomUUID().slice(0, 6)}`, owner),
          name: "agent",
          scopes,
        })
      ).token;
    const scoped = await mint([{ resourceType: "file", resourceId: scratch, permission: "edit" }]);
    const vaultWide = await mint([{ resourceType: "vault", resourceId: org, permission: "view" }]);

    const wrote = await callOn(realApp, scoped, "edit_block", {
      docId: scratch, blockId: "i", op: "insert_after", markdown: "![x](Other/hidden-diagram.png)",
    });
    expect(wrote.isError).toBe(false);
    // The production indexer ran: the scratch note's INDEXED content now embeds
    // the hidden diagram — the exact state that used to grant it.
    const { rows } = await pool.query<{ content: string }>("SELECT content FROM note_index WHERE doc_id = $1", [scratch]);
    expect(rows[0]?.content).toContain("![x](Other/hidden-diagram.png)");

    const asScoped = await callOn(realApp, scoped, "list_blocks", { docId: scratch });
    expect(asScoped.data.blocks[1].embeds).toEqual([
      { kind: "blob", ref: "Other/hidden-diagram.png", resolved: false },
    ]);
    expect(asScoped.text).not.toContain(blob);
    expect(asScoped.text).not.toContain("image/png");

    // A vault-wide agent and the minter's own user token keep the W5a gate.
    const asWide = await callOn(realApp, vaultWide, "list_blocks", { docId: scratch });
    expect(asWide.data.blocks[1].embeds[0]).toMatchObject({ kind: "blob", blobId: blob, mime: "image/png" });
    const asOwner = await callOn(realApp, await tokenFor(owner, org), "list_blocks", { docId: scratch });
    expect(asOwner.data.blocks[1].embeds[0]).toMatchObject({ kind: "blob", blobId: blob });
  });
});

describe("MCP block tools: read budget", () => {
  it("list_blocks draws on the read_note budget", async () => {
    await resetDb();
    await pool.query("DELETE FROM mcp_audit");
    const budgeted = createApp(testAppDeps({ mcpAudit: createMcpAudit({ callsPerMinute: 2 }) }));
    const org = await seedOrg("Sample Org", `budget-${randomUUID().slice(0, 8)}`);
    const owner = await seedUser(`owner-${randomUUID()}@example.com`);
    await seedMember(org, owner, "owner");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "n.md", owner);
    const token = await tokenFor(owner, org);
    expect((await callOn(budgeted, token, "read_note", { docId })).isError).toBe(false);
    expect((await callOn(budgeted, token, "list_blocks", { docId })).isError).toBe(false);
    const refused = await callOn(budgeted, token, "list_blocks", { docId });
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatchObject({ error: "rate_limited", budget: "calls_per_minute" });
  });
});

// ── the concurrency proof, over a real sync server ─────────────────────────────

const PORT = 3996;

function waitFor(cond: () => boolean, timeoutMs = 8000, label = "condition"): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timeout: ${label}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("MCP edit_block vs a concurrent human edit (live sync)", () => {
  let server: Server<SyncContext>;

  beforeAll(async () => {
    server = createSyncServer(PORT, () => {}, () => {}, async () => {});
    await server.listen();
  });
  afterAll(async () => {
    await server.destroy();
  });

  async function fixture() {
    await resetDb();
    const org = await seedOrg("Sample Org", `live-${randomUUID().slice(0, 8)}`);
    const owner = await seedUser(`owner-${randomUUID()}@example.com`);
    const human = await seedUser(`human-${randomUUID()}@example.com`);
    await seedMember(org, owner, "owner");
    await seedMember(org, human, "member");
    const vault = await seedVault(org);
    const docId = await seedNote(vault, null, "Sample Playbook.md", owner);
    await seedShare(org, "file", docId, human, "edit");
    const liveApp = createApp(testAppDeps({ docWriter: createDocWriter(server) }));
    const token = await tokenFor(owner, org);

    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${PORT}`,
      name: formatDocName(vault, docId),
      token: await mintSyncToken({ docId, vaultId: vault, readOnly: false, userId: human }),
      document: doc,
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    await waitFor(() => provider.isSynced, 8000, "human synced");
    const text = doc.getText("content");
    text.insert(0, PLAYBOOK);
    // The server has the seed before the race starts.
    await waitFor(() => server.hocuspocus.documents.get(formatDocName(vault, docId))?.getText("content").toString() === PLAYBOOK);
    return { liveApp, token, docId, vault, doc, text, provider };
  }

  const AGENT_INTRO = "## Intro\n\nThe agent's new intro.";
  const EXPECTED = PLAYBOOK
    .replace("Old intro paragraph.", "The agent's new intro.")
    .replace("- second step", "- second step\n- third step (typed by a human)");

  it("both edits land when the human types in Steps while the agent replaces the intro", async () => {
    const f = await fixture();
    // Simultaneous: the human's keystrokes and the agent's call are issued in
    // the same tick, so neither has seen the other's change.
    const at = f.text.toString().indexOf("- second step") + "- second step".length;
    const agent = callOn(f.liveApp, f.token, "edit_block", {
      docId: f.docId, blockId: "intro", op: "replace", markdown: AGENT_INTRO,
    });
    f.text.insert(at, "\n- third step (typed by a human)");
    expect((await agent).isError).toBe(false);

    await waitFor(() => f.text.toString() === EXPECTED, 8000, "human sees both");
    await waitFor(
      () => server.hocuspocus.documents.get(formatDocName(f.vault, f.docId))!.getText("content").toString() === EXPECTED,
      8000,
      "server has both",
    );
    f.provider.destroy();
  });

  /**
   * The doc writer, with a hook that runs AFTER the agent's plan is computed
   * and BEFORE its ops are applied. `whole` turns the plan into a
   * whole-document replace — the shape this tool exists to avoid.
   */
  function hookedWriter(onPlanned: () => void, whole = false): DocWriter {
    const inner = createDocWriter(server);
    return {
      ...inner,
      editContent: (vaultId, docId, plan, actor) =>
        inner.editContent(
          vaultId,
          docId,
          (current) => {
            let ops: TextOp[] = plan(current);
            if (whole) {
              let next = current;
              for (const op of ops) next = next.slice(0, op.index) + op.insert + next.slice(op.index + op.deleteLength);
              ops = [{ index: 0, deleteLength: current.length, insert: next }];
            }
            onPlanned();
            return ops;
          },
          actor,
        ),
    };
  }

  async function overlapRun(whole: boolean) {
    const f = await fixture();
    const at = f.text.toString().indexOf("- second step") + "- second step".length;
    let humanTypedAgainst = "";
    const hooked = createApp(
      testAppDeps({
        docWriter: hookedWriter(() => {
          // The agent's plan exists; its ops are not applied yet. The human
          // types now, in their own replica, against text without the agent's
          // edit, and their update reaches the server only after it.
          humanTypedAgainst = f.text.toString();
          f.text.insert(at, "\n- third step (typed by a human)");
        }, whole),
      }),
    );
    const r = await callOn(hooked, f.token, "edit_block", {
      docId: f.docId, blockId: "intro", op: "replace", markdown: AGENT_INTRO,
    });
    expect(r.isError).toBe(false);
    expect(humanTypedAgainst).toBe(PLAYBOOK); // provably concurrent
    const serverText = () =>
      server.hocuspocus.documents.get(formatDocName(f.vault, f.docId))!.getText("content").toString();
    // Both replicas converge (to whatever the merge is).
    await waitFor(() => serverText() === f.text.toString() && serverText().includes("third step"), 8000, "converged");
    const merged = serverText();
    f.provider.destroy();
    return merged;
  }

  it("provable overlap: the human edits after the agent planned and before it applied — both land", async () => {
    expect(await overlapRun(false)).toBe(EXPECTED);
  });

  it("negative control: the same overlap with a whole-document replace does NOT give the clean merge", async () => {
    // Same race, but the agent's edit is applied as delete-all + insert: the
    // human's line lands outside its section, so the result is not EXPECTED.
    // This is what shows the test above can fail.
    expect(await overlapRun(true)).not.toBe(EXPECTED);
  });

  it("both edits land when the human's edit was made offline and arrives after the agent's", async () => {
    const f = await fixture();
    // Provably concurrent: the human edits a disconnected replica, the agent
    // edits the server's copy, then the human reconnects and the two merge.
    f.provider.disconnect();
    const at = f.text.toString().indexOf("- second step") + "- second step".length;
    f.text.insert(at, "\n- third step (typed by a human)");
    const agent = await callOn(f.liveApp, f.token, "edit_block", {
      docId: f.docId, blockId: "intro", op: "replace", markdown: AGENT_INTRO,
    });
    expect(agent.isError).toBe(false);
    // The agent never saw the human's line…
    const read = await callOn(f.liveApp, f.token, "read_note", { docId: f.docId });
    expect(read.data.content).not.toContain("third step");
    // …and after reconnecting, both survive on both sides.
    await f.provider.connect();
    await waitFor(() => f.text.toString() === EXPECTED, 8000, "human merged");
    const finalRead = async () => (await callOn(f.liveApp, f.token, "read_note", { docId: f.docId })).data.content;
    for (let i = 0; i < 100 && (await finalRead()) !== EXPECTED; i++) await new Promise((r) => setTimeout(r, 30));
    expect(await finalRead()).toBe(EXPECTED);
    f.provider.destroy();
  });
});
