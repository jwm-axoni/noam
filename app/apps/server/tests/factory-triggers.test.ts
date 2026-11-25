import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { runSweepTick, sweepOrg } from "../src/governance/sweep.js";
import { requestView } from "../src/factory/store.js";
import {
  FACTORY_QUEUE_CAP,
  runTrigger,
  runTriggerTick,
  TRIGGER_MAX_PER_TICK,
  type TriggerRow,
} from "../src/factory/triggers.js";
import { createFactoryWorker } from "../src/factory/worker.js";
import { MAX_TRIGGERS_PER_FACTORY } from "../src/factory/triggers.js";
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
const docWriter = createDocWriter(serverWithNoLiveDocs());
const app = createApp(testAppDeps({ docWriter }));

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

    // The governance PUT sweeps but never runs triggers inline (an HTTP path)...
    expect((await http(f.owner, "PUT", `/orgs/${f.org}/governance`, policy(30))).status).toBe(200);
    expect(await requestsOf(t.id)).toHaveLength(0);
    // FACTORY_TRIGGER_POLL_SECONDS=0 (fireTriggers: false) keeps the sweep from firing them...
    expect((await runSweepTick(undefined, { fireTriggers: false })).ran).toBe(true);
    expect(await requestsOf(t.id)).toHaveLength(0);
    // ...the interval sweep tick fires them after each org's sweep commits.
    expect((await runSweepTick()).ran).toBe(true);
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
    await sweepOrg(f.org, { now: new Date(Date.now() + 31 * DAY), fireTriggers: true });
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
    // Manual test fire: the window untouched.
    const fired = await http(f.owner, "POST", `${base}/${tid}/fire`);
    expect(fired.status).toBe(201);
    // (Submitted by the CALLER, the owner, not the trigger's creator.)
    expect(fired.body.request).toMatchObject({ triggerId: tid, submittedBy: f.owner.userId, submittedVia: "trigger" });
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

  // ── fix round 1 ───────────────────────────────────────────────────────────

  async function mcpGetRequest(user: TestUser, org: string, requestId: string) {
    const token = (await createMcpToken({ userId: user.userId, organizationId: org }, "t")).token;
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_factory_request", arguments: { requestId } },
        }),
      }),
    );
    return ((await res.json()) as any).result.structuredContent;
  }

  it("a note trigger's request hides the note from viewers who cannot read it (HTTP list/get, MCP, draft, filename)", async () => {
    const f = await fixture();
    const pub = await http(f.owner, "POST", `/factories/${f.factoryId}/recipes`, {
      instructions: "Summarise.",
      sourceSelector: { docIds: [f.alpha] },
      outputTemplate: "# {{factory}}\n\nAbout: {{inputs.title}}\n",
      pin: true,
    });
    expect(pub.status, JSON.stringify(pub.body)).toBe(201);
    const t = await addTrigger(f, "note_created", { folderId: f.projects, inputs: { lane: "intake" } });
    const secret = await seedNote(f.vault, f.projects, "Projects/Acquisition plan.md", f.owner.userId);
    await seedDeny(f.org, "file", secret, f.member.userId);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(1);
    const [req] = await requestsOf(t.id);

    const leaks = (x: unknown) => {
      const j = JSON.stringify(x);
      return j.includes(secret) || j.includes("Acquisition");
    };
    // HTTP list + get, and MCP, for the member: redacted.
    const list = await http(f.member, "GET", `/factories/${f.factoryId}/requests`);
    const mine = list.body.requests.find((r: { id: string }) => r.id === req.id);
    expect(mine).toMatchObject({ inputs: { lane: "intake" }, inputsRedacted: true, idempotencyKey: null, triggerId: t.id });
    expect(leaks(list.body)).toBe(false);
    const got = await http(f.member, "GET", `/factories/${f.factoryId}/requests/${req.id}`);
    expect(got.body.request.inputsRedacted).toBe(true);
    expect(leaks(got.body)).toBe(false);
    const viaMcp = await mcpGetRequest(f.member, f.org, req.id);
    expect(viaMcp.request.inputsRedacted).toBe(true);
    expect(leaks(viaMcp)).toBe(false);
    // The owner (who can read it) sees it in full.
    const own = await http(f.owner, "GET", `/factories/${f.factoryId}/requests/${req.id}`);
    expect(own.body.request).toMatchObject({ inputsRedacted: false, inputs: { docId: secret, title: "Projects/Acquisition plan.md" } });
    expect((await mcpGetRequest(f.owner, f.org, req.id)).request.inputs.docId).toBe(secret);

    // The draft carries the title, so it is gated on the note as well.
    const worker = createFactoryWorker({ docWriter, workerId: "w-leak", heartbeat: false });
    expect(await worker.runOnce()).toBe("draft_ready");
    const ownerTrace = (await http(f.owner, "GET", `/factories/${f.factoryId}/requests/${req.id}`)).body;
    expect(ownerTrace.draft.content).toContain("Acquisition");
    const memberTrace = (await http(f.member, "GET", `/factories/${f.factoryId}/requests/${req.id}`)).body;
    expect(memberTrace.draft).toMatchObject({ content: null, restricted: true });
    expect(leaks(memberTrace)).toBe(false);
    expect(leaks(await mcpGetRequest(f.member, f.org, req.id))).toBe(false);

    // A reviewer who cannot read the note cannot approve the draft built on it.
    await seedDeny(f.org, "file", secret, f.admin.userId);
    const refused = await http(f.admin, "POST", `/factories/${f.factoryId}/requests/${req.id}/reviews`, {
      decision: "approve",
      expectedRevision: ownerTrace.draft.revision,
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("sources_restricted");
    // Published under a neutral name, never the source note's title.
    const approved = await http(f.owner, "POST", `/factories/${f.factoryId}/requests/${req.id}/reviews`, {
      decision: "approve",
      expectedRevision: ownerTrace.draft.revision,
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    const { rows } = await pool.query("SELECT rel_path FROM factory_receipts WHERE request_id = $1", [req.id]);
    expect(rows[0].rel_path).toMatch(/^Updates\/Weekly update \d{4}-\d{2}-\d{2} \(/);
    expect(rows[0].rel_path).not.toContain("Acquisition");
  });

  it("re-scoping someone else's trigger makes the caller its creator, so nothing they cannot read gets out", async () => {
    const f = await fixture();
    const secretFolder = await seedFolder(f.vault, null, "Board", "Board", f.owner.userId);
    await seedDeny(f.org, "folder", secretFolder, f.admin.userId);
    const t = await addTrigger(f, "note_created", { folderId: f.projects });
    expect((await trigger(t.id)).created_by).toBe(f.owner.userId);
    // Toggling alone keeps the creator.
    const off = await http(f.admin, "PATCH", `/factories/${f.factoryId}/triggers/${t.id}`, { enabled: true });
    expect(off.body.trigger.createdBy).toBe(f.owner.userId);
    // The admin points the owner's trigger at a folder only the owner reads.
    const moved = await http(f.admin, "PATCH", `/factories/${f.factoryId}/triggers/${t.id}`, {
      config: { folderId: secretFolder },
    });
    expect(moved.status).toBe(200);
    expect(moved.body.trigger.createdBy).toBe(f.admin.userId);
    await seedNote(f.vault, secretFolder, "Board/Minutes.md", f.owner.userId);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(0);
    expect(await requestsOf(t.id)).toHaveLength(0);
  });

  it("a manager who cannot submit cannot create, re-scope or fire a trigger", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "0 * * * *" });
    await seedDeny(f.org, "folder", f.updates, f.admin.userId);
    const base = `/factories/${f.factoryId}/triggers`;
    const create = await http(f.admin, "POST", base, { kind: "schedule", config: { cron: "0 * * * *" } });
    expect(create.status).toBe(403);
    expect(create.body.code).toBe("not_submitter");
    const patch = await http(f.admin, "PATCH", `${base}/${t.id}`, { config: { cron: "5 * * * *" } });
    expect(patch.status).toBe(403);
    expect(patch.body.code).toBe("not_submitter");
    const fire = await http(f.admin, "POST", `${base}/${t.id}/fire`);
    expect(fire.status).toBe(403);
    expect(await requestsOf(t.id)).toHaveLength(0);
  });

  it("a long doc id is hashed into the key, and one note's failure does not stall the trigger", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_created", { folderId: f.projects });
    const longId = "n".repeat(150);
    await seedNote(f.vault, f.projects, "Projects/Long.md", f.owner.userId, longId);
    // An id too long for an input value (> 4096): its submit is refused.
    const hugeId = "h".repeat(5000);
    await seedNote(f.vault, f.projects, "Projects/Huge.md", f.owner.userId, hugeId);
    const after = await seedNote(f.vault, f.projects, "Projects/After.md", f.owner.userId);
    await pool.query("UPDATE notes SET created_at = created_at + interval '1 millisecond' WHERE id = $1", [after]);
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(2);
    const reqs = await requestsOf(t.id);
    expect(reqs.map((r) => r.inputs.docId).sort()).toEqual([after, longId].sort());
    for (const r of reqs) expect(r.idempotency_key.length).toBeLessThanOrEqual(200);
    const row = await trigger(t.id);
    expect(row.last_error).toBe("submit_failed:invalid_inputs");
    expect(row.watermark_id).toBe(after);
    // The next tick does not retry the refused note.
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(0);
  });

  it("note_created's watermark keeps microseconds: many notes in one millisecond are not handed back", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_created", {});
    const ids: string[] = [];
    for (let i = 0; i < TRIGGER_MAX_PER_TICK + 5; i++) ids.push(await seedNote(f.vault, f.projects, `Projects/M${i}.md`, f.owner.userId));
    // All in the same millisecond, distinct microseconds.
    await pool.query(
      `UPDATE notes SET created_at = (now() + interval '1 second') + make_interval(secs => (array_position($1::text[], id))::float / 1e6)
        WHERE id = ANY($1::text[])`,
      [ids],
    );
    const at = new Date(Date.now() + 2 * MIN);
    expect((await runTriggerTick(pool, { now: at })).created).toBe(TRIGGER_MAX_PER_TICK);
    expect((await runTriggerTick(pool, { now: at })).created).toBe(5);
    expect((await runTriggerTick(pool, { now: at })).created).toBe(0);
    expect(new Set((await requestsOf(t.id)).map((r) => r.inputs.docId)).size).toBe(ids.length);
  });

  it("caps triggers per factory and reserves input slots for note events", async () => {
    const f = await fixture();
    const base = `/factories/${f.factoryId}/triggers`;
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    const tooMany = await http(f.owner, "POST", base, { kind: "note_stale", config: { inputs: many(30) } });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe("invalid_inputs");
    expect((await http(f.owner, "POST", base, { kind: "note_created", config: { inputs: many(31) } })).status).toBe(400);
    expect((await http(f.owner, "POST", base, { kind: "note_stale", config: { inputs: many(29) } })).status).toBe(201);
    expect((await http(f.owner, "POST", base, { kind: "note_created", config: { inputs: many(30) } })).status).toBe(201);
    expect((await http(f.owner, "POST", base, { kind: "schedule", config: { cron: "0 0 * * *", inputs: many(32) } })).status).toBe(201);
    for (let i = 3; i < MAX_TRIGGERS_PER_FACTORY; i++) {
      expect((await http(f.owner, "POST", base, { kind: "schedule", config: { cron: "0 0 * * *" } })).status).toBe(201);
    }
    const over = await http(f.owner, "POST", base, { kind: "schedule", config: { cron: "0 0 * * *" } });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe("trigger_limit");
  });

  it("note_stale skips the factory's own output folder", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "note_stale", {});
    const out = await seedNote(f.vault, f.updates, "Updates/Old output.md", f.owner.userId);
    const src = await seedNote(f.vault, f.misc, "Misc/Old source.md", f.owner.userId);
    for (const d of [out, src, f.alpha]) await backdate(d, 40);
    await http(f.owner, "PUT", `/orgs/${f.org}/governance`, policy(30));
    await runTriggerTick();
    const docs = (await requestsOf(t.id)).map((r) => r.inputs.docId).sort();
    expect(docs).toEqual([src, f.alpha].sort());
  });

  it("a trigger of another factory is 404 under this one", async () => {
    const f = await fixture();
    const other = await http(f.owner, "POST", "/factories", {
      vaultId: f.vault,
      name: "Other",
      outputFolderId: f.updates,
      recipe: { instructions: "x", sourceSelector: { docIds: [f.alpha] }, outputTemplate: "# x\n" },
    });
    const otherId = other.body.factory.id;
    const r = await http(f.owner, "POST", `/factories/${otherId}/triggers`, { kind: "schedule", config: { cron: "0 0 * * *" } });
    const tid = r.body.trigger.id;
    for (const [m, p] of [
      ["PATCH", `/factories/${f.factoryId}/triggers/${tid}`],
      ["DELETE", `/factories/${f.factoryId}/triggers/${tid}`],
      ["POST", `/factories/${f.factoryId}/triggers/${tid}/fire`],
    ] as const) {
      expect((await http(f.owner, m, p, { enabled: false })).status, m).toBe(404);
    }
    expect((await trigger(tid)).enabled).toBe(true);
  });

  it("a stale schedule run never overwrites a window someone else moved (compare-and-set)", async () => {
    const f = await fixture();
    const t = await addTrigger(f, "schedule", { cron: "*/5 * * * *" });
    await setDue(t.id, new Date(Date.now() - MIN));
    const stale = await trigger(t.id);
    await runTrigger(stale);
    // Meanwhile the window is moved (e.g. a config change) far ahead.
    const moved = new Date(Date.now() + 30 * DAY);
    await setDue(t.id, moved);
    await runTrigger(stale);
    expect((await trigger(t.id)).next_fire_at!.toISOString()).toBe(moved.toISOString());
    expect(await requestsOf(t.id)).toHaveLength(1);
  });

  it("re-enabling a trigger restarts it from now", async () => {
    const f = await fixture();
    const sched = await addTrigger(f, "schedule", { cron: "0 0 1 1 *" });
    const created = await addTrigger(f, "note_created", { folderId: f.projects });
    for (const t of [sched, created]) {
      await http(f.owner, "PATCH", `/factories/${f.factoryId}/triggers/${t.id}`, { enabled: false });
    }
    await setDue(sched.id, new Date(Date.now() - 60 * MIN));
    await seedNote(f.vault, f.projects, "Projects/While off.md", f.owner.userId);
    await pool.query("UPDATE notes SET created_at = now() - interval '1 second' WHERE rel_path = 'Projects/While off.md'");
    for (const t of [sched, created]) {
      await http(f.owner, "PATCH", `/factories/${f.factoryId}/triggers/${t.id}`, { enabled: true });
    }
    expect((await trigger(sched.id)).next_fire_at!.getTime()).toBeGreaterThan(Date.now());
    expect((await runTriggerTick(pool, { now: later() })).created).toBe(0);
  });
});

describe("trigger follow-ups", () => {
  it("requestView redacts a note-trigger request's event inputs unless the caller checked", () => {
    const row = {
      id: "r1",
      factory_id: "f1",
      status: "queued",
      submitted_by: "u1",
      submitted_via: "trigger",
      trigger_id: "t1",
      trigger_doc_id: "d1",
      idempotency_key: "trigger:t1:abc:2026",
      inputs: { mode: "refresh", docId: "d1", title: "Secret.md", reasons: "no_edit" },
    } as any;
    const hidden = requestView(row) as any;
    expect(hidden.inputs).toEqual({ mode: "refresh" });
    expect(hidden.inputsRedacted).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("Secret.md");
    const shown = requestView(row, { triggerDocVisible: true }) as any;
    expect(shown.inputs.title).toBe("Secret.md");
  });
});

