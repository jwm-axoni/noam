import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import type { PresenceState } from "./vault-protocol.js";

/**
 * Presence for AGENT writes (migration 041 follow-through).
 *
 * An agent holds no vault-channel socket, so nothing ever announced it: its
 * edits landed live but its chip never showed. Every content write already
 * reaches one place with a server-resolved actor (`noteEdited` in
 * `src/index.ts`, fed by both the doc writer's detached path and Hocuspocus's
 * `onChange`), so this hangs off that: when the actor's participant is a LIVE
 * AGENT row, publish one presence frame for it on the doc's collection, with
 * `participantId`, `name` and `color` read from the REGISTRY — the same
 * stamping a human's frames get from the vault channel. Nothing in the request
 * or the Yjs payload is consulted.
 *
 * The frame's `userId` is the agent presence key `agent:<participantId>` and
 * it carries no `connId`, so the revoke/deactivate `gone` frame
 * (`VaultChannel.publishParticipantGone`, same key, no `connId`) retracts it.
 * Receivers already show a presence frame only for a doc they can read.
 *
 * Throttled per (collection, participant, doc) to one frame per
 * `minIntervalMs` (default 10 s, the client heartbeat), so a burst of edits is
 * one frame and a long session keeps the chip from decaying. Participant kind
 * lookups are cached briefly, because this runs on every human keystroke too
 * and must not cost them a query each.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface AgentPresenceDeps {
  publish: (vaultId: string, frame: PresenceState) => void | Promise<void>;
  db?: Queryable;
  minIntervalMs?: number;
  cacheMs?: number;
  now?: () => number;
}

export interface AgentPresence {
  /** An edit landed on (vaultId, docId) attributed to `participantId`. */
  touch(vaultId: string, docId: string, participantId: string | null | undefined): Promise<void>;
  /** Forget a participant's throttle + cache entries (after a revoke). */
  forget(participantId: string): void;
}

interface Row {
  kind: "human" | "agent";
  live: boolean;
  name: string;
  color: string;
  organizationId: string;
}

export function createAgentPresence(deps: AgentPresenceDeps): AgentPresence {
  const db = deps.db ?? defaultPool;
  const minInterval = deps.minIntervalMs ?? 10_000;
  const cacheMs = deps.cacheMs ?? 30_000;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; row: Row | null }>();
  const lastSent = new Map<string, number>();

  async function lookup(participantId: string): Promise<Row | null> {
    const hit = cache.get(participantId);
    if (hit && now() - hit.at < cacheMs) return hit.row;
    const { rows } = await db.query<{
      kind: "human" | "agent";
      deactivated_at: Date | null;
      display_name: string;
      color: string;
      organization_id: string;
    }>(
      "SELECT kind, deactivated_at, display_name, color, organization_id FROM participants WHERE id = $1",
      [participantId],
    );
    const r = rows[0];
    const row: Row | null = r
      ? {
          kind: r.kind,
          live: r.deactivated_at === null,
          name: r.display_name,
          color: r.color,
          organizationId: r.organization_id,
        }
      : null;
    cache.set(participantId, { at: now(), row });
    return row;
  }

  return {
    async touch(vaultId, docId, participantId) {
      if (!participantId) return;
      const row = await lookup(participantId);
      if (!row || row.kind !== "agent") return;
      // Never trust a cached "live" for the frame itself: re-read a live agent
      // once per frame we would send, so a deactivation is never announced back.
      const key = `${vaultId}\u0000${participantId}\u0000${docId}`;
      const last = lastSent.get(key);
      if (last !== undefined && now() - last < minInterval) return;
      cache.delete(participantId);
      const fresh = await lookup(participantId);
      if (!fresh || fresh.kind !== "agent" || !fresh.live) return;
      const { rows: v } = await db.query<{ organization_id: string }>(
        "SELECT organization_id FROM vaults WHERE id = $1",
        [vaultId],
      );
      if (v[0]?.organization_id !== fresh.organizationId) return;
      lastSent.set(key, now());
      await deps.publish(vaultId, {
        userId: `agent:${participantId}`,
        participantId,
        docId,
        name: fresh.name,
        color: fresh.color,
        status: "online",
      });
    },
    forget(participantId) {
      cache.delete(participantId);
      for (const k of lastSent.keys()) if (k.includes(`\u0000${participantId}\u0000`)) lastSent.delete(k);
    },
  };
}
