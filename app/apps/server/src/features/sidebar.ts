import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";

/**
 * Per-user sidebar layout (migration 037 `sidebar_prefs`), one JSONB row per
 * (org, user). Only the caller ever reads or writes their own row.
 *
 * Visibility only: a section the admin turned off (a feature) stays off
 * whatever is stored here — the client intersects the two, so a hidden-list
 * entry for a disabled section is harmless and is kept as written.
 */
export const SIDEBAR_SECTIONS = [
  "inbox",
  "all_notes",
  "archive",
  "my_notes",
  "teams",
  "views",
  "sources",
  "types",
  "factories",
  "agents",
  "folders",
] as const;
export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];
const SECTION_SET = new Set<string>(SIDEBAR_SECTIONS);
/** Shown always ("always shown" in the customize mockup). */
export const UNHIDEABLE: ReadonlySet<string> = new Set(["inbox"]);

export const PIN_KINDS = ["note", "folder", "type", "team", "factory", "view"] as const;
export type PinKind = (typeof PIN_KINDS)[number];
export const MAX_PINS = 200;
const MAX_PIN_ID = 256;

export interface SidebarPrefs {
  order: string[];
  hidden: string[];
  pinned: { kind: PinKind; id: string }[];
}

export const DEFAULT_SIDEBAR_PREFS: SidebarPrefs = {
  order: [...SIDEBAR_SECTIONS],
  hidden: [],
  pinned: [],
};

export class SidebarPrefsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function fail(code: string, message: string): never {
  throw new SidebarPrefsError(code, message);
}

function sectionList(x: unknown, field: string): string[] {
  if (!Array.isArray(x)) fail("invalid_body", `${field} must be an array`);
  if (x.length > SIDEBAR_SECTIONS.length) fail("too_many", `${field} is too long`);
  const out: string[] = [];
  for (const s of x) {
    if (typeof s !== "string" || !SECTION_SET.has(s)) fail("unknown_section", `Unknown section: ${String(s)}`);
    if (out.includes(s)) fail("duplicate_section", `${field} lists ${s} twice`);
    out.push(s);
  }
  return out;
}

export function parseSidebarPrefs(body: unknown): SidebarPrefs {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fail("invalid_body", "Body must be an object");
  }
  const b = body as Record<string, unknown>;
  const order = sectionList(b.order ?? [], "order");
  const hidden = sectionList(b.hidden ?? [], "hidden");
  for (const h of hidden) if (UNHIDEABLE.has(h)) fail("unhideable_section", `${h} is always shown`);
  const rawPins = b.pinned ?? [];
  if (!Array.isArray(rawPins)) fail("invalid_body", "pinned must be an array");
  if (rawPins.length > MAX_PINS) fail("too_many", `At most ${MAX_PINS} pinned items`);
  const seen = new Set<string>();
  const pinned = rawPins.map((p, i) => {
    const r = (p ?? {}) as Record<string, unknown>;
    if (!PIN_KINDS.includes(r.kind as PinKind)) fail("invalid_pin", `pinned[${i}].kind must be one of ${PIN_KINDS.join(", ")}`);
    if (typeof r.id !== "string" || r.id.length < 1 || r.id.length > MAX_PIN_ID) {
      fail("invalid_pin", `pinned[${i}].id must be a 1-${MAX_PIN_ID} character string`);
    }
    const key = `${r.kind}\u0000${r.id}`;
    if (seen.has(key)) fail("duplicate_pin", `pinned[${i}] is listed twice`);
    seen.add(key);
    return { kind: r.kind as PinKind, id: r.id };
  });
  // A partial order is completed with the remaining sections in default order,
  // so a client that does not know a newer section still stores a full list.
  const full = [...order, ...SIDEBAR_SECTIONS.filter((s) => !order.includes(s))];
  return { order: full, hidden, pinned };
}

/** Stored prefs, re-validated on read (a section removed since is dropped). */
export async function getSidebarPrefs(
  orgId: string,
  userId: string,
  db: Queryable = defaultPool,
): Promise<{ prefs: SidebarPrefs; updatedAt: string | null }> {
  const { rows } = await db.query<{ prefs: unknown; updated_at: Date }>(
    "SELECT prefs, updated_at FROM sidebar_prefs WHERE org_id = $1 AND user_id = $2",
    [orgId, userId],
  );
  const row = rows[0];
  if (!row) return { prefs: DEFAULT_SIDEBAR_PREFS, updatedAt: null };
  const stored = row.prefs as Partial<SidebarPrefs>;
  const order = (stored.order ?? []).filter((s) => SECTION_SET.has(s));
  return {
    prefs: {
      order: [...new Set([...order, ...SIDEBAR_SECTIONS])],
      hidden: (stored.hidden ?? []).filter((s) => SECTION_SET.has(s) && !UNHIDEABLE.has(s)),
      pinned: (stored.pinned ?? []).filter((p) => PIN_KINDS.includes(p.kind)),
    },
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function putSidebarPrefs(
  orgId: string,
  userId: string,
  prefs: SidebarPrefs,
  db: Queryable = defaultPool,
): Promise<void> {
  await db.query(
    `INSERT INTO sidebar_prefs (org_id, user_id, prefs, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (org_id, user_id) DO UPDATE SET prefs = EXCLUDED.prefs, updated_at = now()`,
    [orgId, userId, JSON.stringify(prefs)],
  );
}

type Queryable = Pick<pg.Pool, "query">;
