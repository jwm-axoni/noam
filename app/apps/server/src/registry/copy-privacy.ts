import { randomUUID } from "node:crypto";

/**
 * A copy of a page must not be easier to read than the page. Most of what
 * decides who reads a note sits on its FOLDER (grants, a personal space, a
 * knowledge base, a managed space), and a copy stays in the folder, so it
 * inherits all of that. The exception is a restriction on the note ITSELF: a
 * `denied` share row on the file, which is what "Private" on one page writes
 * (the org row) and what a per-person block writes (a user row). Those are
 * carried over to the copy. View/edit grants on the original are NOT copied
 * (fewer readers is the safe direction), and neither is `locked`, which caps
 * editing and hides nothing.
 */

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null; rows: any[] }>;
}

/** True when the note itself carries a `denied` row (it is Private, or blocked for someone). */
export async function hasFileDenies(db: Queryable, docId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "SELECT 1 FROM shares WHERE resource_type = 'file' AND resource_id = $1 AND permission = 'denied' LIMIT 1",
    [docId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Copy the source note's own `denied` rows onto `copyId`, and give `userId`
 * (who made the copy) an `edit` row when the copy is Private, so the copy is
 * theirs to open. Call it in the transaction that inserts the copy's row,
 * before any text is written.
 */
export async function copyFileDenies(
  db: Queryable,
  input: { sourceId: string; copyId: string; userId: string },
): Promise<void> {
  const { rows } = await db.query(
    `SELECT org_id, principal_type, principal_id FROM shares
      WHERE resource_type = 'file' AND resource_id = $1 AND permission = 'denied'`,
    [input.sourceId],
  );
  let orgDenied: string | null = null;
  for (const r of rows as { org_id: string; principal_type: string; principal_id: string }[]) {
    await db.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
       VALUES ($1, $2, 'file', $3, $4, $5, 'denied', $6)
       ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
      [randomUUID(), r.org_id, input.copyId, r.principal_type, r.principal_id, input.userId],
    );
    if (r.principal_type === "org") orgDenied = r.org_id;
  }
  if (orgDenied) {
    await db.query(
      `INSERT INTO shares (id, org_id, resource_type, resource_id, principal_type, principal_id, permission, created_by)
       VALUES ($1, $2, 'file', $3, 'user', $4, 'edit', $4)
       ON CONFLICT (resource_type, resource_id, principal_type, principal_id) DO NOTHING`,
      [randomUUID(), orgDenied, input.copyId, input.userId],
    );
  }
}
