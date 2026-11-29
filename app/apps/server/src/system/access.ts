import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { orgRole } from "../permissions/lookup.js";

/**
 * Who sees what on Settings > System.
 *
 * The AUDIT LOG is a workspace's own: its owners and admins read it, and only
 * its rows.
 *
 * SERVER health (CPU, memory, storage, problems, logs, /metrics tokens,
 * alerts) is about the machine, which every workspace on it shares, so it
 * needs more than a workspace role. With `SYSTEM_ADMIN_EMAILS` set, it is
 * those people (each still an owner or admin of the workspace they ask
 * through). Without it, any owner or admin, but only while the server holds
 * ONE workspace: the usual self-host, where the company's admins are the
 * server's admins. A server with several workspaces and no list shows server
 * health to nobody, rather than to every tenant's admin.
 */

export type SystemAccess =
  | { ok: true; role: "owner" | "admin"; serverWide: boolean; serverWideReason: string | null }
  | { ok: false; status: 403 | 404; error: string };

export async function workspaceCount(): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM organization`);
  return Number(rows[0].n);
}

/**
 * The person's email, only once it is VERIFIED: password sign-up does not
 * verify, so anyone could register a listed address nobody has claimed yet
 * and make their own workspace. Verified means the sign-up email was
 * confirmed, the address came through SSO or SCIM, or an admin set it.
 */
async function verifiedEmailOf(userId: string): Promise<string | null> {
  const { rows } = await pool.query<{ email: string; emailVerified: boolean }>(
    `SELECT email, "emailVerified" FROM "user" WHERE id = $1`,
    [userId],
  );
  return rows[0]?.emailVerified ? (rows[0].email?.toLowerCase() ?? null) : null;
}

export async function systemAccess(userId: string, orgId: string): Promise<SystemAccess> {
  const role = await orgRole(orgId, userId);
  if (!role) return { ok: false, status: 404, error: "Unknown workspace" };
  if (role !== "owner" && role !== "admin") return { ok: false, status: 403, error: "owner_or_admin_required" };
  const list = config.systemAdminEmails;
  if (list) {
    const email = await verifiedEmailOf(userId);
    const serverWide = email !== null && list.includes(email);
    return {
      ok: true,
      role,
      serverWide,
      serverWideReason: serverWide
        ? null
        : "Server health is for the people named in SYSTEM_ADMIN_EMAILS, once their email is verified.",
    };
  }
  const single = (await workspaceCount()) <= 1;
  return {
    ok: true,
    role,
    serverWide: single,
    serverWideReason: single
      ? null
      : "This server holds several workspaces. Set SYSTEM_ADMIN_EMAILS to say who may see server health.",
  };
}
