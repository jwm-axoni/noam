import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { findQuote, contextAround } from "../src/comments/store.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { decodePubsub, encodePubsubComments } from "../src/sync/vault-protocol.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedAgentParticipant, seedMember, seedNote, seedOrg, seedShare, seedVault } from "./helpers/seed.js";

/**
 * Inline comments (migration 044): HTTP routes for the web's Comments panel and
 * the four MCP tools. Readers comment; resolving needs the thread, edit access
 * or an admin role; edits are the author's; an agent's comment is the agent's.
 */

const docWriter = memoryDocWriter();
const changes: Array<{ vaultId: string; docId: string }> = [];
const app = createApp(testAppDeps({ docWriter, onCommentsChanged: (vaultId, docId) => changes.push({ vaultId, docId }) }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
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
    text: body.result?.content?.[0]?.text as string | undefined,
  };
}

const TEXT = "# Remote work\n\nCore hours are 11:00 to 15:00. The stipend is $500. Receipts within 30 days. The stipend is paid once.\n";

async function fixture() {
  const [owner, admin, author, editor, viewer, stranger, outsider] = await Promise.all(
    ["owner", "admin", "author", "editor", "viewer", "stranger", "outsider"].map((n) =>
      signUp(`${n}-${randomUUID()}@comments.test`, "password12345", n[0].toUpperCase() + n.slice(1)),
    ),
  );
  const org = await seedOrg("Comments", `cm-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  for (const u of [author, editor, viewer, stranger]) await seedMember(org, u.userId, "member");
  // A vault that was never shared: only the author (creator) and named shares read.
  const vault = await seedVault(org);
  const doc = await seedNote(vault, null, "Remote work.md", author.userId);
  docWriter.store.set(doc, TEXT);
  await seedShare(org, "file", doc, editor.userId, "edit");
  await seedShare(org, "file", doc, viewer.userId, "view");
  await seedShare(org, "file", doc, admin.userId, "view");
  return { owner, admin, author, editor, viewer, stranger, outsider, org, vault, doc };
}

afterAll(async () => {
  await pool.end();
});

const anchor = (quote: string, prefix = "", suffix = "") => ({ quote, prefix, suffix });

describe("findQuote", () => {
  it("finds one occurrence, picks by context among several, and reports ambiguity", () => {
    expect(findQuote(TEXT, "11:00 to 15:00")).toEqual({ index: TEXT.indexOf("11:00 to 15:00") });
    expect(findQuote(TEXT, "nowhere")).toEqual({ error: "not_found", count: 0 });
    expect(findQuote(TEXT, "The stipend")).toEqual({ error: "ambiguous", count: 2 });
    const second = TEXT.lastIndexOf("The stipend");
    expect(findQuote(TEXT, "The stipend", "30 days. ")).toEqual({ index: second });
    expect(findQuote(TEXT, "The stipend", "", " is $500")).toEqual({ index: TEXT.indexOf("The stipend") });
    expect(contextAround("abcdef", 2, 4)).toEqual({ prefix: "ab", suffix: "ef" });
  });

  it("the comments pubsub frame round-trips", () => {
    expect(decodePubsub(encodePubsubComments("doc-1"))).toEqual({ type: "comments", docId: "doc-1" });
  });
});

describe("comments over HTTP", () => {
  beforeEach(async () => {
    await resetDb();
    changes.length = 0;
  });

  it("a view-only reader can open a thread and reply; non-readers get nothing", async () => {
    const f = await fixture();
    const created = await req(f.viewer, "POST", `/notes/${f.doc}/comments`, {
      anchor: anchor("11:00 to 15:00", "Core hours are ", ". The stipend"),
      body: "Does this hold for Sydney?",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.threads).toHaveLength(1);
    const t = created.body.threads[0];
    expect(t.anchor).toEqual({ quote: "11:00 to 15:00", prefix: "Core hours are ", suffix: ". The stipend", rel: null });
    expect(t.comments[0]).toMatchObject({
      body: "Does this hold for Sydney?",
      via: "web",
      author: { kind: "human", userId: f.viewer.userId, name: "Viewer" },
      canEdit: true,
      canDelete: true,
    });
    expect(t.comments[0].author.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(t.canResolve).toBe(true); // their own thread
    expect(changes).toEqual([{ vaultId: f.vault, docId: f.doc }]);

    const reply = await req(f.editor, "POST", `/comments/threads/${t.id}/replies`, {
      body: "Good catch @Viewer",
      mentions: [f.viewer.userId],
    });
    expect(reply.status).toBe(201);
    const thread = reply.body.threads[0];
    expect(thread.comments.map((c: any) => c.body)).toEqual(["Does this hold for Sydney?", "Good catch @Viewer"]);
    expect(thread.comments[1].mentions).toEqual([{ userId: f.viewer.userId, name: "Viewer" }]);
    // The editor sees the viewer's comment as not theirs.
    expect(thread.comments[0]).toMatchObject({ canEdit: false, canDelete: false });

    for (const u of [f.stranger, f.outsider]) {
      expect((await req(u, "GET", `/notes/${f.doc}/comments`)).status).toBe(403);
      expect((await req(u, "POST", `/notes/${f.doc}/comments`, { anchor: null, body: "x" })).status).toBe(403);
      expect((await req(u, "POST", `/comments/threads/${t.id}/replies`, { body: "x" })).status).toBe(403);
      const listed = await req(u, "GET", `/notes/${f.doc}/comments`);
      expect(JSON.stringify(listed.body)).not.toContain("Sydney");
    }
    expect((await req(null, "GET", `/notes/${f.doc}/comments`)).status).toBe(401);
    expect((await req(null, "POST", `/comments/threads/${t.id}/replies`, { body: "x" })).status).toBe(401);
    expect((await req(f.viewer, "GET", `/notes/${randomUUID()}/comments`)).status).toBe(404);
    expect((await req(f.viewer, "POST", `/comments/threads/${randomUUID()}/replies`, { body: "x" })).status).toBe(404);
  });

  it("a whole-page comment has no anchor; bad input is refused in plain words", async () => {
    const f = await fixture();
    const page = await req(f.author, "POST", `/notes/${f.doc}/comments`, { body: "  Whole page note  " });
    expect(page.status).toBe(201);
    expect(page.body.threads[0].anchor).toEqual({ quote: null, prefix: "", suffix: "", rel: null });
    expect(page.body.threads[0].comments[0].body).toBe("Whole page note");

    const bad = async (b: unknown) => (await req(f.author, "POST", `/notes/${f.doc}/comments`, b)).body?.code;
    expect(await bad({ body: "   " })).toBe("body_required");
    expect(await bad({ body: "x".repeat(4001) })).toBe("body_too_long");
    expect(await bad({ body: "a‮b" })).toBe("invalid_characters");
    expect(await bad({ body: "x", anchor: { quote: "" } })).toBe("invalid_anchor");
    expect(await bad({ body: "x", anchor: { quote: "q", prefix: "p".repeat(65) } })).toBe("invalid_anchor");
    expect(await bad({ body: "x", anchor: { quote: "q", rel: "r".repeat(2049) } })).toBe("invalid_anchor");
    expect(await bad({ body: "x", mentions: [f.outsider.userId] })).toBe("invalid_mentions");
    expect(await bad({ body: "x", mentions: "nope" })).toBe("invalid_mentions");
  });

  it("resolving: the starter, an editor or an admin; never another view-only reader", async () => {
    const f = await fixture();
    const { body } = await req(f.editor, "POST", `/notes/${f.doc}/comments`, { anchor: anchor("$500"), body: "Was $400?" });
    const id = body.threads[0].id;
    // The viewer did not start it and cannot edit the note.
    const asViewer = await req(f.viewer, "GET", `/notes/${f.doc}/comments`);
    expect(asViewer.body.threads[0].canResolve).toBe(false);
    const refused = await req(f.viewer, "POST", `/comments/threads/${id}/resolve`, { resolved: true });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("cannot_resolve");

    const byAdmin = await req(f.admin, "POST", `/comments/threads/${id}/resolve`, { resolved: true });
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.threads[0].resolved).toMatchObject({ by: { name: "Admin", kind: "human" } });
    const reopened = await req(f.author, "POST", `/comments/threads/${id}/resolve`, { resolved: false });
    expect(reopened.body.threads[0].resolved).toBeNull();
    expect((await req(f.editor, "POST", `/comments/threads/${id}/resolve`, { resolved: "yes" })).status).toBe(400);
    expect((await req(f.editor, "POST", `/comments/threads/${id}/resolve`, { resolved: true })).status).toBe(200);
  });

  it("only the author edits; the author or an admin deletes; deleting the opener deletes the thread", async () => {
    const f = await fixture();
    const { body } = await req(f.viewer, "POST", `/notes/${f.doc}/comments`, { anchor: anchor("30 days"), body: "Calendar days?" });
    const thread = body.threads[0];
    const replied = await req(f.editor, "POST", `/comments/threads/${thread.id}/replies`, { body: "Yes, calendar." });
    const replyId = replied.body.threads[0].comments[1].id;
    const openerId = thread.comments[0].id;

    expect((await req(f.editor, "PATCH", `/comments/${openerId}`, { body: "hijack" })).status).toBe(403);
    const edited = await req(f.viewer, "PATCH", `/comments/${openerId}`, { body: "Calendar or working days?" });
    expect(edited.status).toBe(200);
    expect(edited.body.threads[0].comments[0]).toMatchObject({ body: "Calendar or working days?" });
    expect(edited.body.threads[0].comments[0].editedAt).not.toBeNull();

    expect((await req(f.viewer, "DELETE", `/comments/${replyId}`)).status).toBe(403);
    const asAdmin = await req(f.admin, "GET", `/notes/${f.doc}/comments`);
    expect(asAdmin.body.threads[0].comments[1]).toMatchObject({ canEdit: false, canDelete: true });
    const delReply = await req(f.admin, "DELETE", `/comments/${replyId}`);
    expect(delReply.body).toMatchObject({ threadDeleted: false });
    expect(delReply.body.threads[0].comments).toHaveLength(1);

    const delOpener = await req(f.viewer, "DELETE", `/comments/${openerId}`);
    expect(delOpener.body.threadDeleted).toBe(true);
    expect(delOpener.body.threads).toEqual([]);
    expect((await req(f.viewer, "PATCH", `/comments/${openerId}`, { body: "x" })).status).toBe(404);
  });

  it("losing the note loses its comments", async () => {
    const f = await fixture();
    await req(f.viewer, "POST", `/notes/${f.doc}/comments`, { anchor: anchor("$500"), body: "hm" });
    await pool.query("DELETE FROM shares WHERE principal_id = $1", [f.viewer.userId]);
    expect((await req(f.viewer, "GET", `/notes/${f.doc}/comments`)).status).toBe(403);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [f.doc]);
    expect((await req(f.author, "GET", `/notes/${f.doc}/comments`)).status).toBe(404);
  });
});

describe("comments over MCP", () => {
  beforeEach(async () => {
    await resetDb();
    changes.length = 0;
  });

  it("an agent anchors to exact text, needs context for a repeated quote, and shows up as the agent", async () => {
    const f = await fixture();
    const agent = await seedAgentParticipant(f.org, "Policy checker", f.owner.userId);
    await seedShare(f.org, "file", f.doc, f.owner.userId, "edit"); // the minter reads it
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'file', $3, 'agent', $4, 'view')`,
      [randomUUID(), f.org, f.doc, agent],
    );
    const { token } = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.owner.userId,
      participantId: agent,
      name: "checker",
      scopes: [],
    });

    const missing = await call(token, "add_comment", { docId: f.doc, body: "x", quote: "$400" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("not found");
    const ambiguous = await call(token, "add_comment", { docId: f.doc, body: "x", quote: "The stipend" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("2 times");

    const added = await call(token, "add_comment", {
      docId: f.doc,
      body: "[[Expense reimbursement]] says $400.",
      quote: "The stipend",
      suffix: " is $500",
    });
    expect(added.isError, added.text).toBe(false);
    expect(added.data).toMatchObject({ docId: f.doc, quote: "The stipend", status: "open" });
    expect(changes).toContainEqual({ vaultId: f.vault, docId: f.doc });

    const http = await req(f.owner, "GET", `/notes/${f.doc}/comments`);
    const t = http.body.threads[0];
    // The server stored the context it found, so the web can locate this occurrence.
    const at = TEXT.indexOf("The stipend is $500");
    expect(t.anchor.prefix).toBe(TEXT.slice(at - 32, at));
    expect(t.anchor.suffix).toBe(TEXT.slice(at + 11, at + 43));
    expect(t.comments[0]).toMatchObject({
      via: "mcp",
      author: { kind: "agent", userId: null, participantId: agent, name: "Policy checker" },
      // Minting the agent's token does not make its words the minter's.
      canEdit: false,
      canDelete: true, // owner is an admin
    });

    const reply = await call(token, "reply_comment", { threadId: added.data.threadId, body: "Still open." });
    expect(reply.isError).toBe(false);
    const listed = await call(token, "list_comments", { docId: f.doc });
    expect(listed.data).toMatchObject({ docId: f.doc, open: 1, resolved: 0 });
    expect(listed.data.threads[0].comments.map((c: any) => [c.author, c.authorKind])).toEqual([
      ["Policy checker", "agent"],
      ["Policy checker", "agent"],
    ]);

    // View access, but it started the thread: it may resolve its own.
    const resolved = await call(token, "resolve_comment", { threadId: added.data.threadId });
    expect(resolved.isError, resolved.text).toBe(false);
    const open = await call(token, "list_comments", { docId: f.doc, includeResolved: false });
    expect(open.data.threads).toEqual([]);
    expect(open.data.resolved).toBe(1);
  });

  it("MCP follows the note's access: no read, no comments; a view-only token cannot resolve others' threads", async () => {
    const f = await fixture();
    const { token: strangerToken } = await createMcpToken({ userId: f.stranger.userId, organizationId: f.org }, "s");
    expect((await call(strangerToken, "list_comments", { docId: f.doc })).isError).toBe(true);
    expect((await call(strangerToken, "add_comment", { docId: f.doc, body: "x" })).isError).toBe(true);

    const { body } = await req(f.editor, "POST", `/notes/${f.doc}/comments`, { anchor: anchor("$500"), body: "?" });
    const threadId = body.threads[0].id;
    const { token: viewerToken } = await createMcpToken({ userId: f.viewer.userId, organizationId: f.org }, "v");
    const refused = await call(viewerToken, "resolve_comment", { threadId });
    expect(refused.isError).toBe(true);
    expect((await call(viewerToken, "reply_comment", { threadId, body: "+1" })).isError).toBe(false);
    const { token: editorToken } = await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "e");
    expect((await call(editorToken, "resolve_comment", { threadId })).data).toMatchObject({ status: "resolved" });
    // A person's own token shows as them, tagged via MCP.
    const http = await req(f.viewer, "GET", `/notes/${f.doc}/comments`);
    expect(http.body.threads[0].comments[1]).toMatchObject({ via: "mcp", author: { kind: "human", userId: f.viewer.userId } });
    expect(http.body.threads[0].resolved.by.name).toBe("Editor");
  });

  it("freshness governance applies as to read_note: hidden refuses, approved_text_flag withholds live quotes", async () => {
    const f = await fixture();
    const { body } = await req(f.editor, "POST", `/notes/${f.doc}/comments`, { anchor: anchor("$500"), body: "?" });
    expect(body.threads).toHaveLength(1);
    const { token } = await createMcpToken({ userId: f.editor.userId, organizationId: f.org }, "e");
    const stale = async (mode: string) => {
      await pool.query(
        `INSERT INTO governance_policies (org_id, ai_stale_mode) VALUES ($1, $2)
         ON CONFLICT (org_id) DO UPDATE SET ai_stale_mode = EXCLUDED.ai_stale_mode`,
        [f.org, mode],
      );
      await pool.query(
        `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reasons) VALUES ($1, $2, $3, 'stale', '{no_edit}')
         ON CONFLICT (doc_id) DO NOTHING`,
        [f.doc, f.org, f.vault],
      );
    };

    await stale("hidden");
    expect((await call(token, "read_note", { docId: f.doc })).text).toContain("stale_hidden");
    for (const [tool, args] of [
      ["list_comments", { docId: f.doc }],
      ["add_comment", { docId: f.doc, body: "x", quote: "$500" }],
      ["add_comment", { docId: f.doc, body: "x" }],
      ["reply_comment", { threadId: body.threads[0].id, body: "x" }],
    ] as const) {
      const r = await call(token, tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toContain("stale_hidden");
    }

    await stale("approved_text_flag");
    // No approval yet: read_note serves the live text, so quotes stay.
    const before = await call(token, "list_comments", { docId: f.doc });
    expect(before.data.threads[0]).toMatchObject({ quote: "$500" });
    await pool.query(
      `INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by)
       VALUES ($1, $2, 'r', 'Approved text.', $3)`,
      [f.doc, f.vault, f.owner.userId],
    );
    const listed = await call(token, "list_comments", { docId: f.doc });
    expect(listed.isError).toBe(false);
    // The quote is an excerpt of the live text, which read_note withholds here.
    expect(listed.data.threads[0]).toMatchObject({ quote: null, quoteWithheld: true });
    const quoted = await call(token, "add_comment", { docId: f.doc, body: "x", quote: "$500" });
    expect(quoted.isError).toBe(true);
    expect(quoted.text).toContain("quote_withheld");
    expect((await call(token, "add_comment", { docId: f.doc, body: "Whole page." })).isError).toBe(false);
    // The web is not an AI read: people still see the quote.
    const http = await req(f.editor, "GET", `/notes/${f.doc}/comments`);
    expect(http.body.threads.map((t: any) => t.anchor.quote).sort()).toEqual(["$500", null].sort());
  });

  it("an agent's thread is not its minter's to resolve on the web", async () => {
    const f = await fixture();
    // The viewer reads the note (view only) and mints an agent token.
    const agent = await seedAgentParticipant(f.org, "Helper", f.viewer.userId);
    const { token } = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.viewer.userId,
      participantId: agent,
      name: "helper",
      scopes: [{ resourceType: "file", resourceId: f.doc, permission: "view" }],
    });
    const added = await call(token, "add_comment", { docId: f.doc, body: "From the agent." });
    expect(added.isError, added.text).toBe(false);
    const list = await req(f.viewer, "GET", `/notes/${f.doc}/comments`);
    expect(list.body.threads[0]).toMatchObject({ createdByAgent: true, canResolve: false });
    const refused = await req(f.viewer, "POST", `/comments/threads/${added.data.threadId}/resolve`, { resolved: true });
    expect(refused.status).toBe(403);
    // …nor over MCP with the minter's own token.
    const { token: minterToken } = await createMcpToken({ userId: f.viewer.userId, organizationId: f.org }, "v");
    expect((await call(minterToken, "resolve_comment", { threadId: added.data.threadId })).isError).toBe(true);
    // The viewer's own thread is theirs to resolve.
    const own = await req(f.viewer, "POST", `/notes/${f.doc}/comments`, { anchor: anchor("$500"), body: "Mine." });
    const mine = own.body.threads.find((t: any) => t.comments[0].body === "Mine.");
    expect(mine).toMatchObject({ createdByAgent: false, canResolve: true });
  });
});
