import { isRename, renameWouldSendBack, sendBackForRename } from "../governance/rename-review.js";
import { randomBytes, randomUUID } from "node:crypto";
import { FRONTMATTER_CHARS, hiddenNotesAmong, hiddenPublishedAmong } from "../registry/note-kinds.js";
import { applyFilterRules } from "../filters/apply.js";
import { readFilter, type SavedFilter } from "../filters/store.js";
import {
  BlockEditError,
  blockEmbeds,
  parseBlocks,
  planAnchor,
  planBlockEdit,
  type BlockEmbed,
  type BlockOp,
} from "@noam/contracts/blocks";
import { pool } from "../db/pool.js";
import { COPY_NAME_TRIES, copyPath } from "../registry/copy-name.js";
import { hasFileDenies } from "../registry/copy-privacy.js";
import { orgRole } from "../permissions/lookup.js";
import type { Permission } from "../permissions/resolver.js";
import {
  mcpDocPermission,
  mcpPublishedPermission,
  mcpPublishedReadableDocsInVault,
  mcpFolderScope,
  mcpReadableDocsInVault,
  mcpScopeIsVaultWide,
  mcpVisibleFolders,
} from "../permissions/mcp-access.js";
import {
  canEditFolder,
  canReadAttachment,
  likeEscape,
  vaultRootWritable,
} from "../permissions/http-gates.js";
import {
  TreeOpError,
  deleteFolderCascade,
  dirname,
  findFolder,
  findNote,
  folderIsEmpty,
  moveFolder,
  moveNote,
  planFolderMove,
  planNoteMove,
  resolveFolderParent,
  resolveParentFolder,
} from "../registry/tree-ops.js";
import { purgeNoteIndex } from "../index/indexer.js";
import { hybridSearch, noteTextRanks, pageFaces, publishedFace } from "../index/hybrid-search.js";
import {
  createKnowledgeQuery,
  KnowledgeQueryError,
  passage as knowledgePassages,
  type KnowledgeQuery,
} from "../knowledge/query.js";
import { currentApproval, currentApprovalHead, currentApprovalRevision } from "../approvals/store.js";
import { listKnowledgeBases, publishedRelPath } from "../knowledge/base.js";
import { reviewAction } from "../knowledge/review.js";
import { aiGovernance, hiddenStaleDocs } from "../governance/ai.js";
import {
  readVerifiedLock,
  recordUnlock,
  sendBackToReview,
  VERIFIED_LOCKED_CODE,
  VERIFIED_LOCKED_MESSAGE,
  RENAME_VERIFIED_LOCKED_MESSAGE,
  type VerifiedLock,
} from "../governance/verified-lock.js";
import type { McpAuth } from "./tokens.js";
import type { McpAuditSink, McpReadBudget } from "../audit/mcp-audit.js";
import { StaleRevisionError, revisionOf, type DocWriter, type TextOp } from "./doc-writer.js";
import { FileTypeError, fileTypeValue } from "../inbox/suggest.js";
import { planEditList, planSetProperty, SetPropertyError } from "../knowledge/frontmatter-set.js";
import {
  linkTarget,
  readRelationships,
  RELATION_PAGES_MAX,
  RelationInputError,
  relationKeyOn,
  relationLabel,
  relationSlug,
  STANDARD_RELATIONS,
  wikilinkFor,
} from "../knowledge/relationships.js";
import { listTypeDefs } from "../pagetypes/store.js";
import { PageIconError, parsePageIcon, planSetPageIcon, type PageIconInput } from "../knowledge/page-icon.js";
import {
  applyOps as applyDatabaseOps,
  databaseText,
  DatabaseInputError,
  isDatabaseHead,
  parseDatabaseChanges,
  planUpdateDatabase,
  readDatabaseSettings,
  type DatabaseChanges,
} from "../knowledge/database-page.js";
import {
  EgressBlockedError,
  managedMoveCheck,
  mcpQueryEmbedCheck,
  mcpFilterFolders,
  mcpFilterReadable,
  mcpReadEgress,
  mcpServiceApprovalCheck,
  mcpRecordReturned,
  mcpRecordListed,
  mcpRecordReturnedFolders,
  mcpWithheldDocs,
  mcpWriteCheck,
} from "../egress/policy.js";

/**
 * The CRUD operations the MCP exposes, each one gated by the SAME ACL the rest
 * of the app uses (src/permissions/resolver.ts). Every function takes an
 * McpContext (who is calling + which vault) so the MCP can never reach
 * outside the token's (user, vault) scope.
 *
 * Read ops need `view`; write ops need `edit`; create/delete of folders needs
 * `edit` on the parent (owner/admin get `edit` everywhere).
 */

export interface McpContext {
  auth: McpAuth;
  docWriter: DocWriter;
  /** Force-close live sync sockets for a doc (used on delete). */
  disconnectDoc: (vaultId: string, docId: string) => void;
  /**
   * Announce a folder/note create/delete so connected apps re-pull the tree —
   * the same broadcast the HTTP registry routes fire.
   *
   * Writing the row is only half a write. Without this the note exists in
   * Postgres and nowhere else anyone can see: no `registry-changed` frame goes
   * out, every open sidebar keeps showing the old tree, and the note surfaces
   * only when a client next does a full reconcile — i.e. on restart. MCP is
   * meant to be indistinguishable from a teammate's edit, and a teammate's
   * edit announces itself.
   */
  onRegistryChanged?: (vaultId: string) => void;
  /** A note's comments changed (src/comments/mcp.ts): open Comments panels re-read. */
  onCommentsChanged?: (vaultId: string, docId: string) => void;
  /**
   * Who may read what changed (knowledge base settings): open vault channels
   * re-read their readable set, or a socket that lost the live draft keeps
   * receiving its updates. `disconnectDoc` only closes the doc's own sockets.
   */
  onAclChanged?: (vaultId: string) => void;
  /**
   * Records one `tools/call` (ADR 0003 item 4): every tool, reads included,
   * with its outcome and result size. Injected by the HTTP route from
   * `src/audit/mcp-audit.ts`; absent only in focused unit tests. The tool
   * implementations never touch it — `protocol.ts` calls it around the
   * dispatch, so no tool can skip or forge its own row.
   */
  audit?: McpAuditSink;
  /**
   * The per-token read budget shared by `read_note` and `search_notes`
   * (ADR 0003 item 6). Checked by `protocol.ts` BEFORE the tool runs.
   */
  readBudget?: McpReadBudget;
  /**
   * This call passed `editVerified: true` (the content-write tools): it may
   * write a verified page, which then goes back to review
   * (`governance/verified-lock.ts`). Set per call by `tools.ts`.
   */
  editVerified?: boolean;
  /** Verified pages this call wrote, filled by `verifiedLockGate`, settled by `settleVerifiedWrites`. */
  verifiedWrites?: Map<string, { vaultId: string; before: string | null; lock: VerifiedLock }>;
}

/**
 * A tool tried to touch something it may not, or that doesn't exist.
 *
 * `code` classifies the refusal for the audit row and for clients:
 *   - `forbidden`    — a permission or scope refusal (audited as `denied`)
 *   - `not_found`    — unknown id, or outside this token's vault
 *   - `stale`        — a revision precondition failed
 *   - `rate_limited` — the read budget is spent (`data` names it and the reset)
 *   - `invalid`      — bad arguments (the default)
 * `data`, when set, is returned to the client as `structuredContent`.
 */
export type McpToolErrorCode = "forbidden" | "not_found" | "stale" | "rate_limited" | "invalid";
export class McpToolError extends Error {
  readonly code: McpToolErrorCode;
  readonly data?: Record<string, unknown>;
  constructor(
    message: string,
    opts: { code?: McpToolErrorCode; data?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.code = opts.code ?? "invalid";
    this.data = opts.data;
  }
}

function relPathStem(relPath: string): string {
  const base = relPath.split("/").pop() ?? relPath;
  return base.replace(/\.[^.]+$/, "");
}

/**
 * Who a write is attributed to. A service identity is not a person: its edits
 * carry its agent participant and NO user (`last_edited_by` stays NULL), and
 * what it creates has no `created_by` — so no human gains the creator rule on
 * a note an agent wrote.
 */
function writeActor(auth: McpAuth): { userId: string | null; participantId: string | null } {
  return { userId: auth.kind === "service" ? null : auth.userId, participantId: auth.participantId };
}

function creatorId(auth: McpAuth): string | null {
  return auth.kind === "service" ? null : auth.userId;
}

/** An egress refusal as the tool error clients see: `egress_blocked` + reason. */
export async function egressGate<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof EgressBlockedError) {
      throw new McpToolError(`egress_blocked: ${err.reason}`, {
        code: "forbidden",
        data: { error: "egress_blocked", reason: err.reason, ...err.detail },
      });
    }
    throw err;
  }
}

/**
 * The approval of {@link mcpServiceApprovalCheck} for a service token BEFORE a
 * create or move resolves where it lands. Resolving answers too: a folder id's
 * stored path comes back in "is not inside folder ...", and "No folder at ..."
 * says which managed subfolders exist. So the named folder (`folderId` /
 * `parentId`, when it is in this vault) and every existing folder along
 * `dirname(path)` are judged first, and an unapproved token gets the same bare
 * refusal for "HR/Comp 2027/x.md" as for "HR/Nope 2027/x.md". Anyone but a
 * service token passes untouched; the resolved location is judged again after.
 */
async function servicePlacementCheck(
  auth: McpAuth,
  vaultId: string,
  target: { path?: string; folderId?: string | null },
  tool: string,
  action: "write" | "move",
): Promise<void> {
  if (auth.kind !== "service") return;
  const folderIds: string[] = [];
  if (target.folderId != null) {
    const named = await findFolder(pool, target.folderId);
    if (named && named.vault_id === vaultId) folderIds.push(named.id);
  }
  if (typeof target.path === "string") {
    const prefixes: string[] = [];
    // Sent as typed and lowercased by Postgres on BOTH sides, like
    // `findFolderByPath`: JS and Postgres disagree on "İ" and a final sigma,
    // and a mismatch here would skip the check and let path resolution answer.
    for (let dir = dirname(target.path); dir !== ""; dir = dirname(dir)) prefixes.push(dir);
    if (prefixes.length > 0) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM folders
          WHERE vault_id = $1 AND lower(path) = ANY(SELECT lower(x) FROM unnest($2::text[]) AS x)`,
        [vaultId, prefixes],
      );
      for (const r of rows) folderIds.push(r.id);
    }
  }
  if (folderIds.length === 0) return;
  await egressGate(() => mcpServiceApprovalCheck(auth, { folderIds }, tool, action));
}

/**
 * Owner/admin override for moves out of a managed space. Only a credential
 * that acts AS its person (a user token or OAuth) carries the role; an agent
 * token or a service identity never does, whoever minted it.
 */
async function actsAsAdmin(auth: McpAuth): Promise<boolean> {
  return auth.kind === "user" && (await isAdmin(auth));
}

// ── scope + permission guards ───────────────────────────────────────────────

/** Confirm a vault (a `vaults` note-collection row) exists and is in scope —
 *  i.e. it belongs to the token's vault (the organization). */
async function requireVaultInScope(auth: McpAuth, vaultId: string): Promise<void> {
  const { rows } = await pool.query<{ organization_id: string }>(
    "SELECT organization_id FROM vaults WHERE id = $1",
    [vaultId],
  );
  const org = rows[0]?.organization_id;
  if (!org) throw new McpToolError(`Unknown vault: ${vaultId}`, { code: "not_found" });
  if (org !== auth.organizationId) {
    throw new McpToolError("This vault is outside the scope of this token", { code: "not_found" });
  }
}

/** Shared with the HTTP registry's 403 (`ROOT_FOLDER_ADMIN_ONLY_ERROR`). */
export const ROOT_FOLDER_ADMIN_ONLY_MESSAGE =
  "Only owners and admins add top-level folders. Create it inside a team folder or My notes instead.";

async function isAdmin(auth: McpAuth): Promise<boolean> {
  const role = await orgRole(auth.organizationId, auth.userId);
  return role === "owner" || role === "admin";
}

/**
 * Highest permission the caller has to CREATE/DELETE inside a folder: admins
 * get `edit`; otherwise the max `edit` share on the folder or any ancestor.
 * A null folder is the vault root — only admins may write there.
 *
 * A lock on the folder (or any ancestor) makes it read-only for EVERYONE,
 * owners/admins included — the same deny-overlay `effectivePermission` applies
 * to note edits. It is checked before the admin short-circuit so create/delete
 * of notes and subfolders is blocked inside a locked folder, not just edits to
 * existing notes.
 *
 * For an agent token the answer is additionally capped by the token's scope on
 * the folder (ADR 0003 item 2): both must say `edit`. A scope only narrows.
 */
async function folderWritePermission(
  auth: McpAuth,
  folderId: string | null,
): Promise<Permission> {
  // A service identity's own resolver already covers locks and its scope;
  // there is no user behind it for the user gates below to resolve.
  if (auth.kind === "service") return mcpFolderScope(auth, folderId);
  if ((await mcpFolderScope(auth, folderId)) !== "edit") return "none";
  return userFolderWritePermission(auth, folderId);
}

async function userFolderWritePermission(
  auth: McpAuth,
  folderId: string | null,
): Promise<Permission> {
  // The vault root has no folder row to resolve against, so it can't go through
  // `canEditFolder` — and root writes stay admin-only. This is the one place the
  // two gates legitimately differ, and callers that MOVE things to the root have
  // to skip this check rather than inherit the admin-only rule (HTTP doesn't
  // apply it either).
  //
  // The Read-only posture cuts across even that: `vaultBaseline` caps every
  // shortcut for everyone, so an admin must not be able to keep creating notes
  // at the root of a vault whose existing notes they cannot touch. That was the
  // one hole this gate had — admin-only is not the same as "always allowed".
  if (!folderId) {
    if (!(await isAdmin(auth))) return "none";
    return (await vaultRootWritable(auth.userId, auth.organizationId)) ? "edit" : "none";
  }
  // Otherwise defer to the HTTP gate rather than keeping a second implementation.
  // The copy that used to live here was missing the creator rule, so a member who
  // made a folder in the app could rename and delete it over HTTP but couldn't
  // create a note in it over MCP — two doors onto the same data with different
  // locks. `canEditFolder` also checks membership, which this didn't.
  return (await canEditFolder(auth.userId, folderId)) ? "edit" : "none";
}

/**
 * A move OUT to the vault root skips `folderWritePermission` for users (see
 * `moveFolderTool`), but an agent token still needs edit scope on the root:
 * a folder-scoped agent must not place things outside its scope. A no-op for
 * non-agent callers (`mcpFolderScope` is `edit` for them).
 */
async function requireRootScope(auth: McpAuth): Promise<void> {
  if ((await mcpFolderScope(auth, null)) !== "edit") {
    throw new McpToolError("You do not have edit access to the destination folder", {
      code: "forbidden",
    });
  }
}

// ── vaults / folders ────────────────────────────────────────────────────────

export async function listVaults(ctx: McpContext) {
  const { rows } = await pool.query<{ id: string; name: string }>(
    "SELECT id, name FROM vaults WHERE organization_id = $1 ORDER BY created_at ASC",
    [ctx.auth.organizationId],
  );
  return rows.map((r) => ({ vaultId: r.id, name: r.name }));
}

export async function listFolders(ctx: McpContext, vaultId: string) {
  await requireVaultInScope(ctx.auth, vaultId);
  const { rows } = await pool.query<{
    id: string;
    parent_id: string | null;
    name: string;
    path: string;
  }>(
    "SELECT id, parent_id, name, path FROM folders WHERE vault_id = $1 ORDER BY path",
    [vaultId],
  );
  // The caller's visible folders, and for an agent token only those its
  // scopes reach as well (none without scopes).
  const visible = await mcpVisibleFolders(ctx.auth, vaultId);
  // A service token whose model/tool may not receive a managed space's
  // content does not see that space's folders either (names are content).
  const allowed = await mcpFilterFolders(
    ctx.auth,
    vaultId,
    new Set(rows.filter((r) => visible.has(r.id)).map((r) => r.id)),
    "list_folders",
  );
  const out = rows.filter((r) => allowed.has(r.id));
  // A managed folder's name and path went out: that taints a service token's
  // run (`mcpRecordReturnedFolders`; listings taint service tokens only).
  await mcpRecordReturnedFolders(ctx.auth, vaultId, out.map((r) => r.id), "list_folders");
  return out.map((r) => ({
    folderId: r.id,
    parentId: r.parent_id,
    name: r.name,
    path: r.path,
  }));
}

/**
 * Refuse a root-level create when the vault's root is frozen.
 *
 * The MCP surface has to honour the same latch as the HTTP registry, and for
 * the same reason: an assistant asked to "add a note" with no folder in mind is
 * one of the likelier ways a stray root file appears.
 */
async function assertRootNotFrozen(
  vaultId: string,
  parentId: string | null,
  action: "create" | "move" = "create",
): Promise<void> {
  if (parentId) return;
  const { rows } = await pool.query<{ root_frozen: boolean }>(
    "SELECT root_frozen FROM vaults WHERE id = $1",
    [vaultId],
  );
  if (rows[0]?.root_frozen) {
    throw new McpToolError(
      `This vault's root is frozen — ${action} this inside a folder instead.`,
    );
  }
}

export async function createFolder(
  ctx: McpContext,
  input: { vaultId: string; name: string; path: string; parentId?: string | null },
) {
  await requireVaultInScope(ctx.auth, input.vaultId);
  // `path` is authoritative; `parentId` must be the folder at its dirname or is
  // resolved from it. Done before the permission check so the check judges the
  // real parent (see `resolveParentFolder`).
  await servicePlacementCheck(
    ctx.auth,
    input.vaultId,
    { path: input.path, folderId: input.parentId },
    "create_folder",
    "write",
  );
  let parentId: string | null;
  let storedPath: string;
  try {
    const loc = await resolveFolderParent(pool, input.vaultId, input.path, input.parentId ?? null);
    parentId = loc.folderId;
    storedPath = loc.relPath;
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message);
    throw err;
  }
  if ((await folderWritePermission(ctx.auth, parentId)) !== "edit") {
    throw new McpToolError("You do not have edit access to create a folder here", {
      code: "forbidden",
    });
  }
  await egressGate(() => mcpWriteCheck(ctx.auth, parentId, [], "create_folder"));
  // Adopt an existing row at this path instead of inserting a duplicate, exactly
  // as `POST /api/folders` does. Matched case-insensitively and echoing the
  // stored spelling: `Ideas` and `ideas` are one directory on macOS/Windows, and
  // an assistant that creates the second one forks the subtree into two rows the
  // desktop then ping-pongs between (see `samePath`). Idempotent is also just
  // the right shape for a tool an LLM retries.
  const existing = await pool.query<{ id: string; name: string; path: string }>(
    `SELECT id, name, path FROM folders
      WHERE vault_id = $1 AND lower(path) = lower($2)
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [input.vaultId, storedPath],
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    // The adopted folder's id and stored spelling are an answer too: a
    // service token unapproved for a managed folder at this path learns none.
    await egressGate(() => mcpServiceApprovalCheck(ctx.auth, { folderIds: [row.id] }, "create_folder"));
    // And an approved one has now been handed a managed folder's stored name
    // and path, like a listing: that taints its run.
    await mcpRecordReturnedFolders(ctx.auth, input.vaultId, [row.id], "create_folder");
    return { folderId: row.id, parentId, name: row.name, path: row.path, adopted: true };
  }
  // After the adopt path: freezing the root must not break re-registering a
  // root folder that already exists.
  await assertRootNotFrozen(input.vaultId, parentId);

  const id = randomUUID();
  try {
    await pool.query(
      // `created_by` matters beyond bookkeeping: it's what `canEditFolder` and
      // `listVisibleFolders` use to give a non-admin rights over folders they made.
      // Omitting it (as this did) meant a member who created a folder through an
      // assistant couldn't see it in their own sidebar or rename it in the app.
      `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by)
       VALUES ($1, $2, $3, $4, $5, 0, $6)`,
      [id, input.vaultId, parentId, input.name, storedPath, creatorId(ctx.auth)],
    );
  } catch (err) {
    // Lost the race against a concurrent create at this path (unique index
    // `folders_vault_path_uq` m022, or `folders_vault_path_ci_uq` m023 for a
    // case-variant): adopt the winner, same as the HTTP route.
    if ((err as { code?: string }).code === "23505") {
      const winner = await pool.query<{ id: string; name: string; path: string }>(
        `SELECT id, name, path FROM folders
          WHERE vault_id = $1 AND lower(path) = lower($2)
          ORDER BY created_at ASC, id ASC LIMIT 1`,
        [input.vaultId, storedPath],
      );
      const w = winner.rows[0];
      if (w) {
        await egressGate(() => mcpServiceApprovalCheck(ctx.auth, { folderIds: [w.id] }, "create_folder"));
        await mcpRecordReturnedFolders(ctx.auth, input.vaultId, [w.id], "create_folder");
        return { folderId: w.id, parentId, name: w.name, path: w.path, adopted: true };
      }
    }
    throw err;
  }
  ctx.onRegistryChanged?.(input.vaultId);
  return { folderId: id, parentId, name: input.name, path: input.path, adopted: false };
}

/**
 * Delete a folder. Empty-only by default; `recursive` also deletes its contents.
 *
 * The refusal stays the default deliberately. An assistant that has been getting
 * "Folder is not empty" as a brake should not start removing subtrees on the same
 * tool call it always used — destruction has to be asked for, and asking for it
 * leaves `recursive: true` visible in the tool log.
 */
export async function deleteFolder(
  ctx: McpContext,
  folderId: string,
  opts: { recursive?: boolean } = {},
) {
  const { rows } = await pool.query<{ vault_id: string }>(
    "SELECT vault_id FROM folders WHERE id = $1",
    [folderId],
  );
  const vaultId = rows[0]?.vault_id;
  if (!vaultId) throw new McpToolError(`Unknown folder: ${folderId}`, { code: "not_found" });
  await requireVaultInScope(ctx.auth, vaultId);
  if ((await folderWritePermission(ctx.auth, folderId)) !== "edit") {
    throw new McpToolError("You do not have edit access to delete this folder", {
      code: "forbidden",
    });
  }
  // Before the emptiness check: "not empty" vs a delete says what is inside.
  await egressGate(() =>
    mcpServiceApprovalCheck(ctx.auth, { folderIds: [folderId], subtreeOf: [folderId] }, "delete_folder"),
  );
  if (!opts.recursive) {
    const { rows: files } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM files WHERE folder_id = $1",
      [folderId],
    );
    if (!(await folderIsEmpty(pool, folderId)) || (files[0]?.n ?? 0) > 0) {
      throw new McpToolError(
        "Folder is not empty — move its contents first, or pass recursive: true to delete them with it",
      );
    }
  }
  const { deletedNoteIds } = await deleteFolderCascade(pool, folderId);
  // Same trailing work as `delete_note`: drop derived index rows and kick anyone
  // whose editor is still attached to a doc that no longer exists.
  await purgeNoteIndex(deletedNoteIds);
  for (const docId of deletedNoteIds) ctx.disconnectDoc(vaultId, docId);
  ctx.onRegistryChanged?.(vaultId);
  return { deleted: folderId, deletedNotes: deletedNoteIds.length };
}

/**
 * Rename and/or move a folder, taking its whole subtree with it. Every descendant
 * path is rewritten and every id preserved, so backlinks and edit history survive.
 */
export async function moveFolderTool(
  ctx: McpContext,
  input: { folderId: string; path?: string; name?: string; parentId?: string | null },
) {
  const folder = await findFolder(pool, input.folderId);
  if (!folder) throw new McpToolError(`Unknown folder: ${input.folderId}`, { code: "not_found" });
  await requireVaultInScope(ctx.auth, folder.vault_id);
  if ((await folderWritePermission(ctx.auth, input.folderId)) !== "edit") {
    throw new McpToolError("You do not have edit access to move this folder", {
      code: "forbidden",
    });
  }
  // The folder, its chain and every managed space inside it; the destination
  // is judged by `mcpWriteCheck` below.
  await egressGate(() =>
    mcpServiceApprovalCheck(
      ctx.auth,
      { folderIds: [input.folderId], subtreeOf: [input.folderId] },
      "move_folder",
      "move",
    ),
  );
  // Re-parenting must not be a way to change inherited access, so edit on the
  // destination is required too — but only for a real folder. `parentId: null`
  // means the vault root, which `folderWritePermission` treats as admin-only;
  // applying that here would make moving to the root admin-only over MCP while
  // HTTP allows it for the same user (it short-circuits on null the same way).
  const moveInput = { path: input.path, name: input.name, parentId: input.parentId };
  // The destination named in the input, before planning names it back.
  await servicePlacementCheck(
    ctx.auth,
    folder.vault_id,
    { path: input.path, folderId: input.parentId },
    "move_folder",
    "move",
  );
  // Judge the RESOLVED destination: a `path`-only move is a re-parent too.
  let plan;
  try {
    plan = await planFolderMove(pool, folder, moveInput);
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message);
    throw err;
  }
  if (
    plan.parentId != null &&
    plan.parentId !== folder.parent_id &&
    (await folderWritePermission(ctx.auth, plan.parentId)) !== "edit"
  ) {
    throw new McpToolError("You do not have edit access to the destination folder", {
      code: "forbidden",
    });
  }
  // Managed spaces (S3c): a folder that is, contains or sits in a managed
  // space may not be carried out of it. The run's taint applies to EVERY move
  // and rename, a rename in place included: a new name is a write too, and
  // one carrying managed text is as much a leak as a note body.
  if (plan.parentId !== folder.parent_id) {
    const decision = await managedMoveCheck(
      { kind: "mcp", auth: ctx.auth },
      {
        kind: "folder",
        id: input.folderId,
        sourceFolderId: folder.parent_id,
        destFolderId: plan.parentId,
        isAdmin: await actsAsAdmin(ctx.auth),
        tool: "move_folder",
      },
    );
    if (!decision.allowed) {
      await egressGate(() => Promise.reject(new EgressBlockedError(decision.reason)));
    }
  }
  // The resulting location: the folder's new parent for a re-parent; for a
  // rename in place the folder itself (its chain does not change), so a
  // managed folder may still be renamed by a run tainted with that space.
  await egressGate(() =>
    mcpWriteCheck(
      ctx.auth,
      plan.parentId !== folder.parent_id ? plan.parentId : input.folderId,
      [],
      "move_folder",
    ),
  );
  // Moving a folder OUT to the root is a root creation by another name — the
  // same latch the HTTP registry honours (a rename in place at root is fine).
  if (plan.parentId === null && folder.parent_id !== null) {
    await requireRootScope(ctx.auth);
    // Top-level folders are the company's shared spaces: only owners and admins
    // add one, here exactly as `create_folder` at the root and the HTTP registry.
    if (!(await isAdmin(ctx.auth))) {
      throw new McpToolError(ROOT_FOLDER_ADMIN_ONLY_MESSAGE, { code: "forbidden", data: { code: "root_folder_admin_only" } });
    }
    await assertRootNotFrozen(folder.vault_id, null, "move");
  }
  try {
    const moved = await moveFolder(pool, input.folderId, moveInput);
    ctx.onRegistryChanged?.(moved.vaultId);
    return { folderId: moved.id, name: moved.name, path: moved.path };
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message);
    throw err;
  }
}

/** Rename, retitle, and/or move a single note. Its docId never changes. */
export async function moveNoteTool(
  ctx: McpContext,
  input: { docId: string; relPath?: string; title?: string; folderId?: string | null },
) {
  const note = await requireEditableNote(ctx.auth, input.docId);
  await egressGate(() =>
    mcpServiceApprovalCheck(ctx.auth, { docIds: [input.docId] }, "move_note", "move"),
  );
  const moveInput = { relPath: input.relPath, title: input.title, folderId: input.folderId };
  // Judge the RESOLVED destination: `relPath` alone can move the note to another
  // folder or out to the root, and both gates below must see that.
  const row = (await findNote(pool, input.docId))!;
  await servicePlacementCheck(
    ctx.auth,
    note.vault_id,
    { path: input.relPath, folderId: input.folderId },
    "move_note",
    "move",
  );
  let plan;
  try {
    plan = await planNoteMove(pool, row, moveInput);
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message);
    throw err;
  }
  // Moving a note INTO a folder inherits that folder's grants, so it needs edit
  // on the destination as well as on the note. Same null-is-the-root carve-out as
  // `moveFolderTool`.
  if (
    plan.folderId != null &&
    plan.folderId !== note.folder_id &&
    (await folderWritePermission(ctx.auth, plan.folderId)) !== "edit"
  ) {
    throw new McpToolError("You do not have edit access to the destination folder", {
      code: "forbidden",
    });
  }
  // Managed spaces (S3c): out of a managed space only by an admin acting as
  // themselves; and never outside what this run has touched, which is judged
  // on EVERY move, rename or retitle (a new name or title is a write too).
  if (plan.folderId !== note.folder_id) {
    const decision = await managedMoveCheck(
      { kind: "mcp", auth: ctx.auth },
      {
        kind: "note",
        id: input.docId,
        sourceFolderId: note.folder_id,
        destFolderId: plan.folderId,
        isAdmin: await actsAsAdmin(ctx.auth),
        tool: "move_note",
      },
    );
    if (!decision.allowed) {
      await egressGate(() =>
        Promise.reject(new EgressBlockedError(decision.reason, { docIds: [input.docId] })),
      );
    }
  }
  await egressGate(() => mcpWriteCheck(ctx.auth, plan.folderId, [input.docId], "move_note"));
  // Same root-freeze latch as HTTP's PATCH /api/notes/:id: dragging a note out
  // to a frozen root is refused; a rename in place at root is allowed.
  if (plan.folderId === null && note.folder_id !== null) {
    await requireRootScope(ctx.auth);
    await assertRootNotFrozen(note.vault_id, null, "move");
  }
  // A new name breaks links to the page, so renaming a verified page is an edit
  // (governance/rename-review.ts): refused without `editVerified: true` unless
  // its space lets renames through, and then it goes back to review.
  const renaming = isRename(row.rel_path, plan.relPath);
  if (renaming && ctx.editVerified !== true && (await renameWouldSendBack(input.docId))) {
    const lock = await readVerifiedLock(input.docId);
    throw new McpToolError(RENAME_VERIFIED_LOCKED_MESSAGE, {
      code: "forbidden",
      data: { code: VERIFIED_LOCKED_CODE, reviewer: lock?.reviewer ?? null },
    });
  }
  try {
    const moved = await moveNote(pool, input.docId, moveInput);
    let sentBackToReview = false;
    if (renaming) {
      const actor = writeActor(ctx.auth);
      sentBackToReview = await sendBackForRename(input.docId, actor, row.rel_path);
      if (sentBackToReview) {
        await recordUnlock({ docId: input.docId, orgId: ctx.auth.organizationId }, actor, "mcp").catch((err) =>
          console.error("[rename-review] unlock record failed", { docId: input.docId, err: String(err) }),
        );
      }
    }
    ctx.onRegistryChanged?.(moved.vaultId);
    return {
      docId: moved.id,
      relPath: moved.relPath,
      title: moved.title,
      folderId: moved.folderId,
      ...(sentBackToReview ? { sentBackToReview: true } : {}),
    };
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message);
    throw err;
  }
}

// ── notes (markdown docs) ─────────────────────────────────────────────────────

export async function listNotes(
  ctx: McpContext,
  vaultId: string,
  folderId?: string | null,
  filterId?: string | null,
) {
  await requireVaultInScope(ctx.auth, vaultId);
  // A saved filter is its person's: a service identity or the Ask has none.
  let filter: SavedFilter | null = null;
  if (filterId) {
    // …and a token that reaches only part of the workspace is not handed one either (see filters/mcp.ts).
    if (ctx.auth.kind !== "service" && ctx.auth.channel !== "ask" && (await mcpScopeIsVaultWide(ctx.auth, vaultId))) {
      filter = await readFilter(vaultId, ctx.auth.userId, filterId);
    }
    if (!filter) throw new McpToolError(`Unknown filter: ${filterId}`, { code: "not_found" });
  }
  const params: unknown[] = [vaultId];
  let where = "vault_id = $1 AND deleted_at IS NULL";
  if (folderId !== undefined && folderId !== null) {
    params.push(folderId);
    where += ` AND folder_id = $${params.length}`;
  }
  const { rows } = await pool.query<{
    id: string;
    folder_id: string | null;
    title: string | null;
    rel_path: string;
    updated_at: string;
  }>(
    `SELECT id, folder_id, title, rel_path, updated_at
       FROM notes WHERE ${where} ORDER BY rel_path`,
    params,
  );

  // effectivePermission honours role AND locks, and never returns 'none' for an
  // admin — so this both filters (members see only what's shared) and reports an
  // accurate permission (a locked note shows 'view' even for an owner/admin).
  // `mcpDocPermission` is exactly that for users, capped by scope for agents.
  const out: Array<{
    docId: string;
    folderId: string | null;
    title: string;
    relPath: string;
    permission: Permission;
    updatedAt: string;
  }> = [];
  for (const r of rows) {
    const permission = await mcpDocPermission(ctx.auth, r.id);
    if (permission === "none") continue; // members only see what's shared with them
    out.push({
      docId: r.id,
      folderId: r.folder_id,
      title: r.title ?? relPathStem(r.rel_path),
      relPath: r.rel_path,
      permission,
      updatedAt: r.updated_at,
    });
  }
  // A service token whose model may not receive a managed note does not see
  // it listed either (titles and paths are content too).
  const allowed = await mcpFilterReadable(
    ctx.auth,
    vaultId,
    new Set(out.map((n) => n.docId)),
    "list_notes",
  );
  let listed = out.filter((n) => allowed.has(n.docId));
  if (filter && listed.length > 0) {
    // The filter only ever narrows what this credential already lists, and it
    // reads each page as the web's list does (so no index pages either).
    // Which pages meet a rule is read from their text, so a filtered list is a
    // query, not a listing: like search it leaves out what an AI read is not
    // served as it is, and managed pages in the answer taint the run. So do
    // managed pages a type or tag rule was true of and an "is not" left OUT:
    // their absence says what their frontmatter holds.
    const hidden = await hiddenNotesAmong(listed.map((n) => n.docId), vaultId);
    for (const id of await hiddenStaleDocs(ctx.auth.organizationId, vaultId)) hidden.add(id);
    const textHits = new Set<string>();
    const keep = new Set(
      await applyFilterRules(
        { vaultId, orgId: ctx.auth.organizationId, userId: ctx.auth.userId },
        listed.map((n) => n.docId).filter((id) => !hidden.has(id)),
        filter.rules,
        pool,
        textHits,
      ),
    );
    listed = listed.filter((n) => keep.has(n.docId));
    await mcpRecordReturned(ctx.auth, [...new Set([...listed.map((n) => n.docId), ...textHits])], "list_notes");
  }
  // Managed titles and paths went out: that taints a service token's run
  // (`mcpRecordListed`; listings taint service tokens only).
  await mcpRecordListed(ctx.auth, listed.map((n) => n.docId), "list_notes");
  return listed;
}

/** Locate a live note + confirm it's in scope. Throws McpToolError otherwise. */
async function locateNote(auth: McpAuth, docId: string) {
  const { rows } = await pool.query<{
    vault_id: string;
    folder_id: string | null;
    title: string | null;
    rel_path: string;
    organization_id: string;
  }>(
    `SELECT n.vault_id, n.folder_id, n.title, n.rel_path, v.organization_id
       FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const note = rows[0];
  if (!note) throw new McpToolError(`Unknown note: ${docId}`, { code: "not_found" });
  if (note.organization_id !== auth.organizationId) {
    throw new McpToolError("This note is outside the scope of this token", { code: "not_found" });
  }
  return note;
}

export async function readNote(ctx: McpContext, docId: string) {
  const note = await locateNote(ctx.auth, docId);
  const perm = await mcpDocPermission(ctx.auth, docId);
  if (perm === "none") {
    throw new McpToolError("You do not have access to this note", { code: "forbidden" });
  }
  await egressGate(() => mcpReadEgress(ctx.auth, [docId], "read_note"));
  // Freshness governance (src/governance/ai.ts): null when the org has no policy.
  const gov = await aiGovernance(ctx.auth.organizationId, [docId]);
  const freshness = gov?.freshness(docId) ?? null;
  if (gov?.isHidden(docId)) {
    throw new McpToolError(
      "stale_hidden: this note is stale and this vault's policy keeps stale notes from AI reads until it is reviewed",
      { code: "forbidden", data: { code: "stale_hidden", freshness } },
    );
  }
  const live = await ctx.docWriter.readContent(note.vault_id, docId);
  const liveRevision = revisionOf(live);
  let content = live;
  let servedText: "live" | "approved" = "live";
  let servedName: { title: string; relPath: string } | null = null;
  if (gov?.mode === "approved_text_flag" && gov.isStale(docId)) {
    const approval = await currentApproval(docId);
    if (approval) {
      content = approval.content;
      servedText = "approved";
      // The name that goes with the served approved text (as `read_approved_note` gives it).
      servedName = publishedFace(note.rel_path, approval.relPath, approval.content);
    }
  }
  // The revision of the text RETURNED: a write against served approved text
  // fails as stale unless the live note still is that text.
  const revision = revisionOf(content);
  // Revision and stored name only: the approved text itself is `read_approved_note`'s to fetch.
  const head = await currentApprovalHead(docId);
  const approvedRevision = head?.revision ?? null;
  // Live text that IS the approved text goes by the approval's name: a rename
  // since approval (same body) is a draft name. A legacy approval with no stored
  // name keeps the live name.
  if (!servedName && head?.relPath && head.revision === revision) {
    const face = publishedFace(note.rel_path, head.relPath, null);
    if (face.relPath !== note.rel_path) servedName = face;
  }
  const lock = await readVerifiedLock(docId);
  return {
    docId,
    vaultId: note.vault_id,
    folderId: note.folder_id,
    title: note.title ?? relPathStem(note.rel_path),
    relPath: note.rel_path,
    permission: perm,
    content,
    // Hand back with `expectedRevision` on update/append/edit to refuse a write
    // against text that has since changed (#78).
    revision,
    // Whether THIS text is the approved one. `draft` = an approval exists but
    // the live text has moved past it (fetch it with read_approved_note).
    approval: {
      status:
        approvedRevision == null ? "none" : approvedRevision === revision ? "approved" : "draft",
      approvedRevision,
    },
    // The verified lock: a verified page outside My notes and every knowledge
    // base is `locked`; writing it needs `editVerified: true` and sends it
    // back to review (`reviewer` gets it).
    verified: lock?.verified ?? false,
    locked: lock?.locked ?? false,
    ...(lock?.locked ? { reviewer: lock.reviewer } : {}),
    ...(gov ? { freshness, servedText, liveRevision } : {}),
    ...(servedName ? { approvedTitle: servedName.title, approvedRelPath: servedName.relPath } : {}),
  };
}

/**
 * The note's current APPROVED text (migration 029), or an explicit
 * `status: "none"` with no content — never the live text as a stand-in.
 *
 * Same gate as `readNote`, so losing access to the note loses the approved
 * snapshot too and an agent token's scope applies. The approved text comes from
 * `note_approvals` and the live revision from the doc writer; the search index
 * is never consulted, so a stale index cannot label draft text approved.
 */
export async function readApprovedNote(ctx: McpContext, docId: string) {
  const note = await locateNote(ctx.auth, docId);
  const perm = await mcpDocPermission(ctx.auth, docId);
  // A knowledge base page is readable here as PUBLISHED text by anyone whose
  // grants reach it, even though its live draft is capped away from them
  // (`knowledge/base.ts`). One that was never published does not exist for
  // them, so it answers exactly like no access, never `status: "none"`.
  const publishedOnly =
    perm === "none" && (await mcpPublishedPermission(ctx.auth, docId)) !== "none" && (await currentApprovalRevision(docId)) !== null;
  if (perm === "none" && !publishedOnly) {
    throw new McpToolError("You do not have access to this note", { code: "forbidden" });
  }
  await egressGate(() => mcpReadEgress(ctx.auth, [docId], "read_approved_note"));
  // `hidden` keeps a stale note from every AI read until it is reviewed, its
  // approved text included (`approved_text_flag` serves that text on purpose).
  const gov = await aiGovernance(ctx.auth.organizationId, [docId]);
  if (gov?.isHidden(docId)) {
    throw new McpToolError(
      "stale_hidden: this note is stale and this vault's policy keeps stale notes from AI reads until it is reviewed",
      // A published-only caller gets no freshness: its reasons (approval
      // drift, edits since review) would describe the draft they cannot read.
      { code: "forbidden", data: publishedOnly ? { code: "stale_hidden" } : { code: "stale_hidden", freshness: gov.freshness(docId) } },
    );
  }
  const liveRevision = revisionOf(await ctx.docWriter.readContent(note.vault_id, docId));
  const approval = await currentApproval(docId);
  // A published-only reader gets the name the page had when it was verified,
  // never the live one (an approval with no recorded name is named from its text).
  const face = publishedOnly && approval ? publishedFace(note.rel_path, approval.relPath, approval.content) : null;
  const base = {
    docId,
    vaultId: note.vault_id,
    title: face ? face.title : (note.title ?? relPathStem(note.rel_path)),
    relPath: face ? face.relPath : note.rel_path,
  };
  if (!approval) {
    if (publishedOnly) throw new McpToolError("You do not have access to this note", { code: "forbidden" });
    return { ...base, status: "none" as const, liveRevision };
  }
  // The name that goes with the approved text (the published-only reader's
  // `title`/`relPath` above): a caller serving this text names it by it.
  const approvedName = face ?? publishedFace(note.rel_path, approval.relPath, approval.content);
  const published = {
    ...base,
    status: "approved" as const,
    content: approval.content,
    revision: approval.revision,
    approvedAt: approval.approvedAt,
    approvedBy: approval.approvedBy,
    approvedTitle: approvedName.title,
    approvedRelPath: approvedName.relPath,
  };
  // A published-only reader learns nothing about the draft, not even its hash.
  if (publishedOnly) return { ...published, knowledgeBase: true };
  return {
    ...published,
    liveRevision,
    // True when the live note has been edited since this approval.
    liveChanged: liveRevision !== approval.revision,
  };
}

export async function createNote(
  ctx: McpContext,
  input: {
    vaultId: string;
    relPath: string;
    title?: string | null;
    folderId?: string | null;
    content?: string;
    /** Never adopt a live note already at the path: throw {@link PathTakenError} instead (a copy must be a NEW note). */
    insertOnly?: boolean;
  },
) {
  await requireVaultInScope(ctx.auth, input.vaultId);
  // `relPath` is authoritative; `folderId` must be the folder at its dirname or
  // is resolved from it. An assistant that computes the two inconsistently
  // (the 2026-08-27 phantom-root-folder: `folderId` of `Team/BenAI/…/Daily`,
  // `relPath` without the `Team/`) is told so instead of writing a row every
  // client renders at the root while the root-freeze latch sees a parent.
  await servicePlacementCheck(
    ctx.auth,
    input.vaultId,
    { path: input.relPath, folderId: input.folderId },
    "create_note",
    "write",
  );
  let folderId: string | null;
  let storedRelPath: string;
  try {
    const loc = await resolveParentFolder(pool, input.vaultId, input.relPath, input.folderId ?? null);
    folderId = loc.folderId;
    storedRelPath = loc.relPath;
  } catch (err) {
    if (err instanceof TreeOpError) throw new McpToolError(err.message);
    throw err;
  }
  if ((await folderWritePermission(ctx.auth, folderId)) !== "edit") {
    throw new McpToolError("You do not have edit access to create a note here", {
      code: "forbidden",
    });
  }
  await egressGate(() => mcpWriteCheck(ctx.auth, folderId, [], "create_note"));
  // Adopt the live note already at this path instead of inserting a second row,
  // exactly as `createFolder` does. A vault-relative path addresses ONE note —
  // nothing in the schema enforces that, and the desktop's path→docId map just
  // picks one of a duplicate pair, so the loser becomes a row no client can see
  // or delete. An LLM retrying a tool call must not be able to create that.
  const existing = await pool.query<{
    id: string;
    title: string | null;
    folder_id: string | null;
    rel_path: string;
  }>(
    `SELECT id, title, folder_id, rel_path FROM notes
      WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC LIMIT 1`,
    [input.vaultId, storedRelPath],
  );
  if (existing.rows[0]) {
    if (input.insertOnly) throw new PathTakenError();
    const row = existing.rows[0];
    // The adopted note's id, stored title and spelling are an answer about
    // managed content: the same model/tool approval as a read. (The folder
    // chain was judged above; the note itself is judged too, so a case-variant
    // resolution can never slip past.)
    await egressGate(() => mcpServiceApprovalCheck(ctx.auth, { docIds: [row.id] }, "create_note"));
    // Seed content only into an EMPTY note. "Create" must never become a way to
    // overwrite a note that already says something — that's `update_note`, which
    // the caller can reach for once `adopted` has told it what happened.
    let seeded = false;
    if (input.content) {
      const current = await ctx.docWriter.readContent(input.vaultId, row.id);
      if (current.trim().length === 0) {
        await ctx.docWriter.setContent(input.vaultId, row.id, input.content, writeActor(ctx.auth));
        seeded = true;
      }
    }
    return {
      docId: row.id,
      vaultId: input.vaultId,
      folderId: row.folder_id,
      title: row.title ?? relPathStem(row.rel_path),
      // The row's OWN spelling: the caller asked for a case-variant of a path
      // that already exists, and needs to learn which one this vault uses.
      relPath: row.rel_path,
      adopted: true,
      seeded,
    };
  }
  // After the adopt path, for the same reason as `createFolder`.
  await assertRootNotFrozen(input.vaultId, folderId);

  const docId = randomUUID();
  await pool.query(
    // `created_participant` (migration 041) names WHO created it — the agent
    // for an agent or service token, the person's own row otherwise — so the
    // feed shows the agent, not the human who minted its token.
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by, created_participant)
     VALUES ($1, $2, $3, $4, $5, $1, $6, $7)`,
    [
      docId,
      input.vaultId,
      folderId,
      input.title ?? null,
      storedRelPath,
      creatorId(ctx.auth),
      ctx.auth.participantId,
    ],
  );
  if (input.content) {
    await ctx.docWriter.setContent(input.vaultId, docId, input.content, writeActor(ctx.auth));
  }
  // After the content, so a client that reacts to the announcement by pulling
  // the note finds it already written rather than briefly empty.
  ctx.onRegistryChanged?.(input.vaultId);
  return {
    docId,
    vaultId: input.vaultId,
    folderId,
    title: input.title ?? relPathStem(storedRelPath),
    relPath: storedRelPath,
    adopted: false,
    seeded: Boolean(input.content),
  };
}

/** `createNote({ insertOnly })` found a live note at the path. Internal: never reaches a caller. */
class PathTakenError extends Error {}

/**
 * A copy of a note beside the original: same folder, "<name> copy", then
 * "<name> copy 2"… (`registry/copy-name.ts`, the web's Duplicate names it the
 * same way). It is `readNote` followed by `createNote`, nothing else, so every
 * gate of both applies: the read's permission, egress and freshness rules
 * (under `approved_text_flag` a stale note is copied from its approved text,
 * the only text this caller is served), then the create's folder permission,
 * service placement, run taint and frozen root. The copy is always a NEW note
 * (never an adopted one) with no approval of its own.
 */
export async function duplicateNote(ctx: McpContext, docId: string) {
  const source = await readNote(ctx, docId);
  // "Not uploaded" is not "empty": `readNote` answers "" for a note whose text
  // never reached the server, and a copy of that would be an empty page.
  if ((await ctx.docWriter.peekContent(source.vaultId, docId)) === null) {
    throw new McpToolError("This note's text has not reached the server yet. Try again once it has synced.");
  }
  // A note that is itself Private (or blocked for someone) needs a copy that is
  // Private the same way, which is the app's Duplicate (`registry/copy-privacy.ts`).
  // An agent's `create_note` cannot write those rows, so it is refused here
  // rather than copied into a page the whole folder can read.
  if (await hasFileDenies(pool, docId)) {
    throw new McpToolError(
      "This note is private to specific people, so a copy made here would not stay private. Duplicate it from the app instead.",
      { code: "forbidden" },
    );
  }
  for (let n = 0; n < COPY_NAME_TRIES; n++) {
    const relPath = copyPath(source.relPath, n);
    const taken = await pool.query(
      "SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL LIMIT 1",
      [source.vaultId, relPath],
    );
    if (taken.rowCount) continue;
    try {
      // `insertOnly`: `createNote` would otherwise ADOPT a live note at the
      // path and seed an empty one, i.e. write the copy into somebody else's
      // page. A taken name (seen up front, or lost to a racing insert) is skipped.
      const made = await createNote(ctx, {
        vaultId: source.vaultId,
        relPath,
        folderId: source.folderId,
        content: source.content,
        insertOnly: true,
      });
      return { ...made, copiedFrom: docId };
    } catch (err) {
      if (err instanceof PathTakenError || (err as { code?: string }).code === "23505") continue;
      throw err;
    }
  }
  throw new McpToolError("Too many copies of this note already exist in its folder");
}

/**
 * `requireEditableNote` for a CONTENT write (update/append/edit/blocks): a
 * service token must be approved for the note's managed spaces (inside
 * `mcpWriteCheck`, BEFORE any write: success, "anchor not found", a block id,
 * a revision or a byte count would all answer for managed text), the run's
 * taint must allow the note's folder, and a write into a managed space is
 * audited. Not for delete/move, which have their own rules.
 */
async function requireWritableContent(ctx: McpContext, docId: string, tool: string) {
  const auth = ctx.auth;
  const note = await requireEditableNote(auth, docId);
  await egressGate(() => mcpWriteCheck(auth, note.folder_id, [docId], tool));
  await verifiedLockGate(ctx, note.vault_id, docId);
  return note;
}

/**
 * The verified lock (`governance/verified-lock.ts`) for an MCP content write:
 * a locked page is refused (`verified_locked`) unless the call says
 * `editVerified: true`. Then the write goes ahead and is noted on the call's
 * context with the text's revision before it, so `settleVerifiedWrites` can
 * send the page back to review once the write really changed it.
 */
async function verifiedLockGate(ctx: McpContext, vaultId: string, docId: string) {
  const lock = await readVerifiedLock(docId);
  if (!lock?.locked) return;
  if (ctx.editVerified !== true) {
    throw new McpToolError(VERIFIED_LOCKED_MESSAGE, {
      code: "forbidden",
      data: { code: VERIFIED_LOCKED_CODE, reviewer: lock.reviewer },
    });
  }
  if (!ctx.verifiedWrites || ctx.verifiedWrites.has(docId)) return;
  const before = await ctx.docWriter.peekContent(vaultId, docId);
  ctx.verifiedWrites.set(docId, { vaultId, before: before === null ? null : revisionOf(before), lock });
}

/**
 * After a tool call with `editVerified: true`: every locked page it changed
 * goes back to review, attributed to the token's person (none for a service
 * identity), and the knowing choice is recorded. A write that changed nothing
 * (the same text, a relationship already there) leaves the page Verified.
 * Returns the pages sent back.
 */
export async function settleVerifiedWrites(ctx: McpContext): Promise<string[]> {
  const sent: string[] = [];
  for (const [docId, w] of ctx.verifiedWrites ?? []) {
    const after = await ctx.docWriter.peekContent(w.vaultId, docId);
    const revision = after === null ? null : revisionOf(after);
    if (revision === w.before) continue;
    const actor = writeActor(ctx.auth);
    await recordUnlock(w.lock, actor, "mcp");
    await sendBackToReview(docId, actor, revision);
    sent.push(docId);
  }
  return sent;
}

async function requireEditableNote(auth: McpAuth, docId: string) {
  const note = await locateNote(auth, docId);
  const perm = await mcpDocPermission(auth, docId);
  if (perm !== "edit") {
    throw new McpToolError(
      perm === "view"
        ? "This note is read-only for you (view access or locked)"
        : "You do not have access to this note",
      { code: "forbidden" },
    );
  }
  return note;
}

/**
 * Content-only, so deliberately **no** `onRegistryChanged` here or in
 * `appendNote` — do not "fix" this by adding one.
 *
 * A registry broadcast makes every subscriber recompute its readable-doc set and
 * re-pull the whole folder+note listing. Nothing structural changed, so that work
 * buys nothing, and an assistant writing 20 notes in a session would trigger 20
 * full reconciles on every connected app.
 *
 * The `updated_at` bump below is the one thing that then goes unannounced: a
 * client's mirror of the modified time stays stale until its next full reconcile.
 * The content itself does fan out (the doc-writer publishes it), so what a user
 * sees is correct. If a live modified time is ever wanted, the instrument is a
 * doc-scoped frame (`{t:"touched", docId, updatedAt}`) the client applies to one
 * row — not a whole-tree re-pull.
 */
/**
 * Refuse a write whose caller read a different text (#78). Runs inside the
 * doc's write lock (see `DocWriter.editContent`), so "checked" and "applied"
 * cannot straddle a concurrent edit.
 */
function requireRevision(current: string, expected: string | undefined): void {
  if (expected === undefined) return;
  const actual = revisionOf(current);
  if (actual !== expected) throw new StaleRevisionError(expected, actual);
}

/** Map the doc writer's failures onto user-facing tool errors. */
async function writeOrToolError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StaleRevisionError) {
      throw new McpToolError(err.message, { code: "stale" });
    }
    if (err instanceof EditError) throw new McpToolError(err.message);
    throw err;
  }
}

/**
 * The smallest single replacement that turns `current` into `next`: the shared
 * prefix and suffix are left alone. So `update_note` on a 20 KB note where one
 * paragraph changed touches one paragraph's worth of CRDT — a concurrent edit
 * elsewhere in the note merges instead of being clobbered by a delete-all —
 * while remaining, by construction, a whole-body replacement in effect.
 */
export function replacementOp(current: string, next: string): TextOp[] {
  if (current === next) return [];
  let prefix = 0;
  const max = Math.min(current.length, next.length);
  while (prefix < max && current.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    current.charCodeAt(current.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix++;
  }
  return [
    {
      index: prefix,
      deleteLength: current.length - prefix - suffix,
      insert: next.slice(prefix, next.length - suffix),
    },
  ];
}

export async function updateNote(
  ctx: McpContext,
  docId: string,
  content: string,
  expectedRevision?: string,
) {
  const note = await requireWritableContent(ctx, docId, "update_note");
  // The actor rides along so the edit is attributed to the MCP token's user —
  // an AI write shows up as "edited by <that user>" like any teammate's.
  const { revision } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, expectedRevision);
        return replacementOp(current, content);
      },
      writeActor(ctx.auth),
    ),
  );
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, bytes: content.length, revision };
}

/**
 * Appends already seen, keyed by (docId, idempotencyKey) → the result returned
 * the first time. An agent that retries a timed-out `append_note` with the same
 * key gets that result back instead of a second copy of the text (#78).
 * In-memory and bounded: a key is remembered for {@link APPEND_KEY_TTL_MS} or
 * until the map fills, whichever comes first — a best-effort dedupe window for
 * retries, not a durable ledger (a restart forgets it).
 */
const APPEND_KEY_TTL_MS = 24 * 60 * 60 * 1000;
const APPEND_KEY_CAP = 10_000;
const seenAppends = new Map<string, { at: number; result: { revision: string } }>();

function rememberAppend(key: string, result: { revision: string }): void {
  if (seenAppends.size >= APPEND_KEY_CAP) {
    // Map iteration is insertion-ordered: the first key is the oldest.
    const oldest = seenAppends.keys().next().value;
    if (oldest !== undefined) seenAppends.delete(oldest);
  }
  seenAppends.set(key, { at: Date.now(), result });
}

function recallAppend(key: string): { revision: string } | null {
  const hit = seenAppends.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > APPEND_KEY_TTL_MS) {
    seenAppends.delete(key);
    return null;
  }
  return hit.result;
}

/** Test hook: forget every idempotency key. */
export function resetAppendKeys(): void {
  seenAppends.clear();
}

export async function appendNote(
  ctx: McpContext,
  docId: string,
  text: string,
  opts: { expectedRevision?: string; idempotencyKey?: string } = {},
) {
  const note = await requireWritableContent(ctx, docId, "append_note");
  const key = opts.idempotencyKey ? `${docId}\n${opts.idempotencyKey}` : null;
  if (key) {
    const prior = recallAppend(key);
    if (prior) return { docId, appended: 0, duplicate: true, revision: prior.revision };
  }
  const { revision } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, opts.expectedRevision);
        return [{ index: current.length, deleteLength: 0, insert: text }];
      },
      writeActor(ctx.auth),
    ),
  );
  if (key) rememberAppend(key, { revision });
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, appended: text.length, duplicate: false, revision };
}

// ── targeted edits (#78) ────────────────────────────────────────────────────

/** One `edit_note` instruction. Anchors are matched EXACTLY (no regex). */
export type NoteEdit =
  | { type: "replace"; find: string; replace: string; all?: boolean }
  | { type: "insert_before"; anchor: string; text: string }
  | { type: "insert_after"; anchor: string; text: string }
  | { type: "delete"; find: string; all?: boolean };

/** An edit's anchor was missing or ambiguous — nothing was written. */
export class EditError extends Error {}

function occurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return out;
    out.push(i);
    from = i + needle.length;
  }
}

function anchorOf(edit: NoteEdit): string {
  return edit.type === "replace" || edit.type === "delete" ? edit.find : edit.anchor;
}

/**
 * Turn `edits` into ops against `current`, in order — each edit is matched in
 * the text as left by the previous ones, and its ops are emitted with indices
 * relative to that text (which is exactly how `TextOp`s are applied).
 *
 * Strict on purpose: an anchor must occur EXACTLY once unless the edit says
 * `all`. "Not found" and "ambiguous" are both refused with the count, so an
 * agent gets a conflict it can reason about instead of a change in the wrong
 * place — the failure mode this tool exists to remove.
 */
export function planEdits(current: string, edits: NoteEdit[]): TextOp[] {
  if (edits.length === 0) throw new EditError("edit_note needs at least one edit");
  const ops: TextOp[] = [];
  let text = current;
  edits.forEach((edit, n) => {
    const anchor = anchorOf(edit);
    if (typeof anchor !== "string" || anchor.length === 0) {
      throw new EditError(`edit ${n + 1}: the anchor text must be a non-empty string`);
    }
    const hits = occurrences(text, anchor);
    const all = (edit.type === "replace" || edit.type === "delete") && edit.all === true;
    if (hits.length === 0) {
      throw new EditError(
        `edit ${n + 1} (${edit.type}): anchor not found — the note may have changed; read it again`,
      );
    }
    if (hits.length > 1 && !all) {
      throw new EditError(
        `edit ${n + 1} (${edit.type}): anchor matches ${hits.length} times — include more surrounding text to make it unique` +
          (edit.type === "replace" || edit.type === "delete" ? ", or set all: true" : ""),
      );
    }
    const targets = all ? hits : [hits[0]];
    // Apply right-to-left so earlier indices stay valid within this one edit.
    for (const at of [...targets].reverse()) {
      let op: TextOp;
      switch (edit.type) {
        case "replace":
          op = { index: at, deleteLength: anchor.length, insert: edit.replace };
          break;
        case "delete":
          op = { index: at, deleteLength: anchor.length, insert: "" };
          break;
        case "insert_before":
          op = { index: at, deleteLength: 0, insert: edit.text };
          break;
        case "insert_after":
          op = { index: at + anchor.length, deleteLength: 0, insert: edit.text };
          break;
      }
      ops.push(op);
      text = text.slice(0, op.index) + op.insert + text.slice(op.index + op.deleteLength);
    }
  });
  return ops;
}

export async function editNote(
  ctx: McpContext,
  docId: string,
  edits: NoteEdit[],
  expectedRevision?: string,
) {
  const note = await requireWritableContent(ctx, docId, "edit_note");
  const { revision, content } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, expectedRevision);
        return planEdits(current, edits);
      },
      writeActor(ctx.auth),
    ),
  );
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, applied: edits.length, bytes: content.length, revision };
}

/**
 * `set_page_icon`: give a note its own outline icon and colour, or clear it
 * (`icon: null`, the note then shows its type's icon). The same frontmatter
 * edit the web's icon picker makes, behind `edit_note`'s gates.
 */
export async function setPageIcon(ctx: McpContext, docId: string, icon: unknown, color: unknown) {
  let input: PageIconInput;
  try {
    input = parsePageIcon(icon, color);
  } catch (err) {
    if (err instanceof PageIconError) throw new McpToolError(err.message, { code: "invalid" });
    throw err;
  }
  const note = await requireWritableContent(ctx, docId, "set_page_icon");
  if ((await ctx.docWriter.peekContent(note.vault_id, docId)) === null) {
    throw new McpToolError("This note's text has not reached the server yet, so its icon can't be set", { code: "invalid" });
  }
  let changed = false;
  let result: { revision: string };
  try {
    result = await writeOrToolError(() =>
      ctx.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          const ops = planSetPageIcon(current, input);
          changed = ops.length > 0;
          return ops;
        },
        writeActor(ctx.auth),
      ),
    );
  } catch (err) {
    if (err instanceof SetPropertyError) {
      throw new McpToolError("This note's frontmatter is written in a way this tool can't change; edit it with edit_note", {
        code: "invalid",
      });
    }
    throw err;
  }
  if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, icon: input.icon, color: input.color, changed, revision: result.revision };
}

/**
 * File a note under a type: write `type: <name>` into its frontmatter, the
 * change the Inbox's "File it" makes on the web. One minimal span edit behind
 * `edit_note`'s gates; a value naming a set-up type in any case is written as
 * that type's own name.
 */
export async function fileNoteUnderType(ctx: McpContext, docId: string, rawType: unknown) {
  const note = await requireWritableContent(ctx, docId, "file_page");
  let type: string;
  try {
    type = fileTypeValue(rawType, await listTypeDefs(note.vault_id));
  } catch (err) {
    if (err instanceof FileTypeError) throw new McpToolError(err.message, { code: "invalid" });
    throw err;
  }
  if ((await ctx.docWriter.peekContent(note.vault_id, docId)) === null) {
    throw new McpToolError("This note's text has not reached the server yet, so it can't be filed", { code: "invalid" });
  }
  let changed = false;
  let result: { revision: string };
  try {
    result = await writeOrToolError(() =>
      ctx.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          const ops = planSetProperty(current, "type", type);
          changed = ops.length > 0;
          return ops;
        },
        writeActor(ctx.auth),
      ),
    );
  } catch (err) {
    if (err instanceof SetPropertyError) {
      throw new McpToolError("This note's frontmatter is written in a way this tool can't change; set its type with edit_note", {
        code: "invalid",
      });
    }
    throw err;
  }
  if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, type, changed, revision: result.revision };
}

/**
 * `set_page_property`: set or clear ONE flat frontmatter property of a note,
 * the write the web's board makes when a card moves to another lane. The same
 * minimal span edit as the HTTP property route (`frontmatter-set.ts`), behind
 * `edit_note`'s gates; a frontmatter shape the planner does not model is
 * refused and nothing is written.
 */
export async function setPageProperty(ctx: McpContext, docId: string, key: string, value: unknown) {
  if (value !== null && typeof value !== "string") {
    throw new McpToolError("value is one line of text, or null to clear the property", { code: "invalid" });
  }
  const note = await requireWritableContent(ctx, docId, "set_page_property");
  if ((await ctx.docWriter.peekContent(note.vault_id, docId)) === null) {
    throw new McpToolError("This note's text has not reached the server yet, so its properties can't be set", { code: "invalid" });
  }
  let changed = false;
  let result: { revision: string };
  try {
    result = await writeOrToolError(() =>
      ctx.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          const ops = planSetProperty(current, key.trim(), value);
          changed = ops.length > 0;
          return ops;
        },
        writeActor(ctx.auth),
      ),
    );
  } catch (err) {
    if (err instanceof SetPropertyError) {
      throw new McpToolError(
        err.code === "invalid_key" || err.code === "invalid_value"
          ? err.message
          : "This property is written in a way this tool can't change (a list, several lines, or a frontmatter it can't read); edit it with edit_note",
        { code: "invalid" },
      );
    }
    throw err;
  }
  if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, key: key.trim(), value, changed, revision: result.revision };
}

/** At most this many links are resolved per `list_relationships` call (each costs a lookup). */
const LIST_RELATIONSHIPS_CAP = 200;

/**
 * `list_relationships`: the pages a note points at through its relationship
 * properties (`knowledge/relationships.ts`): Area, Belongs to, Related to and
 * any other property whose values are page links. Same gate as `read_note`
 * (and the text it reads is the text `read_note` would serve). Each link is
 * resolved for THIS caller: a page it cannot open comes back as the link's own
 * text with `found: false`, exactly like a page that does not exist.
 */
export async function listRelationships(ctx: McpContext, docId: string) {
  const read = await readNote(ctx, docId);
  const relations = readRelationships(read.content);
  let budget = LIST_RELATIONSHIPS_CAP;
  let truncated = false;
  const named: string[] = [];
  const relationships = [];
  for (const relation of relations) {
    const pages = [];
    for (const link of relation.targets) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      budget--;
      const hit = await resolveNoteTarget(ctx.auth, read.vaultId, link, "list_relationships");
      if (hit && hit.docId !== docId) named.push(hit.docId);
      pages.push(hit ? { link, found: true, docId: hit.docId, title: hit.title, relPath: hit.relPath } : { link, found: false });
    }
    relationships.push({ relation: relation.key, name: relationLabel(relation.key), pages });
  }
  // A resolved link returns the target's id, title and path: a managed one
  // taints a service token's run, like a listing.
  await mcpRecordListed(ctx.auth, named, "list_relationships");
  return {
    docId,
    vaultId: read.vaultId,
    revision: read.revision,
    relationships,
    // The three every page offers, whether or not this one uses them yet.
    standard: STANDARD_RELATIONS.map((key) => ({ relation: key, name: relationLabel(key) })),
    ...(truncated ? { truncated: true } : {}),
  };
}

function relationToolError(err: unknown): never {
  if (err instanceof RelationInputError) throw new McpToolError(err.message, { code: "invalid" });
  if (err instanceof SetPropertyError) {
    throw new McpToolError(
      err.code === "invalid_key" || err.code === "invalid_value"
        ? err.message
        : "This page's properties are written in a way this tool can't change; edit them with edit_note",
      { code: "invalid" },
    );
  }
  throw err;
}

/** The page an `add_relationship` / `remove_relationship` target names for this caller: a docId first, then a name. */
async function relationTargetPage(auth: McpAuth, vaultId: string, target: string, tool: string) {
  const { rows } = await pool.query<{ id: string; rel_path: string; title: string | null }>(
    "SELECT id, rel_path, title FROM notes WHERE id = $1 AND vault_id = $2 AND deleted_at IS NULL",
    [target, vaultId],
  );
  const byId = rows[0];
  if (byId) {
    const withheld = await mcpWithheldDocs(auth, [byId.id], tool);
    if (!withheld.has(byId.id) && (await mcpDocPermission(auth, byId.id)) !== "none") {
      return { docId: byId.id, title: byId.title ?? relPathStem(byId.rel_path), relPath: byId.rel_path };
    }
  }
  return resolveNoteTarget(auth, vaultId, linkTarget(target) ?? target, tool);
}

/**
 * `add_relationship`: link a note to another page under one relationship
 * (Area, Belongs to, Related to, or one you name). It is one minimal edit of
 * that property's list behind `edit_note`'s gates; the target must be a page
 * this caller can open in the same vault. Adding a page that is already there
 * changes nothing.
 */
export async function addRelationship(ctx: McpContext, docId: string, relation: string, target: string) {
  const note = await requireWritableContent(ctx, docId, "add_relationship");
  const before = await ctx.docWriter.peekContent(note.vault_id, docId);
  if (before === null) {
    throw new McpToolError("This note's text has not reached the server yet, so its relationships can't be set", { code: "invalid" });
  }
  const page = await relationTargetPage(ctx.auth, note.vault_id, target.trim(), "add_relationship");
  if (!page) throw new McpToolError("No page you can open matches that target", { code: "not_found" });
  if (page.docId === docId) throw new McpToolError("A page can't be related to itself", { code: "invalid" });
  // The link writes the target's name and path into this note. A managed
  // target taints a service token's run like a listing, and that has to be
  // on the run BEFORE the write is judged: checked afterwards, a clean run
  // could carry a managed page's name into a note outside its space.
  if (await mcpRecordListed(ctx.auth, [page.docId], "add_relationship")) {
    await egressGate(() => mcpWriteCheck(ctx.auth, note.folder_id, [docId], "add_relationship"));
  }
  // A page that shares its file name with another this caller reads is linked by its whole path.
  const stem = relPathStem(page.relPath);
  const { rows: namesakes } = await pool.query<{ id: string }>(
    `SELECT id FROM notes
      WHERE vault_id = $1 AND deleted_at IS NULL AND id <> $2
        AND (lower(rel_path) = lower($3 || '.md') OR lower(rel_path) LIKE '%/' || lower($4) || '.md' ESCAPE '\\')
      LIMIT 20`,
    [note.vault_id, page.docId, stem, likeEscape(stem)],
  );
  let sharesName = false;
  for (const other of namesakes) {
    if ((await mcpDocPermission(ctx.auth, other.id)) !== "none") {
      sharesName = true;
      break;
    }
  }
  let link: string;
  try {
    link = wikilinkFor(page.relPath, sharesName);
  } catch (err) {
    relationToolError(err);
  }
  // The stored links that already name this page for this caller, whatever
  // their spelling (`[[HR/Travel]]`, `[[Travel.md#Booking|trips]]`, its title):
  // each is resolved like `remove_relationship` does, so the page is never
  // linked twice and a namesake's link never counts as this one. Resolved on
  // the text as it is now, outside the writer's lock (the plan cannot await).
  const same = new Set([linkTarget(link)!.toLowerCase()]);
  const slug = relationSlug(relation);
  const looked = new Set<string>();
  for (const stored of readRelationships(before).find((r) => relationSlug(r.key) === slug)?.targets ?? []) {
    const spelling = stored.toLowerCase();
    if (same.has(spelling) || looked.has(spelling) || looked.size >= LIST_RELATIONSHIPS_CAP) continue;
    looked.add(spelling);
    const hit = await resolveNoteTarget(ctx.auth, note.vault_id, stored, "add_relationship");
    if (hit?.docId === page.docId) same.add(spelling);
  }
  let changed = false;
  let key = "";
  let result: { revision: string };
  try {
    result = await writeOrToolError(() =>
      ctx.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          key = relationKeyOn(current, relation);
          const ops = planEditList(current, key, (items) => {
            if (items.some((item) => same.has(linkTarget(item)?.toLowerCase() ?? ""))) return items;
            if (items.length >= RELATION_PAGES_MAX) {
              throw new RelationInputError("invalid_target", `a relationship holds at most ${RELATION_PAGES_MAX} pages`);
            }
            return [...items, link];
          });
          changed = ops.length > 0;
          return ops;
        },
        writeActor(ctx.auth),
      ),
    );
  } catch (err) {
    relationToolError(err);
  }
  if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, relation: key, name: relationLabel(key), page: { ...page, link: linkTarget(link) }, changed, revision: result.revision };
}

/**
 * `remove_relationship`: take one page out of one of a note's relationships
 * (the last one out removes the property). `target` is the page's docId, its
 * name, or the `link` text `list_relationships` returned, so a link to a page
 * that is gone can be cleared too. Behind `edit_note`'s gates.
 */
export async function removeRelationship(ctx: McpContext, docId: string, relation: string, target: string) {
  const note = await requireWritableContent(ctx, docId, "remove_relationship");
  const before = await ctx.docWriter.peekContent(note.vault_id, docId);
  if (before === null) {
    throw new McpToolError("This note's text has not reached the server yet, so its relationships can't be set", { code: "invalid" });
  }
  const typed = (linkTarget(target) ?? target).trim().replace(/\.md$/i, "").toLowerCase();
  const page = await relationTargetPage(ctx.auth, note.vault_id, target.trim(), "remove_relationship");
  const slug = relationSlug(relation);
  // Which of the stored links go: the one typed as it stands, and every link
  // that names the SAME page for this caller. Each link is resolved rather
  // than matched by file name, so taking out `[[HR/Travel]]` leaves a
  // `[[Travel]]` that is another page.
  const gone = new Set([typed]);
  if (page) {
    for (const link of readRelationships(before).find((r) => relationSlug(r.key) === slug)?.targets ?? []) {
      const hit = await resolveNoteTarget(ctx.auth, note.vault_id, link, "remove_relationship");
      if (hit?.docId === page.docId) gone.add(link.replace(/\.md$/i, "").toLowerCase());
    }
  }
  let changed = false;
  let key = relation.trim();
  let result: { revision: string };
  try {
    result = await writeOrToolError(() =>
      ctx.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          const held = readRelationships(current).find((r) => relationSlug(r.key) === slug);
          if (!held) return [];
          key = held.key;
          const ops = planEditList(current, key, (items) =>
            items.filter((item) => !gone.has((linkTarget(item) ?? "").replace(/\.md$/i, "").toLowerCase())),
          );
          changed = ops.length > 0;
          return ops;
        },
        writeActor(ctx.auth),
      ),
    );
  } catch (err) {
    relationToolError(err);
  }
  if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  // `changed` says which stored links name the target, so a managed one
  // taints a service token's run from here on (nothing of it was written).
  if (page) await mcpRecordListed(ctx.auth, [page.docId], "remove_relationship");
  return { docId, relation: key, name: relationLabel(key), changed, revision: result.revision };
}

function databaseChangesOrToolError(raw: Parameters<typeof parseDatabaseChanges>[0]): DatabaseChanges {
  try {
    return parseDatabaseChanges(raw);
  } catch (err) {
    if (err instanceof DatabaseInputError) throw new McpToolError(err.message, { code: "invalid" });
    throw err;
  }
}

/** A database page's description: plain Markdown under its settings. */
const DATABASE_DESCRIPTION_MAX = 4000;

/**
 * `create_database`: a NEW page that says it is a database whose rows are the
 * pages of one type (`knowledge/database-page.ts`). It is `createNote` with
 * that text, so every gate of a create applies (folder permission, service
 * placement, run taint, the frozen root), and it never adopts or overwrites a
 * page already at the path.
 */
export async function createDatabase(
  ctx: McpContext,
  input: {
    vaultId: string;
    relPath: string;
    type: unknown;
    view?: unknown;
    columns?: unknown;
    group?: unknown;
    sort?: unknown;
    description?: string | null;
  },
) {
  const changes = databaseChangesOrToolError({
    type: input.type,
    view: input.view,
    columns: input.columns ?? undefined,
    group: input.group ?? undefined,
    sort: input.sort ?? undefined,
  });
  if (!changes.type) throw new McpToolError("type is required: the page type whose pages are the rows", { code: "invalid" });
  const description = input.description ?? "";
  if (description.length > DATABASE_DESCRIPTION_MAX) {
    throw new McpToolError(`description is at most ${DATABASE_DESCRIPTION_MAX} characters`, { code: "invalid" });
  }
  // A description that opens its own frontmatter would be read as part of the page's.
  if (/^\s*---/.test(description)) {
    throw new McpToolError("description is plain Markdown; it can't start with ---", { code: "invalid" });
  }
  const content = databaseText({ ...changes, type: changes.type }, description);
  try {
    const made = await createNote(ctx, { vaultId: input.vaultId, relPath: input.relPath, content, insertOnly: true });
    return { docId: made.docId, vaultId: made.vaultId, relPath: made.relPath, database: readDatabaseSettings(content) };
  } catch (err) {
    if (err instanceof PathTakenError || (err as { code?: string }).code === "23505") {
      throw new McpToolError("A page already exists at that path. Pick another name, or change that page with update_database", {
        code: "invalid",
      });
    }
    throw err;
  }
}

/** The note is not a database page. Internal: turned into a tool error. */
class NotDatabaseError extends Error {}

/**
 * `update_database`: change a database page's settings (which pages are its
 * rows, how it opens, the properties shown, the board's grouping, the sort).
 * Minimal span edits of its frontmatter behind `edit_note`'s gates; a page
 * that is not a database is refused, never turned into one.
 */
export async function updateDatabase(
  ctx: McpContext,
  docId: string,
  raw: { type?: unknown; view?: unknown; columns?: unknown; group?: unknown; sort?: unknown },
) {
  const changes = databaseChangesOrToolError(raw);
  if (Object.keys(changes).length === 0) {
    throw new McpToolError("Nothing to change: pass at least one of type, view, columns, group, sort", { code: "invalid" });
  }
  const note = await requireWritableContent(ctx, docId, "update_database");
  if ((await ctx.docWriter.peekContent(note.vault_id, docId)) === null) {
    throw new McpToolError("This note's text has not reached the server yet, so it can't be changed", { code: "invalid" });
  }
  let changed = false;
  let after = "";
  let result: { revision: string };
  try {
    result = await writeOrToolError(() =>
      ctx.docWriter.editContent(
        note.vault_id,
        docId,
        (current) => {
          if (!isDatabaseHead(current.slice(0, FRONTMATTER_CHARS))) throw new NotDatabaseError();
          const ops = planUpdateDatabase(current, changes);
          changed = ops.length > 0;
          after = applyDatabaseOps(current, ops).slice(0, FRONTMATTER_CHARS);
          return ops;
        },
        writeActor(ctx.auth),
      ),
    );
  } catch (err) {
    if (err instanceof NotDatabaseError) {
      throw new McpToolError("This note is not a database page. Make one with create_database", { code: "invalid" });
    }
    if (err instanceof SetPropertyError) {
      throw new McpToolError("This note's frontmatter is written in a way this tool can't change; edit it with edit_note", {
        code: "invalid",
      });
    }
    throw err;
  }
  if (changed) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, changed, revision: result.revision, database: readDatabaseSettings(after) };
}

// ── blocks (S2a) ─────────────────────────────────────────────────────────────
//
// A note's top-level Markdown blocks, addressed by their Obsidian-style `^id`
// anchor. Parsing and planning live in `@noam/contracts/blocks` (pure, shared
// with the desktop); this layer adds the gates, the doc writer and the
// reference resolution. Every write is ONE op over the target block's span,
// planned under the doc writer's per-doc lock, so a human editing another part
// of the note merges with it instead of being overwritten.

/**
 * A reference the caller may not follow, or that leads nowhere. Deliberately
 * one shape for both, with no title, path or id: an unreadable record or blob
 * must be indistinguishable from a missing one (ADR 0001).
 */
const RESTRICTED = { kind: "embed", restricted: true } as const;

type ResolvedRef =
  | typeof RESTRICTED
  | { kind: "note"; docId: string; title: string; relPath: string; subpath: string | null }
  | { kind: "blob"; blobId: string; relPath: string; mime: string | null; size: number | null }
  | { kind: "blob"; ref: string; resolved: false }
  | { kind: "external"; url: string };

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Collapse `.`/`..` segments; null when the path escapes the vault. */
function normalizeVaultPath(path: string): string | null {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

/** `[$3, $4]` for the basename match: the raw name and its LIKE-escaped form. */
function basenameArgs(name: string | null): [string | null, string | null] {
  return name === null ? [null, null] : [name, likeEscape(name)];
}

/** Vault-relative candidates for an embed target, most specific first. */
function blobCandidates(target: string, noteRelPath: string): string[] {
  const dir = noteRelPath.includes("/") ? noteRelPath.slice(0, noteRelPath.lastIndexOf("/")) : "";
  const out: string[] = [];
  for (const raw of [target, safeDecode(target)]) {
    const stripped = raw.replace(/^\/+/, "");
    for (const c of [stripped, dir ? `${dir}/${stripped}` : stripped]) {
      const n = normalizeVaultPath(c);
      if (n && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

/**
 * At most this many embeds are resolved per `list_blocks` call (each costs a
 * few queries). Later ones are not resolved; their block reports how many as
 * `unresolvedEmbeds`, and the result sets `embedsTruncated: true`.
 */
export const LIST_BLOCKS_EMBED_CAP = 200;

/** Per-call memo: whether this caller may be told blob metadata at all. */
interface EmbedScope {
  auth: McpAuth;
  vaultId: string;
  blobMetadata?: Promise<boolean>;
}

/**
 * May this caller learn a blob's id, path, mime and size? A user (session or
 * user token) and a VAULT-WIDE agent token: yes, subject to the W5a gate,
 * because their readable set is the minter's. An agent token scoped to some
 * folders or notes: never. Its only evidence that a blob is "in scope" would
 * be a reference in a note it can edit — and it can write that reference
 * itself (the doc writer re-indexes on every write), so any such check lets
 * the token widen its own scope. It gets the reference as written instead.
 */
function mayDescribeBlobs(scope: EmbedScope): Promise<boolean> {
  scope.blobMetadata ??= mcpScopeIsVaultWide(scope.auth, scope.vaultId);
  return scope.blobMetadata;
}

/**
 * The note a wikilink target names for THIS caller: path → basename → title,
 * case-insensitive, like the desktop index. The first candidate the caller can
 * READ wins, so an unreadable namesake never shadows (or reveals) anything.
 */
async function resolveNoteTarget(
  auth: McpAuth,
  vaultId: string,
  rawTarget: string,
  tool: string,
): Promise<{ docId: string; title: string; relPath: string } | null> {
  const target = rawTarget.replace(/\.md$/i, "");
  const { rows } = await pool.query<{ id: string; rel_path: string; title: string | null }>(
    `SELECT id, rel_path, title FROM notes
      WHERE vault_id = $1 AND deleted_at IS NULL
        AND (lower(rel_path) = lower($2 || '.md')
             OR lower(rel_path) LIKE '%/' || lower($3) || '.md' ESCAPE '\\'
             OR lower(rel_path) = lower($2)
             OR lower(title) = lower($2))
      ORDER BY (lower(rel_path) = lower($2 || '.md')) DESC,
               (lower(rel_path) LIKE '%/' || lower($3) || '.md' ESCAPE '\\') DESC,
               rel_path ASC
      LIMIT 20`,
    [vaultId, target, likeEscape(target)],
  );
  // A service token whose model/tool may not receive a managed note does not
  // learn its id, title or path through a link either (as in list_notes).
  const withheld = await mcpWithheldDocs(auth, rows.map((r) => r.id), tool);
  for (const r of rows) {
    if (withheld.has(r.id)) continue;
    if ((await mcpDocPermission(auth, r.id)) !== "none") {
      return { docId: r.id, title: r.title ?? relPathStem(r.rel_path), relPath: r.rel_path };
    }
  }
  return null;
}

/**
 * Resolve one embed for THIS caller. A blob is described only to a caller
 * {@link mayDescribeBlobs} allows and the W5a gate (`canReadAttachment`) lets
 * read it; a folder/note-scoped agent token gets `{kind: "blob", ref,
 * resolved: false}` for every file reference, found or not. A note embed
 * resolves only when the caller (with an agent token's scope) can read it.
 * Everything else is RESTRICTED. Targets are
 * matched literally: `%`, `_` and `\` in a target are LIKE-escaped.
 */
async function resolveEmbed(
  scope: EmbedScope,
  noteRelPath: string,
  embed: BlockEmbed,
): Promise<ResolvedRef> {
  const { auth, vaultId } = scope;
  if (embed.syntax === "markdown" && embed.external) return { kind: "external", url: embed.url };

  const isFile = embed.syntax === "markdown" || embed.file;
  if (isFile) {
    const target = embed.syntax === "markdown" ? embed.url : embed.target;
    // No lookup at all: whether such a blob exists is metadata too.
    if (!(await mayDescribeBlobs(scope))) return { kind: "blob", ref: target, resolved: false };
    const candidates = blobCandidates(target, noteRelPath);
    const { rows } = await pool.query<{
      id: string;
      rel_path: string;
      mime: string | null;
      size: string | number | null;
    }>(
      `SELECT id, rel_path, mime, size FROM blobs
        WHERE vault_id = $1 AND rel_path IS NOT NULL
          AND (rel_path = ANY($2::text[])
               OR ($3::text IS NOT NULL AND (rel_path = $3 OR rel_path LIKE '%/' || $4 ESCAPE '\\')))
        ORDER BY created_at ASC, id ASC`,
      // Obsidian's `![[name.png]]` resolves by file name anywhere in the vault.
      [vaultId, candidates, ...basenameArgs(embed.syntax === "wikilink" && !target.includes("/") ? target : null)],
    );
    const ranked = [...rows].sort((a, b) => {
      const ia = candidates.indexOf(a.rel_path);
      const ib = candidates.indexOf(b.rel_path);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.rel_path.localeCompare(b.rel_path);
    });
    for (const blob of ranked) {
      if (await canReadAttachment(auth.userId, vaultId, blob.rel_path)) {
        return {
          kind: "blob",
          blobId: blob.id,
          relPath: blob.rel_path,
          mime: blob.mime,
          size: blob.size == null ? null : Number(blob.size),
        };
      }
    }
    return RESTRICTED;
  }

  const hit = await resolveNoteTarget(auth, vaultId, embed.target, "list_blocks");
  if (hit) return { kind: "note", docId: hit.docId, title: hit.title, relPath: hit.relPath, subpath: embed.subpath };
  return RESTRICTED;
}

/**
 * The note's blocks, each with its markdown, `^id` (or null), kind and span,
 * plus the note's `revision`. Same gate as `read_note`. Embeds are resolved per
 * caller (see {@link resolveEmbed}).
 */
export async function listBlocks(ctx: McpContext, docId: string) {
  const note = await locateNote(ctx.auth, docId);
  const perm = await mcpDocPermission(ctx.auth, docId);
  if (perm === "none") {
    throw new McpToolError("You do not have access to this note", { code: "forbidden" });
  }
  await egressGate(() => mcpReadEgress(ctx.auth, [docId], "list_blocks"));
  // Same freshness policy as `read_note`: blocks are the LIVE text with live
  // offsets, so a stale note under `hidden` refuses, and under
  // `approved_text_flag` refuses too (its approved text is `read_note`'s to serve).
  const gov = await aiGovernance(ctx.auth.organizationId, [docId]);
  if (gov && (gov.isHidden(docId) || (gov.mode === "approved_text_flag" && gov.isStale(docId)))) {
    const code = gov.isHidden(docId) ? "stale_hidden" : "stale_approved_only";
    throw new McpToolError(
      code === "stale_hidden"
        ? "stale_hidden: this note is stale and this vault's policy keeps stale notes from AI reads until it is reviewed"
        : "stale_approved_only: this note is stale and this vault's policy serves only its approved text; use read_note",
      { code: "forbidden", data: { code, freshness: gov.freshness(docId) } },
    );
  }
  const content = await ctx.docWriter.readContent(note.vault_id, docId);
  const parsed = parseBlocks(content);
  const blocks = [];
  const scope: EmbedScope = { auth: ctx.auth, vaultId: note.vault_id };
  let budget = LIST_BLOCKS_EMBED_CAP;
  let truncated = false;
  const embeddedNotes: string[] = [];
  for (const [index, b] of parsed.blocks.entries()) {
    const embeds = blockEmbeds(b);
    const refs: ResolvedRef[] = [];
    for (const e of embeds.slice(0, Math.max(0, budget))) {
      const ref = await resolveEmbed(scope, note.rel_path, e);
      if (ref.kind === "note") embeddedNotes.push(ref.docId);
      refs.push(ref);
    }
    const unresolved = embeds.length - refs.length;
    budget -= refs.length;
    if (unresolved > 0) truncated = true;
    blocks.push({
      index,
      id: b.id,
      kind: b.kind,
      ...(b.headingLevel !== undefined ? { headingLevel: b.headingLevel } : {}),
      startOffset: b.startOffset,
      endOffset: b.endOffset,
      ...(b.sectionEndOffset !== undefined ? { sectionEndOffset: b.sectionEndOffset } : {}),
      markdown: b.text,
      ...(refs.length ? { embeds: refs } : {}),
      ...(unresolved > 0 ? { unresolvedEmbeds: unresolved } : {}),
    });
  }
  // A resolved embed returns the target's id, title and path: a managed one
  // taints a service token's run, like a listing (`mcpRecordListed`).
  await mcpRecordListed(ctx.auth, embeddedNotes, "list_blocks");
  return {
    docId,
    vaultId: note.vault_id,
    permission: perm,
    revision: revisionOf(content),
    hasFrontmatter: parsed.frontmatter !== null,
    ...(truncated ? { embedsTruncated: true } : {}),
    blocks,
  };
}

function blockToolError(err: unknown): never {
  if (err instanceof BlockEditError) {
    throw new McpToolError(err.message, { code: err.code === "not_found" ? "not_found" : "invalid" });
  }
  throw err;
}

/** A Yjs-friendly minimal op: only the changed middle of the replaced span. */
function shrinkOp(current: string, op: TextOp): TextOp[] {
  const span = current.slice(op.index, op.index + op.deleteLength);
  return replacementOp(span, op.insert).map((o) => ({ ...o, index: o.index + op.index }));
}

/** Edit one block by its `^id`. Write gate = `edit_note`'s. */
export async function editBlock(
  ctx: McpContext,
  docId: string,
  input: { blockId: string; op: BlockOp; markdown?: string; expectedRevision?: string },
) {
  const note = await requireWritableContent(ctx, docId, "edit_block");
  let blockId = "";
  const { revision, content } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, input.expectedRevision);
        try {
          const plan = planBlockEdit(current, input.blockId, input.op, input.markdown);
          blockId = plan.blockId;
          return plan.ops.flatMap((op) => shrinkOp(current, op));
        } catch (err) {
          return blockToolError(err);
        }
      },
      writeActor(ctx.auth),
    ),
  );
  await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, blockId, op: input.op, bytes: content.length, revision };
}

/** A fresh 6-character id, Obsidian-style. */
function mintBlockId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return [...randomBytes(6)].map((b) => alphabet[b % alphabet.length]).join("");
}

/**
 * Give one block an `^id` (picked by index or by its exact text) and change
 * nothing else; a block that already has one returns it with no write.
 */
export async function anchorBlock(
  ctx: McpContext,
  docId: string,
  locator: { index?: number; text?: string },
  expectedRevision?: string,
) {
  const note = await requireWritableContent(ctx, docId, "anchor_block");
  // Already anchored → answer without taking the write path at all.
  const current = await ctx.docWriter.readContent(note.vault_id, docId);
  try {
    requireRevision(current, expectedRevision);
    const peek = planAnchor(current, locator, mintBlockId);
    if (!peek.created) {
      return { docId, blockId: peek.id, index: peek.index, created: false, revision: revisionOf(current) };
    }
  } catch (err) {
    if (err instanceof StaleRevisionError) throw new McpToolError(err.message, { code: "stale" });
    blockToolError(err);
  }
  // Re-planned under the doc lock: the text may have moved since the peek.
  let result: { id: string; index: number; created: boolean } | null = null;
  const { revision } = await writeOrToolError(() =>
    ctx.docWriter.editContent(
      note.vault_id,
      docId,
      (current) => {
        requireRevision(current, expectedRevision);
        try {
          const plan = planAnchor(current, locator, mintBlockId);
          result = { id: plan.id, index: plan.index, created: plan.created };
          return plan.ops;
        } catch (err) {
          return blockToolError(err);
        }
      },
      writeActor(ctx.auth),
    ),
  );
  const r = result as unknown as { id: string; index: number; created: boolean };
  if (r.created) await pool.query("UPDATE notes SET updated_at = now() WHERE id = $1", [docId]);
  return { docId, blockId: r.id, index: r.index, created: r.created, revision };
}

/** Soft-delete a note (matches the app: sets deleted_at, keeps CRDT history). */
export async function deleteNote(ctx: McpContext, docId: string) {
  const note = await requireEditableNote(ctx.auth, docId);
  await egressGate(() => mcpServiceApprovalCheck(ctx.auth, { docIds: [docId] }, "delete_note"));
  await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [docId]);
  // Drop derived index rows and kick any live editors off the now-gone doc.
  await purgeNoteIndex([docId]);
  ctx.disconnectDoc(note.vault_id, docId);
  // `disconnectDoc` only kicks editors off the doc itself; without this the
  // note stays listed in every open sidebar.
  ctx.onRegistryChanged?.(note.vault_id);
  return { deleted: docId };
}

// ── search ────────────────────────────────────────────────────────────────

/** Longest passage text a search result carries (an agent reads the rest with read_note / read_approved_note). */
export const SEARCH_PASSAGE_CHARS = 600;

/**
 * The pages a credential may SEARCH in one vault, and how: `live` = what it
 * reads live (`mcpReadableDocsInVault`), `approved` = what it may read only as
 * published (a knowledge base page for a published-only reader or any agent:
 * `mcpPublishedReadableDocsInVault` minus `live`). Both go through the same
 * model filter (a service token's managed docs) and lose `hiddenStaleDocs`
 * (stale under `hidden`, overdue in a knowledge base that hides them,
 * obsolete) and hidden kinds (index pages, folder companions).
 */
export async function mcpSearchReadings(
  auth: McpAuth,
  vaultId: string,
  tool: string,
): Promise<{ live: Set<string>; approved: Set<string> }> {
  const live = await mcpFilterReadable(auth, vaultId, await mcpReadableDocsInVault(auth, vaultId), tool);
  const publishedAll = await mcpPublishedReadableDocsInVault(auth, vaultId);
  const publishedOnly = new Set([...publishedAll].filter((id) => !live.has(id)));
  const approved = publishedOnly.size > 0 ? await mcpFilterReadable(auth, vaultId, publishedOnly, tool) : publishedOnly;
  const drop = await hiddenStaleDocs(auth.organizationId, vaultId);
  // A published-only page's kind is its approved text's, never the draft's.
  for (const id of await hiddenNotesAmong([...live], vaultId)) drop.add(id);
  for (const id of await hiddenPublishedAmong([...approved], vaultId)) drop.add(id);
  for (const id of drop) {
    live.delete(id);
    approved.delete(id);
  }
  return { live, approved };
}

/** The query-embedding gate for one search: `egress/policy.ts mcpQueryEmbedCheck`. */
function mayEmbedQueryFor(auth: McpAuth, contextDocIds: string[]) {
  return (embedder: { model: string }) => mcpQueryEmbedCheck(auth, contextDocIds, embedder.model);
}

function cutPassage(text: string): string {
  return text.length <= SEARCH_PASSAGE_CHARS ? text : `${text.slice(0, SEARCH_PASSAGE_CHARS).trimEnd()}…`;
}

/**
 * `search_notes`: hybrid retrieval (`index/hybrid-search.ts`) over the pages
 * this credential may search (`mcpSearchReadings`), approved-first, so a page
 * with an approval is matched and quoted in its approved words. Each result is
 * one page with its best passages (`headingPath`, `blockId`, `revision` of the
 * text the passage was cut from, `reading`), so an agent can cite a section or
 * `edit_block` it; the best passage's fields are repeated on the result. A
 * page read only as published (`access: "published"`) shows its approved name
 * and text and no freshness, and is read with `read_approved_note`.
 */
export async function searchNotes(
  ctx: McpContext,
  vaultId: string,
  query: string,
  k = 10,
  /**
   * Pages whose text the query may carry: the Ask's open note, whose selection
   * and name its chips put in the question (see {@link mayEmbedQueryFor}).
   */
  opts: {
    contextDocIds?: string[];
    /** Linked pages that may come on top of `k` (the Ask: its few sources stay direct hits). */
    linkedBeyondK?: number;
    /** What the vector side embeds instead of `query` (the Ask's question, under a rewritten query); null = keywords only. */
    embedText?: string | null;
  } = {},
) {
  await requireVaultInScope(ctx.auth, vaultId);
  const limit = Number.isFinite(k) && k > 0 ? Math.min(Math.trunc(k), 50) : 10;
  const { live, approved } = await mcpSearchReadings(ctx.auth, vaultId, "search_notes");
  const result = await hybridSearch({
    orgId: ctx.auth.organizationId,
    vaultId,
    query,
    k: limit,
    live,
    approved,
    approvedFirst: true,
    mayEmbedQuery: mayEmbedQueryFor(ctx.auth, opts.contextDocIds ?? []),
    embedText: opts.embedText,
    // Pages whose passages are not written yet still match on the note index.
    pageLists: [await noteTextRanks({ vaultId, query, docIds: live, k: 50 })],
    // One hop along links and relationships, then the capped ranking signals (#203).
    graph: true,
    neighborsBeyondK: opts.linkedBeyondK,
    signals: true,
  });
  const pages = result.pages;
  await mcpRecordReturned(ctx.auth, pages.map((p) => p.docId), "search_notes");
  const faces = await pageFaces(pages);
  const gov = await aiGovernance(
    ctx.auth.organizationId,
    pages.filter((p) => p.access === "live").map((p) => p.docId),
  );
  const out = [];
  for (const p of pages) {
    const face = faces.get(p.docId);
    if (!face) continue; // deleted since the search
    const best = p.passages[0];
    out.push({
      docId: p.docId,
      title: face.title,
      relPath: face.relPath,
      score: p.score,
      access: p.access,
      reading: p.reading,
      headingPath: best?.headingPath ?? null,
      blockId: best?.blockId ?? null,
      revision: best?.revision ?? null,
      // Found through a link or relationship from another result, not by its own words.
      ...(p.graph?.linkedOnly ? { linkedFrom: p.graph.fromDocId, via: p.graph.via } : {}),
      // Internal (the Ask's `linkedBeyondK` only): one of its primary hits, and its own-relevance place.
      ...(opts.linkedBeyondK && p.primaryRank !== undefined ? { primaryRank: p.primaryRank } : {}),
      passages: p.passages.map((x) => ({
        headingPath: x.headingPath,
        blockId: x.blockId,
        text: cutPassage(x.text),
        revision: x.revision,
        reading: x.reading,
      })),
      // A published-only reader gets no freshness: it would describe the draft.
      ...(gov && p.access === "live" ? { freshness: gov.freshness(p.docId) } : {}),
    });
  }
  // A page here only through a link is shown only beside the page that led to
  // it: when that seed went (deleted since the search), the link goes with it.
  const returned = new Set(out.map((r) => r.docId));
  return out.filter((r) => !("linkedFrom" in r) || returned.has(r.linkedFrom as string));
}

/** Pages a `near` query seeds from: the filters then narrow them (a result page holds at most 50). */
export const QUERY_KNOWLEDGE_NEAR_K = 200;

/**
 * Run the structured knowledge query through the same actor/vault scope as the
 * rest of MCP. The query module resolves the readable set before filtering,
 * traversal, counts or evidence, so tool callers cannot use a predicate as a
 * content oracle over notes they cannot read.
 */
export async function queryKnowledgeTool(
  ctx: McpContext,
  vaultId: string,
  query: KnowledgeQuery,
) {
  await requireVaultInScope(ctx.auth, vaultId);
  try {
    const result = await createKnowledgeQuery(
      { actorId: ctx.auth.userId, vaultId },
      // The caller's MCP readable set: an agent's query cannot see past its
      // scopes, and a service token's past what its model may receive. Under ai_stale_mode 'hidden' stale notes leave it too, so they
      // drop out of filters, traversal, counts and evidence alike.
      {
        readableDocs: async (_actorId, vid, db) => {
          const readable = await mcpFilterReadable(
            ctx.auth,
            vid,
            await mcpReadableDocsInVault(ctx.auth, vid, db),
            "query_knowledge",
            db,
          );
          for (const id of await hiddenStaleDocs(ctx.auth.organizationId, vid, db)) readable.delete(id);
          return readable;
        },
        // `near` (#203): the candidates are what search_notes would rank for
        // the text, inside this query's readable set. The same search set
        // (`mcpSearchReadings`: hidden kinds, and stale-hidden and obsolete pages
        // via `hiddenStaleDocs`, left out), the same query-embedding gate (an external embedder never
        // gets a query a tainted run could have built from managed text), graph
        // expansion and signals. Published-only pages are not in this tool's
        // readable set, so only live-readable pages are ever seeds.
        near: async (text, readable, at) => {
          const { live } = await mcpSearchReadings(ctx.auth, vaultId, "query_knowledge");
          const pool = new Set([...live].filter((id) => readable.has(id)));
          const result = await hybridSearch({
            orgId: ctx.auth.organizationId,
            vaultId,
            query: text,
            k: QUERY_KNOWLEDGE_NEAR_K,
            live: pool,
            approvedFirst: true,
            mayEmbedQuery: (embedder) => mcpQueryEmbedCheck(ctx.auth, [], embedder.model, undefined, "query_knowledge"),
            pageLists: [await noteTextRanks({ vaultId, query: text, docIds: pool, k: 50 })],
            graph: true,
            signals: true,
            now: at,
          });
          // The mode is part of the ranking a cursor is bound to (keyword-only once a tainted run's embed is refused).
          return { ids: result.pages.map((p) => p.docId), mode: `${result.vector}:${result.strategy ?? ""}` };
        },
      },
    )(query);
    await mcpRecordReturned(ctx.auth, returnedDocIds(result), "query_knowledge");
    const gov = await aiGovernance(ctx.auth.organizationId, result.items.map((i) => i.docId));
    if (!gov) return result;
    const items = await Promise.all(
      result.items.map(async (item) => {
        const freshness = gov.freshness(item.docId);
        if (gov.mode === "approved_text_flag" && gov.isStale(item.docId)) {
          const approval = await currentApproval(item.docId);
          if (approval) {
            return {
              ...item,
              // The evidence is the APPROVED text, so its revision is the
              // approval's; the live text's revision (which the index
              // fields describe) is reported separately.
              sourceRevision: approval.revision,
              liveRevision: item.sourceRevision,
              passages: knowledgePassages(approval.content, query.text),
              freshness,
              servedText: "approved" as const,
              approvedRevision: approval.revision,
            };
          }
        }
        return { ...item, freshness, servedText: "live" as const };
      }),
    );
    return { ...result, items };
  } catch (error) {
    if (error instanceof KnowledgeQueryError) {
      throw new McpToolError(`${error.code}: ${error.message}`);
    }
    throw error;
  }
}

/** Every `docId` string anywhere in a tool result (the evidence a query returned). */
function returnedDocIds(value: unknown, out: Set<string> = new Set()): string[] {
  if (Array.isArray(value)) {
    for (const v of value) returnedDocIds(v, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "docId" && typeof v === "string") out.add(v);
      else returnedDocIds(v, out);
    }
  }
  return [...out];
}

/**
 * `list_knowledge_base`: every knowledge base page of one vault the caller can
 * reach, and HOW they read it. `access: "live"` pages are drafts this caller
 * works on (read_note); `access: "published"` pages are read as their verified
 * text only (read_approved_note), and a page never verified is not listed for
 * them. Agent and service tokens always get "published": agents read the
 * knowledge base's verified text, never its drafts.
 */
export async function listKnowledgeBase(ctx: McpContext, vaultId: string) {
  await requireVaultInScope(ctx.auth, vaultId);
  // Only the knowledge bases whose folder this caller may see, through the
  // same gates as `list_folders` (an agent token's scopes, a service token's
  // approved models): folder names and team ids are content too.
  const visibleFolders = await mcpVisibleFolders(ctx.auth, vaultId);
  const candidates = (await listKnowledgeBases(ctx.auth.organizationId)).filter(
    (k) => k.vaultId === vaultId && visibleFolders.has(k.folderId),
  );
  const allowedFolders = await mcpFilterFolders(
    ctx.auth,
    vaultId,
    new Set(candidates.map((k) => k.folderId)),
    "list_knowledge_base",
  );
  const kbs = candidates.filter((k) => allowedFolders.has(k.folderId));
  if (kbs.length === 0) return { knowledgeBases: [], pages: [] };
  const { rows: folders } = await pool.query<{ id: string; path: string }>(
    "SELECT id, path FROM folders WHERE id = ANY($1::text[])",
    [kbs.map((k) => k.folderId)],
  );
  const pathOf = new Map(folders.map((f) => [f.id, f.path]));
  const live = await mcpReadableDocsInVault(ctx.auth, vaultId);
  const published = await mcpPublishedReadableDocsInVault(ctx.auth, vaultId);
  const { rows } = await pool.query<{
    id: string;
    title: string | null;
    rel_path: string;
    kb_folder: string;
    approval_revision: string | null;
    approved_at: Date | null;
    approved_rel_path: string | null;
    live_revision: string | null;
    lifecycle: string | null;
  }>(
    `WITH RECURSIVE sub AS (
        SELECT folder_id AS id, folder_id AS kb FROM knowledge_bases WHERE folder_id = ANY($2::text[])
        UNION ALL
        SELECT f.id, sub.kb FROM folders f JOIN sub ON f.parent_id = sub.id
         WHERE NOT EXISTS (SELECT 1 FROM knowledge_bases k WHERE k.folder_id = f.id)
     )
     SELECT n.id, n.title, n.rel_path, sub.kb AS kb_folder, ap.revision AS approval_revision, ap.approved_at,
            ap.rel_path AS approved_rel_path,
            ks.source_revision AS live_revision, lc.state AS lifecycle
       FROM notes n JOIN sub ON sub.id = n.folder_id
       LEFT JOIN note_knowledge_state ks ON ks.doc_id = n.id
       LEFT JOIN note_lifecycle lc ON lc.doc_id = n.id
       LEFT JOIN LATERAL (
         SELECT a.revision, a.approved_at, a.rel_path FROM note_approvals a WHERE a.doc_id = n.id ORDER BY a.id DESC LIMIT 1
       ) ap ON true
      WHERE n.vault_id = $1 AND n.deleted_at IS NULL
      ORDER BY lower(n.rel_path)`,
    [vaultId, kbs.map((k) => k.folderId)],
  );
  const pages: Array<{
    docId: string;
    title: string;
    relPath: string;
    knowledgeBaseFolderId: string;
    access: "live" | "published";
    status: "draft" | "in_review" | "verified";
    publishedAt: string | null;
  }> = [];
  for (const r of rows) {
    const publishedAt = r.approved_at ? new Date(r.approved_at).toISOString() : null;
    const base = { docId: r.id, title: r.title ?? relPathStem(r.rel_path), relPath: r.rel_path, knowledgeBaseFolderId: r.kb_folder };
    if (live.has(r.id)) {
      const status =
        r.lifecycle === "in_review"
          ? ("in_review" as const)
          : r.approval_revision !== null && r.approval_revision === r.live_revision
            ? ("verified" as const)
            : ("draft" as const);
      pages.push({ ...base, access: "live", status, publishedAt });
    } else if (published.has(r.id) && r.approval_revision !== null) {
      // The name it had when it was verified, never a rename made since.
      const shown = publishedRelPath(r.rel_path, r.approved_rel_path);
      pages.push({ ...base, title: relPathStem(shown), relPath: shown, access: "published", status: "verified", publishedAt });
    }
  }
  const allowed = await mcpFilterReadable(ctx.auth, vaultId, new Set(pages.map((p) => p.docId)), "list_knowledge_base");
  const listed = pages.filter((p) => allowed.has(p.docId));
  await mcpRecordListed(ctx.auth, listed.map((p) => p.docId), "list_knowledge_base");
  await mcpRecordReturnedFolders(ctx.auth, vaultId, kbs.map((k) => k.folderId), "list_knowledge_base");
  return {
    knowledgeBases: kbs.map((k) => ({ folderId: k.folderId, groupId: k.groupId, path: pathOf.get(k.folderId) ?? null })),
    pages: listed,
  };
}

/**
 * `submit_for_review`: move a knowledge base draft to In review, exactly like
 * the web's "Submit for review" (`knowledge/review.ts`). Needs live edit access,
 * so agent and service tokens (which never get a knowledge base draft) are
 * refused. There is no tool to verify: a person does that.
 */
export async function submitForReview(ctx: McpContext, docId: string, message: string | null) {
  const note = await locateNote(ctx.auth, docId);
  const permission = await mcpDocPermission(ctx.auth, docId);
  if (permission === "none") throw new McpToolError("You do not have access to this note", { code: "forbidden" });
  await egressGate(() => mcpWriteCheck(ctx.auth, note.folder_id, [docId], "submit_for_review"));
  const result = await reviewAction({
    userId: ctx.auth.userId,
    docId,
    action: "submit",
    message,
    permission,
    docWriter: ctx.docWriter,
  });
  if (!result.ok) {
    throw new McpToolError(`${result.code}: ${result.error}`, {
      code: result.status === 404 ? "not_found" : result.status === 403 ? "forbidden" : "invalid",
      data: { code: result.code },
    });
  }
  return { docId, state: result.state, revision: result.revision };
}
