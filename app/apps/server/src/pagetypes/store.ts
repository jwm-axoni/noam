import type pg from "pg";
import { pool } from "../db/pool.js";
import { isHiddenHead, scanHeads } from "../registry/note-kinds.js";
import {
  MAX_TYPES_PER_VAULT,
  TypeValidationError,
  storedProperties,
  typeKey,
  type TypeDef,
  type TypeProperty,
} from "./defs.js";
import { canonicalType, effectiveTypes, typeNeedles } from "./match.js";

/**
 * The only reader and writer of `page_types` (migration 053), and the one
 * place a page's types are read for a list ({@link typeReader}). It checks no
 * permissions: the routes and tools decide who may write.
 */

type Queryable = Pick<pg.Pool, "query">;

export interface StoredType extends TypeDef {
  updatedAt: string;
}

interface Row {
  key: string;
  name: string;
  properties: unknown;
  updated_at: Date;
}

function view(r: Row): StoredType {
  return {
    key: r.key,
    name: r.name,
    properties: storedProperties(r.properties),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/** A vault's type definitions, by name. */
export async function listTypeDefs(vaultId: string, db: Queryable = pool): Promise<StoredType[]> {
  const { rows } = await db.query<Row>(
    "SELECT key, name, properties, updated_at FROM page_types WHERE vault_id = $1 ORDER BY lower(name), key",
    [vaultId],
  );
  return rows.map(view);
}

/** Every vault's definitions in one organization, by vault id (the governance sweep reads across vaults). */
export async function typeDefsOfOrg(orgId: string, db: Queryable = pool): Promise<Map<string, StoredType[]>> {
  const { rows } = await db.query<Row & { vault_id: string }>(
    `SELECT t.vault_id, t.key, t.name, t.properties, t.updated_at
       FROM page_types t JOIN vaults v ON v.id = t.vault_id
      WHERE v.organization_id = $1 ORDER BY lower(t.name), t.key`,
    [orgId],
  );
  const out = new Map<string, StoredType[]>();
  for (const r of rows) {
    if (!out.has(r.vault_id)) out.set(r.vault_id, []);
    out.get(r.vault_id)!.push(view(r));
  }
  return out;
}

/**
 * Create or replace one type. The row is keyed by the name's lowercased form,
 * so saving "Meetings" over "meetings" renames it in place. A new type past
 * the cap is refused (counted under a per-vault lock, so two saves at once
 * cannot pass it).
 */
export async function saveTypeDef(
  vaultId: string,
  userId: string | null,
  name: string,
  properties: TypeProperty[],
): Promise<StoredType> {
  const client = await pool.connect();
  let row: Row | undefined;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('page_types:' || $1))", [vaultId]);
    const { rows } = await client.query<Row>(
      `INSERT INTO page_types (vault_id, key, name, properties, updated_by)
       SELECT $1, $2, $3, $4::jsonb, $5
        WHERE EXISTS (SELECT 1 FROM page_types WHERE vault_id = $1 AND key = $2)
           OR (SELECT count(*) FROM page_types WHERE vault_id = $1) < $6
       ON CONFLICT (vault_id, key) DO UPDATE
         SET name = EXCLUDED.name, properties = EXCLUDED.properties,
             updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING key, name, properties, updated_at`,
      [vaultId, typeKey(name), name, JSON.stringify(properties), userId, MAX_TYPES_PER_VAULT],
    );
    await client.query("COMMIT");
    row = rows[0];
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (!row) {
    throw new TypeValidationError("too_many_types", `A workspace has ${MAX_TYPES_PER_VAULT} types at most. Delete one first.`);
  }
  return view(row);
}

/** A key that could be one (a NUL or an overlong key never reaches the query). */
const plausibleKey = (key: string): boolean => key.length > 0 && key.length <= 40 && !key.includes("\u0000");

export async function readTypeDef(vaultId: string, key: string, db: Queryable = pool): Promise<StoredType | null> {
  if (!plausibleKey(key)) return null;
  const { rows } = await db.query<Row>(
    "SELECT key, name, properties, updated_at FROM page_types WHERE vault_id = $1 AND key = $2",
    [vaultId, key],
  );
  return rows[0] ? view(rows[0]) : null;
}

/** Forget a type's properties. Pages that say `type:` keep saying it. */
export async function deleteTypeDef(vaultId: string, key: string, db: Queryable = pool): Promise<boolean> {
  if (!plausibleKey(key)) return false;
  const { rowCount } = await db.query("DELETE FROM page_types WHERE vault_id = $1 AND key = $2", [vaultId, key]);
  return (rowCount ?? 0) > 0;
}

/**
 * How lists read a page's types in one vault: `needles` for `scanHeads`, and
 * `typesOf` for a frontmatter window (null for a hidden-kind note). With no
 * definition that asks for a property this is exactly the frontmatter `type`.
 */
export interface TypeReader {
  defs: StoredType[];
  needles: string[];
  typesOf(head: string): string[] | null;
  /** Whether a page is of the type a list, a rule or a URL asked for, whatever case it was asked in. */
  is(head: string, type: string): boolean;
}

export function typeReaderFor(defs: StoredType[]): TypeReader {
  return {
    defs,
    needles: typeNeedles(defs),
    typesOf: (head) => (isHiddenHead(head) ? null : effectiveTypes(head, defs)),
    is: (head, type) => !isHiddenHead(head) && effectiveTypes(head, defs).includes(canonicalType(type, defs)),
  };
}

export async function typeReader(vaultId: string, db: Queryable = pool): Promise<TypeReader> {
  return typeReaderFor(await listTypeDefs(vaultId, db));
}

/** Each note's types among `ids` (notes with none, or hidden, have no entry). */
export async function typesOfNotes(
  vaultId: string,
  ids: readonly string[],
  reader: TypeReader,
  db: Queryable = pool,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  await scanHeads(ids, reader.needles, (id, head) => {
    const types = reader.typesOf(head);
    if (types && types.length > 0) out.set(id, types);
  }, vaultId, db);
  return out;
}
