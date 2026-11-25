import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import {
  assertEgressAllowed,
  BUILTIN_GENERATORS,
  resolveGenerator,
  type FactoryGenerator,
} from "./generator.js";
import { sweepPendingPublications } from "./review.js";
import { readFactorySources, runAsIsLive, RUN_AS_INACTIVE_MESSAGE, SourceReadError } from "./sources.js";
import { getFactory, getRecipe, pinnedVersion } from "./store.js";

/**
 * The factory worker: an in-process loop that drains `factory_requests`.
 * Optional (`FACTORY_WORKER=on|off`); any number may run, on one instance or
 * many, against one queue.
 *
 * LEASE MODEL. A claim is one transaction: `SELECT … FOR UPDATE SKIP LOCKED` on
 * the oldest claimable request (queued, or running with an EXPIRED lease, in an
 * ACTIVE factory, with attempts left), then `attempt_count + 1`, a lease
 * (`lease_owner`, `lease_expires_at = now() + FACTORY_LEASE_SECONDS`) and a new
 * `factory_attempts` row. Taking over an expired lease marks the previous
 * attempt `abandoned`. A heartbeat renews the lease while an attempt runs, so
 * only a worker that has stopped (crashed, killed, partitioned) loses it.
 *
 * FENCING. `attempt_count` is the fencing token. Every write an attempt makes —
 * its sources, its draft, its failure — happens in a transaction that first
 * re-reads the request `FOR UPDATE` and proceeds only if it is still `running`
 * with THIS attempt number and THIS worker as `lease_owner`. A worker that lost
 * its lease (its request was taken over, cancelled or paused out from under it)
 * therefore writes nothing, however late it wakes up. Together with the unique
 * draft per request, a retry never duplicates a draft; publication is a
 * separate, reviewer-driven step that is itself exactly-once (review.ts).
 *
 * PAUSE. A paused factory's requests are never claimed (they stay queued). An
 * attempt already running finishes its current step and, at the draft write,
 * sees the pause, writes no draft and puts the request back in the queue (the
 * stopped attempt is recorded as `paused` and does not use up an attempt).
 *
 * A request is bound to a recipe version at its FIRST claim (the factory's pin
 * at that moment) and keeps it across retries.
 */

export type RunOutcome =
  | "idle"
  | "draft_ready"
  | "paused"
  | "requeued"
  | "failed"
  | "lost_lease"
  | "killed";

export interface FactoryWorkerHooks {
  /** Test seam: runs after the sources are recorded and before generation. */
  afterSourcesRead?: (info: { requestId: string; attemptNumber: number; workerId: string }) =>
    | Promise<void>
    | void;
}

export interface FactoryWorkerOptions {
  docWriter: DocWriter;
  workerId?: string;
  leaseSeconds?: number;
  pollMs?: number;
  /** Renew the lease while an attempt runs (default true). */
  heartbeat?: boolean;
  generators?: readonly FactoryGenerator[];
  hooks?: FactoryWorkerHooks;
  /** Fired when a pending publication is finished by the sweep. */
  onRegistryChanged?: (vaultId: string) => void;
}

export interface FactoryWorker {
  readonly id: string;
  /** Claim and process at most one request. */
  runOnce(): Promise<RunOutcome>;
  /** Start the polling loop. */
  start(): void;
  /** Stop polling and wait for the in-flight attempt to finish. */
  stop(): Promise<void>;
  /**
   * Simulate a crash: stop polling, stop the heartbeat, and make the in-flight
   * attempt give up at its next step WITHOUT writing anything or releasing its
   * lease. Another worker takes the request over once the lease expires.
   */
  kill(): void;
}

class Killed extends Error {}
const LOST = Symbol("lost_lease");

interface Claim {
  requestId: string;
  factoryId: string;
  attemptNumber: number;
  attemptId: string;
  recipeVersion: number;
  inputs: Record<string, string>;
  createdAt: Date;
}

export function createFactoryWorker(opts: FactoryWorkerOptions): FactoryWorker {
  const id = opts.workerId ?? `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;
  const leaseSeconds = opts.leaseSeconds ?? config.factoryLeaseSeconds;
  const pollMs = opts.pollMs ?? config.factoryPollMs;
  const generators = opts.generators ?? BUILTIN_GENERATORS;
  let running = false;
  let killed = false;
  let loop: Promise<void> | null = null;
  let wake: (() => void) | null = null;
  const heartbeats = new Set<NodeJS.Timeout>();

  const checkKilled = () => {
    if (killed) throw new Killed();
  };

  /** Requests whose last attempt's lease ran out with no attempts left → failed. */
  async function failExhausted(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE factory_attempts a
            SET status = 'abandoned', finished_at = now(), error = 'lease expired'
           FROM factory_requests r
          WHERE a.request_id = r.id AND a.status = 'running' AND a.attempt_number = r.attempt_count
            AND r.status = 'running' AND r.lease_expires_at < now() AND r.attempt_count >= r.max_attempts`,
      );
      await client.query(
        `UPDATE factory_requests
            SET status = 'failed', last_error = 'The last attempt stopped without finishing (lease expired)',
                lease_owner = NULL, lease_expires_at = NULL, completed_at = now(), updated_at = now()
          WHERE status = 'running' AND lease_expires_at < now() AND attempt_count >= max_attempts`,
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function claim(): Promise<Claim | null> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{
        id: string;
        factory_id: string;
        attempt_count: number;
        recipe_version: number | null;
        inputs: Record<string, string>;
        created_at: Date;
      }>(
        `SELECT r.id, r.factory_id, r.attempt_count, r.recipe_version, r.inputs, r.created_at
           FROM factory_requests r
           JOIN factories f ON f.id = r.factory_id
          WHERE f.status = 'active'
            AND r.attempt_count < r.max_attempts
            AND (r.status = 'queued' OR (r.status = 'running' AND r.lease_expires_at < now()))
          ORDER BY r.created_at ASC, r.id ASC
          LIMIT 1
          FOR UPDATE OF r SKIP LOCKED`,
      );
      const row = rows[0];
      if (!row) {
        await client.query("COMMIT");
        return null;
      }
      const version = row.recipe_version ?? (await pinnedVersion(row.factory_id, client));
      if (version === null) {
        await client.query(
          `UPDATE factory_requests SET status = 'failed', last_error = 'No recipe version is pinned',
                  completed_at = now(), updated_at = now() WHERE id = $1`,
          [row.id],
        );
        await client.query("COMMIT");
        return null;
      }
      const attemptNumber = row.attempt_count + 1;
      // A takeover: whatever attempt still says `running` lost its lease.
      await client.query(
        `UPDATE factory_attempts SET status = 'abandoned', finished_at = now(),
                error = 'lease expired; taken over by another attempt'
          WHERE request_id = $1 AND status = 'running'`,
        [row.id],
      );
      await client.query(
        `UPDATE factory_requests
            SET status = 'running', attempt_count = $2, recipe_version = $3, lease_owner = $4,
                lease_expires_at = now() + make_interval(secs => $5), updated_at = now()
          WHERE id = $1`,
        [row.id, attemptNumber, version, id, leaseSeconds],
      );
      const { rows: att } = await client.query<{ id: string }>(
        `INSERT INTO factory_attempts (request_id, attempt_number, worker_id, recipe_version, lease_expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) RETURNING id`,
        [row.id, attemptNumber, id, version, leaseSeconds],
      );
      await client.query("COMMIT");
      return {
        requestId: row.id,
        factoryId: row.factory_id,
        attemptNumber,
        attemptId: att[0].id,
        recipeVersion: version,
        inputs: row.inputs,
        createdAt: new Date(row.created_at),
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Run `fn` only while this attempt still holds the request (see FENCING above). */
  async function fenced<T>(c: Claim, fn: (client: pg.PoolClient) => Promise<T>): Promise<T | typeof LOST> {
    checkKilled();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT 1 FROM factory_requests
          WHERE id = $1 AND status = 'running' AND attempt_count = $2 AND lease_owner = $3
          FOR UPDATE`,
        [c.requestId, c.attemptNumber, id],
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return LOST;
      }
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function renew(c: Claim, db: Pick<pg.Pool, "query"> = pool): Promise<boolean> {
    const { rowCount } = await db.query(
      `UPDATE factory_requests SET lease_expires_at = now() + make_interval(secs => $4)
        WHERE id = $1 AND status = 'running' AND attempt_count = $2 AND lease_owner = $3`,
      [c.requestId, c.attemptNumber, id, leaseSeconds],
    );
    if (rowCount) {
      await db.query(
        "UPDATE factory_attempts SET lease_expires_at = now() + make_interval(secs => $2) WHERE id = $1",
        [c.attemptId, leaseSeconds],
      );
    }
    return Boolean(rowCount);
  }

  async function recordFailure(c: Claim, err: unknown): Promise<RunOutcome> {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 2_000);
    const out = await fenced(c, async (client) => {
      await client.query(
        "UPDATE factory_attempts SET status = 'failed', error = $2, finished_at = now() WHERE id = $1",
        [c.attemptId, message],
      );
      const { rows } = await client.query<{ status: string }>(
        `UPDATE factory_requests
            SET status = CASE WHEN attempt_count >= max_attempts THEN 'failed' ELSE 'queued' END,
                completed_at = CASE WHEN attempt_count >= max_attempts THEN now() ELSE NULL END,
                last_error = $2, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE id = $1 RETURNING status`,
        [c.requestId, message],
      );
      return rows[0].status === "failed" ? ("failed" as const) : ("requeued" as const);
    });
    return out === LOST ? "lost_lease" : out;
  }

  async function processClaim(c: Claim): Promise<RunOutcome> {
    let lostByHeartbeat = false;
    let timer: NodeJS.Timeout | null = null;
    if (opts.heartbeat !== false) {
      timer = setInterval(() => {
        renew(c)
          .then((ok) => {
            if (!ok) lostByHeartbeat = true;
          })
          .catch((err) => console.error("[factory] lease renewal failed:", err));
      }, Math.max(50, (leaseSeconds * 1000) / 3));
      heartbeats.add(timer);
    }
    try {
      const factory = await getFactory(c.factoryId);
      if (!factory) throw new Error("The factory no longer exists");
      const recipe = await getRecipe(factory.id, c.recipeVersion);
      if (!recipe) throw new Error(`Recipe version ${c.recipeVersion} no longer exists`);
      const generator = resolveGenerator(recipe.generator, generators);
      assertEgressAllowed(generator);
      const { rows: folder } = await pool.query<{ path: string }>("SELECT path FROM folders WHERE id = $1", [
        factory.output_folder_id,
      ]);

      checkKilled();
      // Step 1: read every source as the factory OWNER, then record them.
      const { sources, skipped } = await readFactorySources({
        ownerUserId: factory.owner_user_id,
        runAsParticipantId: factory.run_as_participant_id,
        vaultId: factory.vault_id,
        outputFolderPath: folder[0]?.path ?? null,
        selector: recipe.source_selector,
        docWriter: opts.docWriter,
      });
      const recorded = await fenced(c, async (client) => {
        for (const [i, s] of sources.entries()) {
          await client.query(
            `INSERT INTO factory_sources
               (attempt_id, request_id, ordinal, doc_id, rel_path, title, revision,
                approval_status, approved_revision, used_text)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (attempt_id, doc_id) DO NOTHING`,
            [c.attemptId, c.requestId, i, s.docId, s.relPath, s.title, s.revision, s.approvalStatus, s.approvedRevision, s.usedText],
          );
        }
        // The count is written in the SAME transaction as the rows, so a reader
        // can tell "this attempt read zero sources" from "its rows are not
        // visible to me" (store.ts `draftSourceIds` fails closed on the latter).
        await client.query(
          `UPDATE factory_attempts
              SET step = 'sources_read', skipped_sources = $2,
                  source_count = (SELECT count(*)::int FROM factory_sources WHERE attempt_id = $1)
            WHERE id = $1`,
          [c.attemptId, skipped],
        );
        await renew(c, client);
        return true;
      });
      if (recorded === LOST) return "lost_lease";

      await opts.hooks?.afterSourcesRead?.({
        requestId: c.requestId,
        attemptNumber: c.attemptNumber,
        workerId: id,
      });
      checkKilled();

      // Step 2: generate.
      const markdown = await generator.generate({
        factory: { id: factory.id, name: factory.name },
        recipe: { version: recipe.version, instructions: recipe.instructions, outputTemplate: recipe.output_template },
        inputs: c.inputs,
        sources,
        requestedAt: c.createdAt,
      });
      if (lostByHeartbeat) return "lost_lease";

      // Step 3: the draft — unless the factory was paused meanwhile.
      const out = await fenced(c, async (client) => {
        const { rows: f } = await client.query<{ status: string }>(
          "SELECT status FROM factories WHERE id = $1 FOR SHARE",
          [factory.id],
        );
        if (f[0]?.status !== "active") {
          await client.query(
            "UPDATE factory_attempts SET status = 'paused', finished_at = now() WHERE id = $1",
            [c.attemptId],
          );
          await client.query(
            `UPDATE factory_requests
                SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
                    max_attempts = max_attempts + 1, updated_at = now()
              WHERE id = $1`,
            [c.requestId],
          );
          return "paused" as const;
        }
        // The run-as agent may have been deactivated while generation ran (the
        // source read only proved it live THEN). Re-check it in this
        // transaction, holding its row, so a draft is never attributed to a
        // dead agent: throwing rolls the draft back and takes the ordinary
        // failure path (`recordFailure`), whose retries fail at the source read
        // until the owner re-points or clears run-as.
        const runAs = factory.run_as_participant_id ?? null;
        if (runAs && !(await runAsIsLive(runAs, factory.vault_id, client, { lock: true }))) {
          throw new SourceReadError(RUN_AS_INACTIVE_MESSAGE);
        }
        await client.query(
          `INSERT INTO factory_drafts
             (id, request_id, attempt_id, recipe_version, generator, content, revision, run_as_participant_id)
           VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (request_id) DO NOTHING`,
          [
            c.requestId,
            c.attemptId,
            recipe.version,
            generator.id,
            markdown,
            revisionOf(markdown),
            runAs,
          ],
        );
        await client.query(
          "UPDATE factory_attempts SET status = 'succeeded', step = 'draft_written', finished_at = now() WHERE id = $1",
          [c.attemptId],
        );
        await client.query(
          `UPDATE factory_requests
              SET status = 'draft_ready', lease_owner = NULL, lease_expires_at = NULL,
                  last_error = NULL, updated_at = now()
            WHERE id = $1`,
          [c.requestId],
        );
        return "draft_ready" as const;
      });
      return out === LOST ? "lost_lease" : out;
    } catch (err) {
      if (err instanceof Killed) return "killed";
      try {
        return await recordFailure(c, err);
      } catch (inner) {
        if (inner instanceof Killed) return "killed";
        throw inner;
      }
    } finally {
      if (timer) {
        clearInterval(timer);
        heartbeats.delete(timer);
      }
    }
  }

  async function runOnce(): Promise<RunOutcome> {
    if (killed) return "killed";
    await failExhausted();
    const c = await claim();
    if (!c) return "idle";
    return processClaim(c);
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  }

  return {
    id,
    runOnce,
    start() {
      if (running || killed) return;
      running = true;
      loop = (async () => {
        while (running) {
          let busy = false;
          try {
            await sweepPendingPublications({
              docWriter: opts.docWriter,
              onRegistryChanged: opts.onRegistryChanged,
            });
            busy = (await runOnce()) !== "idle";
          } catch (err) {
            console.error("[factory] worker loop error:", err);
          }
          if (running && !busy) await sleep(pollMs);
        }
      })();
    },
    async stop() {
      running = false;
      wake?.();
      await loop;
      loop = null;
    },
    kill() {
      running = false;
      killed = true;
      for (const t of heartbeats) clearInterval(t);
      heartbeats.clear();
      wake?.();
    },
  };
}
