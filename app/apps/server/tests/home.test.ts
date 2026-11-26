import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { recordApproval } from "../src/approvals/store.js";
import { createApp } from "../src/http/app.js";
import { excerptOf } from "../src/portal/excerpt.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedDeny, seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * The Home portal page (migrations 039 + 049): org Home settings (banner, link
 * groups, Featured pages, News posts) and the What's new feed (now the Recent
 * changes page) over the caller's readable set.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}
const docWriter = createDocWriter(serverWithNoLiveDocs());
const app = createApp(testAppDeps({ docWriter }));

/** A doc writer that counts `peekContent` calls and the most in flight at once. */
const peekSpy = { calls: 0, inFlight: 0, maxInFlight: 0 };
const spyApp = createApp(
  testAppDeps({
    docWriter: {
      ...docWriter,
      peekContent: async (vaultId: string, docId: string) => {
        peekSpy.calls++;
        peekSpy.inFlight++;
        peekSpy.maxInFlight = Math.max(peekSpy.maxInFlight, peekSpy.inFlight);
        try {
          await new Promise((r) => setTimeout(r, 2));
          return await docWriter.peekContent(vaultId, docId);
        } finally {
          peekSpy.inFlight--;
        }
      },
    },
  }),
);
function resetSpy() {
  peekSpy.calls = 0;
  peekSpy.inFlight = 0;
  peekSpy.maxInFlight = 0;
}

async function req(user: TestUser | null, method: string, path: string, body?: unknown, target = app) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await target.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@home.test`);
  const admin = await signUp(`admin-${randomUUID()}@home.test`);
  const member = await signUp(`member-${randomUUID()}@home.test`);
  const outsider = await signUp(`outsider-${randomUUID()}@home.test`);
  const org = await seedOrg("Example Team", `home-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  return { owner, admin, member, outsider, org, vault };
}

function home(over: Record<string, unknown> = {}) {
  return {
    banner: { title: "Welcome", body: "Start here." },
    linkGroups: [],
    featured: [],
    news: [],
    ...over,
  };
}

const urlLink = (label = "Docs") => ({
  label,
  icon: "book",
  color: 1,
  target: { kind: "url", href: "https://example.com/docs" },
});

/** Set a note's timestamps so feed ordering is deterministic. */
async function at(docId: string, created: string, edited: string | null = null) {
  await pool.query("UPDATE notes SET created_at = $2, last_edited_at = $3 WHERE id = $1", [docId, created, edited]);
}

describe("Home settings", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await resetDb();
  });

  it("starts empty and gates reads to members and writes to owner/admin", async () => {
    const f = await fixture();
    const empty = await req(f.member, "GET", `/orgs/${f.org}/home`);
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ banner: null, linkGroups: [], featured: [], news: [], canEdit: false });

    expect((await req(null, "GET", `/orgs/${f.org}/home`)).status).toBe(401);
    expect((await req(f.outsider, "GET", `/orgs/${f.org}/home`)).status).toBe(403);
    expect((await req(f.outsider, "PUT", `/orgs/${f.org}/home`, home())).status).toBe(403);
    const asMember = await req(f.member, "PUT", `/orgs/${f.org}/home`, home());
    expect(asMember.status).toBe(403);
    expect(asMember.body.code).toBe("not_admin");

    const put = await req(f.admin, "PUT", `/orgs/${f.org}/home`, home({ linkGroups: [{ title: "Start", links: [urlLink()] }] }));
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.banner).toMatchObject({ title: "Welcome", body: "Start here.", updatedBy: { id: f.admin.userId } });

    const read = await req(f.member, "GET", `/orgs/${f.org}/home`);
    expect(read.body.linkGroups[0].links[0].target).toEqual({ kind: "url", href: "https://example.com/docs" });
    expect((await req(f.owner, "GET", `/orgs/${f.org}/home`)).body.canEdit).toBe(true);
  });

  it("keeps banner and News stamps when a post keeps its id", async () => {
    const f = await fixture();
    const post = { id: null, title: "Offsite", body: "Next week.", groupId: null, target: null };
    await req(f.admin, "PUT", `/orgs/${f.org}/home`, home({ news: [post] }));
    const first = await req(f.member, "GET", `/orgs/${f.org}/home`);
    expect(first.body.news).toHaveLength(1);
    expect(first.body.news[0].postedBy.id).toBe(f.admin.userId);
    expect(typeof first.body.news[0].id).toBe("string");

    // The owner re-saves with the links changed and the post's text edited,
    // round-tripping the GET body: the post keeps who posted it and when.
    const edited = { ...first.body.news[0], body: "Next week, Thursday." };
    const roundTrip = { ...first.body, linkGroups: [{ title: "More", links: [urlLink()] }], news: [edited] };
    const second = await req(f.owner, "PUT", `/orgs/${f.org}/home`, roundTrip);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.news[0]).toMatchObject({ id: first.body.news[0].id, body: "Next week, Thursday." });
    expect(second.body.news[0].postedBy.id).toBe(f.admin.userId);
    expect(second.body.news[0].postedAt).toBe(first.body.news[0].postedAt);
    expect(second.body.banner.updatedAt).toBe(first.body.banner.updatedAt);

    // A new post is stamped by its poster and listed first.
    await new Promise((r) => setTimeout(r, 5));
    const third = await req(f.owner, "PUT", `/orgs/${f.org}/home`, {
      ...second.body,
      news: [...second.body.news, { ...post, title: "Hack week" }],
    });
    expect(third.status, JSON.stringify(third.body)).toBe(200);
    expect(third.body.news.map((n: { title: string }) => n.title)).toEqual(["Hack week", "Offsite"]);
    expect(third.body.news[0].postedBy.id).toBe(f.owner.userId);

    // An id the server never stored is a stale draft, refused; removing a post is leaving it out.
    const stale = await req(f.owner, "PUT", `/orgs/${f.org}/home`, home({ news: [{ ...post, id: "gone" }] }));
    expect(stale.status).toBe(400);
    expect(stale.body.code).toBe("unknown_post");
    const cleared = await req(f.owner, "PUT", `/orgs/${f.org}/home`, home({ banner: { title: "New", body: "" } }));
    expect(cleared.body.banner.updatedBy.id).toBe(f.owner.userId);
    expect(cleared.body.news).toEqual([]);
  });

  it("names a post's team only while the group lives, and refuses a group of another org", async () => {
    const f = await fixture();
    const gid = randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'People', 'group')", [gid, f.org]);
    const other = await seedOrg("Other", `other-${randomUUID()}`);
    const foreign = randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'Spies', 'group')", [foreign, other]);
    const post = (groupId: string | null) => ({ id: null, title: "Closed", body: "", groupId, target: null });

    const bad = await req(f.admin, "PUT", `/orgs/${f.org}/home`, home({ news: [post(foreign)] }));
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ code: "unknown_group", groupIds: [foreign] });

    const ok = await req(f.admin, "PUT", `/orgs/${f.org}/home`, home({ news: [post(gid)] }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.news[0].group).toEqual({ id: gid, name: "People" });
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [gid]);
    expect((await req(f.member, "GET", `/orgs/${f.org}/home`)).body.news[0].group).toBeNull();
  });

  it("validates strictly with a code", async () => {
    const f = await fixture();
    const put = (body: unknown) => req(f.admin, "PUT", `/orgs/${f.org}/home`, body);
    const group = (links: unknown[]) => ({ title: "G", links });
    const cases: [unknown, string][] = [
      ["nope", "invalid_body"],
      [{ banner: null, linkGroups: [], featured: [] }, "missing_field"],
      [home({ announcement: null }), "unknown_field"],
      [home({ featured: Array.from({ length: 7 }, () => ({ docId: randomUUID(), vaultId: f.vault })) }), "too_many_featured"],
      [home({ featured: [{ docId: "a", vaultId: f.vault }, { docId: "a", vaultId: f.vault }] }), "duplicate_featured"],
      [home({ featured: [{ docId: randomUUID(), vaultId: f.vault }] }), "unknown_note"],
      [home({ featured: [{ docId: randomUUID() }] }), "missing_field"],
      [home({ featured: [{ docId: randomUUID(), vaultId: f.vault, pin: true }] }), "unknown_field"],
      [home({ news: Array.from({ length: 51 }, () => ({ id: null, title: "x", body: "", groupId: null, target: null })) }), "too_many_news"],
      [home({ news: [{ id: null, title: "x", body: "" }] }), "missing_field"],
      [home({ news: [{ id: null, title: "", body: "", groupId: null, target: null }] }), "invalid_field"],
      [home({ news: [{ id: null, title: "x", body: "y".repeat(1001), groupId: null, target: null }] }), "too_long"],
      [home({ news: [{ id: null, title: "x", body: "", groupId: null, target: { kind: "url", href: "http://e.com" } }] }), "invalid_url"],
      [home({ news: [{ id: null, title: "x", body: "", groupId: null, target: { kind: "note", docId: randomUUID(), vaultId: f.vault } }] }), "unknown_note"],
      [home({ news: [{ id: "p", title: "x", body: "", groupId: null, target: null }, { id: "p", title: "y", body: "", groupId: null, target: null }] }), "duplicate_post"],
      [home({ extra: 1 }), "unknown_field"],
      [home({ banner: { title: "x", body: "y".repeat(1001) } }), "too_long"],
      [home({ banner: { title: "a\nb", body: "" } }), "invalid_field"],
      [home({ banner: { title: "", body: "" } }), "invalid_field"],
      [home({ linkGroups: Array.from({ length: 9 }, () => group([])) }), "too_many_groups"],
      [home({ linkGroups: [group(Array.from({ length: 13 }, () => urlLink()))] }), "too_many_links"],
      [home({ linkGroups: [group([{ ...urlLink(), icon: "rocket" }])] }), "invalid_icon"],
      [home({ linkGroups: [group([{ ...urlLink(), color: 8 }])] }), "invalid_color"],
      [home({ linkGroups: [group([{ ...urlLink(), color: 1.5 }])] }), "invalid_color"],
      [home({ linkGroups: [group([{ ...urlLink(), label: "x".repeat(81) }])] }), "too_long"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "url", href: "http://example.com" } }])] }), "invalid_url"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "url", href: "javascript:alert(1)" } }])] }), "invalid_url"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "url", href: "https://u:p@example.com" } }])] }), "invalid_url"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "file", id: "x" } }])] }), "invalid_target"],
      [home({ linkGroups: [group([{ ...urlLink(), label: "Pay\u202eslip" }])] }), "invalid_characters"],
      [home({ linkGroups: [group([{ ...urlLink(), label: "Help\u2066desk" }])] }), "invalid_characters"],
      [home({ linkGroups: [{ title: "Gro\u200bup", links: [] }] }), "invalid_characters"],
      [home({ banner: { title: "Wel\ufeffcome", body: "" } }), "invalid_characters"],
      [home({ news: [{ id: null, title: "News", body: "Read \u202dthis", groupId: null, target: null }] }), "invalid_characters"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "note", docId: randomUUID(), vaultId: f.vault } }])] }), "unknown_note"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "note", docId: randomUUID() } }])] }), "missing_field"],
      [home({ linkGroups: [group([{ ...urlLink(), target: { kind: "note", docId: randomUUID(), vaultId: randomUUID() } }])] }), "unknown_vault"],
    ];
    for (const [body, code] of cases) {
      const res = await put(body);
      expect(res.status, JSON.stringify(body).slice(0, 200)).toBe(400);
      expect(res.body.code, JSON.stringify(body).slice(0, 200)).toBe(code);
    }
    // An oversized body is refused before it is parsed.
    const huge = await put(home({ banner: { title: "x", body: "y".repeat(70 * 1024) } }));
    expect(huge.status).toBe(413);
    expect(huge.body.code).toBe("body_too_large");
    // Nothing was written by any refused PUT.
    expect((await req(f.admin, "GET", `/orgs/${f.org}/home`)).body.banner).toBeNull();
  });

  it("refuses a note link into another org, by vault or by note", async () => {
    const f = await fixture();
    const other = await seedOrg("Other", `other-${randomUUID()}`);
    const otherVault = await seedVault(other);
    const foreign = await seedNote(otherVault, null, "Elsewhere.md");
    const put = (target: unknown) =>
      req(f.admin, "PUT", `/orgs/${f.org}/home`, home({ linkGroups: [{ title: "G", links: [{ ...urlLink(), target }] }] }));
    const byVault = await put({ kind: "note", docId: foreign, vaultId: otherVault });
    expect(byVault.status).toBe(400);
    expect(byVault.body.code).toBe("unknown_vault");
    // The right org's vault id does not launder another org's note.
    const byNote = await put({ kind: "note", docId: foreign, vaultId: f.vault });
    expect(byNote.status).toBe(400);
    expect(byNote.body.code).toBe("unknown_note");
    expect(byNote.body.docIds).toEqual([foreign]);
  });

  it("names every missing note link on unknown_note", async () => {
    const f = await fixture();
    const live = await seedNote(f.vault, null, "Live.md");
    const goneA = randomUUID();
    const goneB = randomUUID();
    const link = (docId: string) => ({ ...urlLink(), label: "L", target: { kind: "note", docId, vaultId: f.vault } });
    const res = await req(f.admin, "PUT", `/orgs/${f.org}/home`, home({
      linkGroups: [{ title: "A", links: [link(goneA), link(live)] }, { title: "B", links: [link(goneB), link(goneA)] }],
    }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("unknown_note");
    expect([...res.body.docIds].sort()).toEqual([goneA, goneB].sort());
  });

  it("resolves note links per reader and redacts what they cannot read", async () => {
    const f = await fixture();
    const open = await seedNote(f.vault, null, "Handbook.md");
    const secret = await seedNote(f.vault, null, "Salary bands.md");
    const doomed = await seedNote(f.vault, null, "Old plan.md");
    await seedDeny(f.org, "file", secret, f.member.userId);
    const link = (docId: string) => ({ ...urlLink(), label: "L", target: { kind: "note", docId, vaultId: f.vault } });
    const put = await req(f.admin, "PUT", `/orgs/${f.org}/home`, home({
      linkGroups: [{ title: "Notes", links: [link(open), link(secret), link(doomed)] }],
    }));
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [doomed]);

    const asMember = await req(f.member, "GET", `/orgs/${f.org}/home`);
    const [a, b, c] = asMember.body.linkGroups[0].links.map((l: any) => l.target);
    expect(a).toEqual({ kind: "note", docId: open, restricted: false, vaultId: f.vault, title: "Handbook.md", relPath: "Handbook.md" });
    expect(b).toEqual({ kind: "note", docId: secret, vaultId: f.vault, restricted: true });
    expect(c).toEqual({ kind: "note", docId: doomed, vaultId: f.vault, restricted: true });
    expect(JSON.stringify(asMember.body)).not.toContain("Salary");

    // Someone who CAN read it gets the title.
    const asAdmin = await req(f.admin, "GET", `/orgs/${f.org}/home`);
    expect(asAdmin.body.linkGroups[0].links[1].target).toMatchObject({ restricted: false, title: "Salary bands.md" });
  });
});

describe("What's new feed", () => {
  beforeEach(resetDb);

  it("gates on membership and validates its query", async () => {
    const f = await fixture();
    expect((await req(f.outsider, "GET", `/orgs/${f.org}/whats-new`)).status).toBe(403);
    expect((await req(null, "GET", `/orgs/${f.org}/whats-new`)).status).toBe(401);
    expect((await req(f.member, "GET", `/orgs/${f.org}/whats-new?filter=nope`)).body.code).toBe("invalid_filter");
    expect((await req(f.member, "GET", `/orgs/${f.org}/whats-new?limit=51`)).body.code).toBe("invalid_limit");
    expect((await req(f.member, "GET", `/orgs/${f.org}/whats-new?limit=0`)).body.code).toBe("invalid_limit");
    expect((await req(f.member, "GET", `/orgs/${f.org}/whats-new?cursor=xyz`)).body.code).toBe("invalid_cursor");
    // A tampered cursor outside Postgres's bigint range is a 400, not a 500.
    for (const t of ["99999999999999999999", "9999999999999999999", "-9999999999999999999"]) {
      const cursor = Buffer.from(JSON.stringify({ t, d: "x" })).toString("base64url");
      const res = await req(f.member, "GET", `/orgs/${f.org}/whats-new?cursor=${cursor}`);
      expect(res.status, t).toBe(400);
      expect(res.body.code).toBe("invalid_cursor");
    }
    const edge = Buffer.from(JSON.stringify({ t: "9223372036854775807", d: "x" })).toString("base64url");
    expect((await req(f.member, "GET", `/orgs/${f.org}/whats-new?cursor=${edge}`)).status).toBe(200);
    const ok = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(ok.body).toEqual({ items: [], nextCursor: null });
  });

  it("lists only the caller's readable notes, never a private one's title or excerpt", async () => {
    const f = await fixture();
    const team = await seedFolder(f.vault, null, "Engineering", "Engineering");
    const pub = await seedNote(f.vault, team, "Engineering/Roadmap.md", f.owner.userId);
    const secret = await seedNote(f.vault, null, "Private plans.md", f.owner.userId);
    await docWriter.setContent(f.vault, pub, "# Roadmap\n\nShip the **beta** in spring.");
    await docWriter.setContent(f.vault, secret, "Confidential reorg details.");
    await seedDeny(f.org, "file", secret, f.member.userId);
    await at(pub, "2026-01-01T00:00:00Z");
    await at(secret, "2026-01-02T00:00:00Z");

    const res = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      kind: "created",
      docId: pub,
      vaultId: f.vault,
      relPath: "Engineering/Roadmap.md",
      team: "Engineering",
      actor: { id: f.owner.userId },
      approval: "none",
      excerpt: "Roadmap Ship the beta in spring.",
      stale: false,
    });
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("Private plans");
    expect(raw).not.toContain("Confidential");

    // The owner (who can read both) sees both, newest first.
    const owner = await req(f.owner, "GET", `/orgs/${f.org}/whats-new`);
    expect(owner.body.items.map((i: any) => i.docId)).toEqual([secret, pub]);
  });

  it("excludes deleted notes", async () => {
    const f = await fixture();
    const keep = await seedNote(f.vault, null, "Keep.md");
    const gone = await seedNote(f.vault, null, "Gone.md");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);
    const res = await req(f.owner, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.body.items.map((i: any) => i.docId)).toEqual([keep]);
  });

  it("cuts an approved item's excerpt from the approved text, never the later draft", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "Policy.md", f.owner.userId);
    await at(doc, "2026-01-01T00:00:00Z");
    await docWriter.setContent(f.vault, doc, "Approved wording of the policy.");
    await recordApproval({ docId: doc, vaultId: f.vault, content: "Approved wording of the policy.", approvedBy: f.admin.userId });

    let res = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.body.items[0]).toMatchObject({
      kind: "approved",
      approval: "approved",
      actor: { id: f.admin.userId },
      excerpt: "Approved wording of the policy.",
    });

    // A draft edit after the approval (still older than the approval event).
    await docWriter.setContent(f.vault, doc, "DRAFT rewording nobody approved.");
    res = await req(f.member, "GET", `/orgs/${f.org}/whats-new?filter=approved`);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ kind: "approved", approval: "draft", excerpt: "Approved wording of the policy." });
    expect(JSON.stringify(res.body)).not.toContain("DRAFT");

    // Once a later edit is the newest event, the item is an update of a draft.
    await pool.query("UPDATE notes SET last_edited_at = now() + interval '1 minute', last_edited_by = $2 WHERE id = $1", [
      doc,
      f.member.userId,
    ]);
    res = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.body.items[0]).toMatchObject({ kind: "updated", approval: "draft", actor: { id: f.member.userId } });
    // ...and the approved filter still shows only the approval.
    res = await req(f.member, "GET", `/orgs/${f.org}/whats-new?filter=approved`);
    expect(res.body.items[0]).toMatchObject({ kind: "approved", excerpt: "Approved wording of the policy." });
  });

  it("loads at most 8 docs at a time and cuts approved excerpts from the selected approval row", async () => {
    const f = await fixture();
    for (let i = 0; i < 30; i++) {
      const id = await seedNote(f.vault, null, `N${i}.md`);
      await docWriter.setContent(f.vault, id, `Live ${i}`);
      if (i % 3 === 0) await recordApproval({ docId: id, vaultId: f.vault, content: `Approved ${i}`, approvedBy: f.owner.userId });
    }
    resetSpy();
    const res = await req(f.member, "GET", `/orgs/${f.org}/whats-new?limit=30`, undefined, spyApp);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(30);
    expect(peekSpy.calls).toBe(30);
    expect(peekSpy.maxInFlight).toBeLessThanOrEqual(8);
    for (const item of res.body.items) {
      const n = item.relPath.match(/\d+/)[0];
      expect(item.excerpt).toBe(Number(n) % 3 === 0 ? `Approved ${n}` : `Live ${n}`);
    }
  });

  it("filter=approved lists only notes with an approval", async () => {
    const f = await fixture();
    const a = await seedNote(f.vault, null, "A.md");
    await seedNote(f.vault, null, "B.md");
    await docWriter.setContent(f.vault, a, "Alpha");
    await recordApproval({ docId: a, vaultId: f.vault, content: "Alpha", approvedBy: f.owner.userId });
    const res = await req(f.member, "GET", `/orgs/${f.org}/whats-new?filter=approved`);
    expect(res.body.items.map((i: any) => i.docId)).toEqual([a]);
  });

  it("paginates with a keyset cursor and no duplicates or gaps", async () => {
    const f = await fixture();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const id = await seedNote(f.vault, null, `Note ${String(i).padStart(2, "0")}.md`);
      // Pairs share a timestamp so the doc_id tiebreak is exercised; micros too.
      await at(id, `2026-02-01T00:00:${String(Math.floor(i / 2)).padStart(2, "0")}.123456Z`);
      ids.push(id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = `/orgs/${f.org}/whats-new?limit=10${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await req(f.member, "GET", q);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((i: any) => i.docId));
      cursor = res.body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(new Set(seen)).toEqual(new Set(ids));

    const def = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(def.body.items).toHaveLength(20);
    expect(def.body.nextCursor).not.toBeNull();
  });

  it("my-teams lists notes under folders granted to the caller's groups", async () => {
    const f = await fixture();
    const eng = await seedFolder(f.vault, null, "Engineering", "Engineering");
    const sub = await seedFolder(f.vault, eng, "Specs", "Engineering/Specs");
    const ops = await seedFolder(f.vault, null, "Operations", "Operations");
    const inTeam = await seedNote(f.vault, sub, "Engineering/Specs/API.md");
    await seedNote(f.vault, ops, "Operations/Runbook.md");
    const group = randomUUID();
    await pool.query("INSERT INTO groups (id, org_id, name, kind) VALUES ($1, $2, 'Engineers', 'department')", [group, f.org]);
    await pool.query("INSERT INTO group_members (group_id, org_id, kind, user_id) VALUES ($1, $2, 'department', $3)", [
      group,
      f.org,
      f.member.userId,
    ]);
    await pool.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission)
       VALUES ($1, $2, 'folder', $3, 'group', $4, 'view')`,
      [randomUUID(), f.org, eng, group],
    );
    const res = await req(f.member, "GET", `/orgs/${f.org}/whats-new?filter=my-teams`);
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: any) => i.docId)).toEqual([inTeam]);
    // Someone in no group has no teams.
    expect((await req(f.admin, "GET", `/orgs/${f.org}/whats-new?filter=my-teams`)).body.items).toEqual([]);
  });

  it("hides a stale note's excerpt when governance hides stale content", async () => {
    const f = await fixture();
    const doc = await seedNote(f.vault, null, "Outdated.md");
    await docWriter.setContent(f.vault, doc, "Old instructions.");
    await pool.query("INSERT INTO governance_policies (org_id, ai_stale_mode) VALUES ($1, 'hidden')", [f.org]);
    await pool.query(
      `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reasons) VALUES ($1, $2, $3, 'stale', '{no_edit}')`,
      [doc, f.org, f.vault],
    );
    let res = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.body.items[0]).toMatchObject({ docId: doc, stale: true, excerpt: null });

    // Under approved_text_flag a stale note with no approval has no excerpt
    // either; with one, the approved text is used.
    await pool.query("UPDATE governance_policies SET ai_stale_mode = 'approved_text_flag' WHERE org_id = $1", [f.org]);
    res = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.body.items[0].excerpt).toBeNull();
    await recordApproval({ docId: doc, vaultId: f.vault, content: "Signed-off instructions.", approvedBy: f.owner.userId });
    res = await req(f.member, "GET", `/orgs/${f.org}/whats-new`);
    expect(res.body.items[0]).toMatchObject({ stale: true, approval: "draft", excerpt: "Signed-off instructions." });
  });
});

describe("Needs review excerpts", () => {
  beforeEach(resetDb);

  it("adds excerpt, team and lastEditedAt over the readable set only", async () => {
    const f = await fixture();
    const ops = await seedFolder(f.vault, null, "Operations", "Operations");
    const synced = await seedNote(f.vault, ops, "Operations/Runbook.md", f.member.userId);
    const never = await seedNote(f.vault, null, "Empty.md", f.member.userId);
    const hidden = await seedNote(f.vault, null, "Hidden.md", f.member.userId);
    await docWriter.setContent(f.vault, synced, "---\nowner: ops\n---\n# Runbook\n\nRestart the **queue** first.");
    await docWriter.setContent(f.vault, hidden, "Secret procedure text.");
    await seedDeny(f.org, "file", hidden, f.member.userId);
    await pool.query("UPDATE notes SET last_edited_at = '2026-03-01T00:00:00Z' WHERE id = $1", [synced]);
    await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1)", [f.org]);
    for (const id of [synced, never, hidden]) {
      await pool.query(
        `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reasons, reviewer_kind)
         VALUES ($1, $2, $3, 'stale', '{no_edit}', 'owner')`,
        [id, f.org, f.vault],
      );
    }

    const res = await req(f.member, "GET", `/orgs/${f.org}/needs-review`);
    expect(res.status).toBe(200);
    const byId = new Map(res.body.items.map((i: any) => [i.docId, i]));
    expect([...byId.keys()].sort()).toEqual([synced, never].sort());
    expect(byId.get(synced)).toMatchObject({
      team: "Operations",
      excerpt: "Runbook Restart the queue first.",
      lastEditedAt: "2026-03-01T00:00:00.000Z",
    });
    expect(byId.get(never)).toMatchObject({ team: null, excerpt: null, lastEditedAt: null });
    expect(JSON.stringify(res.body)).not.toContain("Secret procedure");
  });
});

describe("Needs review excerpt cost", () => {
  beforeEach(resetDb);

  it("excerpts from note_index and loads at most the peek cap of unindexed docs", async () => {
    const f = await fixture();
    await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1)", [f.org]);
    const indexed: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await seedNote(f.vault, null, `R${i}.md`, f.member.userId);
      await pool.query(
        `INSERT INTO note_freshness (doc_id, org_id, vault_id, state, reasons, reviewer_kind)
         VALUES ($1, $2, $3, 'stale', '{no_edit}', 'owner')`,
        [id, f.org, f.vault],
      );
      if (i < 25) {
        indexed.push(id);
        // A big body: only a prefix is read for the excerpt.
        await pool.query(
          "INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $3, $4)",
          [id, f.vault, `R${i}`, `Indexed body ${i}. ${"filler ".repeat(40_000)}`],
        );
      }
    }
    resetSpy();
    const res = await req(f.member, "GET", `/orgs/${f.org}/needs-review`, undefined, spyApp);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(50);
    expect(peekSpy.calls).toBe(20);
    expect(peekSpy.maxInFlight).toBeLessThanOrEqual(8);
    for (const item of res.body.items) {
      if (indexed.includes(item.docId)) {
        expect(item.excerpt.startsWith(`Indexed body ${item.relPath.match(/\d+/)[0]}.`)).toBe(true);
        expect(item.excerpt.length).toBeLessThanOrEqual(281);
      } else {
        expect(item.excerpt).toBeNull();
      }
    }
  });
});

describe("excerptOf", () => {
  it("strips frontmatter and markdown and caps the length", () => {
    expect(excerptOf("---\ntitle: X\n---\n# Head\n\n- [ ] task [[Link|alias]] `code` ^abc", 200)).toBe("Head task alias code");
    expect(excerptOf("", 200)).toBeNull();
    const long = excerptOf("word ".repeat(100), 200)!;
    expect(long.length).toBeLessThanOrEqual(201);
    expect(long.endsWith("…")).toBe(true);
  });
});
