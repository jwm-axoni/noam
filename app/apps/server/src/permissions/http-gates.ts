import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { orgRole, vaultOrg } from "./lookup.js";
import {
  ancestorFolderIds,
  buildAccessContext,
  effectivePermission,
  isDenied,
  isLocked,
  resolveAccessForUser,
  vaultBaseline,
} from "./resolver.js";
import { listPublishedReadableDocsInVault, listReadableDocsInVault, vaultAccess } from "./vault-docs.js";
import { userGroupIdsSql } from "./groups.js";
import { kbDraftWriteAllowed } from "./kb-drafts.js";

type Queryable = Pick<pg.Pool, "query">;

/** Escape SQL LIKE metacharacters so a value is matched literally under
 *  `LIKE … ESCAPE '\'`. */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** One encoder, guarded: a lone surrogate cannot be encoded, and the raw
 *  needle still matches it. */
function tryEncode(path: string, encode: (p: string) => string): string {
  try {
    return encode(path);
  } catch {
    return path;
  }
}

/**
 * The spellings an embed of `path` may use: raw (`attachments/My Pic.png`),
 * `encodeURI` (`attachments/My%20Pic.png`) and `encodeURIComponent` per segment
 * (`attachments/Q%232.png` for `attachments/Q#2.png`; `encodeURI` leaves `#`,
 * `?`, `(` and `)` alone, and per-segment is what the web paste writes). Mixed
 * spellings (one character encoded, another raw) are a known gap: note text is
 * never decoded.
 */
function spellings(path: string): string[] {
  return [
    path,
    tryEncode(path, encodeURI),
    tryEncode(path, (p) => p.split("/").map(encodeURIComponent).join("/")),
  ];
}

/** How many needles each path gets: one per spelling. */
const NEEDLES = 3;

/**
 * The LIKE needles for each path, one array per spelling (parallel to `paths`),
 * each escaped. A spelling equal to an earlier one of the same path is `null`:
 * deduped without changing the arity, since `LIKE '%' || NULL || '%'` is NULL
 * and drops out of the OR.
 */
function referenceNeedles(paths: string[]): (string | null)[][] {
  const columns: (string | null)[][] = Array.from({ length: NEEDLES }, () => []);
  for (const path of paths) {
    const seen = new Set<string>();
    spellings(path).forEach((spelling, k) => {
      columns[k].push(seen.has(spelling) ? null : likeEscape(spelling));
      seen.add(spelling);
    });
  }
  return columns;
}

/**
 * "Does note-index row `alias` embed the path whose needles are `needles`?"
 * Any spelling counts (see {@link spellings}). Still a substring test: a prose
 * mention counts as an embed (known, by design).
 *
 * The two sides differ in case on purpose. WITHHOLD (`ILIKE`): a hidden note
 * writing `Attachments/BOARD.png` still withholds `attachments/board.png`,
 * because withholding more is the safe direction. GRANT (`LIKE`): a readable
 * note's `board.png` grants `attachments/board.png` only, never an
 * `attachments/Board.png` that only a hidden note embeds.
 */
function embedsSql(alias: string, needles: string[], side: "grant" | "withhold"): string {
  const op = side === "grant" ? "LIKE" : "ILIKE";
  return `(${needles
    .map((n) => `${alias}.content ${op} '%' || ${n} || '%' ESCAPE '\\'`)
    .join("\n          OR ")})`;
}

/** `$a::text[], $b::text[], ...` for an unnest of the needle columns. */
const needleParams = (first: number) =>
  Array.from({ length: NEEDLES }, (_, k) => `$${first + k}::text[]`).join(", ");
const needleCols = Array.from({ length: NEEDLES }, (_, k) => `n${k}`);
const unnestNeedles = needleCols.map((c) => `p.${c}`);
const singleNeedles = (first: number) => Array.from({ length: NEEDLES }, (_, k) => `$${first + k}`);

/**
 * The texts an attachment reference is looked for in, as one
 * `t(doc_id, src, content, dir)` row set: the indexed LIVE text (`src = 'live'`)
 * of the `liveIds` docs and the CURRENT approval (`src = 'approved'`, the newest
 * `note_approvals` row, as `approvals/store.ts currentApproval` reads it) of the
 * `approvedIds` docs. Superseded approvals never count. `dir` is the note's live
 * folder path ('' at the root), which a page-relative embed is resolved against,
 * as the editor resolves it (`assetResolver.ts resolveVaultReference`). Used on
 * both sides: on the grant side it is "the text this person reads", on the
 * withhold side "the text hidden from them".
 */
function textsSql(vaultParam: string, liveIds: string, approvedIds: string): string {
  const dir = `CASE WHEN strpos(n.rel_path, '/') > 0
               THEN left(n.rel_path, length(n.rel_path) - strpos(reverse(n.rel_path), '/'))
               ELSE '' END`;
  return `(
      SELECT ni.doc_id, 'live' AS src, ni.content, ${dir} AS dir FROM note_index ni
        LEFT JOIN notes n ON n.id = ni.doc_id
       WHERE ni.vault_id = ${vaultParam} AND ni.doc_id = ANY(${liveIds}::text[])
      UNION ALL
      SELECT cur.doc_id, 'approved' AS src, cur.content, ${dir} AS dir FROM (
        SELECT DISTINCT ON (a.doc_id) a.doc_id, a.content FROM note_approvals a
         WHERE a.doc_id = ANY(${approvedIds}::text[])
         ORDER BY a.doc_id, a.id DESC
      ) cur
        LEFT JOIN notes n ON n.id = cur.doc_id
    ) t`;
}

/** Escape a literal for a Postgres ARE regex. */
function regexEscape(s: string): string {
  return s.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
}

/** One alternation of every spelling of `path`, escaped. */
function spellingsRegex(path: string): string {
  return `(?:${[...new Set(spellings(path))].map(regexEscape).join("|")})`;
}

/**
 * Where a path a text names may start: the start of the text or of a link
 * destination or value (`(`, `[`, `<`, a quote, whitespace, `|`, `:` as in
 * `asset:attachments/…`, `=`, `,`, a backtick). Without it a published
 * `/archive/attachments/cover.png` also named a draft-only
 * `attachments/cover.png`.
 */
const PATH_START = "(?:^|[[:space:]([<\"'`|:=,])";
/**
 * What may follow a path for it to be the WHOLE path a text names: the end of
 * the text or a character that cannot continue a file name. Without it a
 * published `attachments/cover.png.webp` (or `cover.png-v2`) also named the
 * draft-only `attachments/cover.png`. A space still ends a path, because
 * `![](a.png "title")` needs it; a raw-spelled `a.png (1).png` embedded with
 * spaces therefore still names `a.png` too (known gap).
 */
const PATH_END = "(?=$|[^[:alnum:]._~%+=@!$&/-])";

/**
 * `path` written relative to folder `dir` ('' = the root), as the editor would
 * resolve it back: `KB/diagram.png` from `KB/Office` is `../diagram.png`. Null
 * from the root, where the relative spelling IS the full path.
 */
function relativeTo(dir: string, path: string, caseless: boolean): string | null {
  if (!dir) return null;
  const from = dir.split("/");
  const to = path.split("/");
  const same = (a: string, b: string) => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
  let common = 0;
  while (common < from.length && common < to.length - 1 && same(from[common], to[common])) common++;
  return "../".repeat(from.length - common) + to.slice(common).join("/");
}

/**
 * The regex a text in folder `dir` must match to name `path`:
 *  - the full vault path, from the start of a destination, optionally rooted
 *    (`/`), dotted (`./`) or climbing (`../`), as `noam_cover: attachments/…`,
 *    `asset:attachments/…`, `![](/attachments/…)` and `![](../attachments/…)` all
 *    name it; or
 *  - the path relative to the note's own folder (`./plan.png`, `maps/site.png`,
 *    `../diagram.png`), as the editor resolves it.
 * The grant side wants the whole path at both ends. The withhold side lets the
 * full path match anywhere (withholding more is the safe way) and bounds only
 * the relative one, which as a bare file name would match far too much.
 */
function referenceRegex(path: string, dir: string, side: "grant" | "withhold"): string {
  const rel = relativeTo(dir, path, side === "withhold");
  const relAlt = rel ? `|${PATH_START}(?:\\./)?${spellingsRegex(rel)}${PATH_END}` : "";
  const full = side === "grant"
    ? `${PATH_START}(?:/|\\./|(?:\\.\\./)+)?${spellingsRegex(path)}${PATH_END}`
    : spellingsRegex(path);
  return `(?:${full}${relAlt})`;
}

/**
 * Which of `paths` some text names (see {@link referenceRegex}), on the grant
 * or the withhold side ({@link embedsSql} explains why the two differ in case).
 *
 * Two queries, so no text is ever read into this process: the first finds the
 * texts that contain a path's FILE NAME at all (a plain LIKE, which every way
 * of naming the file needs), with their folder; the second checks each of
 * those (text, path) pairs against the regex built for that text's folder.
 */
async function referencedPaths(
  db: Queryable,
  vaultId: string,
  liveIds: Iterable<string>,
  approvedIds: Iterable<string>,
  paths: string[],
  side: "grant" | "withhold",
): Promise<Set<string>> {
  const live = [...liveIds];
  const approved = [...approvedIds];
  if (paths.length === 0 || (live.length === 0 && approved.length === 0)) return new Set();
  const names = paths.map((path) => path.slice(path.lastIndexOf("/") + 1));
  const { rows: hits } = await db.query<{ rel_path: string; doc_id: string; src: string; dir: string }>(
    `WITH t AS NOT MATERIALIZED (SELECT * FROM ${textsSql("$1", "$2", "$3")})
     SELECT DISTINCT p.rel_path, t.doc_id, t.src, t.dir
       FROM unnest($4::text[], ${needleParams(5)}) AS p(rel_path, ${needleCols.join(", ")})
       JOIN t ON ${embedsSql("t", unnestNeedles, side)}`,
    [vaultId, live, approved, paths, ...referenceNeedles(names)],
  );
  if (hits.length === 0) return new Set();
  const { rows } = await db.query<{ rel_path: string }>(
    `WITH t AS NOT MATERIALIZED (SELECT * FROM ${textsSql("$1", "$2", "$3")})
     SELECT DISTINCT c.rel_path
       FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) AS c(doc_id, src, rel_path, rx)
      WHERE EXISTS (
        SELECT 1 FROM t WHERE t.doc_id = c.doc_id AND t.src = c.src
           AND t.content ${side === "grant" ? "~" : "~*"} c.rx
      )`,
    [
      vaultId,
      hits.filter((h) => h.src === "live").map((h) => h.doc_id),
      hits.filter((h) => h.src === "approved").map((h) => h.doc_id),
      hits.map((h) => h.doc_id),
      hits.map((h) => h.src),
      hits.map((h) => h.rel_path),
      hits.map((h) => referenceRegex(h.rel_path, h.dir ?? "", side)),
    ],
  );
  return new Set(rows.map((r) => r.rel_path));
}

/**
 * The two texts `userId` may read in `vaultId`: `live` is the live readable set
 * (whose indexed text grants attachments); `published` the docs whose CURRENT
 * approval they may read (whose approved text grants them too). The two differ
 * only inside a knowledge base (`knowledge/base.ts`), where a published-only
 * reader is in `published` but not in `live`, so the draft never grants them
 * anything. `published` ⊇ `live`, and without a knowledge base in the vault the
 * second listing is skipped because it would equal the first.
 */
async function readingSets(
  userId: string,
  vaultId: string,
  db: Queryable,
): Promise<{ live: Set<string>; published: Set<string> }> {
  const live = await listReadableDocsInVault(userId, vaultId, db);
  const { rows } = await db.query("SELECT 1 FROM knowledge_bases WHERE vault_id = $1 LIMIT 1", [vaultId]);
  if (rows.length === 0) return { live, published: live };
  return { live, published: await listPublishedReadableDocsInVault(userId, vaultId, db) };
}

/**
 * Does any of `docIds` (live note-index rows in `vaultId`) embed `relPath`?
 * The WITHHOLD side of {@link embedsSql} (case-insensitive), because the one
 * caller (`egress/policy.ts`, public serving of attachments referenced from
 * managed notes) withholds on a match and withholding more is the safe way.
 */
export async function anyDocEmbeds(
  vaultId: string,
  docIds: string[],
  relPath: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (docIds.length === 0) return false;
  const { rows } = await db.query<{ ok: number }>(
    `SELECT 1 AS ok FROM note_index ni
      WHERE ni.vault_id = $1 AND ni.doc_id = ANY($2::text[])
        AND ${embedsSql("ni", singleNeedles(3), "withhold")}
      LIMIT 1`,
    [vaultId, docIds, ...referenceNeedles([relPath]).map((n) => n[0])],
  );
  return rows.length > 0;
}

/**
 * Authorization gates for the session-authenticated HTTP registry/blob routes.
 *
 * These exist so the HTTP layer stops authorizing structural mutations on bare
 * vault membership and instead uses the SAME per-doc/per-folder ACL the MCP
 * layer already enforces (`effectivePermission` / `folderWritePermission`).
 * Owner/admin, a note's creator, and edit-share holders keep their access; a
 * plain member with no grant no longer can mutate content they cannot read.
 */

/** May `userId` edit (rename/move/delete) note or file `docId`? Mirrors the
 *  MCP `requireEditableNote` gate: owner/admin, the note's creator, or an
 *  edit share — with a lock capping to view (→ false). */
export async function canEditDoc(
  userId: string,
  docId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  return (await effectivePermission(userId, docId, db)) === "edit";
}

/**
 * May `userId` modify folder `folderId` (rename / re-parent / delete)?
 *
 * Allowed for the vault owner/admin, the folder's creator (mirrors the note
 * creator rule so a member can still manage their own private folders), or a
 * user/team edit share on the folder or any ancestor. A lock on the folder or
 * any ancestor makes it read-only for everyone (owners/admins included),
 * matching `folderWritePermission` in the MCP service.
 *
 * A SEALED vault (the Access panel's Private) withdraws the owner/admin
 * shortcut AND the creator rule, exactly as the resolver does ([[resolver]]
 * `vaultBaseline`) — you cannot restructure what you cannot read, and there
 * authorship no longer lets you read it. A vault that was merely never shared
 * withdraws the role shortcut only, and its folders' creators keep them.
 */
export async function canEditFolder(
  userId: string,
  folderId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const { rows } = await db.query<{
    created_by: string | null;
    organization_id: string;
  }>(
    `SELECT f.created_by, v.organization_id
       FROM folders f JOIN vaults v ON v.id = f.vault_id
      WHERE f.id = $1`,
    [folderId],
  );
  const row = rows[0];
  if (!row) return false;

  const role = await orgRole(row.organization_id, userId, db);
  if (role === null) return false; // not a member of the vault

  // Overlays first — they outrank the role below, because what the Access panel
  // sets applies to whoever set it.
  const chain = await ancestorFolderIds(db, folderId);
  if (await isDenied(db, "user", userId, null, chain)) return false;
  if (await isLocked(db, userId, null, chain)) return false;
  // A knowledge base's "Who can write drafts" (it never applies to owners/admins).
  if (!(await kbDraftWriteAllowed(db, userId, row.organization_id, chain, role, "folder"))) return false;
  const itemPrivate = await isDenied(db, "org", row.organization_id, null, chain);
  const baseline = await vaultBaseline(db, row.organization_id);
  const readOnlyVault = baseline === "view";
  const sealedVault = baseline === "sealed";
  const ungrantedVault = baseline === null;

  // An item set Private, a Read-only vault and a sealed vault all skip the
  // shortcuts AND the creator rule, and let the share lookup decide — that is
  // how a folder marked Shared still lifts someone out of any of the three.
  if (itemPrivate || readOnlyVault || sealedVault) {
    const ctx = await buildAccessContext("folder", folderId, db);
    if (!ctx) return false;
    return (await resolveAccessForUser(ctx, userId, role, db)).permission === "edit";
  }
  // A never-shared vault skips only the role shortcut; the creator rule below
  // is the private-by-default space, so it has to stay ordered this way round.
  if (!ungrantedVault && (role === "owner" || role === "admin")) return true;
  if (row.created_by && row.created_by === userId) return true;

  // Else: an explicit user/team edit share on the folder or an ancestor.
  const ctx = await buildAccessContext("folder", folderId, db);
  if (!ctx) return false;
  const resolved = await resolveAccessForUser(ctx, userId, role, db);
  return resolved.permission === "edit";
}

/**
 * Does any note of vault `vaultId` (readable to anyone or not) embed `relPath`?
 * The same predicate as the read gates, so "referenced" means one thing.
 */
export async function isEmbeddedInVault(
  vaultId: string,
  relPath: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  // Every indexed text of the vault and every live note's current approval
  // count, matched the way the read gates match (page-relative paths too): a
  // published knowledge base page still shows an image its draft dropped, so
  // that path must not move.
  const { rows: indexed } = await db.query<{ doc_id: string }>(
    "SELECT doc_id FROM note_index WHERE vault_id = $1",
    [vaultId],
  );
  const { rows: notes } = await db.query<{ id: string }>(
    "SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL",
    [vaultId],
  );
  const found = await referencedPaths(
    db, vaultId, indexed.map((r) => r.doc_id), notes.map((r) => r.id), [relPath], "withhold",
  );
  return found.has(relPath);
}

/**
 * May `userId` read attachment blob `relPath` in vault `vaultId`?
 *
 * Attachments have no per-blob ACL row, so their access derives from the notes
 * that embed them: a caller with vault-wide read (owner/admin, or an
 * Open/Read-only grant) sees every blob — including orphaned ones — while a
 * scoped member may fetch a blob only if some note they can READ references it.
 * This closes the IDOR where any member could download every attachment
 * (including those in private notes) while keeping attachment sync working for
 * legitimately-shared notes.
 *
 * Best-effort by design: the reference check reads `note_index.content`, so a
 * just-embedded attachment becomes fetchable to other readers once its note is
 * indexed (attachment sync is already eventually-consistent).
 *
 * Vault-wide read is not a blanket pass: an item set Private, or hidden from
 * this one person, still hides what only that item embeds (see
 * {@link withheldFromVaultWide}).
 */
export async function canReadAttachment(
  userId: string,
  vaultId: string,
  relPath: string | null,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return false; // unknown vault or not a member
  if (access.vaultWide) {
    // Owner/admin or vault-wide grant: everything, orphans included, except
    // what only a note withheld from this person embeds.
    if (!relPath) return true;
    const withheld = await withheldFromVaultWide(userId, vaultId, [relPath], db);
    return !withheld.has(relPath);
  }
  if (!relPath) return false; // legacy blob w/o a path — no readable note to tie it to

  const { live, published } = await readingSets(userId, vaultId, db);
  return (await referencedPaths(db, vaultId, live, published, [relPath], "grant")).has(relPath);
}

/**
 * The attachment paths a VAULT-WIDE reader must not see: those embedded by a
 * live note the reader cannot read (an item set Private, a folder or note
 * hidden from this person) and by no note they can.
 *
 * Without it, "vault-wide" read meant every blob in the vault, so hiding one
 * note from a teammate in a Shared vault still listed its images by name and
 * size and served their bytes. Orphans (embedded by no note) stay visible, as
 * before, so a vault-wide reader's attachment sync keeps mirroring them.
 *
 * Cheap in the common case: when the readable set covers every live doc of the
 * vault there is nothing withheld and no `note_index` query runs.
 */
async function withheldFromVaultWide(
  userId: string,
  vaultId: string,
  paths: string[],
  db: Queryable,
): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const { live: readable, published } = await readingSets(userId, vaultId, db);
  const { rows: live } = await db.query<{ id: string }>(
    `SELECT id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL
     UNION
     SELECT id FROM files WHERE vault_id = $1`,
    [vaultId],
  );
  // Hidden text is the DRAFT of every doc not live-readable (a published-only
  // page's draft included) and the PUBLISHED text of every doc not readable at
  // all, so an image only a hidden page's approval still shows stays hidden.
  const draftHidden = live.map((r) => r.id).filter((id) => !readable.has(id));
  if (draftHidden.length === 0) return new Set();
  const fullyHidden = draftHidden.filter((id) => !published.has(id));
  const hidden = await referencedPaths(db, vaultId, draftHidden, fullyHidden, paths, "withhold");
  if (hidden.size === 0) return hidden;
  // The rescue ("a text they CAN read names it too": a live note's index, or
  // the current approval of a page they may read published) is a grant, so it
  // matches like the scoped read gates.
  const rescued = await referencedPaths(db, vaultId, readable, published, [...hidden], "grant");
  for (const path of rescued) hidden.delete(path);
  return hidden;
}

/**
 * Filter a vault's blob list to the ones `userId` may read (see
 * {@link canReadAttachment}). Vault-wide readers get everything but what only a
 * note withheld from them embeds (see {@link withheldFromVaultWide}); a scoped
 * member gets only blobs referenced by a note they can read.
 *
 * The reference test runs in Postgres, one `LIKE` per (path, readable note),
 * the same shape {@link canReadAttachment} already uses. It used to `SELECT
 * content` for every readable doc and concatenate the lot into one JS string —
 * i.e. pull an entire vault's markdown into the heap of a list request, on a
 * path a scoped member hits on every attachment sync.
 */
export async function filterReadableBlobs<T extends { rel_path: string | null }>(
  userId: string,
  vaultId: string,
  blobs: T[],
  db: Queryable = defaultPool,
): Promise<T[]> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access) return [];
  if (access.vaultWide) {
    const paths = [...new Set(blobs.map((b) => b.rel_path).filter((p): p is string => !!p))];
    const withheld = await withheldFromVaultWide(userId, vaultId, paths, db);
    return withheld.size === 0 ? blobs : blobs.filter((b) => !b.rel_path || !withheld.has(b.rel_path));
  }

  const { live, published } = await readingSets(userId, vaultId, db);
  // A falsy rel_path can never match (it has no needle to search for), so it is
  // dropped here exactly as the old `!!b.rel_path` guard dropped it.
  const paths = [...new Set(blobs.map((b) => b.rel_path).filter((p): p is string => !!p))];
  const referenced = await referencedPaths(db, vaultId, live, published, paths, "grant");
  return blobs.filter((b) => !!b.rel_path && referenced.has(b.rel_path));
}

/**
 * May `userId` CREATE a folder / note / file at `folderId` in `vaultId`?
 *
 * Creating is a write, and until now the HTTP registry's three create routes
 * asked only "are you a member of this vault?" — so a read-only user could not
 * change a single note but could add as many as they liked next to them. The
 * three ways a vault turns read-only (a `locked` share, a `view` grant, the
 * vault-wide Read-only posture) all have to close this door too, or "read-only"
 * means "cannot edit what already exists".
 *
 * Inside a folder this is exactly {@link canEditFolder} — the same gate MCP's
 * `create_note` / `create_folder` already use (`folderWritePermission`), so the
 * two surfaces cannot drift.
 *
 * At the vault ROOT there is no folder row to resolve against, and the two
 * surfaces legitimately differ: MCP keeps root writes admin-only, HTTP has
 * never applied that rule and a plain member creating a note at the top of
 * their own vault is the normal case. So the root check enforces only the
 * read-only contract: under the Read-only posture nobody creates at the root —
 * owners and admins included, because `vaultBaseline` caps every shortcut for
 * everyone (see the resolver) and an owner who can still add notes has not
 * really set the vault read-only. The way back is the Access panel, which is
 * role-gated through `shares.ts canManage` and so is unaffected; a per-user
 * vault-scoped `edit` grant also lifts one person out, exactly as it does for
 * editing an existing root note.
 */
export async function canCreateIn(
  userId: string,
  vaultId: string,
  folderId: string | null,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (folderId) return canEditFolder(userId, folderId, db);

  const org = await vaultOrg(vaultId, db);
  if (!org) return false;
  const role = await orgRole(org, userId, db);
  if (role === null) return false; // not a member of the vault
  return vaultRootWritable(userId, org, db);
}

/**
 * Is the vault ROOT writable for `userId` at all?
 *
 * True unless the vault posture is Read-only **or sealed**, in which case only
 * an explicit per-user vault-scoped `edit` grant survives — the one thing the
 * resolver's posture branch still honours where there is no folder for a share
 * to hang on. Says nothing about membership or role; callers add that. A vault
 * that was never shared stays writable: that is the private-by-default space,
 * where what you create is yours.
 *
 * Sealed belongs here for the same reason Read-only does, and the failure it
 * prevents is sharper: in a sealed vault nobody can read a note they did not
 * have shared with them, authorship included, so a root create would have
 * handed someone a note that vanished from their own disk the moment it synced.
 * Creating in a vault you cannot read is not a lesser write, it is a worse one.
 *
 * Shared with the MCP layer (`folderWritePermission`), whose root branch is
 * admin-only and so was the one place a restricted vault still let writes
 * through: an owner could not touch a single existing note but could keep
 * creating new ones at the root.
 */
export async function vaultRootWritable(
  userId: string,
  organizationId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const posture = await vaultBaseline(db, organizationId);
  if (posture !== "view" && posture !== "sealed") return true;
  const { rows } = await db.query<{ ok: number }>(
    // A per-user vault `edit` lifts one person out; a group's vault `edit`
    // lifts its members, gated on membership exactly as the resolver gates it.
    `SELECT 1 AS ok FROM shares
      WHERE resource_type = 'vault' AND resource_id = $1
        AND permission = 'edit'
        AND (
          (principal_type = 'user' AND principal_id = $2)
          OR (principal_type = 'group'
              AND principal_id IN ${userGroupIdsSql("$2", "$1")}
              AND EXISTS (SELECT 1 FROM member m
                           WHERE m."organizationId" = $1 AND m."userId" = $2))
        )
      LIMIT 1`,
    [organizationId, userId],
  );
  return rows.length > 0;
}

/**
 * May `userId` UPLOAD an attachment blob into `vaultId`?
 *
 * Attachments carry no folder_id and no per-blob ACL row (see
 * {@link canReadAttachment}: read access is derived from the notes that embed
 * them), so there is no folder to resolve a lock or a `view` grant against —
 * only the vault-wide posture applies here, and it is the one that matters:
 * under Read-only NOBODY adds bytes to the vault, owners and admins included,
 * exactly as `vaultBaseline` caps every other write. A per-user vault-scoped
 * `edit` grant lifts one person out, as everywhere else.
 *
 * Known limit, deliberately not papered over: a member who is read-only only
 * because of a folder lock or a folder `view` grant can still upload a blob.
 * The blob is inert on its own — it becomes visible to anyone else only when a
 * note they can read references it, and writing that reference is gated by the
 * note's own permission.
 */
export async function canWriteAttachment(
  userId: string,
  vaultId: string,
  db: Queryable = defaultPool,
): Promise<boolean> {
  const access = await vaultAccess(db, userId, vaultId);
  if (!access || access.role === null) return false; // unknown vault or not a member
  return vaultRootWritable(userId, access.organizationId, db);
}
