import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

/**
 * The Ask audit (`ask_audit`, migration 038) and the per-user rate limit that
 * counts it. Same shape as the MCP read budget (`audit/mcp-audit.ts`): the
 * budget is a COUNT of audit rows in a rolling window (so it holds across
 * instances), refusals for the budget itself never count, and one per-user
 * promise chain per process makes check → ask → record sequential, so N
 * parallel asks cannot all read the same pre-ask count.
 */

type Queryable = Pick<pg.Pool, "query">;

export type AskOutcome = "ok" | "refused" | "rate_limited" | "error";

export interface AskAuditEntry {
  orgId: string;
  userId: string;
  vaultId: string | null;
  docId: string | null;
  /** Notes whose text was sent to the model. */
  docIds: string[];
  model: string;
  outcome: AskOutcome;
  reason?: string | null;
  /** The "Your helper" style the ask was answered in (migration 050); never its text. */
  style?: string | null;
  questionChars: number;
  contextChars?: number;
  suggestions?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
}

const AUDIT_ID_CAP = 200;

export async function recordAsk(entry: AskAuditEntry, db: Queryable = defaultPool): Promise<void> {
  await db.query(
    `INSERT INTO ask_audit
       (org_id, user_id, vault_id, doc_id, doc_ids, model, outcome, reason,
        question_chars, context_chars, suggestions, input_tokens, output_tokens, style)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      entry.orgId,
      entry.userId,
      entry.vaultId,
      entry.docId,
      [...new Set(entry.docIds)].slice(0, AUDIT_ID_CAP),
      entry.model,
      entry.outcome,
      entry.reason ?? null,
      Math.max(0, Math.floor(entry.questionChars)),
      Math.max(0, Math.floor(entry.contextChars ?? 0)),
      Math.max(0, Math.floor(entry.suggestions ?? 0)),
      entry.inputTokens ?? null,
      entry.outputTokens ?? null,
      entry.style ?? null,
    ],
  );
}

export interface AskRateLimited {
  error: "rate_limited";
  limit: number;
  used: number;
  /** When the oldest counted ask leaves the window. */
  resetAt: string;
}

/** How many asks `userId` made in the last minute (every org; budget refusals excluded). */
async function asksInLastMinute(
  userId: string,
  db: Queryable,
): Promise<{ used: number; oldest: Date | null }> {
  const { rows } = await db.query<{ used: number; oldest: Date | null }>(
    `SELECT count(*)::int AS used, min(at) AS oldest FROM ask_audit
      WHERE user_id = $1 AND outcome <> 'rate_limited' AND at > now() - interval '1 minute'`,
    [userId],
  );
  return { used: rows[0]?.used ?? 0, oldest: rows[0]?.oldest ?? null };
}

/** Asks admitted on THIS process whose audit row is not written yet. */
const inFlight = new Map<string, number>();
const chains = new Map<string, Promise<unknown>>();

async function serialize<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(userId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const chain = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(userId, chain);
  try {
    return await run;
  } finally {
    if (chains.get(userId) === chain) chains.delete(userId);
  }
}

/**
 * Admit one ask for `userId`, or refuse it. The check runs under a per-user
 * chain and counts the user's audited asks in the last minute PLUS the ones
 * this process admitted that have not been audited yet, so parallel asks
 * cannot all pass on the same count while a model call is in flight. Only
 * the check is serialized, never the model call. The caller MUST `release()`
 * once the ask's audit row is written (or the ask is abandoned).
 */
export async function acquireAskSlot(
  userId: string,
  perMinute: number,
  db: Queryable = defaultPool,
): Promise<{ release: () => void } | AskRateLimited> {
  return serialize(userId, async () => {
    const { used, oldest } = await asksInLastMinute(userId, db);
    const pending = inFlight.get(userId) ?? 0;
    if (used + pending >= perMinute) {
      return {
        error: "rate_limited" as const,
        limit: perMinute,
        used: used + pending,
        resetAt: new Date((oldest ?? new Date()).getTime() + 60_000).toISOString(),
      };
    }
    inFlight.set(userId, pending + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const n = (inFlight.get(userId) ?? 1) - 1;
        if (n <= 0) inFlight.delete(userId);
        else inFlight.set(userId, n);
      },
    };
  });
}
