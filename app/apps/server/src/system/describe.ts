import { pool } from "../db/pool.js";
import { personalSpaceOwner } from "../permissions/personal-spaces.js";
import { ancestorFolderIds } from "../permissions/resolver.js";
import { q } from "./audit.js";

/**
 * Names for audit summary lines: a share's resource and principal in plain
 * words ("the folder “HR/Policies”", "Sales team", "everyone"). Read at write
 * time, so the log keeps the name it had then even after a rename.
 */

/**
 * True when the resource sits inside someone's My notes. Nobody but its owner
 * may see what is in a personal space (`permissions/personal-spaces.ts`), and
 * every owner/admin reads the audit log, so such a row names no page or
 * folder and keeps no resource id.
 */
export async function inPersonalSpace(type: string, id: string): Promise<boolean> {
  if (type === "vault") return false;
  let folderId: string | null = id;
  if (type !== "folder") {
    const { rows } = await pool.query<{ folder_id: string | null }>(
      `SELECT folder_id FROM notes WHERE id = $1 UNION ALL SELECT folder_id FROM files WHERE id = $1 LIMIT 1`,
      [id],
    );
    folderId = rows[0]?.folder_id ?? null;
  }
  if (!folderId) return false;
  return (await personalSpaceOwner(await ancestorFolderIds(pool, folderId))) !== null;
}

/** Never throws (a failed lookup reads "the page" / "the folder"): see `userActor`. */
export async function resourceLabel(type: string, id: string): Promise<string> {
  return resourceLabelUnsafe(type, id).catch(() => (type === "folder" ? "a folder" : "a page"));
}

async function resourceLabelUnsafe(type: string, id: string): Promise<string> {
  if (type === "vault") return "the whole workspace";
  if (await inPersonalSpace(type, id)) return type === "folder" ? "a folder in someone's My notes" : "a page in someone's My notes";
  if (type === "folder") {
    const { rows } = await pool.query<{ path: string }>(`SELECT path FROM folders WHERE id = $1`, [id]);
    return `the folder ${q(rows[0]?.path ?? id)}`;
  }
  const { rows } = await pool.query<{ rel_path: string }>(
    `SELECT rel_path FROM notes WHERE id = $1 UNION ALL SELECT path AS rel_path FROM files WHERE id = $1 LIMIT 1`,
    [id],
  );
  const path = rows[0]?.rel_path ?? id;
  return `the page ${q(path.replace(/\.(md|html)$/i, ""))}`;
}

export async function principalLabel(type: string, id: string | null): Promise<string> {
  if (type === "org" || !id) return "everyone";
  if (type === "group") {
    const { rows } = await pool.query<{ name: string }>(`SELECT name FROM groups WHERE id = $1`, [id]);
    return rows[0]?.name ?? "a group";
  }
  if (type === "agent") {
    const { rows } = await pool.query<{ display_name: string }>(`SELECT display_name FROM participants WHERE id = $1`, [id]);
    return `the agent ${q(rows[0]?.display_name ?? "agent")}`;
  }
  const { rows } = await pool.query<{ name: string | null; email: string }>(`SELECT name, email FROM "user" WHERE id = $1`, [id]);
  return rows[0]?.name?.trim() || rows[0]?.email || "someone";
}

export function permissionWords(p: string): string {
  return p === "edit" ? "edit access" : p === "view" ? "view access" : p === "locked" ? "read-only" : p === "denied" ? "private" : p;
}

export async function shareSummary(
  verb: "set" | "removed",
  share: { resourceType: string; resourceId: string; principalType: string; principalId: string | null; permission: string },
): Promise<string> {
  // A summary is a nicety: a lookup that fails must never fail the change it describes.
  const res = await resourceLabel(share.resourceType, share.resourceId).catch(() => `the ${share.resourceType}`);
  const who = await principalLabel(share.principalType, share.principalId).catch(() => "someone");
  const p = share.permission;
  if (verb === "set") {
    if (p === "denied") return share.principalType === "org" ? `Made ${res} private` : `Blocked ${who} from ${res}`;
    if (p === "locked") return share.principalType === "org" ? `Made ${res} read-only` : `Made ${res} read-only for ${who}`;
    return `Gave ${who} ${permissionWords(p)} to ${res}`;
  }
  if (p === "denied") return share.principalType === "org" ? `Stopped keeping ${res} private` : `Unblocked ${who} from ${res}`;
  if (p === "locked") return share.principalType === "org" ? `Made ${res} editable again` : `Lifted read-only on ${res} for ${who}`;
  return `Removed ${who}'s ${permissionWords(p)} to ${res}`;
}
