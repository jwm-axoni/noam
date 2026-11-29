import { pool } from "../../src/db/pool.js";

/**
 * Page and usage analytics for the demo (migration 055): 30 days of page views
 * spread over the showcase's people and pages, weekdays busier than weekends,
 * and helpful votes, so the Activity tab and Settings › Usage have data on the
 * preview. Deterministic: the same seed draws the same numbers.
 */
export async function seedAnalyticsShowcase(input: {
  vaultId: string;
  userIds: string[];
  docIdByPath: Map<string, string>;
}): Promise<void> {
  const { vaultId, docIdByPath } = input;
  const users = [...new Set(input.userIds)];
  if (users.length === 0 || docIdByPath.size === 0) return;
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const paths = [...docIdByPath.keys()].sort();
  // How popular each page is: a few pages most people read, a long tail.
  const weight = (p: string) =>
    p === "HR/Policies/Remote work.md" ? 0.55 : p.includes("Expense") ? 0.4 : p.includes("Onboarding") ? 0.35 : 0.04 + rand() * 0.12;
  const weights = new Map(paths.map((p) => [p, weight(p)]));
  const rows: [string, string, string, number, number][] = [];
  for (let back = 29; back >= 0; back--) {
    const date = new Date(Date.now() - back * 86_400_000);
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
    const day = date.toISOString().slice(0, 10);
    for (const u of users) {
      // Not everyone shows up every day.
      if (rand() > (weekend ? 0.15 : 0.7)) continue;
      for (const p of paths) {
        if (rand() < (weights.get(p) ?? 0) * (weekend ? 0.4 : 1) * 0.5) {
          rows.push([docIdByPath.get(p)!, u, day, 1 + Math.floor(rand() * 3), back]);
        }
      }
    }
  }
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const vaultParam = chunk.length * 5 + 1;
    const values = chunk
      .map((_, k) => {
        const b = k * 5;
        return `($${b + 1}, $${b + 2}, $${vaultParam}, $${b + 3}::date, $${b + 4}, now() - make_interval(days => $${b + 5}::int))`;
      })
      .join(", ");
    await pool.query(
      `INSERT INTO page_view_days (doc_id, user_id, vault_id, day, views, last_at) VALUES ${values}
       ON CONFLICT (doc_id, user_id, day) DO NOTHING`,
      [...chunk.flat(), vaultId],
    );
  }
  // Agent reads (the "Agent reads" tile and each page's "Agents read it N
  // times"): the showcase's agents reading the popular pages over MCP.
  const { rows: agents } = await pool.query<{ id: string; org: string }>(
    `SELECT p.id, p.organization_id AS org FROM participants p JOIN vaults v ON v.organization_id = p.organization_id
      WHERE v.id = $1 AND p.kind = 'agent' AND p.deactivated_at IS NULL ORDER BY p.id`,
    [vaultId],
  );
  const popular = paths.filter((p) => (weights.get(p) ?? 0) >= 0.35);
  if (agents.length > 0 && popular.length > 0) {
    for (let back = 29; back >= 0; back--) {
      const reads = Math.floor(rand() * 4);
      for (let k = 0; k < reads; k++) {
        const agent = agents[Math.floor(rand() * agents.length)];
        const doc = docIdByPath.get(popular[Math.floor(rand() * popular.length)])!;
        await pool.query(
          `INSERT INTO mcp_audit (participant_id, user_id, organization_id, tool, doc_id, at, outcome, bytes_out)
           VALUES ($1, $2, $3, 'read_note', $4, now() - make_interval(days => $5::int, hours => $6::int), 'ok', 2048)`,
          [agent.id, users[0], agent.org, doc, back, Math.floor(rand() * 8)],
        );
      }
    }
  }
  // Helpful votes: Remote work mostly yes with one note, Expense reimbursement
  // split enough to land under "Needs attention".
  const vote = async (path: string, yes: number, no: number, note?: string) => {
    const docId = docIdByPath.get(path);
    if (!docId) return;
    for (let k = 0; k < Math.min(users.length, yes + no); k++) {
      const helpful = k < yes;
      await pool.query(
        `INSERT INTO page_feedback (doc_id, user_id, vault_id, helpful, note, updated_at)
         VALUES ($1, $2, $3, $4, $5, now() - make_interval(hours => $6::int))
         ON CONFLICT (doc_id, user_id) DO NOTHING`,
        [docId, users[(k * 7 + 3) % users.length], vaultId, helpful, !helpful && k === yes && note ? note : null, 2 + k * 5],
      );
    }
  };
  await vote("HR/Policies/Remote work.md", Math.max(1, users.length - 2), 1, "It doesn't say whether the $600 covers a standing desk.");
  const expense = paths.find((p) => p.endsWith("/Expense reimbursement.md"));
  if (expense) await vote(expense, 3, 4, "Which receipts count for a home office claim?");
  const onboarding = paths.find((p) => p.includes("Onboarding"));
  if (onboarding) await vote(onboarding, 5, 0);
}
