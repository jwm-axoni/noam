import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { recordApproval } from "../src/approvals/store.js";
import { createApp } from "../src/http/app.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedAgentParticipant, seedDeny, seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * The company Home page's Featured cards and News posts (migration 049): what
 * a reader is shown of each featured page, the panel's stale-save refusal, and
 * the six MCP tools that make the same changes one item at a time.
 */

const docWriter = memoryDocWriter();
const app = createApp(testAppDeps({ docWriter }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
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
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text as string | undefined,
  };
}

const COVERED = [
  "---",
  "noam_presentation_version: 1",
  'noam_cover: "preset:sea"',
  "type: policy",
  "---",
  "# Remote work",
  "",
  "Two office days a week, the rest wherever works for your team.",
  "",
].join("\n");

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@home2.test`, "password12345", "Olive Owner");
  const admin = await signUp(`admin-${randomUUID()}@home2.test`, "password12345", "Ada Admin");
  const member = await signUp(`member-${randomUUID()}@home2.test`, "password12345", "Mo Member");
  const org = await seedOrg("Demo Co", `home2-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const policy = await seedNote(vault, null, "HR/Remote work.md", admin.userId);
  docWriter.store.set(policy, COVERED);
  const secret = await seedNote(vault, null, "Legal/Merger.md", admin.userId);
  docWriter.store.set(secret, "# Merger\n\nCodename Bluebird.\n");
  await seedDeny(org, "file", secret, member.userId);
  return { owner, admin, member, org, vault, policy, secret };
}

const emptyHome = { banner: null, linkGroups: [], featured: [], news: [] };

beforeEach(resetDb);
afterAll(async () => {
  await resetDb();
  await pool.end();
});

describe("Featured pages", () => {
  it("shows a reader each page's title, team, owner, excerpt and cover, and nothing of a page they cannot open", async () => {
    const f = await fixture();
    const put = await req(f.admin, "PUT", `/orgs/${f.org}/home`, {
      ...emptyHome,
      featured: [
        { docId: f.secret, vaultId: f.vault },
        { docId: f.policy, vaultId: f.vault },
      ],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const read = await req(f.member, "GET", `/orgs/${f.org}/home`);
    expect(read.body.featured).toHaveLength(2);
    expect(read.body.featured[0]).toEqual({ docId: f.secret, vaultId: f.vault, restricted: true });
    expect(JSON.stringify(read.body)).not.toContain("Bluebird");
    expect(JSON.stringify(read.body)).not.toContain("Merger");
    expect(read.body.featured[1]).toMatchObject({
      docId: f.policy,
      restricted: false,
      title: "HR/Remote work.md",
      relPath: "HR/Remote work.md",
      team: "HR",
      owner: { id: f.admin.userId, name: "Ada Admin" },
      excerpt: "Remote work Two office days a week, the rest wherever works for your team.",
      cover: { kind: "preset", id: "sea" },
      verified: false,
    });

    // The admin who can open both sees both, in the order they set.
    const asAdmin = await req(f.admin, "GET", `/orgs/${f.org}/home`);
    expect(asAdmin.body.featured.map((x: any) => x.restricted)).toEqual([false, false]);
  });

  it("is Verified only while the live text is the approved text, and readers get the approved wording", async () => {
    const f = await fixture();
    await recordApproval({ docId: f.policy, vaultId: f.vault, content: COVERED, approvedBy: f.owner.userId });
    await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...emptyHome, featured: [{ docId: f.policy, vaultId: f.vault }] });
    let card = (await req(f.member, "GET", `/orgs/${f.org}/home`)).body.featured[0];
    expect(card.verified).toBe(true);

    docWriter.store.set(f.policy, COVERED.replace("Two office days", "DRAFT three office days"));
    card = (await req(f.member, "GET", `/orgs/${f.org}/home`)).body.featured[0];
    expect(card.verified).toBe(false);
    expect(card.excerpt).toContain("Two office days");
    expect(card.excerpt).not.toContain("DRAFT");
  });

  it("reads an image cover as its vault path and position, and ignores anything that is not a raster under attachments/", async () => {
    const f = await fixture();
    const img = await seedNote(f.vault, null, "Projects/Site.md", f.admin.userId);
    docWriter.store.set(img, "---\nnoam_presentation_version: 1\nnoam_cover: attachments/cover-a.jpg\nnoam_cover_y: 70\n---\nNew site.\n");
    const bad = await seedNote(f.vault, null, "Projects/Bad.md", f.admin.userId);
    docWriter.store.set(bad, "---\nnoam_presentation_version: 1\nnoam_cover: https://evil.example/x.png\n---\nHi\n");
    await req(f.admin, "PUT", `/orgs/${f.org}/home`, {
      ...emptyHome,
      featured: [
        { docId: img, vaultId: f.vault },
        { docId: bad, vaultId: f.vault },
      ],
    });
    const cards = (await req(f.member, "GET", `/orgs/${f.org}/home`)).body.featured;
    expect(cards[0].cover).toEqual({ kind: "image", path: "attachments/cover-a.jpg", y: 70 });
    expect(cards[1].cover).toBeNull();
  });
});

describe("Edit home saves", () => {
  it("refuses a save made from a Home someone changed since, and writes nothing", async () => {
    const f = await fixture();
    const first = await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...emptyHome, ifUpdatedAt: null });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const loaded = first.body.updatedAt;

    // A second "never saved" save is now stale.
    const again = await req(f.owner, "PUT", `/orgs/${f.org}/home`, { ...emptyHome, ifUpdatedAt: null });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: "home_changed", updatedAt: loaded });

    // Meanwhile an agent posts news; the panel opened before it cannot drop it.
    const { token } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "owner");
    expect((await call(token, "post_news", { title: "Hack week" })).isError).toBe(false);
    const stale = await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...first.body, ifUpdatedAt: loaded });
    expect(stale.status).toBe(409);
    const now = await req(f.admin, "GET", `/orgs/${f.org}/home`);
    expect(now.body.news.map((n: any) => n.title)).toEqual(["Hack week"]);

    // Re-loaded, the save goes through.
    const fresh = await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...now.body, ifUpdatedAt: now.body.updatedAt });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect((await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...emptyHome, ifUpdatedAt: 5 })).body.code).toBe(
      "invalid_field",
    );
  });
});

describe("Home over MCP", () => {
  it("lets an owner/admin feature, move and unfeature pages, and post, edit and remove news", async () => {
    const f = await fixture();
    const gid = randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'People', 'group')", [gid, f.org]);
    const other = await seedNote(f.vault, null, "IT/VPN.md", f.admin.userId);
    docWriter.store.set(other, "# VPN\n\nInstall the app.\n");
    const { token } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");

    expect((await call(token, "feature_page", { docId: f.policy })).data).toMatchObject({ position: 1 });
    expect((await call(token, "feature_page", { docId: other, position: 1 })).data.featured).toEqual([other, f.policy]);
    // Featuring it again moves it, never duplicates it.
    expect((await call(token, "feature_page", { docId: other, position: 9 })).data.featured).toEqual([f.policy, other]);

    const posted = await call(token, "post_news", { title: "Office closed Dec 24", body: "Payroll runs early.", team: "people", docId: other });
    expect(posted.isError, posted.text).toBe(false);
    const id = posted.data.id;
    const unknownTeam = await call(token, "post_news", { title: "x", team: "Finance" });
    expect(unknownTeam.isError).toBe(true);
    expect(unknownTeam.text).toContain("Teams: People");
    expect((await call(token, "post_news", { title: "x", url: "http://insecure.example" })).text).toContain("invalid_url");

    let home = (await call(token, "read_home")).data;
    expect(home.featured.map((x: any) => x.docId)).toEqual([f.policy, other]);
    expect(home.news[0]).toMatchObject({ id, title: "Office closed Dec 24", team: "People", link: { docId: other, path: "IT/VPN.md" } });
    expect(home.teams).toEqual(["People"]);

    // The web sees the same post, stamped by the token's person.
    const web = await req(f.member, "GET", `/orgs/${f.org}/home`);
    expect(web.body.news[0]).toMatchObject({ id, group: { id: gid, name: "People" }, postedBy: { id: f.admin.userId } });

    const edited = await call(token, "edit_news", { id, title: "Office closed Dec 24 to Jan 1", team: "", removeLink: true });
    expect(edited.isError, edited.text).toBe(false);
    home = (await call(token, "read_home")).data;
    expect(home.news[0]).toMatchObject({ id, title: "Office closed Dec 24 to Jan 1", team: null, link: null, body: "Payroll runs early." });

    expect((await call(token, "unfeature_page", { docId: other })).data.featured).toEqual([f.policy]);
    expect((await call(token, "unfeature_page", { docId: other })).isError).toBe(true);
    expect((await call(token, "remove_news", { id })).data).toEqual({ id, removed: true });
    expect((await call(token, "read_home")).data.news).toEqual([]);
  });

  it("refuses changes from a member, and resolves every page for the token", async () => {
    const f = await fixture();
    await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...emptyHome, featured: [{ docId: f.secret, vaultId: f.vault }] });
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "member");
    for (const [tool, args] of [
      ["feature_page", { docId: f.policy }],
      ["unfeature_page", { docId: f.secret }],
      ["post_news", { title: "x" }],
      ["edit_news", { id: "x" }],
      ["remove_news", { id: "x" }],
    ] as const) {
      const res = await call(token, tool, args);
      expect(res.isError, tool).toBe(true);
      expect(res.text, tool).toContain("owner or admin");
    }
    const home = (await call(token, "read_home")).data;
    expect(home.featured).toEqual([{ docId: f.secret, restricted: true }]);
    expect(home.canEdit).toBe(false);
    expect(home.teams).toBeUndefined();
    expect(JSON.stringify(home)).not.toContain("Bluebird");
  });

  it("lets an admin's agent feature only pages the agent itself can read", async () => {
    const f = await fixture();
    const agent = await seedAgentParticipant(f.org, "Docs steward", f.admin.userId);
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'file', $3, 'agent', $4, 'view')`,
      [randomUUID(), f.org, f.policy, agent],
    );
    const { token } = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.admin.userId,
      participantId: agent,
      name: "steward",
      scopes: [],
    });
    expect((await call(token, "feature_page", { docId: f.policy })).isError).toBe(false);
    const blocked = await call(token, "feature_page", { docId: f.secret });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("Unknown note");
    const posted = await call(token, "post_news", { title: "Linked", docId: f.secret });
    expect(posted.isError).toBe(true);
  });
});

describe("Home writes after review", () => {
  it("takes a GET of a Home with a readable featured page back verbatim", async () => {
    const f = await fixture();
    await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...emptyHome, featured: [{ docId: f.policy, vaultId: f.vault }] });
    const got = await req(f.admin, "GET", `/orgs/${f.org}/home`);
    expect(got.body.featured[0]).toHaveProperty("stale");
    const back = await req(f.admin, "PUT", `/orgs/${f.org}/home`, { ...got.body, ifUpdatedAt: got.body.updatedAt });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });

  it("stamps every save strictly later, so two quick saves never share an updatedAt", async () => {
    const f = await fixture();
    const a = await req(f.admin, "PUT", `/orgs/${f.org}/home`, emptyHome);
    const b = await req(f.admin, "PUT", `/orgs/${f.org}/home`, emptyHome);
    expect(Date.parse(b.body.updatedAt)).toBeGreaterThan(Date.parse(a.body.updatedAt));
  });

  it("refuses news from a run that read a managed space", async () => {
    const f = await fixture();
    const hr = await seedFolder(f.vault, null, "Pay", "Pay", f.admin.userId);
    const bands = await seedNote(f.vault, hr, "Pay/Bands.md", f.admin.userId);
    docWriter.store.set(bands, "# Bands\n\nConfidential salary bands.\n");
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, f.org, f.owner.userId]);
    const { token } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");
    const before = await call(token, "post_news", { title: "Before" });
    expect(before.isError, before.text).toBe(false);
    expect((await call(token, "read_note", { docId: bands })).isError).toBe(false);
    for (const [tool, args] of [
      ["post_news", { title: "Pay", body: "Confidential salary bands." }],
      ["edit_news", { id: before.data.id, body: "Confidential salary bands." }],
    ] as const) {
      const res = await call(token, tool, args);
      expect(res.isError, tool).toBe(true);
      expect(res.data, tool).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
    }
    const web = await req(f.member, "GET", `/orgs/${f.org}/home`);
    expect(web.body.news.map((n: any) => n.body)).toEqual([""]);
  });

  it("a News link to a managed page taints the run that reads Home", async () => {
    const f = await fixture();
    const hr = await seedFolder(f.vault, null, "Pay", "Pay", f.admin.userId);
    const bands = await seedNote(f.vault, hr, "Pay/Bands.md", f.admin.userId);
    docWriter.store.set(bands, "# Bands\n\nConfidential salary bands.\n");
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [hr, f.org, f.owner.userId]);
    const put = await req(f.admin, "PUT", `/orgs/${f.org}/home`, {
      ...emptyHome,
      news: [{ id: null, title: "Pay review", body: "", groupId: null, target: { kind: "note", docId: bands, vaultId: f.vault } }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const { token } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");
    const home = await call(token, "read_home");
    expect(home.isError, home.text).toBe(false);
    expect(home.data.news[0].link).toMatchObject({ docId: bands, path: "Pay/Bands.md" });
    const res = await call(token, "post_news", { title: "Pay/Bands.md" });
    expect(res.isError).toBe(true);
    expect(res.data).toMatchObject({ error: "egress_blocked", reason: "managed_taint" });
  });

  it("stops agents growing Home past what the panel can save back", async () => {
    const f = await fixture();
    const { token } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");
    const body = "\u65e5".repeat(1000);
    let refused: Awaited<ReturnType<typeof call>> | null = null;
    for (let i = 0; i < 40 && !refused; i++) {
      const res = await call(token, "post_news", { title: `Post ${i}`, body });
      if (res.isError) refused = res;
    }
    expect(refused?.text).toContain("home_too_large");
    // The panel cannot push Home past what it can save back either: each new post is
    // counted with the id it is about to get (50 posts of 615 é fit one PUT, not the next).
    const many = Array.from({ length: 50 }, (_, i) => ({ id: null, title: `P${i}`, body: "\u00e9".repeat(615), groupId: null, target: null }));
    const tooMany = { banner: null, linkGroups: [], featured: [], news: many };
    expect(Buffer.byteLength(JSON.stringify(tooMany))).toBeLessThan(65_536);
    const refusedPut = await req(f.admin, "PUT", `/orgs/${f.org}/home`, tooMany);
    expect(refusedPut.status).toBe(400);
    expect(refusedPut.body.code).toBe("home_too_large");
    // A Home already past the line (stored before this guard) can still be trimmed, but not grown.
    const news: any[] = Array.from({ length: 31 }, (_, i) => ({ id: null, title: `Panel ${i}`, body: "short", groupId: null, target: null }));
    const filled = await req(f.admin, "PUT", `/orgs/${f.org}/home`, { banner: null, linkGroups: [], featured: [], news });
    expect(filled.status, JSON.stringify(filled.body)).toBe(200);
    await pool.query(
      `UPDATE org_home SET news = (SELECT jsonb_agg(jsonb_set(n, '{body}', to_jsonb(repeat('\u00e9', 1000)))) FROM jsonb_array_elements(news) n) WHERE org_id = $1`,
      [f.org],
    );
    expect((await call(token, "post_news", { title: "One more" })).text).toContain("home_too_large");
    const first = (await call(token, "read_home")).data.news[0].id;
    expect((await call(token, "edit_news", { id: first, title: "Panel X" })).isError).toBe(false);
    expect((await call(token, "edit_news", { id: first, body: "short" })).isError).toBe(false);
    expect((await call(token, "remove_news", { id: first })).isError).toBe(false);
    const got = await req(f.admin, "GET", `/orgs/${f.org}/home`);
    const back = await req(f.admin, "PUT", `/orgs/${f.org}/home`, {
      banner: null,
      linkGroups: got.body.linkGroups,
      featured: [],
      news: got.body.news.map((n: any) => ({ id: n.id, title: n.title, body: n.body, groupId: n.groupId, target: n.target })),
      ifUpdatedAt: got.body.updatedAt,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
  });

  it("keeps MCP edits working after a stored team or page is deleted", async () => {
    const f = await fixture();
    const gid = randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'People', 'group')", [gid, f.org]);
    const gone = await seedNote(f.vault, null, "IT/Old.md", f.admin.userId);
    docWriter.store.set(gone, "# Old\n");
    const { token } = await createMcpToken({ userId: f.admin.userId, organizationId: f.org }, "admin");
    expect((await call(token, "feature_page", { docId: gone })).isError).toBe(false);
    const posted = await call(token, "post_news", { title: "From People", team: "People" });
    expect(posted.isError, posted.text).toBe(false);
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [gid]);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
    for (const [tool, args] of [
      ["post_news", { title: "Still works" }],
      ["feature_page", { docId: f.policy }],
      ["remove_news", { id: posted.data.id }],
    ] as const) {
      const res = await call(token, tool, args);
      expect(res.isError, `${tool}: ${res.text}`).toBe(false);
    }
    // A new reference is still checked.
    expect((await call(token, "feature_page", { docId: gone })).isError).toBe(true);
  });
});
