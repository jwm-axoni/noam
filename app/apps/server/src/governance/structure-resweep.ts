import { pool } from "../db/pool.js";
import { sweepOrg } from "./sweep.js";

/**
 * Re-sweep an org soon after its tree changes (a note or folder created, moved,
 * renamed or deleted), when it has a knowledge base.
 *
 * Inside a knowledge base, who reviews a page, and so who reads its live draft
 * when only reviewers write drafts, comes from the swept verdict
 * (`note_freshness.verifiers`), and a section's reviewers depend on where the
 * page sits (migration 061). Without this a page created in a section, or
 * moved between sections, kept its old reviewers until the next interval sweep
 * (`FRESHNESS_SWEEP_MINUTES`).
 *
 * Hung off `onRegistryChanged`, which every structural write already calls
 * (HTTP, MCP, connected sources). One sweep per org per `delayMs`; a change
 * during a sweep schedules one more after it. Errors are logged, never thrown.
 */
export interface StructureResweep {
  touch(vaultId: string): void;
  close(): Promise<void>;
}

export interface StructureResweepOptions {
  delayMs?: number;
  /** The org a vault belongs to, and whether it has a knowledge base. */
  orgToSweep?: (vaultId: string) => Promise<string | null>;
  sweep?: (orgId: string) => Promise<unknown>;
}

async function orgWithKnowledgeBase(vaultId: string): Promise<string | null> {
  const { rows } = await pool.query<{ org_id: string }>(
    `SELECT v.organization_id AS org_id FROM vaults v
      WHERE v.id = $1 AND EXISTS (SELECT 1 FROM knowledge_bases kb WHERE kb.org_id = v.organization_id)`,
    [vaultId],
  );
  return rows[0]?.org_id ?? null;
}

export function createStructureResweep(opts: StructureResweepOptions = {}): StructureResweep {
  const delayMs = opts.delayMs ?? 1500;
  const orgToSweep = opts.orgToSweep ?? orgWithKnowledgeBase;
  const sweep = opts.sweep ?? ((orgId: string) => sweepOrg(orgId));
  const timers = new Map<string, NodeJS.Timeout>();
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();
  let closed = false;

  const run = (orgId: string) => {
    timers.delete(orgId);
    const p = sweep(orgId)
      .then(() => undefined)
      .catch((err) => console.error("[governance] structure resweep failed", err))
      .finally(() => {
        running.delete(orgId);
        if (again.delete(orgId)) schedule(orgId);
      });
    running.set(orgId, p);
  };

  const schedule = (orgId: string) => {
    if (closed || timers.has(orgId)) return;
    if (running.has(orgId)) {
      again.add(orgId);
      return;
    }
    const t = setTimeout(() => run(orgId), delayMs);
    t.unref?.();
    timers.set(orgId, t);
  };

  return {
    touch(vaultId) {
      if (closed) return;
      orgToSweep(vaultId)
        .then((orgId) => {
          if (orgId) schedule(orgId);
        })
        .catch((err) => console.error("[governance] structure resweep lookup failed", err));
    },
    async close() {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      again.clear();
      await Promise.allSettled([...running.values()]);
    },
  };
}
