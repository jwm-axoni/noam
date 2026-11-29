import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { config } from "../src/config.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { clearPendingProblems, detectCrashedRuns, flushProblems, noteProblem } from "../src/system/problems.js";
import { recordAdminAudit } from "../src/system/audit.js";
import { memoryDocWriter, testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
import { seedAgentParticipant, seedFolder, seedNote, seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Settings > System (migration 056): who sees server health, the problems log
 * and crash detection, /metrics auth, the append-only audit log and the rows
 * admin changes write, and the three read-only MCP tools.
 */

const app = createApp(testAppDeps({ docWriter: memoryDocWriter() }));

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* csv / ndjson */
  }
  return { status: res.status, body: json, text, headers: res.headers };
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

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@sys.test`);
  const admin = await signUp(`admin-${randomUUID()}@sys.test`);
  const member = await signUp(`member-${randomUUID()}@sys.test`);
  const outsider = await signUp(`outsider-${randomUUID()}@sys.test`);
  const org = await seedOrg("Example Team", `sys-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  return { owner, admin, member, outsider, org, vault };
}

const savedEmails = config.systemAdminEmails;
const savedToken = config.metricsToken;

beforeEach(async () => {
  await resetDb();
  clearPendingProblems();
});
afterEach(() => {
  (config as any).systemAdminEmails = savedEmails;
  (config as any).metricsToken = savedToken;
});

describe("who sees Settings > System", () => {
  it("owners and admins of a one-workspace server see everything; members and outsiders nothing", async () => {
    const f = await fixture();
    for (const u of [f.owner, f.admin]) {
      const a = await req(u, "GET", `/orgs/${f.org}/system/access`);
      expect(a.status).toBe(200);
      expect(a.body).toMatchObject({ serverWide: true });
      expect((await req(u, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(200);
    }
    expect((await req(f.member, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(403);
    expect((await req(f.member, "GET", `/orgs/${f.org}/system/audit`)).status).toBe(403);
    expect((await req(f.outsider, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(404);
    expect((await req(null, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(401);
  });

  it("with several workspaces and no list, server health is nobody's, the audit log stays the workspace's", async () => {
    const f = await fixture();
    const other = await seedOrg("Other", `sys-${randomUUID()}`);
    await seedMember(other, f.outsider.userId, "owner");
    const o = await req(f.owner, "GET", `/orgs/${f.org}/system/overview`);
    expect(o.status).toBe(403);
    expect(o.body.error).toBe("system_admin_required");
    expect((await req(f.owner, "GET", `/orgs/${f.org}/system/audit`)).status).toBe(200);
  });

  it("SYSTEM_ADMIN_EMAILS names who sees server health, still only through their own workspace", async () => {
    const f = await fixture();
    (config as any).systemAdminEmails = [f.admin.email.toLowerCase()];
    // Not verified yet: anyone could have registered the address first.
    expect((await req(f.admin, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(403);
    await pool.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [f.admin.userId]);
    expect((await req(f.admin, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(200);
    expect((await req(f.owner, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(403);
    // Named but a plain member: still refused.
    (config as any).systemAdminEmails = [f.member.email.toLowerCase()];
    await pool.query(`UPDATE "user" SET "emailVerified" = true WHERE id = $1`, [f.member.userId]);
    expect((await req(f.member, "GET", `/orgs/${f.org}/system/overview`)).status).toBe(403);
  });
});

describe("problems log", () => {
  it("groups repeats into one row with counts, and its support text holds no email or token", async () => {
    const f = await fixture();
    noteProblem("error", "email", "send failed for alex@example.com: timeout after 30000 ms", { token: "mcp_secretsecret123" });
    noteProblem("error", "email", "send failed for sam@example.org: timeout after 15000 ms");
    await flushProblems();
    const list = await req(f.owner, "GET", `/orgs/${f.org}/system/problems?days=7`);
    expect(list.status).toBe(200);
    const rows = list.body.problems.filter((p: any) => p.area === "email");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ level: "error", count: 2, where: "Email" });
    const one = await req(f.owner, "GET", `/orgs/${f.org}/system/problems/${rows[0].id}`);
    expect(one.status).toBe(200);
    expect(one.body.support).not.toMatch(/@example\./);
    expect(one.body.support).not.toContain("secretsecret");
    expect((await req(f.owner, "GET", `/orgs/${f.org}/system/problems?level=nope`)).status).toBe(400);
  });

  it("a crash's message is scrubbed before it is stored", async () => {
    const f = await fixture();
    noteProblem("crash", "crash", "connect failed: postgres://app:hunter2secret@db:5432/x for ops@example.com");
    await flushProblems();
    const list = await req(f.owner, "GET", `/orgs/${f.org}/system/problems?level=crash`);
    const text = JSON.stringify(list.body);
    expect(text).not.toContain("hunter2secret");
    expect(text).not.toContain("ops@example.com");
    const { rows } = await pool.query<{ message: string }>(`SELECT message FROM system_problems`);
    expect(rows[0].message).not.toContain("hunter2secret");
  });

  it("a run that stopped answering without a clean stop becomes a crash, reported once", async () => {
    const f = await fixture();
    const run = randomUUID();
    await pool.query(
      `INSERT INTO system_runs (id, started_at, last_seen_at, version, hostname, pid)
       VALUES ($1, now() - interval '1 hour', now() - interval '10 minutes', 'test', 'host', 1)`,
      [run],
    );
    await pool.query(
      `INSERT INTO system_samples (run_id, taken_at, cpu_pct, cpu_cores, rss_bytes, heap_used_bytes, mem_used_bytes, mem_limit_bytes, db_bytes, files_bytes, history_bytes, live_connections)
       VALUES ($1, now() - interval '11 minutes', 50, 2, 950, 100, 950, 1000, 1, 1, 1, 0)`,
      [run],
    );
    expect(await detectCrashedRuns()).toBe(1);
    expect(await detectCrashedRuns()).toBe(0);
    const list = await req(f.owner, "GET", `/orgs/${f.org}/system/problems?level=crash`);
    expect(list.body.problems).toHaveLength(1);
    expect(list.body.problems[0].title).toMatch(/memory/i);
  });
});

describe("/metrics", () => {
  it("needs a token; a minted one works until revoked, and the env token works too", async () => {
    const f = await fixture();
    const bare = await app.fetch(new Request("http://local/metrics"));
    expect(bare.status).toBe(401);
    const minted = await req(f.owner, "POST", `/orgs/${f.org}/system/metrics-tokens`, { name: "Grafana" });
    expect(minted.status).toBe(201);
    expect(minted.body.token).toMatch(/^nmx_/);
    const ok = await app.fetch(new Request("http://local/metrics", { headers: { authorization: `Bearer ${minted.body.token}` } }));
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(text).toContain("noam_up 1");
    expect(text).toContain("process_resident_memory_bytes");
    // The plaintext is never listed again.
    const mon = await req(f.owner, "GET", `/orgs/${f.org}/system/monitoring`);
    expect(JSON.stringify(mon.body)).not.toContain(minted.body.token);
    expect((await req(f.owner, "DELETE", `/orgs/${f.org}/system/metrics-tokens/${minted.body.id}`)).status).toBe(200);
    const after = await app.fetch(new Request("http://local/metrics", { headers: { authorization: `Bearer ${minted.body.token}` } }));
    expect(after.status).toBe(401);
    (config as any).metricsToken = "env-metrics-token-value";
    const env = await app.fetch(new Request("http://local/metrics", { headers: { authorization: "Bearer env-metrics-token-value" } }));
    expect(env.status).toBe(200);
    // A short METRICS_TOKEN is guessable, so it is never accepted.
    (config as any).metricsToken = "short";
    const short = await app.fetch(new Request("http://local/metrics", { headers: { authorization: "Bearer short" } }));
    expect(short.status).toBe(401);
    // A member cannot mint one.
    expect((await req(f.member, "POST", `/orgs/${f.org}/system/metrics-tokens`, {})).status).toBe(403);
  });
});

describe("audit log", () => {
  it("is append-only: no update, no delete of a recent row", async () => {
    const f = await fixture();
    await recordAdminAudit({
      orgId: f.org,
      actor: { kind: "system", id: null, name: "Noam" },
      area: "system",
      action: "test",
      summary: "A test row",
    });
    await expect(pool.query("UPDATE admin_audit SET summary = 'x'")).rejects.toThrow();
    await expect(pool.query("DELETE FROM admin_audit")).rejects.toThrow();
    await expect(pool.query("TRUNCATE admin_audit")).rejects.toThrow();
  });

  it("a share inside someone's My notes names no page and keeps no resource id", async () => {
    const f = await fixture();
    const space = await ensurePersonalSpace(f.vault, f.org, f.member.userId);
    if (!space.ok) throw new Error("no personal space");
    const note = await seedNote(f.vault, space.folderId, `${space.path}/Salary talk.md`, f.member.userId);
    const share = await req(f.member, "POST", `/shares`, {
      resourceType: "file",
      resourceId: note,
      principalType: "user",
      principalId: f.admin.userId,
      permission: "view",
    });
    expect(share.status).toBe(201);
    const log = await req(f.owner, "GET", `/orgs/${f.org}/system/audit`);
    const row = log.body.items.find((i: any) => i.action === "share.set");
    expect(row.summary).toContain("someone's My notes");
    expect(JSON.stringify(row)).not.toContain("Salary");
    expect(JSON.stringify(row)).not.toContain(note);
  });

  it("admin changes write a row in plain words, scoped to their workspace, with CSV", async () => {
    const f = await fixture();
    const role = await req(f.owner, "PATCH", `/orgs/${f.org}/members/${f.member.userId}`, { role: "admin" });
    expect(role.status).toBe(200);
    const folder = await seedFolder(f.vault, null, "HR", "HR", f.owner.userId);
    const share = await req(f.owner, "POST", `/shares`, {
      resourceType: "folder",
      resourceId: folder,
      principalType: "user",
      principalId: f.admin.userId,
      permission: "view",
    });
    expect(share.status).toBe(201);
    const log = await req(f.owner, "GET", `/orgs/${f.org}/system/audit?days=30`);
    expect(log.status).toBe(200);
    const actions = log.body.items.map((i: any) => i.action);
    expect(actions).toEqual(expect.arrayContaining(["member.role", "share.set"]));
    const shareRow = log.body.items.find((i: any) => i.action === "share.set");
    expect(shareRow.summary).toContain("“HR”");
    expect(shareRow.actor).toMatchObject({ kind: "user", id: f.owner.userId });
    const filtered = await req(f.owner, "GET", `/orgs/${f.org}/system/audit?area=members`);
    expect(filtered.body.items.every((i: any) => i.area === "members")).toBe(true);
    expect((await req(f.owner, "GET", `/orgs/${f.org}/system/audit?area=nope`)).status).toBe(400);
    const csv = await req(f.owner, "GET", `/orgs/${f.org}/system/audit.csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.text.split("\r\n")[0]).toContain("What changed");
    // Another workspace's admin sees none of it.
    const other = await seedOrg("Other", `sys-${randomUUID()}`);
    await seedMember(other, f.outsider.userId, "owner");
    const theirs = await req(f.outsider, "GET", `/orgs/${other}/system/audit`);
    expect(theirs.body.items).toEqual([]);
  });
});

describe("MCP tools", () => {
  it("an admin's own token reads all three; a member's and a folder-scoped agent's do not", async () => {
    const f = await fixture();
    const { token: admin } = await createMcpToken({ userId: f.owner.userId, organizationId: f.org }, "owner");
    const { token: member } = await createMcpToken({ userId: f.member.userId, organizationId: f.org }, "member");
    const health = await call(admin, "get_system_health");
    expect(health.isError, health.text).toBe(false);
    expect(health.data.status).toMatch(/healthy|attention|trouble/);
    expect((await call(admin, "list_system_problems", { days: 7 })).isError).toBe(false);
    expect((await call(admin, "list_admin_audit", { days: 7 })).isError).toBe(false);
    for (const name of ["get_system_health", "list_system_problems", "list_admin_audit"]) {
      expect((await call(member, name)).isError).toBe(true);
    }
    const folder = await seedFolder(f.vault, null, "Eng", "Eng", f.owner.userId);
    const agent = await seedAgentParticipant(f.org, "Scoped helper", f.owner.userId);
    const { token: scoped } = await createAgentToken({
      organizationId: f.org,
      mintedBy: f.owner.userId,
      participantId: agent,
      name: "scoped",
      scopes: [{ resourceType: "folder", resourceId: folder, permission: "view" }],
    });
    expect((await call(scoped, "list_admin_audit")).isError).toBe(true);
  });
});
