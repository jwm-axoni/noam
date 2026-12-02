import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { config } from "../config.js";
import { anyDocEmbeds } from "../permissions/http-gates.js";
import { ancestorFolderIds } from "../permissions/resolver.js";
import type { McpAuth } from "../mcp/tokens.js";

/**
 * Checks before data leaves (S3c; migration 033).
 *
 * A MANAGED folder (`managed_folders`) marks its subtree as content that must
 * not leave company control. This module is the one place that decides
 * whether managed content may go somewhere, and the one writer of the
 * append-only `egress_audit` table. It never decides who may READ: the
 * resolver and `vault-docs.ts` do not know managed folders exist, and every
 * caller here has already passed its ordinary permission check.
 *
 * The rules, by destination:
 *
 *  - `public_link` — refused for managed content, owners and admins included
 *    (the open web is outside the company). `/p/:token` also stops serving a
 *    note that is managed NOW, and its embedded attachments, so a link minted
 *    before the folder was marked dies with the marking.
 *  - `export`      — whole-note download (`http/routes/export.ts`: Markdown,
 *    Word, PDF, folder zips): owner/admin only for managed content, audited.
 *  - `share`       — a group/department/org grant on managed content: allowed
 *    to the space's owning department, else owner/admin only (audited).
 *  - `model:<n>` / `tool:<n>` — n must be on the org allowlist AND on every
 *    applicable space's own list when it has one (a space can only narrow).
 *    Applied to service-identity tokens, which declare their model at mint,
 *    to the Ask, and to the embedding worker's EXTERNAL embedder (action
 *    `embed`; the built-in model runs on the server and is not an egress).
 *
 * Moves (`managedMoveCheck`): a non-admin cannot move a note or folder out of
 * a managed space, nor move a folder that is or contains one (its contents
 * would inherit the destination's grants). Writes by an MCP credential
 * (`mcpWriteCheck`) are refused outside the managed spaces it touched in the
 * current RUN WINDOW (`egress_taint`, see below).
 *
 * Every refusal and every allowed egress of managed content writes one
 * `egress_audit` row.
 */

type Queryable = Pick<pg.Pool, "query">;

export type EgressPrincipal =
  | { kind: "user"; userId: string; organizationId: string }
  | { kind: "mcp"; auth: McpAuth }
  /**
   * The server acting on its own for a workspace, with no person or token
   * behind the call: the embedding worker (`index/embedding-worker.ts`) sending
   * page text to the embedding model its admin chose. Audited as `system`.
   */
  | { kind: "system"; organizationId: string; actor: "embedding_worker" };

export type EgressDestination =
  | { type: "public_link" }
  | { type: "export" }
  | { type: "share"; principalType: "group" | "org" | "user" | "agent"; principalId: string }
  | { type: "model"; name: string }
  | { type: "tool"; name: string };

export type EgressAction = "public_link" | "export" | "share" | "read" | "write" | "move" | "embed";

export type EgressDecision =
  | { allowed: true; managedDocIds: string[]; managedFolderIds: string[] }
  | { allowed: false; reason: string; managedDocIds: string[]; managedFolderIds: string[] };

/** A refusal an MCP tool or a route turns into `egress_blocked`. */
export class EgressBlockedError extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`egress_blocked: ${reason}`);
  }
}

/** The JSON body every HTTP refusal carries. */
export function egressBody(reason: string): { error: "egress_blocked"; reason: string } {
  return { error: "egress_blocked", reason };
}

function destinationString(d: EgressDestination): string {
  switch (d.type) {
    case "public_link":
    case "export":
      return d.type;
    case "share":
      return `share:${d.principalType}:${d.principalId}`;
    case "model":
      return `model:${d.name}`;
    case "tool":
      return `tool:${d.name}`;
  }
}

// ── managed lookups ─────────────────────────────────────────────────────────

interface ManagedRow {
  folderId: string;
  ownerGroupId: string | null;
  allowedModels: string[] | null;
  allowedTools: string[] | null;
}

async function managedRows(db: Queryable, folderIds: string[]): Promise<Map<string, ManagedRow>> {
  if (folderIds.length === 0) return new Map();
  const { rows } = await db.query<{
    folder_id: string;
    owner_group_id: string | null;
    allowed_models: string[] | null;
    allowed_tools: string[] | null;
  }>(
    `SELECT folder_id, owner_group_id, allowed_models, allowed_tools
       FROM managed_folders WHERE folder_id = ANY($1::text[])`,
    [folderIds],
  );
  return new Map(
    rows.map((r) => [
      r.folder_id,
      {
        folderId: r.folder_id,
        ownerGroupId: r.owner_group_id,
        allowedModels: r.allowed_models,
        allowedTools: r.allowed_tools,
      },
    ]),
  );
}

/** The managed folders among `folderId` and its ancestors (inclusive). */
export async function managedRootsOfFolder(
  folderId: string | null,
  db: Queryable = defaultPool,
): Promise<string[]> {
  const chain = await ancestorFolderIds(db, folderId);
  return [...(await managedRows(db, chain)).keys()];
}

/** For each doc (live note or file) the managed folders above it; unmanaged docs are absent. */
export async function managedRootsOfDocs(
  docIds: string[],
  db: Queryable = defaultPool,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (docIds.length === 0) return out;
  const { rows } = await db.query<{ doc_id: string; managed: string[] }>(
    `WITH RECURSIVE loc AS (
        SELECT id AS doc_id, folder_id FROM notes WHERE id = ANY($1::text[]) AND deleted_at IS NULL
        UNION ALL
        SELECT id, folder_id FROM files WHERE id = ANY($1::text[])
     ), chain AS (
        SELECT l.doc_id, f.id, f.parent_id FROM loc l JOIN folders f ON f.id = l.folder_id
        UNION ALL
        SELECT c.doc_id, f.id, f.parent_id FROM chain c JOIN folders f ON f.id = c.parent_id
     )
     SELECT c.doc_id, array_agg(DISTINCT m.folder_id) AS managed
       FROM chain c JOIN managed_folders m ON m.folder_id = c.id
      GROUP BY c.doc_id`,
    [docIds],
  );
  for (const r of rows) out.set(r.doc_id, r.managed);
  return out;
}

/** Every managed doc of one collection → its managed roots (one walk, in memory). */
export async function managedDocsInVault(
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<Map<string, string[]>> {
  const { rows: managed } = await db.query<{ folder_id: string }>(
    `SELECT m.folder_id FROM managed_folders m JOIN folders f ON f.id = m.folder_id
      WHERE f.vault_id = $1`,
    [vaultId],
  );
  const out = new Map<string, string[]>();
  if (managed.length === 0) return out;
  const marked = new Set(managed.map((m) => m.folder_id));
  const { rows: folders } = await db.query<{ id: string; parent_id: string | null }>(
    "SELECT id, parent_id FROM folders WHERE vault_id = $1",
    [vaultId],
  );
  const parent = new Map(folders.map((f) => [f.id, f.parent_id]));
  const rootsOf = new Map<string, string[]>();
  const roots = (folderId: string): string[] => {
    const hit = rootsOf.get(folderId);
    if (hit) return hit;
    const acc: string[] = [];
    const seen = new Set<string>();
    let cur: string | null = folderId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (marked.has(cur)) acc.push(cur);
      cur = parent.get(cur) ?? null;
    }
    rootsOf.set(folderId, acc);
    return acc;
  };
  const { rows: docs } = await db.query<{ id: string; folder_id: string }>(
    `SELECT id, folder_id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL AND folder_id IS NOT NULL
     UNION ALL
     SELECT id, folder_id FROM files WHERE vault_id = $1 AND folder_id IS NOT NULL`,
    [vaultId],
  );
  for (const d of docs) {
    const r = roots(d.folder_id);
    if (r.length > 0) out.set(d.id, r);
  }
  return out;
}

/** Managed folders in a folder's subtree, itself included. */
async function managedInSubtree(db: Queryable, folderId: string): Promise<string[]> {
  const { rows } = await db.query<{ folder_id: string }>(
    `WITH RECURSIVE sub AS (
        SELECT id FROM folders WHERE id = $1
        UNION ALL
        SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
     )
     SELECT m.folder_id FROM managed_folders m JOIN sub ON sub.id = m.folder_id`,
    [folderId],
  );
  return rows.map((r) => r.folder_id);
}

/**
 * Every managed folder a grant on this resource would reach, whether or not
 * any doc sits in it yet: a folder's own chain (it is, or sits in, a space)
 * plus its subtree (it contains one); a file's folder chain; for the vault
 * resource, every managed folder of the org. A share judged only by the docs
 * it reaches today would let an empty managed folder be shared out, and every
 * later draft in it would follow.
 */
export async function managedFoldersForResource(
  resourceType: "folder" | "file" | "vault",
  resourceId: string,
  db: Queryable = defaultPool,
): Promise<string[]> {
  if (resourceType === "vault") {
    const { rows } = await db.query<{ folder_id: string }>(
      `SELECT m.folder_id FROM managed_folders m
         JOIN folders f ON f.id = m.folder_id
         JOIN vaults v ON v.id = f.vault_id
        WHERE v.organization_id = $1`,
      [resourceId],
    );
    return rows.map((r) => r.folder_id);
  }
  if (resourceType === "file") {
    const { rows } = await db.query<{ folder_id: string | null }>(
      "SELECT folder_id FROM files WHERE id = $1",
      [resourceId],
    );
    return managedRootsOfFolder(rows[0]?.folder_id ?? null, db);
  }
  const out = new Set(await managedRootsOfFolder(resourceId, db));
  for (const m of await managedInSubtree(db, resourceId)) out.add(m);
  return [...out];
}

// ── allowlist ───────────────────────────────────────────────────────────────

export interface Allowlist {
  models: string[];
  tools: string[];
}

export async function readAllowlist(organizationId: string, db: Queryable = defaultPool): Promise<Allowlist> {
  const { rows } = await db.query<{ kind: "model" | "tool"; name: string }>(
    "SELECT kind, name FROM egress_allowlist WHERE org_id = $1 ORDER BY kind, name",
    [organizationId],
  );
  return {
    models: rows.filter((r) => r.kind === "model").map((r) => r.name),
    tools: rows.filter((r) => r.kind === "tool").map((r) => r.name),
  };
}

/**
 * Is `name` an approved model/tool for content under `roots`? It must be on
 * the org list, on every root's own list where that list is set, and, for a
 * root another workspace owns (an OAuth run's taint is keyed by person, not
 * workspace), on THAT workspace's list too.
 *
 * ONE statement, so it reads one snapshot: a root whose folder is gone (its
 * `managed_folders` row cascaded away with it) is refused, never read as "no
 * rule of its own" and allowed on the org list alone, whenever between the
 * caller's lookup and this check the delete committed. A root that still
 * exists but is no longer managed has no rule left and is skipped.
 */
async function approved(
  db: Queryable,
  organizationId: string,
  kind: "model" | "tool",
  name: string,
  roots: string[],
): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM egress_allowlist WHERE org_id = $1 AND kind = $2 AND name = $3)
        AND NOT EXISTS (
          SELECT 1 FROM unnest($4::text[]) AS r(id)
            LEFT JOIN managed_folders m ON m.folder_id = r.id
            LEFT JOIN folders f ON f.id = r.id
           WHERE (m.folder_id IS NULL AND f.id IS NULL)
              OR (m.folder_id IS NOT NULL AND m.org_id <> $1 AND NOT EXISTS (
                    SELECT 1 FROM egress_allowlist a WHERE a.org_id = m.org_id AND a.kind = $2 AND a.name = $3))
              OR NOT ($3 = ANY (coalesce(CASE WHEN $2 = 'model' THEN m.allowed_models ELSE m.allowed_tools END,
                                         ARRAY[$3::text])))
        ) AS ok`,
    [organizationId, kind, name, [...new Set(roots)]],
  );
  return rows[0]?.ok === true;
}

// ── audit ───────────────────────────────────────────────────────────────────

/** Cap on ids written per audit row (a search can withhold a whole vault). */
const AUDIT_ID_CAP = 200;

function principalOrg(p: EgressPrincipal): string {
  return p.kind === "mcp" ? p.auth.organizationId : p.organizationId;
}

function actorColumns(p: EgressPrincipal): {
  actorKind: string;
  actorId: string;
  tokenId: string | null;
  participantId: string | null;
} {
  if (p.kind === "user") {
    return { actorKind: "user", actorId: p.userId, tokenId: null, participantId: null };
  }
  if (p.kind === "system") {
    return { actorKind: "system", actorId: p.actor, tokenId: null, participantId: null };
  }
  const a = p.auth;
  // The web Ask is a signed-in SESSION reading through the MCP layer, not an
  // MCP credential: audited as the person, like any other session action.
  if (a.channel === "ask") {
    return { actorKind: "user", actorId: a.userId, tokenId: null, participantId: a.participantId };
  }
  if (a.kind === "service") {
    return {
      actorKind: "service",
      actorId: a.serviceIdentityId ?? a.userId,
      tokenId: a.tokenId ?? null,
      participantId: a.participantId,
    };
  }
  if (a.kind === "agent") {
    return {
      actorKind: "agent_token",
      actorId: a.participantId ?? a.userId,
      tokenId: a.tokenId ?? null,
      participantId: a.participantId,
    };
  }
  return {
    actorKind: a.tokenId ? "user_token" : "oauth",
    actorId: a.userId,
    tokenId: a.tokenId ?? null,
    participantId: a.participantId,
  };
}

export async function recordEgress(
  entry: {
    principal: EgressPrincipal;
    action: EgressAction;
    destination: string;
    docIds: string[];
    managedFolderIds: string[];
    outcome: "allowed" | "refused";
    reason?: string | null;
    tool?: string | null;
    /**
     * The workspace whose log the row goes to, when it is not the caller's:
     * a decision about another workspace's managed content is recorded there,
     * with its folder ids, and never in the caller's workspace.
     */
    orgId?: string;
  },
  db: Queryable = defaultPool,
): Promise<void> {
  const actor = actorColumns(entry.principal);
  await db.query(
    `INSERT INTO egress_audit
       (org_id, actor_kind, actor_id, token_id, participant_id, action, destination,
        doc_ids, managed_folder_ids, outcome, reason, tool)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      entry.orgId ?? principalOrg(entry.principal),
      actor.actorKind,
      actor.actorId,
      actor.tokenId,
      actor.participantId,
      entry.action,
      entry.destination,
      entry.docIds.slice(0, AUDIT_ID_CAP),
      [...new Set(entry.managedFolderIds)].slice(0, AUDIT_ID_CAP),
      entry.outcome,
      entry.reason ?? null,
      entry.tool ?? null,
    ],
  );
}

// ── the one check ───────────────────────────────────────────────────────────

/**
 * May `docIds` go to `destination` on behalf of `principal`? Unmanaged docs
 * always may (and are not audited). For managed ones the rule of the
 * destination applies (see the module comment); the decision is audited.
 * `isAdmin` is the caller's CURRENT owner/admin role in the org.
 */
export async function egressCheck(
  principal: EgressPrincipal,
  docIds: string[],
  destination: EgressDestination,
  opts: {
    isAdmin?: boolean;
    action?: EgressAction;
    tool?: string | null;
    /**
     * Managed folders the destination reaches even with no doc in them yet
     * (a share of an EMPTY managed folder still lets every later draft out).
     * See {@link managedFoldersForResource}.
     */
    managedFolderIds?: string[];
    /**
     * False = decide only, write no audit row. For a READ that reports what a
     * write would be allowed to do (the Share popover's per-row `canChange`),
     * so the answer is this same function's and looking is not logged as an
     * attempt. Every real egress keeps the default.
     */
    audit?: boolean;
    db?: Queryable;
  } = {},
): Promise<EgressDecision> {
  const db = opts.db ?? defaultPool;
  const managed = await managedRootsOfDocs([...new Set(docIds)], db);
  const managedDocIds = [...managed.keys()];
  const managedFolderIds = [
    ...new Set([...[...managed.values()].flat(), ...(opts.managedFolderIds ?? [])]),
  ];
  if (managedDocIds.length === 0 && managedFolderIds.length === 0) {
    return { allowed: true, managedDocIds, managedFolderIds };
  }

  const org = principalOrg(principal);
  let reason: string | null = null;
  switch (destination.type) {
    case "public_link":
      reason = "managed_space_no_public_link";
      break;
    case "export":
      if (!opts.isAdmin) reason = "managed_space_no_export";
      break;
    case "share": {
      if (destination.principalType === "user") break;
      const info = await managedRows(db, managedFolderIds);
      const inside =
        destination.principalType === "group" &&
        [...info.values()].every((r) => r.ownerGroupId === destination.principalId);
      if (!inside && !opts.isAdmin) reason = "share_outside_department";
      break;
    }
    case "model":
      if (!(await approved(db, org, "model", destination.name, managedFolderIds))) {
        reason = "model_not_approved";
      }
      break;
    case "tool":
      if (!(await approved(db, org, "tool", destination.name, managedFolderIds))) {
        reason = "tool_not_approved";
      }
      break;
  }
  const action: EgressAction =
    opts.action ??
    (destination.type === "model" || destination.type === "tool" ? "read" : destination.type);
  if (opts.audit !== false) await recordEgress(
    {
      principal,
      action,
      destination: destinationString(destination),
      docIds: managedDocIds,
      managedFolderIds,
      outcome: reason ? "refused" : "allowed",
      reason,
      tool: opts.tool ?? null,
    },
    db,
  );
  return reason
    ? { allowed: false, reason, managedDocIds, managedFolderIds }
    : { allowed: true, managedDocIds, managedFolderIds };
}

// ── moves ───────────────────────────────────────────────────────────────────

/**
 * May this move happen? `kind: "note"` judges the note's folder chain;
 * `kind: "folder"` judges the folder's own chain (itself included) AND every
 * managed folder inside it, since all of them would sit under new ancestors.
 * Anything managed that does not stay above the destination is "leaving".
 * Nothing leaving → allowed, not audited. Leaving → owner/admin allowed and
 * audited; anyone else refused (`leaves_managed_space`) and audited.
 */
export async function managedMoveCheck(
  principal: EgressPrincipal,
  input: {
    kind: "note" | "folder";
    id: string;
    /** The note's current folder (note moves). */
    sourceFolderId: string | null;
    destFolderId: string | null;
    isAdmin: boolean;
    tool?: string | null;
  },
  db: Queryable = defaultPool,
): Promise<EgressDecision> {
  const sourceChain =
    input.kind === "note" ? input.sourceFolderId : input.id;
  const managed = new Set(await managedRootsOfFolder(sourceChain, db));
  if (input.kind === "folder") for (const m of await managedInSubtree(db, input.id)) managed.add(m);
  const destChain = new Set(await ancestorFolderIds(db, input.destFolderId));
  const leaving = [...managed].filter((m) => !destChain.has(m));
  const docIds = input.kind === "note" ? [input.id] : [];
  if (leaving.length === 0) return { allowed: true, managedDocIds: [], managedFolderIds: [] };
  const reason = input.isAdmin ? null : "leaves_managed_space";
  await recordEgress(
    {
      principal,
      action: "move",
      destination: input.destFolderId ? `folder:${input.destFolderId}` : "root",
      docIds,
      managedFolderIds: leaving,
      outcome: reason ? "refused" : "allowed",
      reason,
      tool: input.tool ?? null,
    },
    db,
  );
  return reason
    ? { allowed: false, reason, managedDocIds: docIds, managedFolderIds: leaving }
    : { allowed: true, managedDocIds: docIds, managedFolderIds: leaving };
}

// ── MCP runs: taint, reads, writes ──────────────────────────────────────────

/**
 * THE RUN WINDOW. An MCP credential has no explicit "run": a client makes
 * independent HTTP calls. So a run is defined per credential (the token id;
 * `service:<identity id>` for every token of one service identity; or
 * `user:<id>` for OAuth) as every call within `EGRESS_RUN_WINDOW_MINUTES`
 * (default 30) of its last touch of a managed space: reading or writing a
 * managed doc upserts `egress_taint (run_key, managed_folder_id, last_at)`,
 * and a taint row is live while `last_at` is inside the window. While any row
 * is live, a write is allowed only into a folder that lies inside EVERY live
 * tainted space. It is deliberately coarse: it does not look at the text
 * written (a paraphrase or a summary is caught the same as a paste), it
 * cannot see a second credential or a human copying by hand, and it forgets
 * after the window. Waiting out the window is the honest limit.
 */
function runKey(auth: McpAuth): string {
  // The web Ask never writes, but its reads are a run of their own: they must
  // not taint (or be cleared by) the same person's OAuth MCP connection. Per
  // ORG too: an ask in one org must not withhold suggestions in another, nor
  // write the first org's folder ids into the second's audit.
  if (auth.channel === "ask") return `ask:${auth.organizationId}:${auth.userId}`;
  // A service identity is ONE run whichever of its tokens made the call: a
  // second token of the same identity must not start clean.
  if (auth.kind === "service") return `service:${auth.serviceIdentityId ?? auth.userId}`;
  return auth.tokenId ?? `user:${auth.userId}`;
}

async function touchTaint(auth: McpAuth, roots: string[], db: Queryable): Promise<void> {
  for (const r of new Set(roots)) {
    await db.query(
      `INSERT INTO egress_taint (run_key, org_id, managed_folder_id, last_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (run_key, managed_folder_id) DO UPDATE SET last_at = now()`,
      [runKey(auth), auth.organizationId, r],
    );
  }
}

/**
 * The managed spaces this credential's current run has touched: those still
 * managed, AND those whose folder no longer exists. Deleting a managed folder
 * cascades its `managed_folders` row away, but what was read from it is still
 * in the run: such a taint stays live for its window, and since no write can
 * land inside a folder that is gone, it allows no write outside it at all.
 * (Unmarking a folder that still exists does drop its taint.)
 */
export async function liveTaint(auth: McpAuth, db: Queryable = defaultPool): Promise<string[]> {
  const { rows } = await db.query<{ managed_folder_id: string }>(
    `SELECT t.managed_folder_id FROM egress_taint t
       LEFT JOIN managed_folders m ON m.folder_id = t.managed_folder_id
       LEFT JOIN folders f ON f.id = t.managed_folder_id
      WHERE t.run_key = $1 AND t.last_at > now() - make_interval(mins => $2)
        AND (m.folder_id IS NOT NULL OR f.id IS NULL)`,
    [runKey(auth), config.egressRunWindowMinutes],
  );
  return rows.map((r) => r.managed_folder_id);
}

/**
 * Does this caller name the model its reads are sent to? A service token
 * declares one at mint; the web Ask (`channel: "ask"`) is the server itself
 * sending the reader's notes to the configured model. Both are checked against
 * the allowlist on every managed read; a user/agent `mcp_` token is not.
 */
function sendsToModel(auth: McpAuth): boolean {
  return auth.kind === "service" || auth.channel === "ask";
}

/** The destination an MCP read of managed content goes to. */
function readDestination(auth: McpAuth): EgressDestination {
  if (sendsToModel(auth)) return { type: "model", name: auth.model ?? "undeclared" };
  // A user/agent `mcp_` token declares no model: recorded as the MCP client,
  // audited, not allowlist-checked (a known gap; see CLAUDE.md).
  return { type: "tool", name: "mcp-client" };
}

/**
 * Gate an MCP READ of `docIds`. Unmanaged → nothing. Managed:
 *  - a service token whose model (or declared tool) is not approved → refused;
 *  - otherwise allowed, audited, and the run is tainted with those spaces.
 * Throws {@link EgressBlockedError} on refusal.
 */
export async function mcpReadEgress(
  auth: McpAuth,
  docIds: string[],
  tool: string,
  db: Queryable = defaultPool,
): Promise<void> {
  const managed = await managedRootsOfDocs([...new Set(docIds)], db);
  if (managed.size === 0) return;
  const principal: EgressPrincipal = { kind: "mcp", auth };
  const dest = readDestination(auth);
  if (sendsToModel(auth)) {
    const decision = await egressCheck(principal, [...managed.keys()], dest, { action: "read", tool, db });
    // Bare: the refused doc ids are in the audit row, not in the answer.
    if (!decision.allowed) throw new EgressBlockedError(decision.reason);
    if (auth.tool) {
      const t = await egressCheck(principal, [...managed.keys()], { type: "tool", name: auth.tool }, {
        action: "read",
        tool,
        db,
      });
      if (!t.allowed) throw new EgressBlockedError(t.reason);
    }
  } else {
    await recordEgress(
      {
        principal,
        action: "read",
        destination: destinationString(dest),
        docIds: [...managed.keys()],
        managedFolderIds: [...new Set([...managed.values()].flat())],
        outcome: "allowed",
        tool,
      },
      db,
    );
  }
  await touchTaint(auth, [...managed.values()].flat(), db);
}

/**
 * Narrow a readable set BEFORE a search/list/query for a service token whose
 * model is not approved: managed docs it may not send to that model drop out
 * (one `refused` audit row names them). Others' sets pass through untouched.
 */
export async function mcpFilterReadable(
  auth: McpAuth,
  vaultId: string,
  readable: Set<string>,
  tool: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  if (!sendsToModel(auth)) return readable;
  const managed = await managedDocsInVault(vaultId, db);
  const inSet = new Map([...managed].filter(([id]) => readable.has(id)));
  const withheld = await withholdForModel(auth, inSet, tool, db);
  if (withheld.size === 0) return readable;
  const out = new Set(readable);
  for (const id of withheld) out.delete(id);
  return out;
}

/**
 * The same filter for a handful of named docs (a `list_blocks` embed target):
 * the ids a service token's model/tool may not receive. Empty for anyone else.
 */
export async function mcpWithheldDocs(
  auth: McpAuth,
  docIds: string[],
  tool: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  if (!sendsToModel(auth) || docIds.length === 0) return new Set();
  return withholdForModel(auth, await managedRootsOfDocs([...new Set(docIds)], db), tool, db);
}

/**
 * The same filter for FOLDERS (`list_folders`): a managed folder and every
 * folder inside one drop out for a service token whose model/tool may not
 * receive that space's content (a folder's name and path are content too).
 */
export async function mcpFilterFolders(
  auth: McpAuth,
  vaultId: string,
  folderIds: Set<string>,
  tool: string,
  db: Queryable = defaultPool,
): Promise<Set<string>> {
  if (!sendsToModel(auth) || folderIds.size === 0) return folderIds;
  const rootsOf = await managedRootsOfFolders(vaultId, folderIds, db);
  if (rootsOf.size === 0) return folderIds;
  const withheld = await withholdForModel(auth, rootsOf, tool, db, "folders");
  if (withheld.size === 0) return folderIds;
  return new Set([...folderIds].filter((id) => !withheld.has(id)));
}

/** For each folder of `vaultId` in `folderIds` the managed folders on its chain (inclusive); unmanaged absent. */
async function managedRootsOfFolders(
  vaultId: string,
  folderIds: Iterable<string>,
  db: Queryable,
): Promise<Map<string, string[]>> {
  const rootsOf = new Map<string, string[]>();
  const { rows: marked } = await db.query<{ folder_id: string }>(
    `SELECT m.folder_id FROM managed_folders m JOIN folders f ON f.id = m.folder_id
      WHERE f.vault_id = $1`,
    [vaultId],
  );
  if (marked.length === 0) return rootsOf;
  const markedSet = new Set(marked.map((m) => m.folder_id));
  const { rows: folders } = await db.query<{ id: string; parent_id: string | null }>(
    "SELECT id, parent_id FROM folders WHERE vault_id = $1",
    [vaultId],
  );
  const parent = new Map(folders.map((f) => [f.id, f.parent_id]));
  for (const id of new Set(folderIds)) {
    const acc: string[] = [];
    const seen = new Set<string>();
    let cur: string | null = id;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (markedSet.has(cur)) acc.push(cur);
      cur = parent.get(cur) ?? null;
    }
    if (acc.length > 0) rootsOf.set(id, acc);
  }
  return rootsOf;
}

/**
 * Of `managed` (id → its managed roots), the ids a service token may not send
 * to its model (or declared tool). One `refused` audit row names them; for
 * folders the ids go in `managed_folder_ids` only.
 */
async function withholdForModel(
  auth: McpAuth,
  managed: Map<string, string[]>,
  tool: string,
  db: Queryable,
  idsAre: "docs" | "folders" = "docs",
): Promise<Set<string>> {
  const withheld = new Set<string>();
  if (managed.size === 0) return withheld;
  const folders = new Set<string>();
  // Group by root set so each distinct override is judged once.
  const verdict = new Map<string, boolean>();
  for (const [id, roots] of managed) {
    const key = [...roots].sort().join(",");
    let ok = verdict.get(key);
    if (ok === undefined) {
      ok = await approved(db, auth.organizationId, "model", auth.model ?? "undeclared", roots);
      if (ok && auth.tool) ok = await approved(db, auth.organizationId, "tool", auth.tool, roots);
      verdict.set(key, ok);
    }
    if (!ok) {
      withheld.add(id);
      roots.forEach((r) => folders.add(r));
    }
  }
  if (withheld.size === 0) return withheld;
  await recordEgress(
    {
      principal: { kind: "mcp", auth },
      action: "read",
      destination: destinationString(readDestination(auth)),
      docIds: idsAre === "docs" ? [...withheld] : [],
      managedFolderIds: idsAre === "docs" ? [...folders] : [...new Set([...folders, ...withheld])],
      outcome: "refused",
      reason: "model_not_approved",
      tool,
    },
    db,
  );
  return withheld;
}

/**
 * The model/tool approval of {@link mcpReadEgress}, for EVERY MCP call by a
 * service token that touches managed docs or folders, writes included. A
 * write path answers too: success or "anchor not found" from `edit_note`, an
 * adopted note's id from `create_note`, a block id, a revision or a byte
 * count all tell the model something about managed text. So a service token
 * whose model (or declared tool) is not approved for every managed space in
 * `scope` touches none of it: one `refused` audit row, and an
 * {@link EgressBlockedError} with NO detail (no ids, titles or revisions).
 *
 * `scope`: docs (their managed roots), folders (their chain, inclusive; null
 * is the root) and subtrees (managed folders inside, for a folder move or
 * delete). Anyone but a service token passes untouched.
 */
export async function mcpServiceApprovalCheck(
  auth: McpAuth,
  scope: { docIds?: string[]; folderIds?: (string | null)[]; subtreeOf?: string[] },
  tool: string,
  action: EgressAction = "write",
  db: Queryable = defaultPool,
): Promise<void> {
  if (auth.kind !== "service") return;
  const roots = new Set<string>();
  const docIds = [...new Set(scope.docIds ?? [])];
  for (const rs of (await managedRootsOfDocs(docIds, db)).values()) rs.forEach((r) => roots.add(r));
  for (const f of new Set(scope.folderIds ?? [])) {
    for (const r of await managedRootsOfFolder(f, db)) roots.add(r);
  }
  for (const f of new Set(scope.subtreeOf ?? [])) {
    for (const r of await managedInSubtree(db, f)) roots.add(r);
  }
  if (roots.size === 0) return;
  const list = [...roots];
  const model = auth.model ?? "undeclared";
  let dest: EgressDestination = { type: "model", name: model };
  let reason: string | null = null;
  if (!(await approved(db, auth.organizationId, "model", model, list))) {
    reason = "model_not_approved";
  } else if (auth.tool && !(await approved(db, auth.organizationId, "tool", auth.tool, list))) {
    dest = { type: "tool", name: auth.tool };
    reason = "tool_not_approved";
  }
  if (!reason) return;
  await recordEgress(
    {
      principal: { kind: "mcp", auth },
      action,
      destination: destinationString(dest),
      docIds,
      managedFolderIds: list,
      outcome: "refused",
      reason,
      tool,
    },
    db,
  );
  throw new EgressBlockedError(reason);
}

/**
 * Gate an MCP WRITE that lands in `destFolderId` (null = root).
 *  0. A service token must be approved for every managed space the write
 *     touches: the destination's and those of `docIds`
 *     ({@link mcpServiceApprovalCheck}).
 *  1. Run taint: refused (`managed_taint`) unless the destination lies inside
 *     every managed space this credential touched in the run window.
 *  2. A write INTO a managed space is allowed, audited, and taints the run.
 */
export async function mcpWriteCheck(
  auth: McpAuth,
  destFolderId: string | null,
  docIds: string[],
  tool: string,
  db: Queryable = defaultPool,
): Promise<void> {
  await mcpServiceApprovalCheck(auth, { docIds, folderIds: [destFolderId] }, tool, "write", db);
  const principal: EgressPrincipal = { kind: "mcp", auth };
  const destChain = new Set(await ancestorFolderIds(db, destFolderId));
  const taint = await liveTaint(auth, db);
  const outside = taint.filter((t) => !destChain.has(t));
  const destination = destFolderId ? `folder:${destFolderId}` : "root";
  if (outside.length > 0) {
    await recordEgress(
      {
        principal,
        action: "write",
        destination,
        docIds,
        managedFolderIds: outside,
        outcome: "refused",
        reason: "managed_taint",
        tool,
      },
      db,
    );
    // Bare: the tainted spaces' ids are in the audit row only. A sibling token
    // of the same identity shares this run and may not be approved for them.
    throw new EgressBlockedError("managed_taint");
  }
  const destRoots = [...(await managedRows(db, [...destChain])).keys()];
  if (destRoots.length > 0) {
    await recordEgress(
      {
        principal,
        action: "write",
        destination,
        docIds,
        managedFolderIds: destRoots,
        outcome: "allowed",
        tool,
      },
      db,
    );
    await touchTaint(auth, destRoots, db);
  }
}

/**
 * Record what a search/query actually RETURNED: managed docs in it are an
 * allowed egress to the caller's destination and taint the run.
 */
export async function mcpRecordReturned(
  auth: McpAuth,
  docIds: string[],
  tool: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (docIds.length === 0) return false;
  const managed = await managedRootsOfDocs([...new Set(docIds)], db);
  if (managed.size === 0) return false;
  await recordEgress(
    {
      principal: { kind: "mcp", auth },
      action: "read",
      destination: destinationString(readDestination(auth)),
      docIds: [...managed.keys()],
      managedFolderIds: [...new Set([...managed.values()].flat())],
      outcome: "allowed",
      tool,
    },
    db,
  );
  await touchTaint(auth, [...managed.values()].flat(), db);
  return true;
}

/**
 * Record managed METADATA a listing returned (`list_notes`, a resolved
 * `list_blocks` embed): ids, titles and paths, not text. It taints a SERVICE
 * token's run only. A user or agent `mcp_` token (and OAuth) acts for a person
 * who already sees those names in the sidebar, and tainting them on a listing
 * locked an ordinary assistant out of every write after one vault-wide list
 * (with two managed spaces, out of all writes). Reads, search and query still
 * taint every kind ({@link mcpRecordReturned}). Both answer whether the run
 * was tainted, so a tool that is about to WRITE what it just listed (a page's
 * name into another note) can check its destination again first.
 */
export async function mcpRecordListed(
  auth: McpAuth,
  docIds: string[],
  tool: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (auth.kind !== "service") {
    // Not write taint, but the run now holds these names: its next search
    // query may carry them (see `mcpQueryEmbedCheck`).
    if (docIds.length > 0) {
      const managed = await managedRootsOfDocs([...new Set(docIds)], db);
      await touchListedTaint(auth, [...managed.values()].flat(), db);
    }
    return false;
  }
  return mcpRecordReturned(auth, docIds, tool, db);
}

async function touchListedTaint(auth: McpAuth, roots: string[], db: Queryable): Promise<void> {
  for (const r of new Set(roots)) {
    await db.query(
      `INSERT INTO egress_listed_taint (run_key, org_id, managed_folder_id, last_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (run_key, managed_folder_id) DO UPDATE SET last_at = now()`,
      [runKey(auth), auth.organizationId, r],
    );
  }
}

/**
 * May this MCP or Ask run's search query go to the workspace's EXTERNAL
 * embedder (`model`)? The query text may carry managed content: the pages it
 * was built from (`contextDocIds`, the Ask's open note), everything the run
 * READ from managed spaces (`egress_taint`) and every managed name it was
 * LISTED (`egress_listed_taint`). Judged like the embedding worker judges a
 * page (`egressCheck`, `model:<model>`, action `embed`), and FAIL CLOSED on a
 * managed space that no longer exists: its folder is gone, so no rule of its
 * own can be checked, and what the run took from it may still be in the
 * query (refused `managed_space_gone`, audited). Null = search by keyword.
 * A refusal is audited at once; a yes is audited by the grant's `beforeSend`,
 * which the embedder calls after the URL and DNS/address checks pass and
 * immediately before the transport connects: a request those checks refuse
 * writes no `allowed` row anywhere, an audit error aborts the dispatch, and a
 * later connect or TLS failure can still leave the row (a dispatch, not a
 * delivery).
 *
 * An OAuth run is keyed by PERSON (`user:<id>`), so its taint can come from
 * another workspace the person belongs to. Each tainted space is judged by
 * the workspace that owns it (its allowlist and its own model list,
 * {@link approved}); that decision is audited in THAT workspace, with its
 * folder ids. The caller's workspace only learns that a space elsewhere
 * refused (`managed_taint_other_workspace`), never which one.
 */
export async function mcpQueryEmbedCheck(
  auth: McpAuth,
  contextDocIds: string[],
  model: string,
  db: Queryable = defaultPool,
  /** The tool its audit rows name. */
  tool = "search_notes",
): Promise<{ beforeSend: () => Promise<void> } | null> {
  // Owner of each space: its managed row, else its folder's vault, else (the
  // folder is gone) the workspace the run was in when it touched it.
  const { rows } = await db.query<{ managed_folder_id: string; gone: boolean; org_id: string }>(
    `SELECT t.managed_folder_id, bool_or(f.id IS NULL) AS gone,
            coalesce(min(m.org_id), min(v.organization_id), min(t.org_id)) AS org_id
       FROM (SELECT managed_folder_id, org_id, last_at FROM egress_taint WHERE run_key = $1
             UNION ALL
             SELECT managed_folder_id, org_id, last_at FROM egress_listed_taint WHERE run_key = $1) t
       LEFT JOIN managed_folders m ON m.folder_id = t.managed_folder_id
       LEFT JOIN folders f ON f.id = t.managed_folder_id
       LEFT JOIN vaults v ON v.id = f.vault_id
      WHERE t.last_at > now() - make_interval(mins => $2)
        AND (m.folder_id IS NOT NULL OR f.id IS NULL)
      GROUP BY t.managed_folder_id`,
    [runKey(auth), config.egressRunWindowMinutes],
  );
  const principal: EgressPrincipal = { kind: "mcp", auth };
  const destination: EgressDestination = { type: "model", name: model };
  const audit = (entry: { orgId?: string; docIds: string[]; managedFolderIds: string[]; outcome: "allowed" | "refused"; reason?: string }) =>
    recordEgress({ principal, action: "embed", destination: destinationString(destination), tool, ...entry }, db);
  const own = rows.filter((r) => r.org_id === auth.organizationId);

  // Another workspace's spaces first, each by its own rules.
  const foreign = new Map<string, typeof rows>();
  for (const r of rows) {
    if (r.org_id !== auth.organizationId) foreign.set(r.org_id, [...(foreign.get(r.org_id) ?? []), r]);
  }
  const judged: Array<{ orgId: string; ids: string[]; reason: string | null }> = [];
  for (const [orgId, list] of foreign) {
    const ids = list.map((r) => r.managed_folder_id);
    const reason = list.some((r) => r.gone)
      ? "managed_space_gone"
      : (await approved(db, orgId, "model", model, ids))
        ? null
        : "model_not_approved";
    judged.push({ orgId, ids, reason });
  }
  if (judged.some((j) => j.reason)) {
    for (const j of judged) {
      if (j.reason) await audit({ orgId: j.orgId, docIds: [], managedFolderIds: j.ids, outcome: "refused", reason: j.reason });
    }
    await audit({
      docIds: contextDocIds,
      managedFolderIds: own.map((r) => r.managed_folder_id),
      outcome: "refused",
      reason: "managed_taint_other_workspace",
    });
    return null;
  }

  if (own.some((r) => r.gone)) {
    await audit({
      docIds: contextDocIds,
      managedFolderIds: own.map((r) => r.managed_folder_id),
      outcome: "refused",
      reason: "managed_space_gone",
    });
    return null;
  }
  // Decided here, audited below: a refusal now, a yes only once it is sent.
  const decision = await egressCheck(principal, contextDocIds, destination, {
    action: "embed",
    managedFolderIds: own.map((r) => r.managed_folder_id),
    tool,
    audit: false,
    db,
  });
  const ownManaged = decision.managedDocIds.length + decision.managedFolderIds.length > 0;
  if (!decision.allowed) {
    await audit({
      docIds: decision.managedDocIds,
      managedFolderIds: decision.managedFolderIds,
      outcome: "refused",
      reason: decision.reason,
    });
    return null;
  }
  let sent = false;
  return {
    beforeSend: async () => {
      if (sent) return;
      sent = true;
      if (ownManaged) {
        await audit({ docIds: decision.managedDocIds, managedFolderIds: decision.managedFolderIds, outcome: "allowed" });
      }
      // Each other workspace logs its own spaces' egress.
      for (const j of judged) await audit({ orgId: j.orgId, docIds: [], managedFolderIds: j.ids, outcome: "allowed" });
    },
  };
}

/**
 * {@link mcpRecordListed} for FOLDERS a call returned (`list_folders`, a
 * `create_folder` that adopted an existing folder): a managed folder's name
 * and path are managed metadata, so returning one (or a folder inside one) to
 * a SERVICE token is an allowed egress that taints its run. Other kinds pass.
 */
export async function mcpRecordReturnedFolders(
  auth: McpAuth,
  vaultId: string,
  folderIds: string[],
  tool: string,
  db: Queryable = defaultPool,
): Promise<void> {
  if (folderIds.length === 0) return;
  const rootsOf = await managedRootsOfFolders(vaultId, folderIds, db);
  if (rootsOf.size === 0) return;
  const roots = [...new Set([...rootsOf.values()].flat())];
  if (auth.kind !== "service") {
    // The names only matter to the run's next query (`mcpQueryEmbedCheck`).
    await touchListedTaint(auth, roots, db);
    return;
  }
  await recordEgress(
    {
      principal: { kind: "mcp", auth },
      action: "read",
      destination: destinationString(readDestination(auth)),
      docIds: [],
      managedFolderIds: [...new Set([...roots, ...rootsOf.keys()])],
      outcome: "allowed",
      tool,
    },
    db,
  );
  await touchTaint(auth, roots, db);
}

// ── public serving ──────────────────────────────────────────────────────────

export async function isDocManaged(docId: string, db: Queryable = defaultPool): Promise<boolean> {
  return (await managedRootsOfDocs([docId], db)).size > 0;
}

/**
 * Must the public page withhold this attachment? Yes when its path lies in a
 * managed folder, or when any live managed note of the collection embeds it
 * by its file name, under any relative path (so an unmanaged note cannot
 * publish an image a managed note uses), or
 * while any managed note's index is stale (fail closed until it catches up).
 */
export async function isBlobWithheldFromPublic(
  vaultId: string,
  relPath: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM managed_folders m JOIN folders f ON f.id = m.folder_id
      WHERE f.vault_id = $1 AND left(lower($2), length(f.path) + 1) = lower(f.path) || '/'
      LIMIT 1`,
    [vaultId, relPath],
  );
  if (rows.length > 0) return true;
  const managed = await managedDocsInVault(vaultId, db);
  if (managed.size === 0) return false;
  const ids = [...managed.keys()];
  // Match the FILE NAME, not the full path: a managed note may embed it by a
  // relative path (`../attachments/chart.png` from `Projects/HR/`), which the
  // full vault path never matches. The full path contains its file name, so
  // this withholds at least as much; a same-named file elsewhere is withheld
  // too, the safe direction.
  const fileName = relPath.slice(relPath.lastIndexOf("/") + 1);
  if (await anyDocEmbeds(vaultId, ids, fileName, db)) return true;
  // The embed check reads `note_index`, which trails a canonical edit by the
  // index debounce (and stays behind if indexing fails). Fail closed while
  // any managed note's index is not current: its newest body may embed this
  // attachment. `scheduleIndex` makes the stale marker durable before the
  // edit is acknowledged, so a stored edit is never mistaken for current. A
  // note with stored content but no state row at all (never indexed) counts
  // as stale too.
  const { rows: stale } = await db.query(
    `SELECT 1 FROM unnest($1::text[]) AS d(id)
       LEFT JOIN note_knowledge_state ks ON ks.doc_id = d.id
      WHERE (ks.doc_id IS NOT NULL AND ks.state <> 'current')
         OR (ks.doc_id IS NULL AND (
               EXISTS (SELECT 1 FROM doc_updates u WHERE u.doc_id = d.id)
            OR EXISTS (SELECT 1 FROM doc_snapshots s WHERE s.doc_id = d.id)))
      LIMIT 1`,
    [ids],
  );
  return stale.length > 0;
}
