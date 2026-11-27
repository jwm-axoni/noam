import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { MAX_FILTERS_PER_PERSON, describeRule, parseFilterName, parseFilterRules, rowStatus } from "../src/filters/rules.js";
import { createApp } from "../src/http/app.js";
import { indexDoc } from "../src/index/indexer.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
  seedFolder,
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Saved filters (migration 052, `src/filters/`): a person's own named lists of
 * pages. The routes, `notes-list?filterId=`, and the three MCP tools.
 */

const app = createApp(testAppDeps());

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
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

/** Store a note body as CRDT state and index it (note_index + note_knowledge_state). */
async function body(docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await indexDoc(docId);
}

const POLICY = "---\ntype: Policy\ntags: [hr, Benefits]\n---\nLeave policy.";

async function fixture() {
  const org = await seedOrg("Example Team", `filters-${randomUUID()}`);
  const owner = await signUp(`owner-${randomUUID()}@filters.test`);
  const alice = await signUp(`alice-${randomUUID()}@filters.test`);
  const bob = await signUp(`bob-${randomUUID()}@filters.test`);
  const outsider = await signUp(`out-${randomUUID()}@filters.test`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, alice.userId, "member");
  await seedMember(org, bob.userId, "member");
  await seedVaultGrant(org, "edit"); // a Shared workspace
  const vault = await seedVault(org);

  const hr = await seedFolder(vault, null, "HR", "HR");
  const eng = await seedFolder(vault, null, "Eng", "Eng");

  const leave = await seedNote(vault, hr, "HR/Leave.md", alice.userId);
  await body(leave, POLICY);
  const travel = await seedNote(vault, hr, "HR/Travel.md", bob.userId);
  await body(travel, "---\ntype: Policy\ntags: travel\n---\nTravel policy.");
  const standup = await seedNote(vault, eng, "Eng/Standup.md", alice.userId);
  await body(standup, "---\ntype: Meeting\ntags: [weekly]\n---\nStandup notes.");
  const spec = await seedNote(vault, eng, "Eng/Spec.md", bob.userId);
  await body(spec, "---\ntype: Doc\n---\nThe spec.");
  const readme = await seedNote(vault, null, "Readme.md", owner.userId);
  await body(readme, "No frontmatter at all.");
  // Private to bob: alice cannot read it, whatever a rule says.
  const secret = await seedNote(vault, hr, "HR/Pay bands.md", bob.userId);
  await body(secret, "---\ntype: Policy\ntags: [hr]\n---\nSecret.");
  await seedItemPrivate(org, "file", secret);
  await seedShare(org, "file", secret, bob.userId, "view");
  // An index page: never listed.
  const index = await seedNote(vault, hr, "HR/_Index.md", alice.userId);
  await body(index, "---\nnoam_kind: index\ntype: Policy\ntags: [hr]\n---\n");
  // A deleted page.
  const gone = await seedNote(vault, hr, "HR/Gone.md", alice.userId);
  await body(gone, "---\ntype: Policy\n---\nGone.");
  await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [gone]);

  const people = await seedGroup(org, "People", "department");
  await seedGroupMember(people, alice.userId);
  await seedGroupShare(org, "folder", hr, people, "edit");
  const engineers = await seedGroup(org, "Engineers");
  await seedGroupShare(org, "folder", eng, engineers, "view");
  const payroll = await seedGroup(org, "Payroll"); // reaches only the Private page
  await seedGroupShare(org, "file", secret, payroll, "view");

  return {
    org, vault, owner, alice, bob, outsider,
    folders: { hr, eng },
    notes: { leave, travel, standup, spec, readme, secret, index, gone },
    groups: { people, engineers, payroll },
  };
}

type Fx = Awaited<ReturnType<typeof fixture>>;

/** Save a filter, then read every page it lists (and check the count route agrees). */
async function pages(f: Fx, user: TestUser, rules: unknown[], scope = ""): Promise<string[]> {
  const made = await req(user, "POST", `/vaults/${f.vault}/filters`, { name: `f-${randomUUID()}`, rules });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const res = await req(user, "GET", `/vaults/${f.vault}/notes-list?filterId=${made.body.id}${scope}&limit=200`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.total).toBe(res.body.items.length);
  if (scope === "") {
    const count = await req(user, "POST", `/vaults/${f.vault}/filters/count`, { rules });
    expect(count.body).toEqual({ total: res.body.total });
  }
  return res.body.items.map((it: any) => it.relPath).sort();
}

describe("saved filters", () => {
  let f: Fx;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });
  afterAll(async () => {
    await resetDb();
  });

  describe("the rules, kept pure", () => {
    it("checks a rule's shape and puts it in plain words", () => {
      expect(parseFilterRules([{ field: "type", value: " Policy " }])).toEqual([{ field: "type", op: "is", value: "Policy" }]);
      expect(parseFilterRules([{ field: "updated", value: "30d" }])).toEqual([{ field: "updated", op: "within", value: "30d" }]);
      // The same rule twice is one rule.
      expect(parseFilterRules([{ field: "tag", op: "is", value: "hr" }, { field: "tag", op: "is", value: "hr" }])).toHaveLength(1);
      const codes = (raw: unknown) => {
        try {
          parseFilterRules(raw);
          return "ok";
        } catch (err) {
          return (err as { code: string }).code;
        }
      };
      expect(codes([])).toBe("no_rules");
      expect(codes("x")).toBe("invalid_rules");
      expect(codes(Array.from({ length: 9 }, (_, i) => ({ field: "tag", value: `t${i}` })))).toBe("too_many_rules");
      expect(codes([{ field: "path", value: "x" }])).toBe("invalid_field");
      expect(codes([{ field: "type", op: "within", value: "x" }])).toBe("invalid_op");
      expect(codes([{ field: "updated", op: "is", value: "7d" }])).toBe("invalid_op");
      expect(codes([{ field: "status", value: "verified" }])).toBe("invalid_value");
      expect(codes([{ field: "updated", value: "1y" }])).toBe("invalid_value");
      expect(codes([{ field: "type", value: "  " }])).toBe("invalid_value");
      expect(codes([{ field: "type", value: "a‮b" }])).toBe("invalid_value");
      expect(codes([{ field: "type", value: "x".repeat(201) }])).toBe("invalid_value");

      expect(parseFilterName("  HR   policies  ")).toBe("HR policies");
      expect(() => parseFilterName("")).toThrow();
      expect(() => parseFilterName("x".repeat(61))).toThrow();
      expect(() => parseFilterName("a​b")).toThrow();

      expect(describeRule({ field: "type", op: "is", value: "Policy" })).toBe("Type is Policy");
      expect(describeRule({ field: "team", op: "is_not", value: "g1" }, "HR")).toBe("Team is not HR");
      expect(describeRule({ field: "team", op: "is", value: "g1" })).toBe("Team is a team that is gone");
      expect(describeRule({ field: "status", op: "is", value: "needs_review" })).toBe("Status is Needs review");
      expect(describeRule({ field: "owner", op: "is", value: "me" })).toBe("Owner is me");
      expect(describeRule({ field: "updated", op: "within", value: "7d" })).toBe("Updated in the last 7 days");
    });

    it("gives a page the status its list row shows", () => {
      expect(rowStatus("stale", "approved")).toBe("stale");
      expect(rowStatus("overdue", "approved")).toBe("needs_review");
      expect(rowStatus("due", "none")).toBe("needs_review");
      expect(rowStatus("unapproved", "none")).toBe("needs_review");
      expect(rowStatus("fresh", "approved")).toBe("approved");
      expect(rowStatus(null, "draft")).toBe("draft");
      expect(rowStatus(null, "none")).toBeNull();
    });
  });

  describe("the routes", () => {
    it("answers 401, 404 and 403 before anything else", async () => {
      expect((await req(null, "GET", `/vaults/${f.vault}/filters`)).status).toBe(401);
      expect((await req(f.alice, "GET", `/vaults/nope/filters`)).status).toBe(404);
      expect((await req(f.outsider, "GET", `/vaults/${f.vault}/filters`)).status).toBe(403);
      expect((await req(f.outsider, "GET", `/vaults/${f.vault}/filters/options`)).status).toBe(403);
      expect((await req(f.outsider, "POST", `/vaults/${f.vault}/filters/count`, { rules: [] })).status).toBe(403);
      // No session is 401 whatever the body's size; a member's oversized body is 413.
      const big = JSON.stringify({ name: "x", rules: [], pad: "x".repeat(9000) });
      expect((await req(null, "POST", `/vaults/${f.vault}/filters`, big)).status).toBe(401);
      const tooBig = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, big);
      expect(tooBig.status).toBe(413);
      expect(tooBig.body.code).toBe("body_too_large");
    });

    it("saves, lists, changes and deletes a person's own filters", async () => {
      const rules = [{ field: "type", op: "is", value: "Policy" }];
      const a = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: "  HR policies ", rules });
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      expect(a.body.name).toBe("HR policies");
      expect(a.body.rules).toEqual([{ field: "type", op: "is", value: "Policy", label: null }]);
      const b = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, {
        name: "My drafts",
        rules: [{ field: "owner", op: "is", value: "me" }, { field: "status", op: "is", value: "draft" }],
      });
      expect(b.status).toBe(201);

      // Oldest first, the order the sidebar lists them in.
      const list = await req(f.alice, "GET", `/vaults/${f.vault}/filters`);
      expect(list.body.filters.map((x: any) => x.name)).toEqual(["HR policies", "My drafts"]);

      // A name is one name whatever the case.
      const dup = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: "hr POLICIES", rules });
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe("name_taken");
      const rename = await req(f.alice, "PUT", `/vaults/${f.vault}/filters/${b.body.id}`, { name: "HR policies", rules });
      expect(rename.status).toBe(409);

      const put = await req(f.alice, "PUT", `/vaults/${f.vault}/filters/${a.body.id}`, {
        name: "Meetings",
        rules: [{ field: "type", value: "Meeting" }],
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      expect(put.body.name).toBe("Meetings");
      expect(put.body.rules[0].value).toBe("Meeting");

      // Bob has none of them, and Alice's ids are unknown ones to him.
      expect((await req(f.bob, "GET", `/vaults/${f.vault}/filters`)).body.filters).toEqual([]);
      const theirs = await req(f.bob, "PUT", `/vaults/${f.vault}/filters/${a.body.id}`, { name: "Mine now", rules });
      expect(theirs.status).toBe(404);
      expect(theirs.body.code).toBe("filter_not_found");
      expect((await req(f.bob, "DELETE", `/vaults/${f.vault}/filters/${a.body.id}`)).status).toBe(404);
      const peek = await req(f.bob, "GET", `/vaults/${f.vault}/notes-list?filterId=${a.body.id}`);
      expect(peek.status).toBe(404);
      expect(peek.body.code).toBe("filter_not_found");
      // The same name is free for Bob.
      expect((await req(f.bob, "POST", `/vaults/${f.vault}/filters`, { name: "Meetings", rules })).status).toBe(201);

      expect((await req(f.alice, "DELETE", `/vaults/${f.vault}/filters/${a.body.id}`)).body).toEqual({ deleted: a.body.id });
      expect((await req(f.alice, "DELETE", `/vaults/${f.vault}/filters/${a.body.id}`)).status).toBe(404);
      expect((await req(f.alice, "GET", `/vaults/${f.vault}/filters`)).body.filters.map((x: any) => x.name)).toEqual(["My drafts"]);
    });

    it("refuses a filter that is not one, with a code", async () => {
      const post = (b: unknown) => req(f.alice, "POST", `/vaults/${f.vault}/filters`, b);
      const rules = [{ field: "type", value: "Policy" }];
      expect((await post({ rules })).body.code).toBe("invalid_name");
      expect((await post({ name: "x".repeat(61), rules })).body.code).toBe("invalid_name");
      expect((await post({ name: "a‮b", rules })).body.code).toBe("invalid_characters");
      expect((await post({ name: "x", rules: [] })).body.code).toBe("no_rules");
      expect((await post({ name: "x", rules: [{ field: "status", value: "nope" }] })).body.code).toBe("invalid_value");
      expect((await post("not json")).status).toBe(400);
      expect((await req(f.alice, "GET", `/vaults/${f.vault}/filters`)).body.filters).toEqual([]);
      expect((await req(f.alice, "POST", `/vaults/${f.vault}/filters/count`, { rules: "x" })).body.code).toBe("invalid_rules");
    });

    it("answers a filter id that could not be one, and half a character, without an error of its own", async () => {
      const nul = `/vaults/${f.vault}/filters/a%00b`;
      const rules = [{ field: "type", value: "Policy" }];
      expect((await req(f.alice, "DELETE", nul)).body.code).toBe("filter_not_found");
      expect((await req(f.alice, "PUT", nul, { name: "x", rules })).body.code).toBe("filter_not_found");
      expect((await req(f.alice, "DELETE", `/vaults/${f.vault}/filters/${"x".repeat(500)}`)).status).toBe(404);
      const lone = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, '{"name":"x","rules":[{"field":"tag","value":"a\\ud800b"}]}');
      expect(lone.status).toBe(400);
      expect(lone.body.code).toBe("invalid_value");
      expect((await req(f.alice, "POST", `/vaults/${f.vault}/filters`, '{"name":"a\\udc00","rules":[{"field":"tag","value":"x"}]}')).body.code).toBe("invalid_characters");
    });

    it("stops naming a team or a person once the caller has lost sight of them", async () => {
      const made = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, {
        name: "Eng by Bob",
        rules: [
          { field: "team", value: f.groups.engineers },
          { field: "owner", value: f.bob.userId },
        ],
      });
      expect(made.status).toBe(201);
      const bobName = (await pool.query<{ name: string }>(`SELECT name FROM "user" WHERE id = $1`, [f.bob.userId])).rows[0].name;
      expect(made.body.rules.map((r: any) => r.label)).toEqual(["Engineers", bobName]);
      // The Eng folder goes Private and its team is renamed; Bob's other page is one Alice still reads.
      await seedItemPrivate(f.org, "folder", f.folders.eng);
      await pool.query("UPDATE groups SET name = 'Project Falcon' WHERE id = $1", [f.groups.engineers]);
      let read = await req(f.alice, "GET", `/vaults/${f.vault}/filters`);
      expect(read.body.filters[0].rules.map((r: any) => r.label)).toEqual([null, bobName]);
      expect(JSON.stringify(read.body)).not.toContain("Falcon");
      // Bob's last page Alice could read goes too: he is no longer named either.
      await seedItemPrivate(f.org, "file", f.notes.travel);
      read = await req(f.alice, "GET", `/vaults/${f.vault}/filters`);
      expect(read.body.filters[0].rules.map((r: any) => r.label)).toEqual([null, null]);
      // The filter itself is kept and can still be saved again as it is.
      const again = await req(f.alice, "PUT", `/vaults/${f.vault}/filters/${made.body.id}`, { name: "Eng by Bob", rules: made.body.rules });
      expect(again.status, JSON.stringify(again.body)).toBe(200);
    });

    it(`keeps a person to ${MAX_FILTERS_PER_PERSON} filters`, async () => {
      await pool.query(
        `INSERT INTO saved_filters (id, vault_id, user_id, name, rules)
         SELECT gen_random_uuid()::text, $1, $2, 'f' || i, '[{"field":"tag","op":"is","value":"x"}]'::jsonb
           FROM generate_series(1, $3) AS i`,
        [f.vault, f.alice.userId, MAX_FILTERS_PER_PERSON],
      );
      const more = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: "One more", rules: [{ field: "tag", value: "x" }] });
      expect(more.status).toBe(400);
      expect(more.body.code).toBe("too_many_filters");
    });

    it("holds the cap when several are saved at once", async () => {
      await pool.query(
        `INSERT INTO saved_filters (id, vault_id, user_id, name, rules)
         SELECT gen_random_uuid()::text, $1, $2, 'f' || i, '[{"field":"tag","op":"is","value":"x"}]'::jsonb
           FROM generate_series(1, $3) AS i`,
        [f.vault, f.alice.userId, MAX_FILTERS_PER_PERSON - 1],
      );
      const answers = await Promise.all(
        [1, 2, 3, 4].map((i) => req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: `At once ${i}`, rules: [{ field: "tag", value: "x" }] })),
      );
      expect(answers.map((a) => a.status).sort()).toEqual([201, 400, 400, 400]);
      expect(answers.filter((a) => a.status === 400).every((a) => a.body.code === "too_many_filters")).toBe(true);
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM saved_filters WHERE vault_id = $1 AND user_id = $2", [f.vault, f.alice.userId]);
      expect(rows[0].n).toBe(MAX_FILTERS_PER_PERSON);
    });
  });

  describe("what a filter lists", () => {
    it("narrows by type, tag, owner and when a page was updated", async () => {
      expect(await pages(f, f.alice, [{ field: "type", value: "Policy" }])).toEqual(["HR/Leave.md", "HR/Travel.md"]);
      // Not a Policy: every other page, the ones with no type too. Never the index page.
      expect(await pages(f, f.alice, [{ field: "type", op: "is_not", value: "Policy" }])).toEqual([
        "Eng/Spec.md",
        "Eng/Standup.md",
        "Readme.md",
      ]);
      // A tag is one tag whatever the case, in a list or a plain string.
      expect(await pages(f, f.alice, [{ field: "tag", value: "BENEFITS" }])).toEqual(["HR/Leave.md"]);
      expect(await pages(f, f.alice, [{ field: "tag", value: "#travel" }])).toEqual(["HR/Travel.md"]);
      expect(await pages(f, f.alice, [{ field: "tag", op: "is_not", value: "hr" }])).toEqual([
        "Eng/Spec.md",
        "Eng/Standup.md",
        "HR/Travel.md",
        "Readme.md",
      ]);
      // "me" is whoever owns the filter.
      expect(await pages(f, f.alice, [{ field: "owner", value: "me" }])).toEqual(["Eng/Standup.md", "HR/Leave.md"]);
      expect(await pages(f, f.bob, [{ field: "owner", value: "me" }])).toEqual(["Eng/Spec.md", "HR/Pay bands.md", "HR/Travel.md"]);
      expect(await pages(f, f.alice, [{ field: "owner", value: f.bob.userId }])).toEqual(["Eng/Spec.md", "HR/Travel.md"]);

      await pool.query("UPDATE notes SET updated_at = now() - interval '10 days', last_edited_at = now() - interval '10 days' WHERE id = $1", [
        f.notes.leave,
      ]);
      await pool.query("UPDATE notes SET updated_at = now() - interval '40 days', last_edited_at = NULL WHERE id = $1", [f.notes.travel]);
      expect(await pages(f, f.alice, [{ field: "type", value: "Policy" }, { field: "updated", value: "7d" }])).toEqual([]);
      expect(await pages(f, f.alice, [{ field: "type", value: "Policy" }, { field: "updated", value: "30d" }])).toEqual(["HR/Leave.md"]);
      expect(await pages(f, f.alice, [{ field: "type", value: "Policy" }, { field: "updated", value: "90d" }])).toEqual([
        "HR/Leave.md",
        "HR/Travel.md",
      ]);
    });

    it("narrows by the team and the status a row shows", async () => {
      const list = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?limit=200`);
      const teamOf = Object.fromEntries(list.body.items.map((it: any) => [it.relPath, it.team]));
      expect(teamOf).toEqual({
        "HR/Leave.md": "People",
        "HR/Travel.md": "People",
        "Eng/Standup.md": "Engineers",
        "Eng/Spec.md": "Engineers",
        "Readme.md": null,
      });
      expect(await pages(f, f.alice, [{ field: "team", value: f.groups.people }])).toEqual(["HR/Leave.md", "HR/Travel.md"]);
      expect(await pages(f, f.alice, [{ field: "team", op: "is_not", value: f.groups.people }])).toEqual([
        "Eng/Spec.md",
        "Eng/Standup.md",
        "Readme.md",
      ]);

      // Leave: approved and due for review. Travel: approved, then edited (a draft). Standup: approved. Spec: stale.
      await pool.query(
        `INSERT INTO note_approvals (doc_id, vault_id, revision, content)
         VALUES ($1, $4, $5, 'x'), ($2, $4, 'older', 'x'), ($3, $4, $6, 'x')`,
        [f.notes.leave, f.notes.travel, f.notes.standup, f.vault, revisionOf(POLICY), revisionOf("---\ntype: Meeting\ntags: [weekly]\n---\nStandup notes.")],
      );
      await pool.query("INSERT INTO governance_policies (org_id) VALUES ($1)", [f.org]);
      await pool.query(
        `INSERT INTO note_freshness (doc_id, org_id, vault_id, state) VALUES ($1, $3, $4, 'due'), ($2, $3, $4, 'stale')`,
        [f.notes.leave, f.notes.spec, f.org, f.vault],
      );
      expect(await pages(f, f.alice, [{ field: "status", value: "needs_review" }])).toEqual(["HR/Leave.md"]);
      expect(await pages(f, f.alice, [{ field: "status", value: "draft" }])).toEqual(["HR/Travel.md"]);
      expect(await pages(f, f.alice, [{ field: "status", value: "approved" }])).toEqual(["Eng/Standup.md"]);
      expect(await pages(f, f.alice, [{ field: "status", value: "stale" }])).toEqual(["Eng/Spec.md"]);
      expect(await pages(f, f.alice, [{ field: "status", op: "is_not", value: "approved" }])).toEqual([
        "Eng/Spec.md",
        "HR/Leave.md",
        "HR/Travel.md",
        "Readme.md",
      ]);
      // The mockup's filter: every rule must hold.
      expect(
        await pages(f, f.alice, [
          { field: "type", value: "Policy" },
          { field: "team", value: f.groups.people },
          { field: "status", value: "needs_review" },
        ]),
      ).toEqual(["HR/Leave.md"]);
      // What the filter lists is what the rows say.
      const rows = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?limit=200`);
      const leave = rows.body.items.find((it: any) => it.relPath === "HR/Leave.md");
      expect([leave.approval, leave.freshness]).toEqual(["approved", "due"]);
    });

    it("never shows a page its owner cannot read, and stays inside a space", async () => {
      // Alice cannot read Pay bands; Bob can. The same rule lists it for him alone.
      const rule = [{ field: "tag", value: "hr" }];
      expect(await pages(f, f.alice, rule)).toEqual(["HR/Leave.md"]);
      expect(await pages(f, f.bob, rule)).toEqual(["HR/Leave.md", "HR/Pay bands.md"]);
      // A space's scope still narrows: Alice's own pages, in the Eng folder only.
      expect(await pages(f, f.alice, [{ field: "owner", value: "me" }], `&folderId=${f.folders.eng}`)).toEqual(["Eng/Standup.md"]);
      const count = await req(f.alice, "POST", `/vaults/${f.vault}/filters/count`, {
        rules: [{ field: "owner", value: "me" }],
        folderId: f.folders.eng,
      });
      expect(count.body).toEqual({ total: 1 });
      // A filter and a type narrow together.
      const made = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: "mine", rules: [{ field: "owner", value: "me" }] });
      const both = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?filterId=${made.body.id}&type=Policy`);
      expect(both.body.items.map((it: any) => it.relPath)).toEqual(["HR/Leave.md"]);
    });

    it("offers only what the caller's own pages show, and lets a rule name nothing else", async () => {
      const mine = await req(f.alice, "GET", `/vaults/${f.vault}/filters/options`);
      expect(mine.status).toBe(200);
      expect(mine.body.types).toEqual(["Policy", "Doc", "Meeting"]);
      expect(mine.body.tags.sort()).toEqual(["Benefits", "hr", "travel", "weekly"]);
      expect(mine.body.teams.map((t: any) => t.name)).toEqual(["Engineers", "People"]);
      expect(mine.body.owners.map((o: any) => o.id).sort()).toEqual([f.alice.userId, f.bob.userId, f.owner.userId].sort());

      // Payroll reaches only a page Alice cannot read: it is no team of hers to name.
      const post = (user: TestUser, value: string, field = "team") =>
        req(user, "POST", `/vaults/${f.vault}/filters`, { name: `n-${randomUUID()}`, rules: [{ field, value }] });
      const refused = await post(f.alice, f.groups.payroll);
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe("unknown_team");
      expect((await post(f.alice, "no-such-group")).body.code).toBe("unknown_team");
      expect((await post(f.alice, f.outsider.userId, "owner")).body.code).toBe("unknown_person");

      // A stored team rule shows the team's name, and keeps saving after the team is gone.
      const ok = await post(f.alice, f.groups.people);
      expect(ok.status).toBe(201);
      expect(ok.body.rules).toEqual([{ field: "team", op: "is", value: f.groups.people, label: "People" }]);
      await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [f.groups.people]);
      const after = await req(f.alice, "GET", `/vaults/${f.vault}/filters`);
      expect(after.body.filters.at(-1).rules[0].label).toBeNull();
      const resave = await req(f.alice, "PUT", `/vaults/${f.vault}/filters/${ok.body.id}`, {
        name: "Still mine",
        rules: [{ field: "team", value: f.groups.people }, { field: "type", value: "Policy" }],
      });
      expect(resave.status, JSON.stringify(resave.body)).toBe(200);
      // A team that is gone is nobody's team: the filter lists nothing.
      const none = await req(f.alice, "GET", `/vaults/${f.vault}/notes-list?filterId=${ok.body.id}`);
      expect(none.body).toEqual({ items: [], nextCursor: null, total: 0 });
    });
  });

  describe("agents", () => {
    it("list, save, use and delete the person's filters", async () => {
      const { token } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const empty = await call(token, "list_filters", { vaultId: f.vault });
      expect(empty.isError, empty.text).toBe(false);
      expect(empty.data.filters).toEqual([]);
      expect(empty.data.options.team).toEqual(["Engineers", "People"]);
      expect(empty.data.options.owner[0]).toBe("me");

      // A team and an owner by name; "Me" in any case.
      const saved = await call(token, "save_filter", {
        vaultId: f.vault,
        name: "HR policies of mine",
        rules: [
          { field: "type", value: "Policy" },
          { field: "team", value: "people" },
          { field: "owner", value: "Me" },
        ],
      });
      expect(saved.isError, saved.text).toBe(false);
      expect(saved.data.summary).toBe("Type is Policy and Team is People and Owner is me");

      // It is the same filter the web lists.
      const web = await req(f.alice, "GET", `/vaults/${f.vault}/filters`);
      expect(web.body.filters.map((x: any) => x.id)).toEqual([saved.data.filterId]);

      const notes = await call(token, "list_notes", { vaultId: f.vault, filterId: saved.data.filterId });
      expect(notes.isError, notes.text).toBe(false);
      expect(JSON.stringify(notes.data)).toContain("HR/Leave.md");
      expect(JSON.stringify(notes.data)).not.toContain("HR/Travel.md");

      const changed = await call(token, "save_filter", {
        vaultId: f.vault,
        filterId: saved.data.filterId,
        name: "Meetings",
        rules: [{ field: "type", value: "Meeting" }],
      });
      expect(changed.data.summary).toBe("Type is Meeting");
      expect((await call(token, "list_filters", { vaultId: f.vault })).data.filters.map((x: any) => x.name)).toEqual(["Meetings"]);

      const bad = await call(token, "save_filter", { vaultId: f.vault, name: "x", rules: [{ field: "team", value: "Payroll" }] });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("not one your pages belong to");

      // Bob's token knows nothing of Alice's filter.
      const bobToken = (await createMcpToken({ userId: f.bob.userId, organizationId: f.org }, "bob")).token;
      expect((await call(bobToken, "list_filters", { vaultId: f.vault })).data.filters).toEqual([]);
      expect((await call(bobToken, "list_notes", { vaultId: f.vault, filterId: saved.data.filterId })).isError).toBe(true);
      expect((await call(bobToken, "delete_filter", { vaultId: f.vault, filterId: saved.data.filterId })).isError).toBe(true);

      const gone = await call(token, "delete_filter", { vaultId: f.vault, filterId: saved.data.filterId });
      expect(gone.data).toEqual({ deleted: saved.data.filterId });
      expect((await req(f.alice, "GET", `/vaults/${f.vault}/filters`)).body.filters).toEqual([]);
    });

    it("an agent scoped to one folder gets no filters: they speak of the whole workspace", async () => {
      // Alice's filter names a tag, a type and a person from outside the Eng folder.
      const made = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, {
        name: "Benefits pages (HR only)",
        rules: [
          { field: "tag", value: "Benefits" },
          { field: "type", value: "Policy" },
          { field: "owner", value: f.bob.userId },
        ],
      });
      expect(made.status).toBe(201);
      const agent = await seedAgentParticipant(f.org, "Eng helper", f.alice.userId);
      const { token } = await createAgentToken({
        organizationId: f.org,
        mintedBy: f.alice.userId,
        participantId: agent,
        name: "eng helper",
        scopes: [{ resourceType: "folder", resourceId: f.folders.eng, permission: "edit" }],
      });
      const list = await call(token, "list_filters", { vaultId: f.vault });
      expect(list.isError).toBe(true);
      expect(list.text).toContain("reaches only part");
      expect(JSON.stringify(list)).not.toMatch(/Benefits|Policy/);
      const save = await call(token, "save_filter", { vaultId: f.vault, name: "x", rules: [{ field: "type", value: "Doc" }] });
      expect(save.isError).toBe(true);
      expect((await call(token, "delete_filter", { vaultId: f.vault, filterId: made.body.id })).isError).toBe(true);
      // …nor a list narrowed by one: to it the filter does not exist.
      const notes = await call(token, "list_notes", { vaultId: f.vault, filterId: made.body.id });
      expect(notes.isError).toBe(true);
      expect(notes.text).toContain("Unknown filter");
      // Nothing was changed.
      expect((await req(f.alice, "GET", `/vaults/${f.vault}/filters`)).body.filters.map((x: any) => x.name)).toEqual(["Benefits pages (HR only)"]);
    });

    it("a read-only agent over the whole workspace reads filters and changes none", async () => {
      const made = await req(f.alice, "POST", `/vaults/${f.vault}/filters`, { name: "Policies", rules: [{ field: "type", value: "Policy" }] });
      const agent = await seedAgentParticipant(f.org, "Reader", f.alice.userId);
      const { token } = await createAgentToken({
        organizationId: f.org,
        mintedBy: f.alice.userId,
        participantId: agent,
        name: "reader",
        scopes: [{ resourceType: "vault", resourceId: f.org, permission: "view" }],
      });
      const list = await call(token, "list_filters", { vaultId: f.vault });
      expect(list.isError, list.text).toBe(false);
      expect(list.data.filters.map((x: any) => x.summary)).toEqual(["Type is Policy"]);
      const notes = await call(token, "list_notes", { vaultId: f.vault, filterId: made.body.id });
      expect(notes.isError, notes.text).toBe(false);
      expect(JSON.stringify(notes.data)).toContain("HR/Leave.md");
      for (const res of [
        await call(token, "save_filter", { vaultId: f.vault, filterId: made.body.id, name: "Renamed", rules: [{ field: "type", value: "Doc" }] }),
        await call(token, "save_filter", { vaultId: f.vault, name: "New", rules: [{ field: "type", value: "Doc" }] }),
        await call(token, "delete_filter", { vaultId: f.vault, filterId: made.body.id }),
      ]) {
        expect(res.isError).toBe(true);
        expect(res.text).toContain("read-only");
      }
      expect((await req(f.alice, "GET", `/vaults/${f.vault}/filters`)).body.filters.map((x: any) => x.name)).toEqual(["Policies"]);
    });

    it("keeps managed pages out of what a token is offered, and a filtered list of them taints the run", async () => {
      await pool.query("INSERT INTO managed_folders (folder_id, org_id) VALUES ($1, $2)", [f.folders.hr, f.org]);
      const { token } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const list = await call(token, "list_filters", { vaultId: f.vault });
      expect(list.isError, list.text).toBe(false);
      // Only the Eng pages' frontmatter: no Policy, no hr or Benefits tag. Which team a page
      // belongs to is not its text, so the team whose pages are all managed is still offered.
      expect(list.data.options.type).toEqual(["Doc", "Meeting"]);
      expect(list.data.options.tag).toEqual(["weekly"]);
      expect(list.data.options.team).toEqual(["Engineers", "People"]);
      const taints = async () => (await pool.query("SELECT count(*)::int AS n FROM egress_taint")).rows[0].n as number;
      expect(await taints()).toBe(0);
      const saved = await call(token, "save_filter", { vaultId: f.vault, name: "Policies", rules: [{ field: "type", value: "Policy" }] });
      expect(saved.isError, saved.text).toBe(false);
      // A plain listing of managed titles does not taint a person's assistant…
      await call(token, "list_notes", { vaultId: f.vault });
      expect(await taints()).toBe(0);
      // …but asking which managed pages are policies reads their text.
      const notes = await call(token, "list_notes", { vaultId: f.vault, filterId: saved.data.filterId });
      expect(notes.isError, notes.text).toBe(false);
      expect(JSON.stringify(notes.data)).toContain("HR/Leave.md");
      expect(await taints()).toBeGreaterThan(0);
    });

    it("names a team whose pages are all managed, and counts a managed page an 'is not' rule leaves out as read", async () => {
      await pool.query("INSERT INTO managed_folders (folder_id, org_id) VALUES ($1, $2)", [f.folders.hr, f.org]);
      const { token } = await createMcpToken({ userId: f.alice.userId, organizationId: f.org }, "alice");
      const taints = async () => (await pool.query("SELECT count(*)::int AS n FROM egress_taint")).rows[0].n as number;
      // Saved by name, and shown by name afterwards.
      const team = await call(token, "save_filter", { vaultId: f.vault, name: "People pages", rules: [{ field: "team", value: "People" }] });
      expect(team.isError, team.text).toBe(false);
      expect(team.data.summary).toContain("People");
      const listed = await call(token, "list_filters", { vaultId: f.vault });
      expect(listed.data.filters[0].summary).toContain("People");
      expect(await taints()).toBe(0);
      // "Type is not Policy" returns no managed page, yet it says which managed pages ARE policies.
      const not = await call(token, "save_filter", { vaultId: f.vault, name: "Not policies", rules: [{ field: "type", op: "is_not", value: "Policy" }] });
      expect(not.isError, not.text).toBe(false);
      const notes = await call(token, "list_notes", { vaultId: f.vault, filterId: not.data.filterId });
      expect(notes.isError, notes.text).toBe(false);
      expect(JSON.stringify(notes.data)).not.toContain("HR/Leave.md");
      expect(await taints()).toBeGreaterThan(0);
    });
  });
});
