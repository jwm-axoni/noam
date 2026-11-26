import { randomUUID } from "node:crypto";
import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { effectivePermission } from "../permissions/resolver.js";
import { resolveFeatured, type FeaturedItem } from "./featured.js";

/**
 * The Home portal page's org settings (migrations 039 + 049 `org_home`): a
 * banner, quick-link groups, Featured pages and News posts. One row per org;
 * PUT replaces it in full.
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
/** Featured pages on Home: the first three show there, "See all" shows every one. */
export const MAX_FEATURED = 6;
/** News posts kept; Home shows the newest three, "All news" every one. */
export const MAX_NEWS = 50;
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

export interface FeaturedInput {
  docId: string;
  vaultId: string;
}

/** A News post as sent: `id` names a stored post (its stamps are kept), null = a new one. */
export interface NewsInput {
  id: string | null;
  title: string;
  body: string;
  groupId: string | null;
  target: LinkTarget | null;
  /** Internal (never parsed from a body): the id a NEW post gets, so an MCP caller can be told it. */
  assignId?: string;
}

export interface HomeSettingsInput {
  banner: { title: string; body: string } | null;
  linkGroups: LinkGroup[];
  featured: FeaturedInput[];
  news: NewsInput[];
}

/** What `org_home` holds (user ids only; names are joined on read). */
interface StoredBanner {
  title: string;
  body: string;
  updatedBy: string | null;
  updatedAt: string;
}
interface StoredNews {
  id: string;
  title: string;
  body: string;
  groupId: string | null;
  target: LinkTarget | null;
  postedBy: string | null;
  postedAt: string;
}

type UserRef = { id: string; name: string | null } | null;

export type ResolvedTarget =
  | { kind: "url"; href: string }
  | { kind: "note"; docId: string; vaultId: string; restricted: true }
  | { kind: "note"; docId: string; restricted: false; vaultId: string; title: string; relPath: string };

export interface NewsPost {
  id: string;
  title: string;
  body: string;
  /** The team it is from; null when none was picked or that group is gone. */
  group: { id: string; name: string } | null;
  /** `group.id`, so a GET body can be sent back as a PUT unchanged. */
  groupId: string | null;
  target: ResolvedTarget | null;
  postedBy: UserRef;
  postedAt: string;
}

export interface HomeSettings {
  banner: { title: string; body: string; updatedBy: UserRef; updatedAt: string } | null;
  linkGroups: { title: string; links: (Omit<HomeLink, "target"> & { target: ResolvedTarget })[] }[];
  /** In the order the admins set. */
  featured: FeaturedItem[];
  /** Newest first. */
  news: NewsPost[];
  updatedAt: string | null;
}

export class HomeValidationError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** For `unknown_note`: every linked doc id that is not a live note in its vault. */
    readonly docIds?: string[],
    /** For `unknown_group`: every news group id that is not a live group of the org. */
    readonly groupIds?: string[],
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
  onlyKeys(body, "home", ["banner", "linkGroups", "featured", "news"], ["updatedAt", "canEdit", "ifUpdatedAt"]);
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
    featured: featuredList(has(body, "featured", "home")),
    news: newsList(has(body, "news", "home")),
  };
}

function id(v: unknown, field: string, code: string): string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_DOC_ID_CHARS || /\s/.test(v)) {
    throw new HomeValidationError(`${field} must be an id`, code);
  }
  return v;
}

/** Resolved fields a GET returns on a featured item; sent back verbatim, they are dropped. */
const FEATURED_RESOLVED = ["restricted", "title", "relPath", "excerpt", "team", "owner", "verified", "stale", "cover"];

function featuredList(raw: unknown): FeaturedInput[] {
  if (!Array.isArray(raw)) throw new HomeValidationError("featured must be an array", "invalid_field");
  if (raw.length > MAX_FEATURED) {
    throw new HomeValidationError(`At most ${MAX_FEATURED} featured pages`, "too_many_featured");
  }
  const seen = new Set<string>();
  return raw.map((f, i): FeaturedInput => {
    const field = `featured[${i}]`;
    if (!isObject(f)) throw new HomeValidationError(`${field} must be an object`, "invalid_field");
    onlyKeys(f, field, ["docId", "vaultId"], FEATURED_RESOLVED);
    const item = {
      docId: id(has(f, "docId", field), `${field}.docId`, "invalid_featured"),
      vaultId: id(has(f, "vaultId", field), `${field}.vaultId`, "invalid_featured"),
    };
    if (seen.has(item.docId)) {
      throw new HomeValidationError(`${field} features the same page twice`, "duplicate_featured");
    }
    seen.add(item.docId);
    return item;
  });
}

function newsList(raw: unknown): NewsInput[] {
  if (!Array.isArray(raw)) throw new HomeValidationError("news must be an array", "invalid_field");
  if (raw.length > MAX_NEWS) throw new HomeValidationError(`At most ${MAX_NEWS} news posts`, "too_many_news");
  const ids = new Set<string>();
  return raw.map((n, i): NewsInput => {
    const field = `news[${i}]`;
    if (!isObject(n)) throw new HomeValidationError(`${field} must be an object`, "invalid_field");
    onlyKeys(n, field, ["id", "title", "body", "groupId", "target"], ["group", "postedBy", "postedAt"]);
    const postId = n.id === undefined || n.id === null ? null : id(n.id, `${field}.id`, "invalid_field");
    if (postId !== null) {
      if (ids.has(postId)) throw new HomeValidationError(`${field}.id repeats another post`, "duplicate_post");
      ids.add(postId);
    }
    const groupRaw = has(n, "groupId", field);
    const targetRaw = has(n, "target", field);
    return {
      id: postId,
      title: singleLine(has(n, "title", field), `${field}.title`, MAX_TITLE_CHARS),
      body: text(has(n, "body", field), `${field}.body`, MAX_BODY_CHARS, { allowEmpty: true }),
      groupId: groupRaw === null ? null : id(groupRaw, `${field}.groupId`, "invalid_field"),
      target: targetRaw === null ? null : target(targetRaw, `${field}.target`),
    };
  });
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
  /** What is stored already: only references not in it are checked (an MCP edit). */
  known: HomeSettingsInput | null = null,
): Promise<void> {
  await checkNewsGroups(orgId, input, db, known);
  const seen = new Set(known ? noteLinks(known).map((l) => `${l.vaultId}\u0000${l.docId}`) : []);
  const links = noteLinks(input).filter((l) => !seen.has(`${l.vaultId}\u0000${l.docId}`));
  if (links.length === 0) return;
  const vaultIds = [...new Set(links.map((l) => l.vaultId))];
  const { rows: vaults } = await db.query<{ id: string }>(
    "SELECT id FROM vaults WHERE id = ANY($1::text[]) AND organization_id = $2",
    [vaultIds, orgId],
  );
  const orgVaults = new Set(vaults.map((r) => r.id));
  const badVault = vaultIds.find((id) => !orgVaults.has(id));
  if (badVault) throw new HomeValidationError(`Workspace ${badVault} is not part of this workspace`, "unknown_vault");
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

/** Every News post's team must be a live group of this org. */
async function checkNewsGroups(
  orgId: string,
  input: HomeSettingsInput,
  db: Queryable,
  known: HomeSettingsInput | null,
): Promise<void> {
  const seen = new Set(known ? known.news.map((n) => n.groupId) : []);
  const groupIds = [...new Set(input.news.map((n) => n.groupId).filter((x): x is string => !!x && !seen.has(x)))];
  if (groupIds.length === 0) return;
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM groups WHERE id = ANY($1::text[]) AND org_id = $2 AND deleted_at IS NULL",
    [groupIds, orgId],
  );
  const live = new Set(rows.map((r) => r.id));
  const missing = groupIds.filter((g) => !live.has(g));
  if (missing.length > 0) {
    throw new HomeValidationError(`Team ${missing[0]} is not a group of this workspace`, "unknown_group", undefined, missing);
  }
}

/** Every note a Home names: link tiles, Featured pages and News targets. */
function noteLinks(home: {
  linkGroups: LinkGroup[];
  featured: FeaturedInput[];
  news: { target: LinkTarget | null }[];
}): { docId: string; vaultId: string }[] {
  const out = new Map<string, { docId: string; vaultId: string }>();
  const add = (t: { docId: string; vaultId: string }) =>
    out.set(`${t.vaultId}\u0000${t.docId}`, { docId: t.docId, vaultId: t.vaultId });
  for (const g of home.linkGroups) for (const l of g.links) if (l.target.kind === "note") add(l.target);
  for (const f of home.featured) add(f);
  for (const n of home.news) if (n.target?.kind === "note") add(n.target);
  return [...out.values()];
}

export interface HomeRow {
  banner: StoredBanner | null;
  link_groups: LinkGroup[];
  featured: FeaturedInput[];
  news: StoredNews[];
  updated_at: Date;
}

async function readRow(orgId: string, db: Queryable): Promise<HomeRow | null> {
  const { rows } = await db.query<HomeRow>(
    "SELECT banner, link_groups, featured, news, updated_at FROM org_home WHERE org_id = $1",
    [orgId],
  );
  return rows[0] ?? null;
}

/** Everything stored on Home, as the input shape a PUT or an MCP edit replaces. */
/** The size of `input` as the panel would PUT it back: every new post carries its assigned id. */
function roundTripBytes(input: HomeSettingsInput): number {
  const news = input.news.map(({ assignId: _assignId, ...n }) => ({ ...n, id: n.id ?? "00000000-0000-0000-0000-000000000000" }));
  return Buffer.byteLength(JSON.stringify({ ...input, news, ifUpdatedAt: "0000-00-00T00:00:00.000Z" }));
}

export function storedAsInput(row: HomeRow | null): HomeSettingsInput {
  return {
    banner: row?.banner ? { title: row.banner.title, body: row.banner.body } : null,
    linkGroups: row?.link_groups ?? [],
    featured: row?.featured ?? [],
    news: (row?.news ?? []).map((n) => ({ id: n.id, title: n.title, body: n.body, groupId: n.groupId, target: n.target })),
  };
}

export class HomeConflictError extends Error {
  constructor(readonly currentUpdatedAt: string | null) {
    super("Home changed since it was loaded");
  }
}

/**
 * Run `fn` holding the org's Home lock (a transaction-scoped advisory lock), so
 * the Edit home panel's full PUT and an agent's one-item edit over MCP never
 * interleave a read and a write. `fn` gets the stored row and returns the Home
 * to write, or null to write nothing.
 */
export async function updateHome<T>(
  orgId: string,
  userId: string,
  fn: (row: HomeRow | null) => Promise<{ input: HomeSettingsInput; result: T } | null>,
  /**
   * Check only the pages and teams this write adds (an MCP one-item edit): a
   * team or page deleted since it was stored is already hidden on read, and
   * must not stop every later edit. The panel's full PUT checks everything,
   * because it can show what died and let the admin remove it.
   */
  opts: { checkOnlyNew?: boolean } = {},
): Promise<T | null> {
  const client = await defaultPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('org_home:' || $1))", [orgId]);
    const prev = await readRow(orgId, client);
    const next = await fn(prev);
    if (next) {
      // Every write must leave a Home the panel can still save back: its full PUT
      // is capped at MAX_HOME_BODY_BYTES, so keep room for the panel's own keys,
      // and count each new post with the id the server is about to give it.
      // A write that makes Home smaller always goes through, so a full Home can be trimmed.
      const size = roundTripBytes(next.input);
      if (size > MAX_HOME_BODY_BYTES - 2048 && size > roundTripBytes(storedAsInput(prev))) {
        throw new HomeValidationError(
          "Home is full: remove or shorten some news posts, or trim its links, first",
          "home_too_large",
        );
      }
      await checkNoteLinks(orgId, next.input, client, opts.checkOnlyNew ? storedAsInput(prev) : null);
      await writeRow(orgId, prev, next.input, userId, client);
    }
    await client.query("COMMIT");
    return next ? next.result : null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Replace the org's Home (the Edit home panel's PUT, the demo seed). With
 * `ifUpdatedAt` (the `updatedAt` the panel loaded, null for a Home never
 * saved) a Home someone else changed since is refused with
 * `HomeConflictError` and nothing is written, so a panel opened before an
 * agent posted news cannot silently drop that post.
 */
export async function writeHomeSettings(
  orgId: string,
  input: HomeSettingsInput,
  userId: string,
  opts: { ifUpdatedAt?: string | null } = {},
): Promise<void> {
  await updateHome(orgId, userId, async (prev) => {
    if (opts.ifUpdatedAt !== undefined) {
      const current = prev ? new Date(prev.updated_at).toISOString() : null;
      if (current !== opts.ifUpdatedAt) throw new HomeConflictError(current);
    }
    return { input, result: undefined };
  });
}

/**
 * Write one Home. The banner's `updatedBy/At` moves only when its text
 * changed. A News post keeps its `postedBy/At` for as long as it keeps its id
 * (editing a post does not re-date it); a post sent with no id is new and is
 * stamped now by the caller. An id that names no stored post is refused
 * (`unknown_post`): it is a stale draft, and taking it as new would re-date it.
 */
async function writeRow(
  orgId: string,
  prev: HomeRow | null,
  input: HomeSettingsInput,
  userId: string,
  db: Queryable,
): Promise<void> {
  const now = new Date().toISOString();
  const same = (a: { title: string; body: string } | null | undefined, b: { title: string; body: string }) =>
    !!a && a.title === b.title && a.body === b.body;
  const banner: StoredBanner | null = input.banner
    ? same(prev?.banner, input.banner)
      ? prev!.banner!
      : { ...input.banner, updatedBy: userId, updatedAt: now }
    : null;
  const stored = new Map((prev?.news ?? []).map((n) => [n.id, n]));
  const news: StoredNews[] = input.news.map((n) => {
    if (n.id === null) {
      return { id: n.assignId ?? randomUUID(), title: n.title, body: n.body, groupId: n.groupId, target: n.target, postedBy: userId, postedAt: now };
    }
    const old = stored.get(n.id);
    if (!old) throw new HomeValidationError(`News post ${n.id} no longer exists`, "unknown_post");
    return { ...old, title: n.title, body: n.body, groupId: n.groupId, target: n.target };
  });
  await db.query(
    `INSERT INTO org_home (org_id, banner, link_groups, featured, news, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6, clock_timestamp())
     ON CONFLICT (org_id) DO UPDATE
       SET banner = EXCLUDED.banner, link_groups = EXCLUDED.link_groups,
           featured = EXCLUDED.featured, news = EXCLUDED.news,
           updated_by = EXCLUDED.updated_by,
           -- Strictly later than the last save even within one millisecond, so the
           -- millisecond \`updatedAt\` a panel sends back as \`ifUpdatedAt\` always tells saves apart.
           updated_at = GREATEST(EXCLUDED.updated_at, org_home.updated_at + interval '1 millisecond')`,
    [
      orgId,
      banner === null ? null : JSON.stringify(banner),
      JSON.stringify(input.linkGroups),
      JSON.stringify(input.featured),
      JSON.stringify(news),
      userId,
    ],
  );
}

const stem = (relPath: string) => relPath.replace(/^.*\//, "").replace(/\.[^.]+$/, "");

/** Newest first; a post with an unreadable date sorts last, ties keep the stored order. */
function byPostedDesc(a: StoredNews, b: StoredNews): number {
  const ta = Date.parse(a.postedAt);
  const tb = Date.parse(b.postedAt);
  return (Number.isNaN(tb) ? -Infinity : tb) - (Number.isNaN(ta) ? -Infinity : ta);
}

/**
 * The org's Home as `readerId` may see it. `peekContent` loads a featured
 * page's live text (its excerpt, cover and Verified mark); without it the
 * featured pages come back with no excerpt and no cover.
 */
export async function readHomeSettings(
  orgId: string,
  readerId: string,
  db: Queryable = defaultPool,
  peekContent: ((vaultId: string, docId: string) => Promise<string | null>) | null = null,
  /** Who may see a page; the reader's `effectivePermission` unless MCP narrows it to a token's scope. */
  canRead: (docId: string) => Promise<boolean> = async (docId) => (await effectivePermission(readerId, docId, db)) !== "none",
): Promise<HomeSettings> {
  const row = await readRow(orgId, db);
  if (!row) return { banner: null, linkGroups: [], featured: [], news: [], updatedAt: null };
  const newsRows = [...row.news].sort(byPostedDesc);

  const userIds = [row.banner?.updatedBy, ...newsRows.map((n) => n.postedBy)].filter((x): x is string => !!x);
  const names = new Map<string, string | null>();
  if (userIds.length > 0) {
    const { rows } = await db.query<{ id: string; name: string | null }>(
      `SELECT id, name FROM "user" WHERE id = ANY($1::text[])`,
      [[...new Set(userIds)]],
    );
    for (const r of rows) names.set(r.id, r.name);
  }
  // A deleted account resolves to null rather than to an id nobody can name.
  const ref = (id: string | null): UserRef => (id && names.has(id) ? { id, name: names.get(id) ?? null } : null);

  const groupIds = [...new Set(newsRows.map((n) => n.groupId).filter((x): x is string => !!x))];
  const groupNames = new Map<string, string>();
  if (groupIds.length > 0) {
    const { rows } = await db.query<{ id: string; name: string }>(
      "SELECT id, name FROM groups WHERE id = ANY($1::text[]) AND org_id = $2 AND deleted_at IS NULL",
      [groupIds, orgId],
    );
    for (const r of rows) groupNames.set(r.id, r.name);
  }

  // Resolve note links for THIS reader. Same org, not deleted, and readable
  // per the resolver — anything else is restricted and carries no title.
  const ids = [...new Set(noteLinks({ linkGroups: row.link_groups, featured: row.featured, news: row.news }).map((l) => l.docId))];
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
        if (!(await canRead(r.id))) return;
        readable.set(r.id, { vaultId: r.vault_id, title: r.title ?? stem(r.rel_path), relPath: r.rel_path });
      }),
    );
  }

  const resolve = (t: LinkTarget): ResolvedTarget => {
    if (t.kind === "url") return { kind: "url", href: t.href };
    const hit = readable.get(t.docId);
    // A hit in another collection than the stored one is not this link's note.
    return hit && hit.vaultId === t.vaultId
      ? { kind: "note", docId: t.docId, restricted: false, ...hit }
      : { kind: "note", docId: t.docId, vaultId: t.vaultId, restricted: true };
  };

  const featured = await resolveFeatured(
    orgId,
    row.featured,
    (docId, vaultId) => {
      const hit = readable.get(docId);
      return hit && hit.vaultId === vaultId ? hit : null;
    },
    peekContent,
    db,
  );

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
      links: g.links.map((l) => ({ ...l, target: resolve(l.target) })),
    })),
    featured,
    news: newsRows.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      group: n.groupId && groupNames.has(n.groupId) ? { id: n.groupId, name: groupNames.get(n.groupId)! } : null,
      groupId: n.groupId && groupNames.has(n.groupId) ? n.groupId : null,
      target: n.target ? resolve(n.target) : null,
      postedBy: ref(n.postedBy),
      postedAt: n.postedAt,
    })),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}
