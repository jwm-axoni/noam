import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { FEATURE_IDS, OFF_BY_DEFAULT_IDS, presetFeatureSet } from "../src/features/catalog.js";
import { resolveFeatures } from "../src/features/store.js";
import { effectivePermission } from "../src/permissions/resolver.js";
import { canCreateIn } from "../src/permissions/http-gates.js";
import { listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import {
  listServiceReadableDocsInVault,
  listServiceVisibleFolders,
  servicePermission,
} from "../src/permissions/service-scope.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import {
  seedGroup,
  seedGroupMember,
  seedGroupShare,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Feature presets (visibility only), sidebar prefs and personal spaces
 * (migration 037, src/features/, src/registry/personal-space.ts).
 */
const rec = recordingAppDeps();
const app = createApp(rec.deps);

afterAll(async () => {
  await pool.end();
});

const STANDARD = [
  "markdown_source_view",
  "properties_editing",
  "sources_section",
  "graph_view",
  "personal_space",
  "version_history",
];
const SIMPLE = ["properties_editing", "personal_space", "version_history"];
/** Standard as a member sees it: its Sources section is off by default (issue #249). */
const STANDARD_SEEN = STANDARD.filter((f) => !OFF_BY_DEFAULT_IDS.includes(f));
/** Everything but the off-by-default sidebar sections: what owners and admins see by default. */
const ALL_SEEN = FEATURE_IDS.filter((f) => !OFF_BY_DEFAULT_IDS.includes(f));

let n = 0;
async function person(orgId: string, role: "owner" | "admin" | "member"): Promise<TestUser> {
  const u = await signUp(`p${++n}-${Date.now()}@example.com`);
  await seedMember(orgId, u.userId, role);
  return u;
}

function req(method: string, user: TestUser | null, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: user ? authHeaders(user) : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function enabled(orgId: string, userId: string): Promise<string[]> {
  return [...(await resolveFeatures(orgId, userId))!.enabled].sort();
}

async function putFeatures(user: TestUser, orgId: string, body: unknown) {
  return req("PUT", user, `/api/orgs/${orgId}/features`, body);
}

/** The current preset list in PUT shape, for edits that keep everything else. */
async function presetsOf(admin: TestUser, orgId: string) {
  const cfg = (await (await req("GET", admin, `/api/orgs/${orgId}/features`)).json()) as {
    presets: { id: string; name: string; features: string[] }[];
  };
  return cfg.presets.map((p) => ({ id: p.id, name: p.name, features: p.features }));
}

describe("feature resolution", () => {
  let org: string;
  let owner: TestUser;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-${++n}`);
    owner = await person(org, "owner");
  });

  it("gives people in no group the default preset (Standard)", async () => {
    const m = await person(org, "member");
    expect(await enabled(org, m.userId)).toEqual([...STANDARD_SEEN].sort());
    const r = (await resolveFeatures(org, m.userId))!;
    expect(r.presets).toEqual([{ id: "standard", name: "Standard", via: "default", groupIds: [] }]);
    const graph = r.features.find((f) => f.id === "graph_view")!;
    expect(graph.reason).toEqual({ source: "preset", presets: [{ id: "standard", name: "Standard" }] });
  });

  it("follows a changed default preset", async () => {
    const m = await person(org, "member");
    expect((await putFeatures(owner, org, { defaultPresetId: "simple" })).status).toBe(200);
    expect(await enabled(org, m.userId)).toEqual([...SIMPLE].sort());
  });

  it("unions the presets of every group a person is in", async () => {
    const m = await person(org, "member");
    const sales = await seedGroup(org, "Sales");
    const eng = await seedGroup(org, "Engineering", "department");
    await seedGroupMember(sales, m.userId);
    await seedGroupMember(eng, m.userId);
    const presets = await presetsOf(owner, org);
    const res = await putFeatures(owner, org, {
      presets: [...presets, { id: "agents", name: "Agents only", features: ["agents_section", "graph_view"] }],
      audiences: [], // every feature "Set by presets", the off-by-default sections too
      assignments: [
        { groupId: sales, presetId: "simple" },
        { groupId: eng, presetId: "agents" },
      ],
    });
    expect(res.status).toBe(200);
    expect(await enabled(org, m.userId)).toEqual(
      [...new Set([...SIMPLE, "agents_section", "graph_view"])].sort(),
    );
    const r = (await resolveFeatures(org, m.userId))!;
    expect(r.presets.map((p) => p.via)).toEqual(["group", "group"]);
    // Not on in any of their presets: the reason names the presets they have.
    const src = r.features.find((f) => f.id === "sources_section")!;
    expect(src.enabled).toBe(false);
    expect(src.reason).toMatchObject({ source: "preset" });
    expect((src.reason as { presets: { id: string }[] }).presets.map((p) => p.id).sort()).toEqual(["agents", "simple"]);
  });

  it("uses the default for someone whose groups have no preset", async () => {
    const m = await person(org, "member");
    const g = await seedGroup(org, "Unassigned");
    await seedGroupMember(g, m.userId);
    expect(await enabled(org, m.userId)).toEqual([...STANDARD_SEEN].sort());
  });

  it("gives owners and admins every feature but the off-by-default ones, whatever their groups", async () => {
    const admin = await person(org, "admin");
    const g = await seedGroup(org, "Sales");
    await seedGroupMember(g, admin.userId);
    await putFeatures(owner, org, { assignments: [{ groupId: g, presetId: "simple" }], defaultPresetId: "simple" });
    expect(await enabled(org, admin.userId)).toEqual([...ALL_SEEN].sort());
    expect(await enabled(org, owner.userId)).toEqual([...ALL_SEEN].sort());
    expect((await resolveFeatures(org, admin.userId))!.features[0].reason).toEqual({ source: "admin" });
    expect((await resolveFeatures(org, admin.userId))!.presets).toEqual([
      { id: "power", name: "Power", via: "admin", groupIds: [] },
    ]);
  });

  it("applies user override > feature audience > presets", async () => {
    const admin = await person(org, "admin");
    const m = await person(org, "member");
    const eng = await seedGroup(org, "Engineering");
    await seedGroupMember(eng, m.userId);
    const res = await putFeatures(owner, org, {
      audiences: [
        { feature: "sources_section", audience: "admins_only" }, // in Standard
        { feature: "agents_section", audience: "groups", groupIds: [eng] }, // not in Standard
        { feature: "graph_view", audience: "nobody" },
        { feature: "public_links", audience: "everyone" },
      ],
    });
    expect(res.status).toBe(200);
    let me = await enabled(org, m.userId);
    expect(me).not.toContain("sources_section");
    expect(me).toContain("agents_section");
    expect(me).not.toContain("graph_view");
    expect(me).toContain("public_links");
    const am = await enabled(org, admin.userId);
    expect(am).toContain("sources_section"); // admins_only
    expect(am).toContain("agents_section"); // admins are inside every audience…
    expect(am).not.toContain("graph_view"); // …except nobody

    expect(
      (
        await putFeatures(owner, org, {
          userOverrides: [
            { userId: m.userId, feature: "graph_view", enabled: true },
            { userId: m.userId, feature: "sources_section", enabled: true },
            { userId: m.userId, feature: "version_history", enabled: false },
            { userId: admin.userId, feature: "agents_section", enabled: false },
          ],
        })
      ).status,
    ).toBe(200);
    me = await enabled(org, m.userId);
    expect(me).not.toContain("graph_view"); // an admin "nobody" beats even a per-user override
    expect(me).toContain("sources_section"); // override beats audience "admins_only"
    expect(me).not.toContain("version_history"); // override beats preset
    expect(await enabled(org, admin.userId)).not.toContain("agents_section"); // beats admin Power
    const r = (await resolveFeatures(org, m.userId))!;
    expect(r.features.find((f) => f.id === "sources_section")!.reason).toEqual({ source: "user_override" });
    expect(r.features.find((f) => f.id === "graph_view")!.reason).toMatchObject({ source: "audience", audience: "nobody" });
    expect(r.features.find((f) => f.id === "agents_section")!.reason).toEqual({
      source: "audience",
      audience: "groups",
      groupIds: [eng],
    });
  });

  it("fills catalog entries newer than a stored preset from their defaults", () => {
    // A custom preset saved at version 0 predates every entry: all newDefault (true).
    expect(presetFeatureSet({ id: "x", builtin: false, features: [], catalogVersion: 0 }).size).toBe(FEATURE_IDS.length);
    // A built-in uses its own default list instead.
    expect([...presetFeatureSet({ id: "simple", builtin: true, features: [], catalogVersion: 0 })].sort()).toEqual(
      [...SIMPLE].sort(),
    );
    // Current-version presets are taken literally; unknown ids are dropped.
    expect([...presetFeatureSet({ id: "x", builtin: false, features: ["graph_view", "gone"], catalogVersion: 1 })]).toEqual([
      "graph_view",
    ]);
  });
});

describe("feature admin routes", () => {
  let org: string;
  let owner: TestUser;
  let member: TestUser;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-${++n}`);
    owner = await person(org, "owner");
    member = await person(org, "member");
  });

  it("gates the config on owner/admin and /me on membership", async () => {
    expect((await req("GET", null, `/api/orgs/${org}/features`)).status).toBe(401);
    expect((await req("GET", member, `/api/orgs/${org}/features`)).status).toBe(403);
    expect((await putFeatures(member, org, { defaultPresetId: "power" })).status).toBe(403);
    expect((await req("GET", member, `/api/orgs/${org}/features/preview?userId=${owner.userId}`)).status).toBe(403);
    const otherOrg = await seedOrg("Other", `other-${++n}`);
    expect((await req("GET", member, `/api/orgs/${otherOrg}/features/me`)).status).toBe(403);
    const me = await req("GET", member, `/api/orgs/${org}/features/me`);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { enabled: string[] }).enabled.sort()).toEqual([...STANDARD_SEEN].sort());
    const admin = await person(org, "admin");
    const cfg = await req("GET", admin, `/api/orgs/${org}/features`);
    expect(cfg.status).toBe(200);
    const body = (await cfg.json()) as { catalog: { features: unknown[] }; presets: { id: string; features: string[] }[]; defaultPresetId: string };
    expect(body.catalog.features).toHaveLength(9);
    expect(body.defaultPresetId).toBe("standard");
    expect(body.presets.map((p) => [p.id, p.features.length])).toEqual([
      ["simple", 3],
      ["standard", 6],
      ["power", 9],
    ]);
  });

  it("validates PUT bodies", async () => {
    const presets = await presetsOf(owner, org);
    const foreign = await seedGroup(await seedOrg("Other", `o-${++n}`), "Theirs");
    const deletedGroup = await seedGroup(org, "Gone");
    await pool.query("UPDATE groups SET deleted_at = now() WHERE id = $1", [deletedGroup]);
    const outsider = await signUp(`out-${++n}@example.com`);
    const bad: Array<[unknown, string]> = [
      [{ presets: [...presets.slice(1)] }, "builtin_preset_required"],
      [{ presets: [...presets, { id: "c", name: "x", features: ["teleport"] }] }, "unknown_feature"],
      [{ presets: [...presets, { id: "c", name: "simple", features: [] }] }, "duplicate_name"],
      [{ presets: [...presets, { id: "bad id!", name: "c", features: [] }] }, "invalid_preset_id"],
      [{ presets: [...presets, { id: "c", name: "  ", features: [] }] }, "invalid_name"],
      [{ defaultPresetId: "nope" }, "unknown_preset"],
      [{ assignments: [{ groupId: foreign, presetId: "simple" }] }, "unknown_group"],
      [{ assignments: [{ groupId: deletedGroup, presetId: "simple" }] }, "unknown_group"],
      [{ audiences: [{ feature: "graph_view", audience: "groups", groupIds: [foreign] }] }, "unknown_group"],
      [{ audiences: [{ feature: "graph_view", audience: "groups" }] }, "groups_required"],
      [{ audiences: [{ feature: "graph_view", audience: "everyone", groupIds: ["x"] }] }, "groups_not_allowed"],
      [{ audiences: [{ feature: "graph_view", audience: "some" }] }, "invalid_audience"],
      [{ userOverrides: [{ userId: outsider.userId, feature: "graph_view", enabled: true }] }, "unknown_user"],
      [{ userOverrides: [{ userId: member.userId, feature: "graph_view", enabled: "yes" }] }, "invalid_body"],
      [{ resetPresets: ["custom"] }, "not_builtin"],
      [[], "invalid_body"],
    ];
    for (const [body, code] of bad) {
      const res = await putFeatures(owner, org, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(((await res.json()) as { code: string }).code, JSON.stringify(body)).toBe(code);
    }
    const g = await seedGroup(org, "Sales");
    expect(
      (await putFeatures(owner, org, { assignments: [{ groupId: g, presetId: "ghost" }] })).status,
    ).toBe(400);
    // Nothing above changed anything.
    expect(await enabled(org, member.userId)).toEqual([...STANDARD_SEEN].sort());
  });

  it("creates, renames, duplicates, deletes and resets presets", async () => {
    const g = await seedGroup(org, "Sales");
    await seedGroupMember(g, member.userId);
    let presets = await presetsOf(owner, org);
    // Rename a built-in, toggle a feature in it, duplicate Simple, assign the copy.
    presets = presets.map((p) =>
      p.id === "simple" ? { ...p, name: "Basic", features: [...p.features, "graph_view"] } : p,
    );
    const copy = { id: "simple-copy", name: "Simple copy", features: SIMPLE };
    let res = await putFeatures(owner, org, {
      presets: [...presets, copy],
      assignments: [{ groupId: g, presetId: "simple-copy" }],
    });
    expect(res.status).toBe(200);
    let cfg = (await res.json()) as { presets: { id: string; name: string; builtin: boolean }[]; assignments: unknown[] };
    expect(cfg.presets.map((p) => p.name)).toEqual(["Basic", "Standard", "Power", "Simple copy"]);
    expect(cfg.presets.find((p) => p.id === "simple-copy")!.builtin).toBe(false);
    expect(await enabled(org, member.userId)).toEqual([...SIMPLE].sort());

    // Deleting the custom preset drops its assignment: back to the default.
    res = await putFeatures(owner, org, { presets });
    expect(res.status).toBe(200);
    cfg = (await res.json()) as typeof cfg;
    expect(cfg.assignments).toEqual([]);
    expect(await enabled(org, member.userId)).toEqual([...STANDARD_SEEN].sort());

    // A preset that is the default cannot be deleted out from under it.
    await putFeatures(owner, org, { presets: [...presets, copy], defaultPresetId: "simple-copy" });
    res = await putFeatures(owner, org, { presets });
    expect(((await res.json()) as { code: string }).code).toBe("default_preset_deleted");

    // Reset puts the built-in's name and features back.
    res = await putFeatures(owner, org, { resetPresets: ["simple"] });
    cfg = (await res.json()) as typeof cfg;
    const simple = (cfg.presets as unknown as { id: string; name: string; features: string[] }[]).find(
      (p) => p.id === "simple",
    )!;
    expect(simple.name).toBe("Simple");
    expect([...simple.features].sort()).toEqual([...SIMPLE].sort());
  });

  it("swaps names and moves the default to a new preset in one PUT", async () => {
    const presets = await presetsOf(owner, org);
    const a = { id: "a", name: "A", features: ["graph_view"] };
    expect((await putFeatures(owner, org, { presets: [...presets, a], defaultPresetId: "a" })).status).toBe(200);
    // Delete the current default while naming its replacement, and swap two names.
    const swapped = presets.map((p) =>
      p.id === "simple" ? { ...p, name: "Standard" } : p.id === "standard" ? { ...p, name: "Simple" } : p,
    );
    const b = { id: "b", name: "B", features: ["graph_view"] };
    const res = await putFeatures(owner, org, { presets: [...swapped, b], defaultPresetId: "b" });
    expect(res.status).toBe(200);
    expect(await enabled(org, member.userId)).toEqual(["graph_view"]);
  });

  it("previews what a member sees and why they lack the rest", async () => {
    const sales = await seedGroup(org, "Sales");
    await seedGroupMember(sales, member.userId);
    await putFeatures(owner, org, {
      assignments: [{ groupId: sales, presetId: "simple" }],
      audiences: [{ feature: "public_links", audience: "admins_only" }],
    });
    const res = await req("GET", owner, `/api/orgs/${org}/features/preview?userId=${member.userId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      enabled: string[];
      missing: { id: string; reason: { source: string; presets?: { name: string }[]; audience?: string } }[];
      presets: { name: string; via: string; groupIds: string[] }[];
    };
    expect(body.enabled.sort()).toEqual([...SIMPLE].sort());
    expect(body.presets).toEqual([{ id: "simple", name: "Simple", via: "group", groupIds: [sales] }]);
    expect(body.missing.map((m) => m.id).sort()).toEqual(
      FEATURE_IDS.filter((f) => !SIMPLE.includes(f)).sort(),
    );
    const factories = body.missing.find((m) => m.id === "factories_section")!;
    expect(factories.reason).toEqual({ source: "preset", presets: [{ id: "simple", name: "Simple" }] });
    expect(body.missing.find((m) => m.id === "public_links")!.reason).toMatchObject({
      source: "audience",
      audience: "admins_only",
    });
    // Agrees with the member's own view.
    const me = (await (await req("GET", member, `/api/orgs/${org}/features/me`)).json()) as { enabled: string[] };
    expect(me.enabled.sort()).toEqual(body.enabled.sort());
    const outsider = await signUp(`x-${++n}@example.com`);
    expect((await req("GET", owner, `/api/orgs/${org}/features/preview?userId=${outsider.userId}`)).status).toBe(404);
    expect((await req("GET", owner, `/api/orgs/${org}/features/preview`)).status).toBe(400);
  });
});

describe("features/me names only the caller's groups", () => {
  beforeEach(async () => {
    await resetDb();
  });
  it("redacts other groups from audience reasons, the preview keeps them", async () => {
    const org = await seedOrg("Acme", `acme-${++n}`);
    const owner = await person(org, "owner");
    const m = await person(org, "member");
    const eng = await seedGroup(org, "Engineering");
    const legal = await seedGroup(org, "Legal");
    await seedGroupMember(eng, m.userId);
    await putFeatures(owner, org, {
      audiences: [{ feature: "agents_section", audience: "groups", groupIds: [eng, legal] }],
    });
    const me = (await (await req("GET", m, `/api/orgs/${org}/features/me`)).json()) as {
      features: { id: string; reason: { groupIds?: string[] } }[];
    };
    expect(me.features.find((f) => f.id === "agents_section")!.reason.groupIds).toEqual([eng]);
    const preview = (await (await req("GET", owner, `/api/orgs/${org}/features/preview?userId=${m.userId}`)).json()) as typeof me;
    expect(preview.features.find((f) => f.id === "agents_section")!.reason.groupIds).toEqual([eng, legal]);
  });
});

describe("self-service opt-ins", () => {
  let org: string;
  let owner: TestUser;
  let a: TestUser;
  let b: TestUser;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-${++n}`);
    owner = await person(org, "owner");
    a = await person(org, "member");
    b = await person(org, "member");
    // Simple has neither markdown_source_view nor graph_view.
    await putFeatures(owner, org, { defaultPresetId: "simple" });
  });
  const url = () => `/api/orgs/${org}/features/me/opt-ins`;
  const choose = (u: TestUser, choices: unknown) => req("PUT", u, url(), { choices });

  it("lets a person opt into an opt-in feature, for themselves only", async () => {
    const list = (await (await req("GET", a, url())).json()) as { optIns: { feature: string; canOptIn: boolean; choice: unknown }[] };
    expect(list.optIns.filter((o) => o.canOptIn).map((o) => o.feature).sort()).toEqual(["graph_view", "markdown_source_view"]);
    expect(list.optIns.every((o) => o.choice === null)).toBe(true);

    const res = await choose(a, [{ feature: "markdown_source_view", enabled: true }]);
    expect(res.status).toBe(200);
    expect(await enabled(org, a.userId)).toContain("markdown_source_view");
    expect(await enabled(org, b.userId)).not.toContain("markdown_source_view");
    const r = (await resolveFeatures(org, a.userId))!;
    expect(r.features.find((f) => f.id === "markdown_source_view")!.reason).toEqual({ source: "user_opt_in" });
    // The admin preview shows the same reason.
    const preview = (await (await req("GET", owner, `/api/orgs/${org}/features/preview?userId=${a.userId}`)).json()) as {
      features: { id: string; reason: unknown }[];
    };
    expect(preview.features.find((f) => f.id === "markdown_source_view")!.reason).toEqual({ source: "user_opt_in" });
    // B's own list is untouched; null clears A's choice.
    const theirs = (await (await req("GET", b, url())).json()) as { optIns: { choice: unknown }[] };
    expect(theirs.optIns.every((o) => o.choice === null)).toBe(true);
    await choose(a, [{ feature: "markdown_source_view", enabled: null }]);
    expect(await enabled(org, a.userId)).not.toContain("markdown_source_view");
  });

  it("refuses an opt-in the admin does not allow, and allows opting out of anything", async () => {
    const res = await choose(a, [
      { feature: "graph_view", enabled: true },
      { feature: "public_links", enabled: true },
    ]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("opt_in_not_allowed");
    expect(await enabled(org, a.userId)).not.toContain("graph_view"); // nothing written

    // Opting out of a preset feature is allowed, and beats an admin per-user override.
    await putFeatures(owner, org, { userOverrides: [{ userId: a.userId, feature: "version_history", enabled: true }] });
    expect((await choose(a, [{ feature: "version_history", enabled: false }])).status).toBe(200);
    expect(await enabled(org, a.userId)).not.toContain("version_history");
    expect((await resolveFeatures(org, a.userId))!.features.find((f) => f.id === "version_history")!.reason).toEqual({
      source: "user_opt_out",
    });

    // The admin can open a feature to opt-in, and close it again: the stored
    // opt-in is then ignored (reported inactive), not deleted.
    await putFeatures(owner, org, { optInPolicy: [{ feature: "public_links", userCanOptIn: true }] });
    expect((await choose(a, [{ feature: "public_links", enabled: true }])).status).toBe(200);
    expect(await enabled(org, a.userId)).toContain("public_links");
    await putFeatures(owner, org, { optInPolicy: [{ feature: "public_links", userCanOptIn: false }] });
    expect(await enabled(org, a.userId)).not.toContain("public_links");
    const list = (await (await req("GET", a, url())).json()) as { optIns: { feature: string; choice: unknown; inactive: boolean }[] };
    expect(list.optIns.find((o) => o.feature === "public_links")).toMatchObject({ choice: true, inactive: true });
    const cfg = (await (await req("GET", owner, `/api/orgs/${org}/features`)).json()) as {
      optInPolicy: { feature: string; userCanOptIn: boolean }[];
    };
    expect(cfg.optInPolicy.filter((p) => p.userCanOptIn).map((p) => p.feature).sort()).toEqual(["graph_view", "markdown_source_view"]);
  });

  it("lets an admin nobody beat an opt-in, existing or new", async () => {
    await choose(a, [{ feature: "graph_view", enabled: true }]);
    expect(await enabled(org, a.userId)).toContain("graph_view");
    await putFeatures(owner, org, { audiences: [{ feature: "graph_view", audience: "nobody" }] });
    expect(await enabled(org, a.userId)).not.toContain("graph_view");
    const res = await choose(b, [{ feature: "graph_view", enabled: true }]);
    expect(((await res.json()) as { code: string }).code).toBe("opt_in_not_allowed");
  });

  it("validates bodies and membership", async () => {
    for (const body of [{}, { choices: [{ feature: "nope", enabled: true }] }, { choices: [{ feature: "graph_view", enabled: "on" }] }]) {
      expect((await req("PUT", a, url(), body)).status).toBe(400);
    }
    expect((await putFeatures(owner, org, { optInPolicy: [{ feature: "graph_view", userCanOptIn: "yes" }] })).status).toBe(400);
    expect((await putFeatures(a, org, { optInPolicy: [{ feature: "graph_view", userCanOptIn: true }] })).status).toBe(403);
    const outsider = await signUp(`x-${++n}@example.com`);
    expect((await req("GET", outsider, url())).status).toBe(403);
    expect((await choose(outsider, [])).status).toBe(403);
  });
});

describe("sidebar prefs", () => {
  let org: string;
  let a: TestUser;
  let b: TestUser;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-${++n}`);
    a = await person(org, "member");
    b = await person(org, "member");
  });

  const url = () => `/api/orgs/${org}/sidebar-prefs`;

  it("returns the default, stores the caller's own layout and keeps users apart", async () => {
    const def = (await (await req("GET", a, url())).json()) as { order: string[]; hidden: string[]; pinned: unknown[]; updatedAt: null };
    expect(def.order[0]).toBe("inbox");
    expect(def.hidden).toEqual([]);
    expect(def.updatedAt).toBeNull();

    const put = await req("PUT", a, url(), {
      order: ["my_notes", "teams"],
      hidden: ["archive", "sources"],
      pinned: [{ kind: "note", id: "n1" }, { kind: "type", id: "Projects" }],
    });
    expect(put.status).toBe(200);
    const saved = (await put.json()) as { order: string[]; hidden: string[]; pinned: unknown[] };
    expect(saved.order.slice(0, 3)).toEqual(["my_notes", "teams", "inbox"]);
    expect(saved.order).toHaveLength(11);
    expect(saved.hidden).toEqual(["archive", "sources"]);

    const again = (await (await req("GET", a, url())).json()) as { hidden: string[]; pinned: unknown[] };
    expect(again.pinned).toEqual([{ kind: "note", id: "n1" }, { kind: "type", id: "Projects" }]);
    // B is untouched by A's write.
    const theirs = (await (await req("GET", b, url())).json()) as { hidden: string[]; updatedAt: string | null };
    expect(theirs.hidden).toEqual([]);
    expect(theirs.updatedAt).toBeNull();
  });

  it("validates sections, pins and membership", async () => {
    const bad: Array<[unknown, string]> = [
      [{ order: ["wormholes"] }, "unknown_section"],
      [{ order: ["teams", "teams"] }, "duplicate_section"],
      [{ hidden: ["inbox"] }, "unhideable_section"],
      [{ pinned: [{ kind: "planet", id: "x" }] }, "invalid_pin"],
      [{ pinned: [{ kind: "note", id: "" }] }, "invalid_pin"],
      [{ pinned: [{ kind: "note", id: "a" }, { kind: "note", id: "a" }] }, "duplicate_pin"],
      [{ pinned: Array.from({ length: 201 }, (_, i) => ({ kind: "note", id: `n${i}` })) }, "too_many"],
      [[1], "invalid_body"],
    ];
    for (const [body, code] of bad) {
      const res = await req("PUT", a, url(), body);
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe(code);
    }
    const outsider = await signUp(`x-${++n}@example.com`);
    expect((await req("GET", outsider, url())).status).toBe(403);
    expect((await req("PUT", outsider, url(), {})).status).toBe(403);
    expect((await req("GET", null, url())).status).toBe(401);
  });
});

describe("personal space (My notes)", () => {
  let org: string;
  let vault: string;
  let owner: TestUser;
  let admin: TestUser;
  let alice: TestUser;
  let bob: TestUser;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-${++n}`);
    owner = await person(org, "owner");
    admin = await person(org, "admin");
    alice = await person(org, "member");
    bob = await person(org, "member");
    await seedVaultGrant(org, "edit"); // a Shared vault: the team reads everything else
    vault = await seedVault(org);
  });

  const create = (u: TestUser, v = vault) => req("POST", u, `/api/vaults/${v}/personal-space`);
  /** A team row on a space, as written before nobody but its owner could
   *  manage one (`shares.ts canManage` now refuses the POST). */
  const legacyTeamRow = async (folderId: string, permission: "edit" | "view") => {
    const refused = await req("POST", owner, "/api/shares", {
      resourceType: "folder",
      resourceId: folderId,
      principalType: "org",
      principalId: org,
      permission,
    });
    expect(refused.status).toBe(403);
    await pool.query(
      "UPDATE shares SET permission = $2 WHERE resource_type = 'folder' AND resource_id = $1 AND principal_type = 'org'",
      [folderId, permission],
    );
  };

  it("is created once per person and returned again after", async () => {
    const first = await create(alice);
    expect(first.status).toBe(201);
    const a1 = (await first.json()) as { folderId: string; path: string; created: boolean };
    expect(a1.created).toBe(true);
    expect(a1.path.startsWith("My notes - ")).toBe(true);
    const again = await create(alice);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { folderId: string }).folderId).toBe(a1.folderId);
    // Concurrent requests still make exactly one.
    const parallel = await Promise.all([create(bob), create(bob), create(bob)]);
    const ids = new Set(await Promise.all(parallel.map(async (r) => ((await r.json()) as { folderId: string }).folderId)));
    expect(ids.size).toBe(1);
    const { rows } = await pool.query("SELECT count(*)::int AS c FROM personal_spaces WHERE vault_id = $1", [vault]);
    expect(rows[0].c).toBe(2);
    expect(rec.registryBroadcasts.filter((r) => r.vaultId === vault)).toHaveLength(2);
  });

  it("is readable only by its owner: not other members, admins, the vault owner, the team or a group grant", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    const doc = await seedNote(vault, folderId, `${path}/plan.md`, alice.userId);
    const g = await seedGroup(org, "Everyone");
    for (const u of [bob, admin, owner]) await seedGroupMember(g, u.userId);
    await seedGroupShare(org, "vault", org, g, "edit");

    expect(await effectivePermission(alice.userId, doc)).toBe("edit");
    expect(await canCreateIn(alice.userId, vault, folderId)).toBe(true);
    for (const u of [bob, admin, owner]) {
      expect(await effectivePermission(u.userId, doc)).toBe("none");
      expect(await canCreateIn(u.userId, vault, folderId)).toBe(false);
      expect((await listReadableDocsInVault(u.userId, vault)).has(doc)).toBe(false);
    }
    expect((await listReadableDocsInVault(alice.userId, vault)).has(doc)).toBe(true);

    // Enforcing the vault mode leaves personal spaces private.
    const enforce = await req("PUT", owner, `/api/orgs/${org}/team-access`, { mode: "open", clearGroupGrants: true });
    expect(enforce.status).toBe(200);
    expect(await effectivePermission(bob.userId, doc)).toBe("none");
    expect(await effectivePermission(admin.userId, doc)).toBe("none");
    expect(await effectivePermission(alice.userId, doc)).toBe("edit");
  });

  it("follows the root's create rules and membership", async () => {
    await pool.query("UPDATE shares SET permission = 'view' WHERE resource_type = 'vault' AND principal_type = 'org'");
    const ro = await create(alice);
    expect(ro.status).toBe(403);
    expect(((await ro.json()) as { code: string }).code).toBe("no_write_access");
    await pool.query("UPDATE shares SET permission = 'edit' WHERE resource_type = 'vault' AND principal_type = 'org'");
    await pool.query("UPDATE vaults SET root_frozen = true WHERE id = $1", [vault]);
    const frozen = await create(alice);
    expect(((await frozen.json()) as { code: string }).code).toBe("root_frozen");
    await pool.query("UPDATE vaults SET root_frozen = false WHERE id = $1", [vault]);

    const outsider = await signUp(`x-${++n}@example.com`);
    const refused = await create(outsider);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Not a member of this workspace" });
    expect((await req("POST", alice, `/api/vaults/nope/personal-space`)).status).toBe(404);
    expect((await req("POST", null, `/api/vaults/${vault}/personal-space`)).status).toBe(401);
  });

  it("keeps a removed member out, and gives a rejoined one their notes back", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    const doc = await seedNote(vault, folderId, `${path}/x.md`, alice.userId);
    // Leaving removes the member row and every per-user share (orgs.ts revokeMembership).
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [org, alice.userId]);
    await pool.query("DELETE FROM shares WHERE principal_type = 'user' AND principal_id = $1", [alice.userId]);
    expect((await create(alice)).status).toBe(403); // not re-granted while outside the org
    const { rows } = await pool.query("SELECT 1 FROM shares WHERE principal_type = 'user' AND principal_id = $1", [alice.userId]);
    expect(rows).toHaveLength(0);
    await seedMember(org, alice.userId, "member");
    expect(await effectivePermission(alice.userId, doc)).toBe("none");
    const again = await create(alice);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { folderId: string }).folderId).toBe(folderId);
    expect(await effectivePermission(alice.userId, doc)).toBe("edit");
    expect(await effectivePermission(bob.userId, doc)).toBe("none");
  });

  it("gives two people with the same name two folders, even concurrently", async () => {
    const twinA = await signUp(`twin-a-${++n}@example.com`, "password12345", "Sam Lee");
    const twinB = await signUp(`twin-b-${++n}@example.com`, "password12345", "Sam Lee");
    await seedMember(org, twinA.userId, "member");
    await seedMember(org, twinB.userId, "member");
    const [ra, rb] = await Promise.all([create(twinA), create(twinB)]);
    expect([ra.status, rb.status]).toEqual([201, 201]);
    const a = (await ra.json()) as { folderId: string; path: string };
    const b = (await rb.json()) as { folderId: string; path: string };
    expect(a.folderId).not.toBe(b.folderId);
    expect(new Set([a.path, b.path]).size).toBe(2);
    expect([a.path, b.path]).toContain("My notes - Sam Lee");
  });

  it("is never reachable by a service identity, scoped or managed", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    const inner = (
      await (await req("POST", alice, "/api/folders", { vaultId: vault, name: "Deals", path: `${path}/Deals`, parentId: folderId })).json()
    ) as { id: string };
    const doc = await seedNote(vault, inner.id, `${path}/Deals/plan.md`, alice.userId);
    const svc = (body: Record<string, unknown>) => req("POST", owner, `/api/orgs/${org}/service-identities`, body);

    for (const folderIds of [[folderId], [inner.id]]) {
      const res = await svc({ name: `Bad ${folderIds[0]}`, maxPermission: "edit", folderIds });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("personal_space_folder");
    }
    // Moved under a team folder that IS scoped: the scope stops at the space.
    const team = (await (await req("POST", owner, "/api/folders", { vaultId: vault, name: "Team", path: "Team" })).json()) as { id: string };
    await pool.query("UPDATE folders SET parent_id = $2, path = 'Team/' || path WHERE id = $1", [folderId, team.id]);
    await pool.query("UPDATE folders SET path = 'Team/' || path WHERE id = $1", [inner.id]);
    const g = await seedGroup(org, "Bots");
    await seedGroupShare(org, "vault", org, g, "edit");
    const created = await svc({ name: "Team bot", maxPermission: "edit", folderIds: [team.id], groupId: g });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;
    const teamDoc = await seedNote(vault, team.id, "Team/open.md");
    expect(await servicePermission(id, teamDoc)).toBe("edit");
    expect(await servicePermission(id, doc)).toBe("none");
    expect((await listServiceReadableDocsInVault(id, vault)).has(doc)).toBe(false);
    const visible = await listServiceVisibleFolders(id, vault);
    expect(visible.has(folderId)).toBe(false);
    expect(visible.has(inner.id)).toBe(false);
    // The space cannot be designated managed; a row put there by hand (as from
    // before that refusal), with the bots' group as owner, grants nothing.
    expect((await req("PUT", owner, `/api/orgs/${org}/managed-folders/${folderId}`, { ownerGroupId: g })).status).toBe(400);
    await pool.query(
      "INSERT INTO managed_folders (folder_id, org_id, owner_group_id, created_by) VALUES ($1, $2, $3, $4)",
      [folderId, org, g, owner.userId],
    );
    expect(await servicePermission(id, doc)).toBe("none");
  });

  it("re-privates a space shared with the team when the vault mode is enforced", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    const doc = await seedNote(vault, folderId, `${path}/x.md`, alice.userId);
    // Shared with the team (org row -> edit), as a legacy row.
    await legacyTeamRow(folderId, "edit");
    expect(await effectivePermission(bob.userId, doc)).toBe("edit");
    rec.reset();
    const res = await req("PUT", owner, `/api/orgs/${org}/team-access`, { mode: "readonly" });
    expect(res.status).toBe(200);
    expect(await effectivePermission(bob.userId, doc)).toBe("none");
    expect(await effectivePermission(alice.userId, doc)).toBe("edit");
    expect(rec.disconnected.map((d) => d.docId)).toContain(doc);
    const { rows } = await pool.query(
      "SELECT permission FROM shares WHERE resource_id = $1 AND principal_type = 'org'",
      [folderId],
    );
    expect(rows).toEqual([{ permission: "denied" }]);

    // Enforcing Shared (no narrowing for any ordinary item) still kicks the
    // team off a space it re-privates.
    await legacyTeamRow(folderId, "edit");
    rec.reset();
    expect((await req("PUT", owner, `/api/orgs/${org}/team-access`, { mode: "open" })).status).toBe(200);
    expect(await effectivePermission(bob.userId, doc)).toBe("none");
    expect(rec.disconnected.map((d) => d.docId)).toContain(doc);
  });

  it("shows admins another person's space as a folder row only in the access tree", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    await req("POST", alice, "/api/folders", { vaultId: vault, name: "Secret plans", path: `${path}/Secret plans`, parentId: folderId });
    await seedNote(vault, folderId, `${path}/salary-talk.md`, alice.userId);
    const mine = (await (await create(admin)).json()) as { folderId: string; path: string };
    await seedNote(vault, mine.folderId, `${mine.path}/admin-own.md`, admin.userId);
    await seedNote(vault, null, "open.md");
    const tree = (await (await req("GET", admin, `/api/vaults/${vault}/access-tree`)).json()) as {
      folders: { path: string }[];
      notes: { relPath: string }[];
    };
    const folders = tree.folders.map((f) => f.path);
    const notes = tree.notes.map((x) => x.relPath);
    expect(folders).toContain(path);
    expect(folders).not.toContain(`${path}/Secret plans`);
    expect(notes).not.toContain(`${path}/salary-talk.md`);
    expect(notes).toContain(`${mine.path}/admin-own.md`); // their own space in full
    expect(notes).toContain("open.md");
  });

  it("kicks live teammates when it restores a missing deny, and only then", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    const doc = await seedNote(vault, folderId, `${path}/x.md`, alice.userId);
    // An admin deleted the deny: the Shared vault reaches it and Bob connects.
    await pool.query("DELETE FROM shares WHERE resource_id = $1 AND principal_type = 'org'", [folderId]);
    expect(await effectivePermission(bob.userId, doc)).toBe("edit");
    rec.reset();
    const res = await create(alice);
    expect(res.status).toBe(200);
    expect(await effectivePermission(bob.userId, doc)).toBe("none");
    expect(rec.disconnected).toContainEqual({ vaultId: vault, docId: doc });
    expect(rec.aclBroadcasts).toContain(vault);
    // Nothing changed this time: no kick, no broadcast.
    rec.reset();
    expect((await create(alice)).status).toBe(200);
    expect(rec.disconnected).toEqual([]);
    expect(rec.aclBroadcasts).toEqual([]);
  });

  it("never overwrites a team share on the space when it re-asserts on rejoin", async () => {
    const { folderId, path } = (await (await create(alice)).json()) as { folderId: string; path: string };
    const doc = await seedNote(vault, folderId, `${path}/x.md`, alice.userId);
    await legacyTeamRow(folderId, "view");
    // Alice leaves (per-user rows go) and comes back.
    await pool.query("DELETE FROM shares WHERE principal_type = 'user' AND principal_id = $1", [alice.userId]);
    rec.reset();
    expect((await create(alice)).status).toBe(200);
    const { rows } = await pool.query(
      "SELECT permission FROM shares WHERE resource_id = $1 AND principal_type = 'org'",
      [folderId],
    );
    expect(rows).toEqual([{ permission: "view" }]);
    // Still shared (no deny came back), so the Shared vault reaches it.
    expect(await effectivePermission(bob.userId, doc)).toBe("edit");
    expect(await effectivePermission(alice.userId, doc)).toBe("edit");
    expect(rec.disconnected).toEqual([]);
  });

  it("refuses a factory trigger scoped to someone else's personal space", async () => {
    const alicesSpace = (await (await create(alice)).json()) as { folderId: string; path: string };
    const inner = (
      await (
        await req("POST", alice, "/api/folders", {
          vaultId: vault,
          name: "Deals",
          path: `${alicesSpace.path}/Deals`,
          parentId: alicesSpace.folderId,
        })
      ).json()
    ) as { id: string };
    const ownSpace = (await (await create(owner)).json()) as { folderId: string };
    const out = (await (await req("POST", owner, "/api/folders", { vaultId: vault, name: "Updates", path: "Updates" })).json()) as { id: string };
    const src = await seedNote(vault, null, "src.md", owner.userId);
    const factory = await req("POST", owner, "/api/factories", {
      vaultId: vault,
      name: "Weekly",
      outputFolderId: out.id,
      recipe: { instructions: "Sum.", sourceSelector: { docIds: [src] }, outputTemplate: "# {{factory}}\n" },
    });
    expect(factory.status, await factory.clone().text()).toBe(201);
    const fid = ((await factory.json()) as { factory: { id: string } }).factory.id;
    const add = (folderId: string) =>
      req("POST", owner, `/api/factories/${fid}/triggers`, { kind: "note_created", config: { folderId } });
    for (const folderId of [alicesSpace.folderId, inner.id]) {
      const r = await add(folderId);
      expect(r.status).toBe(400);
      expect(((await r.json()) as { code?: string; error?: string })).toMatchObject({ code: "personal_space_folder" });
    }
    const mine = await add(ownSpace.folderId); // the creator's own space is fine
    expect(mine.status).toBe(201);
    const tid = ((await mine.json()) as { trigger: { id: string } }).trigger.id;
    const patch = await req("PATCH", owner, `/api/factories/${fid}/triggers/${tid}`, {
      config: { folderId: alicesSpace.folderId },
    });
    expect(patch.status).toBe(400);
    expect(((await patch.json()) as { code?: string })).toMatchObject({ code: "personal_space_folder" });
    // Judged for whoever PATCHES: an admin re-setting the owner's own space is refused.
    const byAdmin = await req("PATCH", admin, `/api/factories/${fid}/triggers/${tid}`, {
      config: { folderId: ownSpace.folderId },
    });
    expect(byAdmin.status).toBe(400);
    expect(((await byAdmin.json()) as { code?: string })).toMatchObject({ code: "personal_space_folder" });
  });

  it("never adopts a folder that already has its path", async () => {
    const name = ((await pool.query<{ name: string }>('SELECT name FROM "user" WHERE id = $1', [alice.userId])).rows[0]).name;
    await pool.query(
      "INSERT INTO folders (id, vault_id, name, path) VALUES ('taken', $1, $2, $2)",
      [vault, `My notes - ${name}`],
    );
    const res = (await (await create(alice)).json()) as { folderId: string; path: string };
    expect(res.folderId).not.toBe("taken");
    expect(res.path).toBe(`My notes - ${name} (${alice.userId.slice(0, 8)})`);
  });
});

describe("sidebar sections off by default (issue #249)", () => {
  const SECTIONS = ["factories_section", "agents_section", "sources_section"];
  const migration = readFileSync(
    join(import.meta.dirname, "../migrations/067_sidebar_sections_off_by_default.sql"),
    "utf8",
  );
  let org: string;
  let owner: TestUser;
  let admin: TestUser;
  let member: TestUser;
  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Acme", `acme-${++n}`);
    owner = await person(org, "owner");
    admin = await person(org, "admin");
    member = await person(org, "member");
  });

  const audiencesOf = async () =>
    ((await (await req("GET", owner, `/api/orgs/${org}/features`)).json()) as {
      audiences: { feature: string; audience: string; groupIds: string[] }[];
    }).audiences;
  /** Which of the three a person's own `features/me` turns on. */
  const shown = async (u: TestUser) => {
    const me = (await (await req("GET", u, `/api/orgs/${org}/features/me`)).json()) as { enabled: string[] };
    return me.enabled.filter((f) => SECTIONS.includes(f)).sort();
  };
  /** A workspace set up before the update: its features were materialised with no audience rows. */
  const asBeforeTheUpdate = async () => {
    await resolveFeatures(org, owner.userId);
    await pool.query("DELETE FROM feature_audiences WHERE org_id = $1", [org]);
    expect(await shown(owner)).toEqual([...SECTIONS].sort()); // what it showed until now
  };

  it("hides all three for everyone in a new workspace, owners and admins included", async () => {
    for (const u of [owner, admin, member]) expect(await shown(u)).toEqual([]);
    expect(await audiencesOf()).toEqual(
      [...SECTIONS].sort().map((feature) => ({ feature, audience: "nobody", groupIds: [] })),
    );
    // Preview-as gives the same answer and the reason.
    const preview = (await (await req("GET", owner, `/api/orgs/${org}/features/preview?userId=${admin.userId}`)).json()) as {
      enabled: string[];
      missing: { id: string; reason: unknown }[];
    };
    expect(preview.enabled.filter((f) => SECTIONS.includes(f))).toEqual([]);
    for (const id of SECTIONS) {
      expect(preview.missing.find((m) => m.id === id)!.reason).toEqual({ source: "audience", audience: "nobody", groupIds: [] });
    }
  });

  it("hides them in a workspace set up before the update, once its migration runs (twice is the same)", async () => {
    await asBeforeTheUpdate();
    await pool.query(migration);
    await pool.query(migration);
    for (const u of [owner, admin, member]) expect(await shown(u)).toEqual([]);
    expect((await audiencesOf()).map((a) => [a.feature, a.audience])).toEqual(
      [...SECTIONS].sort().map((f) => [f, "nobody"]),
    );
  });

  it("keeps an audience a workspace already chose", async () => {
    await asBeforeTheUpdate();
    expect(
      (
        await putFeatures(owner, org, {
          audiences: [
            { feature: "factories_section", audience: "everyone" },
            { feature: "graph_view", audience: "admins_only" },
          ],
        })
      ).status,
    ).toBe(200);
    await pool.query(migration);
    expect(await shown(member)).toEqual(["factories_section"]);
    expect(await shown(owner)).toEqual(["factories_section"]);
    expect((await audiencesOf()).map((a) => [a.feature, a.audience])).toEqual([
      ["agents_section", "nobody"],
      ["factories_section", "everyone"],
      ["graph_view", "admins_only"],
      ["sources_section", "nobody"],
    ]);
  });

  it("comes on when an admin picks who sees it, and goes off again", async () => {
    const current = await audiencesOf();
    const withAudience = (feature: string, audience: string) => [
      ...current.filter((a) => a.feature !== feature),
      { feature, audience },
    ];
    // Admins only: owners and admins get Automations, members do not.
    expect((await putFeatures(admin, org, { audiences: withAudience("factories_section", "admins_only") })).status).toBe(200);
    expect(await shown(owner)).toEqual(["factories_section"]);
    expect(await shown(admin)).toEqual(["factories_section"]);
    expect(await shown(member)).toEqual([]);
    // Everyone: the member too, and their preview agrees with their own view.
    expect((await putFeatures(admin, org, { audiences: withAudience("factories_section", "everyone") })).status).toBe(200);
    expect(await shown(member)).toEqual(["factories_section"]);
    const preview = (await (await req("GET", owner, `/api/orgs/${org}/features/preview?userId=${member.userId}`)).json()) as {
      enabled: string[];
    };
    expect(preview.enabled.filter((f) => SECTIONS.includes(f))).toEqual(["factories_section"]);
    // "Set by presets" (no row) follows the presets and stays that way on later reads.
    expect((await putFeatures(admin, org, { audiences: current.filter((a) => a.feature !== "sources_section") })).status).toBe(200);
    expect(await shown(member)).toEqual(["sources_section"]); // Standard lists it
    expect(await shown(owner)).toEqual(["sources_section"]); // Power lists everything
    expect((await audiencesOf()).some((a) => a.feature === "sources_section")).toBe(false);
    // Nobody again: off for everyone.
    expect((await putFeatures(admin, org, { audiences: current })).status).toBe(200);
    for (const u of [owner, admin, member]) expect(await shown(u)).toEqual([]);
  });
});

describe("features never authorize", () => {
  it("is not imported by anything under src/permissions", () => {
    const dir = join(import.meta.dirname, "../src/permissions");
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files).toContain("resolver.ts");
    expect(files).toContain("vault-docs.ts");
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).not.toMatch(/from\s+["'][^"']*features\//);
      expect(src, f).not.toMatch(/feature_(presets|settings|group_presets|audiences|user_overrides|opt_in_policy|user_choices)/);
    }
  });
});
