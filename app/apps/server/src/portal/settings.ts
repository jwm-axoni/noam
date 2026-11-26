import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { effectivePermission } from "../permissions/resolver.js";

/**
 * The Home portal page's org settings (migration 039 `org_home`): a banner,
 * quick-link groups and a pinned announcement. One row per org; PUT replaces
 * it in full.
 *
 * Note links store only a `docId` + `vaultId`. Every GET resolves them FOR THE READER: a
 * note they can read comes back with its current title + path, anything else
 * (no access, another org's note, deleted) comes back `restricted: true` with
 * no title at all, so a link never names a note to someone who cannot open it.
 */

type Queryable = Pick<pg.Pool, "query">;

export const HOME_ICONS = [
  "hand",
  "book",
  "org",
  "heart",
  "card",
  "map",
  "laptop",
  "wifi",
  "help",
  "users",
  "code",
] as const;
export type HomeIcon = (typeof HOME_ICONS)[number];

export const MAX_LINK_GROUPS = 8;
export const MAX_LINKS_PER_GROUP = 12;
export const MAX_LABEL_CHARS = 80;
export const MAX_GROUP_TITLE_CHARS = 80;
export const MAX_TITLE_CHARS = 120;
export const MAX_BODY_CHARS = 1000;
export const MAX_HREF_CHARS = 2048;
/** Request body cap for PUT /home: comfortably above the largest valid body (~8 × 12 links). */
export const MAX_HOME_BODY_BYTES = 64 * 1024;
const MAX_DOC_ID_CHARS = 200;
const COLOR_COUNT = 8;

export type LinkTarget = { kind: "note"; docId: string; vaultId: string } | { kind: "url"; href: string };

export interface HomeLink {
  label: string;
  icon: HomeIcon;
  color: number;
  target: LinkTarget;
}

export interface LinkGroup {
  title: string;
  links: HomeLink[];
}

export interface HomeSettingsInput {
  banner: { title: string; body: string } | null;
  linkGroups: LinkGroup[];
  announcement: { title: string; body: string } | null;
}

/** What `org_home` holds (user ids only; names are joined on read). */
interface StoredBanner {
  title: string;
  body: string;
  updatedBy: string | null;
  updatedAt: string;
}
interface StoredAnnouncement {
  title: string;
  body: string;
  pinnedBy: string | null;
  pinnedAt: string;
}

type UserRef = { id: string; name: string | null } | null;

export type ResolvedTarget =
  | { kind: "url"; href: string }
  | { kind: "note"; docId: string; vaultId: string; restricted: true }
  | { kind: "note"; docId: string; restricted: false; vaultId: string; title: string; relPath: string };

export interface HomeSettings {
  banner: { title: string; body: string; updatedBy: UserRef; updatedAt: string } | null;
  linkGroups: { title: string; links: (Omit<HomeLink, "target"> & { target: ResolvedTarget })[] }[];
  announcement: { title: string; body: string; pinnedBy: UserRef; pinnedAt: string } | null;
  updatedAt: string | null;
}

export class HomeValidationError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** For `unknown_note`: every linked doc id that is not a live note in its vault. */
    readonly docIds?: string[],
  ) {
    super(message);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Reject any key outside `allowed`. `ignored` are the server-stamped/resolved
 * fields a client may send back verbatim from a GET; they are dropped, never
 * trusted.
 */
function onlyKeys(o: Record<string, unknown>, field: string, allowed: string[], ignored: string[] = []): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k) && !ignored.includes(k)) {
      throw new HomeValidationError(`${field}.${k} is not a known field`, "unknown_field");
    }
  }
}

function text(v: unknown, field: string, max: number, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof v !== "string") throw new HomeValidationError(`${field} must be a string`, "invalid_field");
  const s = v.trim();
  if (!opts.allowEmpty && s.length === 0) throw new HomeValidationError(`${field} must not be empty`, "invalid_field");
  if (s.length > max) throw new HomeValidationError(`${field} must be at most ${max} characters`, "too_long");
  // NUL cannot be stored in Postgres text/jsonb; other C0 controls (bar tab/newline) have no place here either.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) {
    throw new HomeValidationError(`${field} contains control characters`, "invalid_field");
  }
  // Bidi embeddings/overrides/isolates can make a label read as something else
  // (a link labelled one thing pointing at another); never wanted, bodies included.
  if (BIDI_CONTROLS.test(s)) {
    throw new HomeValidationError(`${field} contains bidirectional control characters`, "invalid_characters");
  }
  return s;
}

const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/;
/** Zero-width spaces/joiners/marks and the BOM: invisible in a one-line label or title. */
const ZERO_WIDTH = /[\u200b-\u200f\ufeff]/;

function singleLine(v: unknown, field: string, max: number): string {
  const s = text(v, field, max);
  if (/[\r\n]/.test(s)) throw new HomeValidationError(`${field} must be a single line`, "invalid_field");
  if (ZERO_WIDTH.test(s)) {
    throw new HomeValidationError(`${field} contains zero-width characters`, "invalid_characters");
  }
  return s;
}

function has(o: Record<string, unknown>, key: string, field: string): unknown {
  if (!(key in o)) throw new HomeValidationError(`${field}.${key} is required (PUT replaces Home in full)`, "missing_field");
  return o[key];
}

function block(v: unknown, field: string, ignored: string[]): { title: string; body: string } | null {
  if (v === null) return null;
  if (!isObject(v)) throw new HomeValidationError(`${field} must be an object or null`, "invalid_field");
  onlyKeys(v, field, ["title", "body"], ignored);
  return {
    title: singleLine(has(v, "title", field), `${field}.title`, MAX_TITLE_CHARS),
    body: text(has(v, "body", field), `${field}.body`, MAX_BODY_CHARS, { allowEmpty: true }),
  };
}

function href(v: unknown, field: string): string {
  if (typeof v !== "string" || v.length === 0) throw new HomeValidationError(`${field} must be a URL`, "invalid_url");
  if (v.length > MAX_HREF_CHARS) throw new HomeValidationError(`${field} must be at most ${MAX_HREF_CHARS} characters`, "too_long");
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new HomeValidationError(`${field} is not a valid URL`, "invalid_url");
  }
  if (url.protocol !== "https:") throw new HomeValidationError(`${field} must be an https:// URL`, "invalid_url");
  if (url.username || url.password) {
    throw new HomeValidationError(`${field} must not carry credentials`, "invalid_url");
  }
  return url.toString();
}

function target(v: unknown, field: string): LinkTarget {
  if (!isObject(v)) throw new HomeValidationError(`${field} must be an object`, "invalid_target");
  if (v.kind === "url") {
    onlyKeys(v, field, ["kind", "href"]);
    return { kind: "url", href: href(has(v, "href", field), `${field}.href`) };
  }
  if (v.kind === "note") {
    onlyKeys(v, field, ["kind", "docId", "vaultId"], ["title", "relPath", "restricted"]);
    const id = (key: "docId" | "vaultId") => {
      const x = has(v, key, field);
      if (typeof x !== "string" || x.length === 0 || x.length > MAX_DOC_ID_CHARS || /\s/.test(x)) {
        throw new HomeValidationError(`${field}.${key} must be an id`, "invalid_target");
      }
      return x;
    };
    return { kind: "note", docId: id("docId"), vaultId: id("vaultId") };
  }
  throw new HomeValidationError(`${field}.kind must be note or url`, "invalid_target");
}

function link(v: unknown, field: string): HomeLink {
  if (!isObject(v)) throw new HomeValidationError(`${field} must be an object`, "invalid_field");
  onlyKeys(v, field, ["label", "icon", "color", "target"]);
  const icon = has(v, "icon", field);
  if (typeof icon !== "string" || !(HOME_ICONS as readonly string[]).includes(icon)) {
    throw new HomeValidationError(`${field}.icon must be one of ${HOME_ICONS.join(", ")}`, "invalid_icon");
  }
  const color = has(v, "color", field);
  if (typeof color !== "number" || !Number.isInteger(color) || color < 0 || color >= COLOR_COUNT) {
    throw new HomeValidationError(`${field}.color must be an integer from 0 to ${COLOR_COUNT - 1}`, "invalid_color");
  }
  return {
    label: singleLine(has(v, "label", field), `${field}.label`, MAX_LABEL_CHARS),
    icon: icon as HomeIcon,
    color,
    target: target(has(v, "target", field), `${field}.target`),
  };
}

/** Shape validation only; `checkNoteLinks` resolves the note ids against the org. */
export function parseHomeSettings(body: unknown): HomeSettingsInput {
  if (!isObject(body)) throw new HomeValidationError("Body must be a JSON object", "invalid_body");
  onlyKeys(body, "home", ["banner", "linkGroups", "announcement"], ["updatedAt", "canEdit"]);
  const groupsRaw = has(body, "linkGroups", "home");
  if (!Array.isArray(groupsRaw)) throw new HomeValidationError("linkGroups must be an array", "invalid_field");
  if (groupsRaw.length > MAX_LINK_GROUPS) {
    throw new HomeValidationError(`At most ${MAX_LINK_GROUPS} link groups`, "too_many_groups");
  }
  const linkGroups = groupsRaw.map((g, i): LinkGroup => {
    const field = `linkGroups[${i}]`;
    if (!isObject(g)) throw new HomeValidationError(`${field} must be an object`, "invalid_field");
    onlyKeys(g, field, ["title", "links"]);
    const links = has(g, "links", field);
    if (!Array.isArray(links)) throw new HomeValidationError(`${field}.links must be an array`, "invalid_field");
    if (links.length > MAX_LINKS_PER_GROUP) {
      throw new HomeValidationError(`At most ${MAX_LINKS_PER_GROUP} links per group`, "too_many_links");
    }
    return {
      title: singleLine(has(g, "title", field), `${field}.title`, MAX_GROUP_TITLE_CHARS),
      links: links.map((l, j) => link(l, `${field}.links[${j}]`)),
    };
  });
  return {
    banner: block(has(body, "banner", "home"), "banner", ["updatedBy", "updatedAt"]),
    linkGroups,
    announcement: block(has(body, "announcement", "home"), "announcement", ["pinnedBy", "pinnedAt"]),
  };
}

/**
 * Every note link must name a live note in THIS org. Checked by existence
 * only — an admin may link a note they cannot read themselves (readers who can
 * will see it; the rest get a restricted link).
 */
export async function checkNoteLinks(
  orgId: string,
  input: HomeSettingsInput,
  db: Queryable = defaultPool,
): Promise<void> {
  const links = noteLinks(input.linkGroups);
  if (links.length === 0) return;
  const vaultIds = [...new Set(links.map((l) => l.vaultId))];
  const { rows: vaults } = await db.query<{ id: string }>(
    "SELECT id FROM vaults WHERE id = ANY($1::text[]) AND organization_id = $2",
    [vaultIds, orgId],
  );
  const orgVaults = new Set(vaults.map((r) => r.id));
  const badVault = vaultIds.find((id) => !orgVaults.has(id));
  if (badVault) throw new HomeValidationError(`Vault ${badVault} does not belong to this vault's org`, "unknown_vault");
  const { rows } = await db.query<{ id: string; vault_id: string }>(
    `SELECT n.id, n.vault_id FROM notes n
      WHERE n.id = ANY($1::text[]) AND n.vault_id = ANY($2::text[]) AND n.deleted_at IS NULL`,
    [links.map((l) => l.docId), vaultIds],
  );
  const found = new Set(rows.map((r) => `${r.vault_id}\u0000${r.id}`));
  const missing = links.filter((l) => !found.has(`${l.vaultId}\u0000${l.docId}`));
  if (missing.length > 0) {
    throw new HomeValidationError(
      `Linked note ${missing[0].docId} is not a note in that workspace`,
      "unknown_note",
      [...new Set(missing.map((l) => l.docId))],
    );
  }
}

function noteLinks(groups: LinkGroup[]): { docId: string; vaultId: string }[] {
  const out = new Map<string, { docId: string; vaultId: string }>();
  for (const g of groups) {
    for (const l of g.links) {
      if (l.target.kind === "note") out.set(`${l.target.vaultId}\u0000${l.target.docId}`, l.target);
    }
  }
  return [...out.values()];
}

interface HomeRow {
  banner: StoredBanner | null;
  link_groups: LinkGroup[];
  announcement: StoredAnnouncement | null;
  updated_at: Date;
}

async function readRow(orgId: string, db: Queryable): Promise<HomeRow | null> {
  const { rows } = await db.query<HomeRow>(
    "SELECT banner, link_groups, announcement, updated_at FROM org_home WHERE org_id = $1",
    [orgId],
  );
  return rows[0] ?? null;
}

/**
 * Replace the org's Home. The banner's `updatedBy/At` and the announcement's
 * `pinnedBy/At` move only when that block's text changed, so re-saving the
 * links does not re-date an untouched announcement.
 */
export async function writeHomeSettings(
  orgId: string,
  input: HomeSettingsInput,
  userId: string,
  db: Queryable = defaultPool,
): Promise<void> {
  const prev = await readRow(orgId, db);
  const now = new Date().toISOString();
  const same = (a: { title: string; body: string } | null | undefined, b: { title: string; body: string }) =>
    !!a && a.title === b.title && a.body === b.body;
  const banner: StoredBanner | null = input.banner
    ? same(prev?.banner, input.banner)
      ? prev!.banner!
      : { ...input.banner, updatedBy: userId, updatedAt: now }
    : null;
  const announcement: StoredAnnouncement | null = input.announcement
    ? same(prev?.announcement, input.announcement)
      ? prev!.announcement!
      : { ...input.announcement, pinnedBy: userId, pinnedAt: now }
    : null;
  await db.query(
    `INSERT INTO org_home (org_id, banner, link_groups, announcement, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, now())
     ON CONFLICT (org_id) DO UPDATE
       SET banner = EXCLUDED.banner, link_groups = EXCLUDED.link_groups,
           announcement = EXCLUDED.announcement, updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at`,
    [
      orgId,
      banner === null ? null : JSON.stringify(banner),
      JSON.stringify(input.linkGroups),
      announcement === null ? null : JSON.stringify(announcement),
      userId,
    ],
  );
}

const stem = (relPath: string) => relPath.replace(/^.*\//, "").replace(/\.[^.]+$/, "");

/** The org's Home as `readerId` may see it. */
export async function readHomeSettings(
  orgId: string,
  readerId: string,
  db: Queryable = defaultPool,
): Promise<HomeSettings> {
  const row = await readRow(orgId, db);
  if (!row) return { banner: null, linkGroups: [], announcement: null, updatedAt: null };

  const userIds = [row.banner?.updatedBy, row.announcement?.pinnedBy].filter((x): x is string => !!x);
  const names = new Map<string, string | null>();
  if (userIds.length > 0) {
    const { rows } = await db.query<{ id: string; name: string | null }>(
      `SELECT id, name FROM "user" WHERE id = ANY($1::text[])`,
      [userIds],
    );
    for (const r of rows) names.set(r.id, r.name);
  }
  // A deleted account resolves to null rather than to an id nobody can name.
  const ref = (id: string | null): UserRef => (id && names.has(id) ? { id, name: names.get(id) ?? null } : null);

  // Resolve note links for THIS reader. Same org, not deleted, and readable
  // per the resolver — anything else is restricted and carries no title.
  const ids = [...new Set(noteLinks(row.link_groups).map((l) => l.docId))];
  const readable = new Map<string, { vaultId: string; title: string; relPath: string }>();
  if (ids.length > 0) {
    const { rows } = await db.query<{ id: string; vault_id: string; title: string | null; rel_path: string }>(
      `SELECT n.id, n.vault_id, n.title, n.rel_path
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = ANY($1::text[]) AND v.organization_id = $2 AND n.deleted_at IS NULL`,
      [ids, orgId],
    );
    await Promise.all(
      rows.map(async (r) => {
        if ((await effectivePermission(readerId, r.id, db)) === "none") return;
        readable.set(r.id, { vaultId: r.vault_id, title: r.title ?? stem(r.rel_path), relPath: r.rel_path });
      }),
    );
  }

  return {
    banner: row.banner
      ? {
          title: row.banner.title,
          body: row.banner.body,
          updatedBy: ref(row.banner.updatedBy),
          updatedAt: row.banner.updatedAt,
        }
      : null,
    linkGroups: row.link_groups.map((g) => ({
      title: g.title,
      links: g.links.map((l) => {
        if (l.target.kind === "url") return { ...l, target: { kind: "url" as const, href: l.target.href } };
        const hit = readable.get(l.target.docId);
        // A hit in another collection than the stored one is not this link's note.
        const resolved: ResolvedTarget =
          hit && hit.vaultId === l.target.vaultId
            ? { kind: "note", docId: l.target.docId, restricted: false, ...hit }
            : { kind: "note", docId: l.target.docId, vaultId: l.target.vaultId, restricted: true };
        return { ...l, target: resolved };
      }),
    })),
    announcement: row.announcement
      ? {
          title: row.announcement.title,
          body: row.announcement.body,
          pinnedBy: ref(row.announcement.pinnedBy),
          pinnedAt: row.announcement.pinnedAt,
        }
      : null,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}
