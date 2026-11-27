import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool } from "../db/pool.js";
import { FilterValidationError, MAX_FILTERS_PER_PERSON, storedRules, type FilterRule } from "./rules.js";

/**
 * The only reader and writer of `saved_filters` (migration 052). Every call
 * is keyed by (vault, user): a person's filters are theirs alone, and an id
 * that belongs to someone else behaves exactly like one that does not exist.
 * It checks no permissions: the routes and tools decide who the user is.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface SavedFilter {
  id: string;
  name: string;
  rules: FilterRule[];
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  name: string;
  rules: unknown;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = "id, name, rules, created_at, updated_at";

function view(r: Row): SavedFilter {
  return {
    id: r.id,
    name: r.name,
    rules: storedRules(r.rules),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/** A person's filters, oldest first: the order the sidebar lists them in. */
export async function listFilters(vaultId: string, userId: string, db: Queryable = pool): Promise<SavedFilter[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM saved_filters WHERE vault_id = $1 AND user_id = $2 ORDER BY created_at, id`,
    [vaultId, userId],
  );
  return rows.map(view);
}

export async function readFilter(vaultId: string, userId: string, id: string, db: Queryable = pool): Promise<SavedFilter | null> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM saved_filters WHERE id = $1 AND vault_id = $2 AND user_id = $3`,
    [id, vaultId, userId],
  );
  return rows[0] ? view(rows[0]) : null;
}

/** 23505 on the name index: the person already has a filter by that name. */
function nameTaken(err: unknown): never {
  if ((err as { code?: string }).code === "23505") {
    throw new FilterValidationError("name_taken", "You already have a filter with that name");
  }
  throw err;
}

export async function createFilter(
  vaultId: string,
  userId: string,
  name: string,
  rules: FilterRule[],
  db: Queryable = pool,
): Promise<SavedFilter> {
  try {
    // The cap rides in the INSERT, so the count and the write are one statement.
    const { rows } = await db.query<Row>(
      `INSERT INTO saved_filters (id, vault_id, user_id, name, rules)
       SELECT $1, $2, $3, $4, $5::jsonb
        WHERE (SELECT count(*) FROM saved_filters WHERE vault_id = $2 AND user_id = $3) < $6
       RETURNING ${COLUMNS}`,
      [randomUUID(), vaultId, userId, name, JSON.stringify(rules), MAX_FILTERS_PER_PERSON],
    );
    if (!rows[0]) {
      throw new FilterValidationError("too_many_filters", `You can save ${MAX_FILTERS_PER_PERSON} filters at most. Delete one first.`);
    }
    return view(rows[0]);
  } catch (err) {
    if (err instanceof FilterValidationError) throw err;
    return nameTaken(err);
  }
}

export async function updateFilter(
  vaultId: string,
  userId: string,
  id: string,
  name: string,
  rules: FilterRule[],
  db: Queryable = pool,
): Promise<SavedFilter | null> {
  try {
    const { rows } = await db.query<Row>(
      `UPDATE saved_filters SET name = $4, rules = $5::jsonb, updated_at = now()
        WHERE id = $1 AND vault_id = $2 AND user_id = $3
       RETURNING ${COLUMNS}`,
      [id, vaultId, userId, name, JSON.stringify(rules)],
    );
    return rows[0] ? view(rows[0]) : null;
  } catch (err) {
    return nameTaken(err);
  }
}

export async function deleteFilter(vaultId: string, userId: string, id: string, db: Queryable = pool): Promise<boolean> {
  const { rowCount } = await db.query("DELETE FROM saved_filters WHERE id = $1 AND vault_id = $2 AND user_id = $3", [
    id,
    vaultId,
    userId,
  ]);
  return (rowCount ?? 0) > 0;
}
