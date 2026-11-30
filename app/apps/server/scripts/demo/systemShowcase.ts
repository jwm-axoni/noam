import { pool } from "../../src/db/pool.js";
import { fingerprintOf, type ProblemLevel } from "../../src/system/problems.js";
import { storageNow } from "../../src/system/stats.js";

/**
 * Settings › System for the demo (migration 056): 29 days of vital-sign
 * samples ending yesterday (today's come from the running server), a few
 * grouped problems and a month of admin changes, so every tab has data on the
 * preview. Storage history grows toward the database's real size today, so
 * the chart and the live Storage card agree. Deterministic.
 */
export async function seedSystemShowcase(input: { orgId: string; ownerId: string; userIds: string[]; names: string[] }): Promise<void> {
  const { orgId } = input;
  let seed = 11;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const now = Date.now();
  const DAY = 86_400_000;

  // ── samples, every 2 hours, CPU busier on weekday mornings ───────────────
  // A reseed replaces what an earlier run wrote (these tables are the server's, not the org's).
  await pool.query(`DELETE FROM system_samples WHERE run_id = 'demo'`);
  const s = await storageNow();
  const GB = 1024 ** 3;
  const samples: unknown[][] = [];
  for (let back = 29; back >= 1; back--) {
    const growth = 0.86 + (0.14 * (29 - back)) / 29;
    for (let h = 0; h < 24; h += 2) {
      const at = new Date(now - back * DAY);
      at.setUTCHours(h, Math.floor(rand() * 60), 0, 0);
      const weekend = at.getUTCDay() === 0 || at.getUTCDay() === 6;
      const busy = h >= 13 && h <= 21 ? 1 : 0.35;
      const cpu = Math.min(95, (weekend ? 6 : 14) + busy * (weekend ? 8 : 22) + rand() * 10 + (back === 5 && h === 14 ? 30 : 0));
      samples.push([
        "demo",
        at.toISOString(),
        Math.round(cpu * 10) / 10,
        4,
        Math.round((0.9 + rand() * 0.3) * GB),
        Math.round((0.35 + rand() * 0.1) * GB),
        Math.round((0.9 + rand() * 0.3) * GB),
        2 * GB,
        Math.round(s.dbBytes * growth),
        Math.round(s.filesBytes * growth),
        Math.round(s.historyBytes * growth),
        Math.floor(rand() * (weekend ? 3 : 12)),
      ]);
    }
  }
  for (let i = 0; i < samples.length; i += 200) {
    const chunk = samples.slice(i, i + 200);
    const values = chunk.map((_, j) => `(${Array.from({ length: 12 }, (_, k) => `$${j * 12 + k + 1}`).join(", ")})`).join(", ");
    await pool.query(
      `INSERT INTO system_samples (run_id, taken_at, cpu_pct, cpu_cores, rss_bytes, heap_used_bytes, mem_used_bytes, mem_limit_bytes,
                                   db_bytes, files_bytes, history_bytes, live_connections) VALUES ${values}`,
      chunk.flat(),
    );
  }

  // ── problems, grouped as the server groups them ──────────────────────────
  const problems: { level: ProblemLevel; area: string; message: string; perDay: number[]; detail: Record<string, unknown> }[] = [
    {
      level: "error",
      area: "email",
      message: "send failed: mail server timed out",
      perDay: [14, 0, 2, 0, 0, 1, 0],
      detail: { err: { code: "ETIMEDOUT" } },
    },
    {
      level: "error",
      area: "vault-channel",
      message: "update rejected: page is over 10 MB",
      perDay: [0, 1, 0, 0, 1, 0, 0],
      detail: {},
    },
    {
      level: "warning",
      area: "sso",
      message: "Sign-in provider answered slowly (over 3 s)",
      perDay: [3, 5, 2, 4, 0, 0, 6],
      detail: {},
    },
    {
      level: "warning",
      area: "sources",
      message: "import skipped 2 files it could not read",
      perDay: [0, 0, 1, 0, 0, 0, 0],
      detail: {},
    },
    {
      level: "crash",
      area: "crash",
      message: "The server stopped without shutting down, probably ran out of memory (last seen at 91% of its memory limit).",
      perDay: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      detail: {},
    },
  ];
  for (const p of problems) {
    const fp = fingerprintOf(p.level, p.area, p.message);
    await pool.query(`DELETE FROM system_problems WHERE fingerprint = $1`, [fp]);
    const days = p.perDay.map((n, back) => ({ n, day: new Date(now - back * DAY).toISOString().slice(0, 10), back })).filter((d) => d.n > 0);
    const total = days.reduce((a, d) => a + d.n, 0);
    const first = new Date(now - days[days.length - 1].back * DAY);
    first.setUTCHours(8, 2, 0, 0);
    const last = new Date(now - days[0].back * DAY - (days[0].back === 0 ? 11 * 60_000 : 0));
    await pool.query(
      `INSERT INTO system_problems (fingerprint, level, area, message, count, first_seen, last_seen, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) `,
      [fp, p.level, p.area, p.message, total, first.toISOString(), last.toISOString(), JSON.stringify(p.detail)],
    );
    for (const d of days) {
      await pool.query(
        `INSERT INTO system_problem_days (fingerprint, day, count) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [fp, d.day, d.n],
      );
    }
  }

  // ── admin changes, newest first, as the routes word them ─────────────────
  const person = (i: number) => ({ id: input.userIds[i % input.userIds.length] ?? input.ownerId, name: input.names[i % input.names.length] ?? "Demo Owner" });
  const rows: { back: number; at?: string; actor: { kind: string; id: string | null; name: string }; area: string; action: string; summary: string }[] = [
    { back: 0, at: "14:14", actor: { kind: "user", ...person(0) }, area: "sign_in", action: "scim_token.create", summary: "Created directory sync (SCIM) token “Okta”" },
    { back: 0, at: "11:02", actor: { kind: "user", ...person(1) }, area: "permissions", action: "team_access.set", summary: "Made the folder “Finance” private" },
    { back: 0, at: "09:30", actor: { kind: "user", ...person(2) }, area: "tokens", action: "agent_token.create", summary: "Created agent token “Support bot” (read only)" },
    { back: 1, at: "16:40", actor: { kind: "user", ...person(0) }, area: "members", action: "member.role", summary: `Changed ${person(3).name} from Member to Admin` },
    { back: 1, at: "10:05", actor: { kind: "user", ...person(1) }, area: "verification", action: "page_rule.set", summary: "Set “Expense reimbursement” to be re-checked every 90 days" },
    { back: 2, at: "07:15", actor: { kind: "directory", id: null, name: "Directory sync" }, area: "members", action: "scim.deactivate", summary: "Removed 3 people who left the company" },
    { back: 3, at: "15:20", actor: { kind: "user", ...person(2) }, area: "egress", action: "egress_allowlist.set", summary: "Added the tool “api.example.com” to the egress allowlist" },
    { back: 3, at: "12:00", actor: { kind: "user", ...person(0) }, area: "sharing", action: "public_link.revoke", summary: "Revoked the public link on “Q3 roadmap”" },
    { back: 6, at: "09:10", actor: { kind: "user", ...person(0) }, area: "settings", action: "features.set", summary: "Changed which features people see" },
    { back: 12, at: "13:45", actor: { kind: "user", ...person(1) }, area: "groups", action: "stewards.set", summary: `Set the stewards of “People” to ${person(1).name}` },
  ];
  // Oldest first, so ids rise with time (the log reads newest first by id).
  for (const r of [...rows].reverse()) {
    const d = new Date(now - r.back * DAY);
    const [hh, mm] = (r.at ?? "12:00").split(":").map(Number);
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() > now) d.setTime(now - 60_000 * (rows.indexOf(r) + 1));
    await pool.query(
      `INSERT INTO admin_audit (org_id, at, actor_kind, actor_id, actor_name, area, action, summary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orgId, d.toISOString(), r.actor.kind, r.actor.id, r.actor.name, r.area, r.action, r.summary],
    );
  }
}
