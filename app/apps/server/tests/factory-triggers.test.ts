import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { sweepOrg } from "../src/governance/sweep.js";
import {
  FACTORY_QUEUE_CAP,
  runTrigger,
  runTriggerTick,
  TRIGGER_MAX_PER_TICK,
  type TriggerRow,
} from "../src/factory/triggers.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedDeny, seedFolder, seedMember, seedNote, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Factory triggers (migration 036): schedules, note_stale and note_created
 * firing, exactly-once keys, the tick lock, the access rules a fire must
 * pass, flood guards and the routes.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}
const app = createApp(testAppDeps({ docWriter: createDocWriter(serverWithNoLiveDocs()) }));

const DAY = 86_400_000;
const MIN = 60_000;
/** Past the note_created settle window. */
const later = () => new Date(Date.now() + MIN);

async function http(user: TestUser, method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${user.token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@example.com`);
  const admin = await signUp(`admin-${randomUUID()}@example.com`);
  const member = await signUp(`member-${randomUUID()}@example.com`);
  const outsider = await signUp(`outsider-${randomUUID()}@example.com`);
  const org = await seedOrg("Sample Co", `sample-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedMember(org, outsider.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org, "Delivery");
  const otherVault = await seedVault(org, "Elsewhere");
  const projects = await seedFolder(vault, null, "Projects", "Projects", owner.userId);
  const sub = await seedFolder(vault, projects, "Sub", "Projects/Sub", owner.userId);
  const misc = await seedFolder(vault, null, "Misc", "Misc", owner.userId);
  const updates = await seedFolder(vault, null, "Updates", "Updates", owner.userId);
  const foreign = await seedFolder(otherVault, null, "X", "X", owner.userId);
  await seedDeny(org, "folder", updates, outsider.userId);
  const alpha = await seedNote(vault, projects, "Projects/Alpha.md", owner.userId);
  const created = await http(owner, "POST", "/factories", {
    vaultId: vault,
    name: "Weekly update",
    outputFolderId: updates,
    recipe: { instructions: "Summarise.", sourceSelector: { docIds: [alpha] }, outputTemplate: "# {{factory}}\n" },
  });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  return { owner, admin, member, outsider, org, vault, projects, sub, misc, updates, foreign, alpha, factoryId: created.body.factory.id as string };
}
type F = Awaited<ReturnType<typeof fixture>>;

async function addTrigger(f: F, kind: string, config: unknown, user: TestUser = f.owner) {
  const r = await http(user, "POST", `/factories/${f.factoryId}/triggers`, { kind, config });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.trigger as { id: string; nextFireAt: string };
}

async function trigger(id: string): Promise<TriggerRow> {
  return (await pool.query<TriggerRow>("SELECT * FROM factory_triggers WHERE id = $1", [id])).rows[0];
}

async function requestsOf(triggerId: string) {
  const { rows } = await pool.query(
    "SELECT * FROM factory_requests WHERE trigger_id = $1 ORDER BY created_at, id",
    [triggerId],
  );
  return rows as Array<{ id: string; inputs: Record<string, string>; submitted_by: string; submitted_via: string; idempotency_key: string }>;
}

async function setDue(id: string, at: Date) {
  await pool.query("UPDATE factory_triggers SET next_fire_at = $2 WHERE id = $1", [id, at]);
}

function policy(afterNoEditDays: number) {
  return {
    default: { reviewIntervalDays: null, reviewer: { kind: "owner" } },
    folders: [],
    stale: { afterNoEditDays, approvalDriftDays: null, reviewDueCounts: false, flagUnapprovedInManagedAfterDays: null },
    feedRecipients: ["note_owner"],
    aiStaleMode: "normal",
  };
}

async function backdate(docId: string, days: number) {
  await pool.query("UPDATE notes SET created_at = now() - make_interval(days => $2::int) WHERE id = $1", [docId, days]);
}

describe("factory triggers", () => {
  beforeEach(resetDb);
  afterAll(async () => {
    await pool.end();
  });

  // ── schedule ──────────────────────────────────────────────────────────────

  it("a schedule fires once per window, attributed to its creator, and the trace shows the trigger", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "0 * * * *", timezone: "Europe/Berlin", inputs: { topic: "ops" } });
    expect(new Date(t.nextFireAt).getUTCMinutes()).toBe(0);
    // Not due yet: nothing.
    expect((await runTriggerTick()).created).toBe(0);
    const window = new Date(Date.now() - MIN);
    await setDue(t.id, window);
    expect((await runTriggerTick()).created).toBe(1);
    expect((await runTriggerTick()).created).toBe(0);
    const reqs = await requestsOf(t.id);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      submitted_by: f.owner.userId,
      submitted_via: "trigger",
      inputs: { topic: "ops" },
      idempotency_key: `trigger:${t.id}:${window.toISOString()}`,
    });
    const row = await trigger(t.id);
    expect(row.next_fire_at!.getTime()).toBeGreaterThan(Date.now());
    expect(row.last_fired_at).not.toBeNull();
    const tr = await http(f.member, "GET", `/factories/${f.factoryId}/requests/${reqs[0].id}`);
    expect(tr.body.request).toMatchObject({ triggerId: t.id, submittedVia: "trigger" });
    // The HTTP submit route still refuses via=trigger from a person.
    const forged = await http(f.member, "POST", `/factories/${f.factoryId}/requests`, { via: "trigger" });
    expect(forged.status).toBe(400);
  });

  it("after downtime a schedule fires ONCE for all the windows it missed", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" });
    await setDue(t.id, new Date(Date.now() - 3 * 60 * MIN)); // 36 missed windows
    expect((await runTriggerTick()).created).toBe(1);
    expect((await runTriggerTick()).created).toBe(0);
    expect(await requestsOf(t.id)).toHaveLength(1);
    const next = (await trigger(t.id)).next_fire_at!;
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(next.getTime()).toBeLessThanOrEqual(Date.now() + 5 * MIN);
  });

  it("two concurrent ticks or runs fire a window once", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" });
    await setDue(t.id, new Date(Date.now() - MIN));
    const ticks = await Promise.all([runTriggerTick(), runTriggerTick(), runTriggerTick()]);
    expect(ticks.reduce((n, r) => n + r.created, 0)).toBe(1);
    // Bypassing the tick lock (two instances racing on the same stale row):
    // the idempotency key still makes it one request.
    const w2 = new Date(Date.now() - 2 * MIN);
    await setDue(t.id, w2);
    const row = await trigger(t.id);
    const runs = await Promise.all([runTrigger(row), runTrigger(row), runTrigger(row)]);
    expect(runs.filter((r) => r.status === "fired" && r.created === 1)).toHaveLength(1);
    expect(await requestsOf(t.id)).toHaveLength(2);
  });

  it("a paused factory fires nothing and records nothing; resuming fires the due window once", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" });
    const window = new Date(Date.now() - 20 * MIN);
    await setDue(t.id, window);
    expect((await http(f.admin, "POST", `/factories/${f.factoryId}/pause`)).status).toBe(200);
    expect((await runTriggerTick()).created).toBe(0);
    const row = await trigger(t.id);
    expect(row.next_fire_at!.toISOString()).toBe(window.toISOString());
    expect(row.last_error).toBeNull();
    expect(row.last_fired_at).toBeNull();
    expect(await requestsOf(t.id)).toHaveLength(0);
    // Manual fire refuses while paused.
    expect((await http(f.owner, "POST", `/factories/${f.factoryId}/triggers/${t.id}/fire`)).status).toBe(409);
    await http(f.admin, "POST", `/factories/${f.factoryId}/resume`);
    expect((await runTriggerTick()).created).toBe(1);
  });

  it("a creator who can no longer submit records last_error and nothing fires", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" }, f.admin);
    await setDue(t.id, new Date(Date.now() - MIN));
    await pool.query(`DELETE FROM member WHERE "organizationId" = $1 AND "userId" = $2`, [f.org, f.admin.userId]);
    expect((await runTriggerTick()).created).toBe(0);
    expect((await trigger(t.id)).last_error).toBe("creator_cannot_submit");
    expect(await requestsOf(t.id)).toHaveLength(0);
    // A deleted creator stops it too.
    const t2 = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" });
    await setDue(t2.id, new Date(Date.now() - MIN));
    await pool.query("UPDATE factory_triggers SET created_by = NULL WHERE id = $1", [t2.id]);
    await runTriggerTick();
    expect((await trigger(t2.id)).last_error).toBe("creator_missing");
    expect(await requestsOf(t2.id)).toHaveLength(0);
  });

  it("caps a factory's queue against trigger floods", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" });
    for (let i = 0; i < FACTORY_QUEUE_CAP; i++) {
      await pool.query(
        `INSERT INTO factory_requests (id, factory_id, submitted_by, submitted_via) VALUES ($1, $2, $3, 'api')`,
        [randomUUID(), f.factoryId, f.member.userId],
      );
    }
    await setDue(t.id, new Date(Date.now() - MIN));
    expect((await runTriggerTick()).created).toBe(0);
    expect((await trigger(t.id)).last_error).toBe("queue_full");
    await pool.query("UPDATE factory_requests SET status = 'cancelled' WHERE factory_id = $1", [f.factoryId]);
    expect((await runTriggerTick()).created).toBe(1);
    expect((await trigger(t.id)).last_error).toBeNull();
  });

  // ── note_stale ────────────────────────────────────────────────────────────

  it("note_stale fires once per stale episode, again after a review and a new episode, never for an unreadable note", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_stale", { folderId: f.projects, states: ["stale"], inputs: { mode: "refresh" } });
    const old = await seedNote(f.vault, f.sub, "Projects/Sub/Old.md", f.owner.userId);
    const outOfScope = await seedNote(f.vault, f.misc, "Misc/Old.md", f.owner.userId);
    const hidden = await seedNote(f.vault, f.sub, "Projects/Sub/Hidden.md", f.admin.userId);
    await seedDeny(f.org, "file", hidden, f.owner.userId);
    for (const d of [old, outOfScope, hidden]) await backdate(d, 40);

    // The governance PUT sweeps, and the sweep fires the trigger after it commits.
    expect((await http(f.owner, "PUT", `/orgs/${f.org}/governance`, policy(30))).status).toBe(200);
    let reqs = await requestsOf(t.id);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].inputs).toEqual({ mode: "refresh", docId: old, title: "Projects/Sub/Old.md", reasons: "no_edit" });
    // Another sweep and the tick: same episode, nothing new.
    await sweepOrg(f.org);
    await runTriggerTick();
    expect(await requestsOf(t.id)).toHaveLength(1);
    // The hidden note is stale too, but never reaches a request.
    const { rows: st } = await pool.query("SELECT state FROM note_freshness WHERE doc_id = $1", [hidden]);
    expect(st[0].state).toBe("stale");
    const all = await pool.query("SELECT inputs FROM factory_requests WHERE factory_id = $1", [f.factoryId]);
    expect(JSON.stringify(all.rows)).not.toContain(hidden);

    // Reviewed ("Still accurate"): fresh again, nothing fires.
    expect((await http(f.owner, "POST", `/notes/${old}/review`, { action: "still_accurate" })).status).toBeLessThan(300);
    expect(await requestsOf(t.id)).toHaveLength(1);
    // Stale again 31 days later: a new episode fires once more.
    await sweepOrg(f.org, { now: new Date(Date.now() + 31 * DAY) });
    // (Alpha, created today, is stale 31 days on too: its first episode.)
    reqs = (await requestsOf(t.id)).filter((r) => r.inputs.docId === old);
    expect(reqs).toHaveLength(2);
    expect(reqs[1].idempotency_key).not.toBe(reqs[0].idempotency_key);
  });

  it("note_stale respects the configured states", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_stale", { states: ["overdue"] });
    const n = await seedNote(f.vault, f.projects, "Projects/N.md", f.owner.userId);
    await backdate(n, 40);
    await http(f.owner, "PUT", `/orgs/${f.org}/governance`, policy(30));
    await runTriggerTick();
    expect(await requestsOf(t.id)).toHaveLength(0);
  });

  // ── note_created ──────────────────────────────────────────────────────────

  it("note_created advances a watermark, caps each tick and skips its own output folder", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_created", { folderId: f.projects, inputs: { kind: "intake" } });
    // Notes from before the trigger never fire.
    const before = await seedNote(f.vault, f.projects, "Projects/Before.md", f.owner.userId);
    await pool.query("UPDATE notes SET created_at = now() - interval '1 hour' WHERE id = $1", [before]);
    const made: string[] = [];
    for (let i = 0; i < TRIGGER_MAX_PER_TICK + 5; i++) {
      made.push(await seedNote(f.vault, i % 2 ? f.sub : f.projects, `Projects/N${i}.md`, f.owner.userId));
    }
    await seedNote(f.vault, f.misc, "Misc/Out.md", f.owner.userId);
    await seedNote(f.vault, f.updates, "Updates/Output.md", f.owner.userId);
    // Inside the settle window: nothing yet.
    expect((await runTriggerTick()).created).toBe(0);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(TRIGGER_MAX_PER_TICK);
    const row = await trigger(t.id);
    expect(row.watermark_id).not.toBeNull();
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(5);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(0);
    const reqs = await requestsOf(t.id);
    expect(reqs.map((r) => r.inputs.docId).sort()).toEqual([...made].sort());
    expect(reqs[0].inputs).toMatchObject({ kind: "intake" });
    // A note created afterwards fires on the next tick.
    const late = await seedNote(f.vault, f.sub, "Projects/Sub/Late.md", f.owner.userId);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(1);
    expect((await requestsOf(t.id)).at(-1)!.inputs.docId).toBe(late);
  });

  it("note_created never fires for a note its creator cannot read, and moves past it", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_created", {});
    const hidden = await seedNote(f.vault, f.projects, "Projects/Hidden.md", f.admin.userId);
    await seedDeny(f.org, "file", hidden, f.owner.userId);
    const open = await seedNote(f.vault, f.projects, "Projects/Open.md", f.owner.userId);
    // A note in the factory's own output folder (a published draft) never fires it.
    await seedNote(f.vault, f.updates, "Updates/Published.md", f.owner.userId);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(1);
    const reqs = await requestsOf(t.id);
    expect(reqs.map((r) => r.inputs.docId)).toEqual([open]);
    expect(JSON.stringify(reqs)).not.toContain(hidden);
    expect(JSON.stringify(reqs)).not.toContain("Hidden");
  });

  // ── routes ────────────────────────────────────────────────────────────────

  it("routes: managers create/patch/delete/fire, viewers list, others 404, input validated", async () => {
    const f = await fixture();
    const base = `/factories/${f.factoryId}/triggers`;
    const sched = { kind: "schedule", config: { cron: "0 9 * * 1", timezone: "UTC" } };
    // A plain member can view (list) but not manage.
    expect((await http(f.member, "POST", base, sched)).status).toBe(403);
    // Someone who cannot read the output folder does not see the factory at all.
    expect((await http(f.outsider, "GET", base)).status).toBe(404);
    expect((await http(f.outsider, "POST", base, sched)).status).toBe(404);
    // Validation.
    const bad: Array<[unknown, string]> = [
      [{ kind: "cron", config: {} }, "invalid_trigger"],
      [{ kind: "schedule", config: { cron: "61 * * * *" } }, "invalid_cron"],
      [{ kind: "schedule", config: { cron: "0 0 31 2 *" } }, "invalid_cron"],
      [{ kind: "schedule", config: { cron: "0 * * * *", timezone: "Nowhere/City" } }, "invalid_timezone"],
      [{ kind: "note_created", config: { folderId: f.foreign } }, "invalid_folder"],
      [{ kind: "note_stale", config: { states: ["fresh"] } }, "invalid_trigger"],
      [{ kind: "note_stale", config: { inputs: { docId: "x" } } }, "invalid_trigger"],
      [{ kind: "schedule", config: { cron: "0 * * * *", inputs: { "bad key": 1 } } }, "invalid_inputs"],
    ];
    for (const [b, code] of bad) {
      const r = await http(f.owner, "POST", base, b);
      expect(r.status, JSON.stringify(b)).toBe(400);
      expect(r.body.code).toBe(code);
    }
    const created = await http(f.admin, "POST", base, sched);
    expect(created.status).toBe(201);
    expect(created.body.trigger).toMatchObject({ kind: "schedule", enabled: true, createdBy: f.admin.userId });
    const tid = created.body.trigger.id;
    const listed = await http(f.member, "GET", base);
    expect(listed.status).toBe(200);
    expect(listed.body.triggers.map((t: { id: string }) => t.id)).toEqual([tid]);

    for (const [m, p] of [
      ["PATCH", `${base}/${tid}`],
      ["DELETE", `${base}/${tid}`],
      ["POST", `${base}/${tid}/fire`],
    ] as const) {
      expect((await http(f.member, m, p, { enabled: false })).status, `${m} ${p}`).toBe(403);
    }
    // Disable / change.
    const off = await http(f.owner, "PATCH", `${base}/${tid}`, { enabled: false });
    expect(off.body.trigger.enabled).toBe(false);
    await setDue(tid, new Date(Date.now() - MIN));
    expect((await runTriggerTick()).created).toBe(0);
    const on = await http(f.owner, "PATCH", `${base}/${tid}`, { enabled: true, config: { cron: "30 6 * * *", timezone: "Asia/Tokyo" } });
    expect(on.status).toBe(200);
    expect(new Date(on.body.trigger.nextFireAt).getTime()).toBeGreaterThan(Date.now());
    expect((await http(f.owner, "PATCH", `${base}/${tid}`, { kind: "note_created" })).status).toBe(400);
    // Manual test fire: a request as the CREATOR (the admin), the window untouched.
    const fired = await http(f.owner, "POST", `${base}/${tid}/fire`);
    expect(fired.status).toBe(201);
    expect(fired.body.request).toMatchObject({ triggerId: tid, submittedBy: f.admin.userId, submittedVia: "trigger" });
    expect((await http(f.owner, "GET", base)).body.triggers[0].nextFireAt).toBe(on.body.trigger.nextFireAt);
    // Only schedules fire by hand.
    const stale = await http(f.owner, "POST", base, { kind: "note_stale", config: {} });
    expect((await http(f.owner, "POST", `${base}/${stale.body.trigger.id}/fire`)).status).toBe(400);
    // A trigger of another factory is 404 here.
    expect((await http(f.owner, "PATCH", `${base}/${randomUUID()}`, { enabled: false })).status).toBe(404);
    // Delete keeps the request (trigger_id goes NULL).
    expect((await http(f.owner, "DELETE", `${base}/${tid}`)).status).toBe(200);
    const { rows } = await pool.query("SELECT trigger_id FROM factory_requests WHERE id = $1", [fired.body.request.id]);
    expect(rows[0].trigger_id).toBeNull();
  });

  it("the MCP get_factory_request trace carries the trigger id", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *", timezone: "UTC" });
    await setDue(t.id, new Date(Date.now() - MIN));
    await runTriggerTick();
    const [r] = await requestsOf(t.id);
    const token = (await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "m")).token;
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_factory_request", arguments: { requestId: r.id } },
        }),
      }),
    );
    const body = (await res.json()) as any;
    expect(body.result.structuredContent.request.triggerId).toBe(t.id);
  });
});
