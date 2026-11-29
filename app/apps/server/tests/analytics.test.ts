import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { parseFeedback, parseWindow } from "../src/analytics/store.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { createHash } from "node:crypto";
import { pool, resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Page and usage analytics (migration 055, `src/analytics/`): views counted on
 * the reads route's `open`, the helpful vote, the Activity tab's read (names
 * only for the owner and admins), the admin Usage report, and the MCP tools.
 */

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return { isError: (body.result?.isError ?? false) as boolean, data: body.result?.structuredContent as any, text: body.result?.content?.[0]?.text as string };
}

describe("parsing (pure)", () => {
  it("takes 7, 30 or 90 days, 30 by default", () => {
    expect(parseWindow(undefined)).toBe(30);
    expect(parseWindow("7")).toBe(7);
    expect(parseWindow(90)).toBe(90);
    expect(parseWindow("14")).toBeNull();
    expect(parseWindow("abc")).toBeNull();
  });

  it("keeps a note only with a no, trimmed, at most 500 characters", () => {
    expect(parseFeedback({ helpful: false, note: "  Missing the desk part " })).toEqual({ helpful: false, note: "Missing the desk part" });
    expect(parseFeedback({ helpful: true, note: "nice" })).toEqual({ helpful: true, note: null });
    expect(parseFeedback({ helpful: null })).toEqual({ helpful: null, note: null });
    expect(parseFeedback({ helpful: false, note: "   " })).toEqual({ helpful: false, note: null });
    expect(() => parseFeedback({ helpful: "yes" })).toThrow();
    expect(() => parseFeedback({ helpful: false, note: "x".repeat(501) })).toThrow();
  });
});

describe("page and usage analytics", () => {
  let f: {
    org: string;
    vault: string;
    owner: TestUser;
    alice: TestUser;
    bob: TestUser;
    outsider: TestUser;
    page: string;
    secret: string;
    old: string;
  };

  beforeEach(async () => {
    await resetDb();
    const owner = await signUp("owner@example.test", undefined, "Olive Owner");
    const alice = await signUp("alice@example.test", undefined, "Alice Author");
    const bob = await signUp("bob@example.test", undefined, "Bob Reader");
    const outsider = await signUp("out@example.test", undefined, "Out Sider");
    const org = await seedOrg("Acme", "acme");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, alice.userId, "member");
    await seedMember(org, bob.userId, "member");
    const vault = await seedVault(org, "Acme");
    await seedVaultGrant(org, "edit");
    const hr = await seedFolder(vault, null, "HR", "HR");
    const page = await seedNote(vault, hr, "HR/Remote work.md", alice.userId);
    const old = await seedNote(vault, hr, "HR/Old policy.md", alice.userId);
    await pool.query("UPDATE notes SET created_at = now() - interval '200 days', updated_at = now() - interval '200 days' WHERE id = $1", [old]);
    // A page only Alice reads: item-Private (org denied) on the note, shared with her by name.
    const secret = await seedNote(vault, null, "Secret plan.md", alice.userId);
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES (gen_random_uuid()::text, $1, 'file', $2, 'org', $1, 'denied'),
              (gen_random_uuid()::text, $1, 'file', $2, 'user', $3, 'edit')`,
      [org, secret, alice.userId],
    );
    for (const id of [page, old, secret]) docWriter.store.set(id, "# Hello\n");
    f = { org, vault, owner, alice, bob, outsider, page, secret, old };
  });

  async function open(user: TestUser, docId: string) {
    return req(user, "POST", `/notes/${docId}/reads`, { phase: "open" });
  }

  it("counts one view per visit on open, not on leave, per person per day", async () => {
    expect((await open(f.bob, f.page)).status).toBe(200);
    // A reopen within the same visit is the same view.
    await open(f.bob, f.page);
    await req(f.bob, "POST", `/notes/${f.page}/reads`, { phase: "leave" });
    await open(f.alice, f.page);
    let a = await req(f.bob, "GET", `/notes/${f.page}/activity`);
    expect(a.status).toBe(200);
    expect(a.body.views).toBe(2);
    expect(a.body.people).toBe(2);
    expect(a.body.daily).toHaveLength(30);
    expect(a.body.daily.at(-1).views).toBe(2);
    // Back after the visit gap: a new view.
    await pool.query("UPDATE page_view_days SET last_at = now() - interval '31 minutes' WHERE user_id = $1", [f.bob.userId]);
    await open(f.bob, f.page);
    a = await req(f.bob, "GET", `/notes/${f.page}/activity`);
    expect(a.body.views).toBe(3);
  });

  it("shows who viewed only to the page's owner and admins", async () => {
    await open(f.bob, f.page);
    const asReader = await req(f.bob, "GET", `/notes/${f.page}/activity`);
    expect(asReader.body.viewers).toBeNull();
    expect(asReader.body.feedback).toBeNull();
    const asAuthor = await req(f.alice, "GET", `/notes/${f.page}/activity`);
    expect(asAuthor.body.viewers.total).toBe(1);
    expect(asAuthor.body.viewers.people[0].name).toBe("Bob Reader");
    const asAdmin = await req(f.owner, "GET", `/notes/${f.page}/activity?days=7`);
    expect(asAdmin.body.days).toBe(7);
    expect(asAdmin.body.viewers.people).toHaveLength(1);
  });

  it("records one helpful vote per person, a note only with a no, and lets it be cleared", async () => {
    expect((await req(f.bob, "PUT", `/notes/${f.page}/feedback`, { helpful: false, note: "Doesn't say if a standing desk counts" })).status).toBe(200);
    await req(f.alice, "PUT", `/notes/${f.page}/feedback`, { helpful: true });
    await req(f.owner, "PUT", `/notes/${f.page}/feedback`, { helpful: true });
    let a = await req(f.bob, "GET", `/notes/${f.page}/activity`);
    expect(a.body.helpful).toEqual({ yes: 2, no: 1 });
    expect(a.body.myVote).toBe(false);
    a = await req(f.alice, "GET", `/notes/${f.page}/activity`);
    expect(a.body.feedback).toEqual([expect.objectContaining({ name: "Bob Reader", note: "Doesn't say if a standing desk counts" })]);
    // Changing the vote replaces it; null takes it back.
    await req(f.bob, "PUT", `/notes/${f.page}/feedback`, { helpful: true });
    a = await req(f.alice, "GET", `/notes/${f.page}/activity`);
    expect(a.body.helpful).toEqual({ yes: 3, no: 0 });
    expect(a.body.feedback).toEqual([]);
    await req(f.bob, "PUT", `/notes/${f.page}/feedback`, { helpful: null });
    a = await req(f.bob, "GET", `/notes/${f.page}/activity`);
    expect(a.body.helpful).toEqual({ yes: 2, no: 0 });
    expect(a.body.myVote).toBeNull();
    expect((await req(f.bob, "PUT", `/notes/${f.page}/feedback`, { helpful: "maybe" })).body.code).toBe("invalid_helpful");
  });

  it("refuses people who cannot read the page, as if it did not exist", async () => {
    expect((await req(f.bob, "GET", `/notes/${f.secret}/activity`)).status).toBe(404);
    expect((await req(f.bob, "PUT", `/notes/${f.secret}/feedback`, { helpful: true })).status).toBe(404);
    expect((await req(f.outsider, "GET", `/notes/${f.page}/activity`)).status).toBe(404);
    expect((await req(null, "GET", `/notes/${f.page}/activity`)).status).toBe(401);
  });

  it("gives owners and admins a counts-only usage report naming only pages they can open", async () => {
    await open(f.bob, f.page);
    await open(f.alice, f.page);
    expect((await open(f.alice, f.secret)).status).toBe(200);
    for (const u of [f.bob, f.alice, f.owner]) await req(u, "PUT", `/notes/${f.page}/feedback`, { helpful: false });
    // "No views in 90 days" waits until views have been counted that long.
    await pool.query(
      `INSERT INTO page_view_days (doc_id, user_id, vault_id, day, views, last_at)
       VALUES ($1, $2, $3, (now() AT TIME ZONE 'UTC')::date - 120, 1, now() - interval '120 days')`,
      [f.page, f.bob.userId, f.vault],
    );
    expect((await req(f.bob, "GET", `/orgs/${f.org}/usage`)).status).toBe(403);
    expect((await req(f.outsider, "GET", `/orgs/${f.org}/usage`)).status).toBe(403);
    expect((await req(f.owner, "GET", `/orgs/${f.org}/usage?days=14`)).body.code).toBe("invalid_days");
    const r = await req(f.owner, "GET", `/orgs/${f.org}/usage`);
    expect(r.status).toBe(200);
    expect(r.body.members).toBe(3);
    expect(r.body.activePeople).toBe(2);
    expect(r.body.pageViews).toBe(3);
    expect(r.body.daily).toHaveLength(30);
    expect(r.body.daily.at(-1).people).toBe(2);
    // The owner cannot open Alice's private page: it is counted, never named.
    expect(r.body.topPages.map((p: any) => p.relPath)).toEqual(["HR/Remote work.md"]);
    expect(r.body.topPages[0]).toMatchObject({ people: 2, views: 2 });
    expect(r.body.spaces).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "HR", people: 2, views: 2 })]),
    );
    const reasons = r.body.needsAttention.map((p: any) => [p.relPath, p.reason]);
    expect(reasons).toEqual(expect.arrayContaining([["HR/Remote work.md", "not_helpful"], ["HR/Old policy.md", "unread"]]));
    expect(reasons.find((x: string[]) => x[0] === "Secret plan.md")).toBeUndefined();
    // The Spaces table counts only pages the owner can open (not Alice's private page).
    expect(r.body.spaces.find((x: any) => x.name === "Acme")).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain("Bob Reader");
  });

  it("folds a My notes space into one unnamed row and never lists its pages", async () => {
    const space = await ensurePersonalSpace(f.vault, f.org, f.owner.userId);
    if (!space.ok) throw new Error("no personal space");
    const mine = await seedNote(f.vault, space.folderId, `${space.path}/Ideas.md`, f.owner.userId);
    docWriter.store.set(mine, "# Ideas\n");
    expect((await open(f.owner, mine)).status).toBe(200);
    // Someone else's My notes, which the owner cannot open, is not counted in Spaces at all.
    const bobs = await ensurePersonalSpace(f.vault, f.org, f.bob.userId);
    if (!bobs.ok) throw new Error("no personal space");
    const theirs = await seedNote(f.vault, bobs.folderId, `${bobs.path}/Diary.md`, f.bob.userId);
    docWriter.store.set(theirs, "# Diary\n");
    expect((await open(f.bob, theirs)).status).toBe(200);
    const r = await req(f.owner, "GET", `/orgs/${f.org}/usage`);
    expect(r.body.spaces).toEqual([expect.objectContaining({ name: "My notes", people: 1, views: 1 })]);
    expect(r.body.topPages).toEqual([]);
    expect(JSON.stringify(r.body)).not.toContain(space.path);
    expect(JSON.stringify(r.body)).not.toContain(bobs.path);
  });

  it("waits 90 days of counting before calling a page unread, and drops bidi characters from a note", async () => {
    const r = await req(f.owner, "GET", `/orgs/${f.org}/usage`);
    expect(r.body.needsAttention).toEqual([]);
    await req(f.bob, "PUT", `/notes/${f.page}/feedback`, { helpful: false, note: "a\u202eb\u200bc" });
    expect((await req(f.alice, "GET", `/notes/${f.page}/activity`)).body.feedback[0].note).toBe("abc");
  });

  it("refuses a managed page's activity to a service token whose model is not approved", async () => {
    const hr = (await pool.query<{ folder_id: string }>("SELECT folder_id FROM notes WHERE id = $1", [f.page])).rows[0].folder_id;
    expect((await req(f.owner, "PUT", `/orgs/${f.org}/managed-folders/${hr}`, {})).status).toBe(200);
    expect((await req(f.owner, "PUT", `/orgs/${f.org}/egress-allowlist`, { models: ["approved-model"], tools: [] })).status).toBe(200);
    const created = await req(f.owner, "POST", `/orgs/${f.org}/service-identities`, { name: "Bot", maxPermission: "view", folderIds: [hr] });
    expect(created.status).toBe(201);
    const mint = async (model: string) =>
      (await req(f.owner, "POST", `/orgs/${f.org}/service-identities/${created.body.id}/tokens`, { model })).body.token as string;
    const refused = await call(await mint("other-model"), "get_page_activity", { docId: f.page });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("egress_blocked");
    const ok = await call(await mint("approved-model"), "get_page_activity", { docId: f.page });
    expect(ok.isError).toBe(false);
    expect(ok.data.viewers).toBeNull();
  });

  it("counts a published-only knowledge base reader once the page is published, without the draft's activity", async () => {
    await pool.query("UPDATE shares SET permission = 'view' WHERE resource_type = 'vault'");
    const made = await req(f.owner, "POST", `/vaults/${f.vault}/knowledge-base`, {});
    expect(made.status).toBe(201);
    const kbPage = await seedNote(f.vault, made.body.folderId, "Knowledge base/Travel.md", f.alice.userId);
    const text = "# Travel\n";
    docWriter.store.set(kbPage, text);
    // Never published: it does not exist for Bob.
    expect((await req(f.bob, "POST", `/notes/${kbPage}/view`)).status).toBe(404);
    expect((await req(f.bob, "GET", `/notes/${kbPage}/activity`)).status).toBe(404);
    const rev = createHash("sha256").update(text).digest("hex");
    expect((await req(f.owner, "POST", `/notes/${kbPage}/approvals`, { expectedRevision: rev })).status).toBe(201);
    expect((await req(f.bob, "POST", `/notes/${kbPage}/view`)).status).toBe(200);
    expect((await req(f.bob, "PUT", `/notes/${kbPage}/feedback`, { helpful: true })).status).toBe(200);
    const a = await req(f.bob, "GET", `/notes/${kbPage}/activity`);
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ views: 1, people: 1, myVote: true, recent: [], viewers: null, feedback: null });
    expect((await req(f.outsider, "POST", `/notes/${kbPage}/view`)).status).toBe(404);
  });

  it("gives agents the same reads and the vote over MCP", async () => {
    await open(f.bob, f.page);
    const bobTok = (await createMcpToken({ userId: f.bob.userId, organizationId: f.org }, "bob")).token;
    const ownerTok = (await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "owner")).token;
    const a = await call(bobTok, "get_page_activity", { docId: f.page });
    expect(a.isError).toBe(false);
    expect(a.data).toMatchObject({ docId: f.page, views: 1, people: 1, viewers: null });
    expect((await call(ownerTok, "get_page_activity", { docId: f.page, days: 7 })).data.viewers.total).toBe(1);
    expect((await call(bobTok, "get_page_activity", { docId: f.secret })).isError).toBe(true);
    expect((await call(bobTok, "rate_page", { docId: f.page, helpful: false, note: "Needs a desk section" })).data).toEqual({ docId: f.page, helpful: false });
    expect((await call(bobTok, "get_usage_report", {})).isError).toBe(true);
    const r = await call(ownerTok, "get_usage_report", { days: 7 });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ days: 7, members: 3, pageViews: 1 });
    // The agent's read shows up as an agent read on the page.
    const after = await req(f.alice, "GET", `/notes/${f.page}/activity`);
    expect(after.body.feedback[0].note).toBe("Needs a desk section");
  });
});
