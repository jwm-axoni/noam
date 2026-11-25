import { createHash, randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { revisionOf, type DocWriter, type TextOp } from "../mcp/doc-writer.js";
import { canCreateIn, canEditDoc } from "../permissions/http-gates.js";
import { orgRole } from "../permissions/lookup.js";
import {
  basename,
  dirname,
  findFolder,
  findFolderByPath,
  findNote,
  moveNote,
  resolveFolderParent,
  TreeOpError,
} from "../registry/tree-ops.js";
import { managedMoveCheck } from "../egress/policy.js";
import { purgeNoteIndex } from "../index/indexer.js";
import { defaultLookup, type LookupFn } from "./net.js";
import { decryptSecret } from "./secrets.js";
import { providerFor } from "./registry.js";
import { MAX_ITEM_BYTES, SourceError, type LinkIndex, type ProviderEnv, type SourceItem } from "./types.js";
import type { SourceRow } from "./store.js";

/**
 * One run of a source: pull every item, place each under the target folder
 * (the upstream tree becomes folders), and write it through the doc writer.
 *
 * Identity: `source_items` maps an upstream id to a `doc_id`, so a re-run
 * updates the SAME note whatever its path. A note is moved only when upstream
 * asked for a different place than last time (`planned_path`), never back
 * from where a person moved it. Content is skipped when unchanged
 * (`content_hash`), and never overwrites a note edited in Noam since the last
 * import (`last_revision`; checked under the doc writer's per-doc lock inside
 * the edit plan, so the check and the write are one step) — that is reported
 * as a conflict.
 *
 * Writes are AS the source's creator: the target folder must pass
 * `canCreateIn` for them at every run, each updated note `canEditDoc`, and
 * every note and folder this creates is theirs (`created_by`). Imported notes
 * carry `source`/`source_id`/`source_url` frontmatter and no approval, so
 * they start as drafts for the Needs review flow.
 *
 * One run per source at a time: a session advisory lock on a dedicated
 * connection (another instance's run → 409 `run_in_progress`).
 */

export interface RunDeps {
  docWriter: DocWriter;
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
  fetch?: typeof fetch;
  lookup?: LookupFn;
  allowPrivateNetworks?: boolean;
  maxItems?: number;
}

export type RunTrigger = "manual" | "schedule" | "upload";

export interface RunCounts {
  seen: number;
  created: number;
  updated: number;
  unchanged: number;
  moved: number;
  conflicts: number;
  /** Mapped notes someone deleted in Noam: left deleted. */
  skipped: number;
  failed: number;
  missing: number;
  deleted: number;
}

interface Problem {
  externalId: string;
  title?: string;
  docId?: string;
  reason: string;
}

const REPORT_CAP = 100;
/** The revision of an empty body: what a freshly created, not yet filled note holds. */
const EMPTY_REVISION = revisionOf("");
const WRITE_CONCURRENCY = 4;
const MAX_DEPTH = 20;

export function lockKey(sourceId: string): string {
  return `noam.sources.run:${sourceId}`;
}

/** A file stem the tree and every client can hold. */
export function stemOf(title: string): string {
  let s = title
    .replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (s.length > 120) s = s.slice(0, 120).trim();
  return s || "Untitled";
}

function frontmatter(provider: string, item: SourceItem): string {
  const lines = ["---", `source: ${JSON.stringify(provider)}`, `source_id: ${JSON.stringify(item.externalId)}`];
  if (item.url) lines.push(`source_url: ${JSON.stringify(item.url)}`);
  lines.push("---", "");
  return lines.join("\n");
}

/** One minimal replace op turning `a` into `b`. */
export function minimalOps(a: string, b: string): TextOp[] {
  if (a === b) return [];
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return [{ index: start, deleteLength: endA - start, insert: b.slice(start, endB) }];
}

/** One macrotask turn: lets sockets, timers and other requests run between items. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      // Converting a page is synchronous CPU (up to ~1-2 s for a hostile page
      // at MAX_ITEM_BYTES); yield before each so a run of such pages never
      // holds the event loop for more than one page at a time.
      await yieldToEventLoop();
      await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

class LockedEdit extends Error {}

interface ItemRow {
  external_id: string;
  doc_id: string;
  content_hash: string;
  last_revision: string;
  planned_path: string;
  missing_since: Date | null;
}

interface Placement {
  item: SourceItem;
  /** Where upstream wants it this run. */
  desired: string;
  /** Where it will be after this run. */
  final: string;
  existing: ItemRow | null;
  /** The mapped note's current path, when it is live. */
  livePath: string | null;
  move: boolean;
  /** The `planned_path` to store: `desired`, unless a move is still pending. */
  plannedNext: string;
  /** Destination refused: nothing is written. */
  refused?: boolean;
}

/**
 * Run a source now. Throws SourceError(409, run_in_progress) when it is already
 * running; any other failure is recorded on the run row (status `failed`).
 */
export async function runSource(
  sourceId: string,
  opts: { trigger: RunTrigger; userId: string | null; upload?: Buffer },
  deps: RunDeps,
): Promise<{ runId: number; status: string; counts: RunCounts; report: Record<string, unknown>; error: string | null }> {
  const lockClient = await pool.connect();
  let locked = false;
  try {
    const { rows: l } = await lockClient.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok",
      [lockKey(sourceId)],
    );
    locked = l[0]?.ok === true;
    if (!locked) throw new SourceError(409, "run_in_progress", "This source is already running");
    const { rows: srcRows } = await pool.query<SourceRow>("SELECT * FROM sources WHERE id = $1", [sourceId]);
    const source = srcRows[0];
    if (!source) throw new SourceError(404, "unknown_source", "Unknown source");
    const { rows: runRows } = await pool.query<{ id: string }>(
      `INSERT INTO source_runs (source_id, trigger, status, started_by) VALUES ($1, $2, 'running', $3) RETURNING id`,
      [sourceId, opts.trigger, opts.userId],
    );
    const runId = Number(runRows[0].id);
    const counts: RunCounts = {
      seen: 0, created: 0, updated: 0, unchanged: 0, moved: 0, conflicts: 0, skipped: 0, failed: 0, missing: 0, deleted: 0,
    };
    const report = {
      gaps: {} as Record<string, number>,
      conflicts: [] as Problem[],
      failures: [] as Problem[],
      missing: [] as Problem[],
      complete: true,
    };
    let status: "succeeded" | "partial" | "failed" = "succeeded";
    let error: string | null = null;
    try {
      await execute(source, opts, deps, counts, report);
      if (counts.failed > 0 || !report.complete) status = "partial";
    } catch (err) {
      status = "failed";
      // Stored and shown to admins: a code and the error's fixed message, never
      // raw upstream or driver text.
      if (err instanceof SourceError) error = `${err.code}: ${err.message}`.slice(0, 300);
      else {
        console.error(`[sources] run ${runId} of ${sourceId} failed:`, err);
        error = "internal_error";
      }
    }
    await pool.query(
      `UPDATE source_runs SET status = $2, counts = $3, report = $4, error = $5, finished_at = now() WHERE id = $1`,
      [runId, status, JSON.stringify(counts), JSON.stringify(report), error],
    );
    await pool.query(
      `UPDATE sources SET last_run_at = now(), last_run_status = $2, last_error = $3,
              next_run_at = CASE WHEN schedule_minutes IS NULL THEN NULL
                                 ELSE now() + make_interval(mins => schedule_minutes) END
        WHERE id = $1`,
      [sourceId, status, error],
    );
    return { runId, status, counts, report, error };
  } finally {
    if (locked) {
      await lockClient
        .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey(sourceId)])
        .catch(() => {});
    }
    lockClient.release();
  }
}

async function execute(
  source: SourceRow,
  opts: { trigger: RunTrigger; userId: string | null; upload?: Buffer },
  deps: RunDeps,
  counts: RunCounts,
  report: {
    gaps: Record<string, number>;
    conflicts: Problem[];
    failures: Problem[];
    missing: Problem[];
    complete: boolean;
  },
): Promise<void> {
  const provider = providerFor(source.provider);
  if (!provider) throw new SourceError(409, "unknown_provider", "Unknown provider");
  if (provider.upload && !opts.upload) {
    throw new SourceError(400, "upload_required", "This source imports an uploaded export");
  }
  const creator = source.created_by;
  if (!creator) throw new SourceError(409, "creator_missing", "The source's creator no longer exists");
  const role = await orgRole(source.org_id, creator);
  if (role !== "owner" && role !== "admin") {
    throw new SourceError(403, "creator_not_admin", "The source's creator is no longer an owner or admin");
  }
  const { rows: tf } = await pool.query<{ id: string; path: string }>(
    "SELECT id, path FROM folders WHERE id = $1 AND vault_id = $2",
    [source.target_folder_id, source.vault_id],
  );
  const target = tf[0];
  if (!target) throw new SourceError(409, "target_missing", "The target folder no longer exists");
  if (!(await canCreateIn(creator, source.vault_id, target.id))) {
    throw new SourceError(403, "no_write_access", "The source's creator cannot create notes in the target folder");
  }

  const env: ProviderEnv = {
    fetch: deps.fetch ?? fetch,
    lookup: deps.lookup ?? defaultLookup,
    allowPrivateNetworks: deps.allowPrivateNetworks ?? config.sourcesAllowPrivateNetworks,
    upload: opts.upload,
  };
  const secret = source.secret_enc ? decryptSecret(source.secret_enc) : null;

  // ── pull ──
  const maxItems = deps.maxItems ?? config.sourcesMaxItems;
  const items: SourceItem[] = [];
  const seenIds = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; ; page++) {
    const res = await provider.pull(source.config, secret, cursor, env);
    for (const it of res.items) {
      if (seenIds.has(it.externalId)) continue;
      if (items.length >= maxItems) {
        report.complete = false;
        break;
      }
      seenIds.add(it.externalId);
      items.push(it);
    }
    cursor = res.nextCursor;
    if (!cursor || !report.complete) break;
    if (page > 10_000) {
      report.complete = false;
      break;
    }
  }
  if (cursor) report.complete = false;
  counts.seen = items.length;

  // ── plan places ──
  const { rows: mapped } = await pool.query<ItemRow & { live_path: string | null }>(
    `SELECT si.external_id, si.doc_id, si.content_hash, si.last_revision, si.planned_path, si.missing_since,
            n.rel_path AS live_path
       FROM source_items si
       LEFT JOIN notes n ON n.id = si.doc_id AND n.deleted_at IS NULL
      WHERE si.source_id = $1`,
    [source.id],
  );
  const byExt = new Map(mapped.map((r) => [r.external_id, r]));
  const byId = new Map(items.map((i) => [i.externalId, i]));

  const children = new Map<string | null, SourceItem[]>();
  for (const it of items) {
    const p = it.parentId && byId.has(it.parentId) && it.parentId !== it.externalId ? it.parentId : null;
    const list = children.get(p) ?? [];
    list.push(it);
    children.set(p, list);
  }
  const desiredOf = new Map<string, string>();
  const visit = (parent: string | null, dir: string, depth: number) => {
    const kids = (children.get(parent) ?? []).slice().sort((a, b) =>
      a.externalId.localeCompare(b.externalId, undefined, { numeric: true }),
    );
    const used = new Set<string>();
    for (const k of kids) {
      if (desiredOf.has(k.externalId)) continue; // a cycle
      const stem0 = stemOf(k.title);
      let stem = stem0;
      for (let n = 2; used.has(stem.toLowerCase()); n++) stem = `${stem0} (${n})`;
      used.add(stem.toLowerCase());
      desiredOf.set(k.externalId, `${dir}/${stem}.md`);
      if (depth < MAX_DEPTH) visit(k.externalId, `${dir}/${stem}`, depth + 1);
    }
  };
  visit(null, target.path, 0);
  // Anything left (a cycle, or deeper than MAX_DEPTH) lands flat in the target.
  const desiredSet = new Set([...desiredOf.values()].map((p) => p.toLowerCase()));
  for (const it of items) {
    if (!desiredOf.has(it.externalId)) {
      let stem = stemOf(it.title);
      const base = stem;
      for (let n = 2; desiredSet.has(`${target.path}/${stem}.md`.toLowerCase()); n++) stem = `${base} (${n})`;
      desiredOf.set(it.externalId, `${target.path}/${stem}.md`);
      desiredSet.add(`${target.path}/${stem}.md`.toLowerCase());
    }
  }

  const reserved = new Set<string>();
  const placements: Placement[] = [];
  const pathTaken = async (p: string, exceptDoc: string | null) => {
    if (reserved.has(p.toLowerCase())) return true;
    const { rows } = await pool.query(
      `SELECT 1 FROM notes WHERE vault_id = $1 AND lower(rel_path) = lower($2) AND deleted_at IS NULL
          AND ($3::text IS NULL OR id <> $3) LIMIT 1`,
      [source.vault_id, p, exceptDoc],
    );
    return rows.length > 0;
  };
  const freeVariant = async (desired: string, exceptDoc: string | null) => {
    const dir = dirname(desired);
    const stem = basename(desired).replace(/\.md$/, "");
    let p = desired;
    for (let n = 2; await pathTaken(p, exceptDoc); n++) {
      if (n > 50) return null;
      p = `${dir}/${stem} (${n}).md`;
    }
    return p;
  };
  const conflict = (it: SourceItem, docId: string | undefined, reason: string) => {
    counts.conflicts++;
    pushCapped(report.conflicts, { externalId: it.externalId, title: it.title, ...(docId ? { docId } : {}), reason });
  };
  // Mapped live notes first, so their current paths are reserved before new ones pick.
  const ordered = items.slice().sort((a, b) => Number(!byExt.get(a.externalId)?.live_path) - Number(!byExt.get(b.externalId)?.live_path));
  for (const it of ordered) {
    const desired = desiredOf.get(it.externalId)!;
    const existing = byExt.get(it.externalId) ?? null;
    const livePath = existing?.live_path ?? null;
    if (existing && !livePath) {
      // Deleted in Noam: respect that, never resurrect it.
      placements.push({ item: it, desired, final: "", existing, livePath: null, move: false, plannedNext: existing.planned_path });
      continue;
    }
    if (existing && livePath) {
      let final = livePath;
      let move = false;
      let plannedNext = desired;
      if (existing.planned_path.toLowerCase() !== desired.toLowerCase() && livePath.toLowerCase() !== desired.toLowerCase()) {
        if (!(await pathTaken(desired, existing.doc_id))) {
          final = desired;
          move = true;
        } else {
          // Keep the move pending (planned_path unchanged) so a later run retries it.
          plannedNext = existing.planned_path;
          conflict(it, existing.doc_id, "move_target_taken");
        }
      }
      reserved.add(final.toLowerCase());
      placements.push({ item: it, desired, final, existing, livePath, move, plannedNext });
      continue;
    }
    const final = await freeVariant(desired, null);
    if (!final) {
      counts.failed++;
      pushCapped(report.failures, { externalId: it.externalId, title: it.title, reason: "no_free_path" });
      continue;
    }
    reserved.add(final.toLowerCase());
    placements.push({ item: it, desired, final, existing: null, livePath: null, move: false, plannedNext: desired });
  }

  // ── destination folders: create what is missing, gate every one ──
  // Every folder a note is created in or moved into must pass `canCreateIn`
  // for the creator (a locked or denied subfolder, a personal space, …), not
  // just the target. A folder is only created under one that passes, and a
  // refused destination skips its notes (reported), never writes them.
  let structural = false;
  const destDirs = new Set<string>();
  for (const p of placements) {
    if (!p.final || (p.existing && !p.move)) continue;
    for (let d = dirname(p.final); d.length > target.path.length; d = dirname(d)) destDirs.add(d);
  }
  const allowedDir = new Map<string, { ok: boolean; folderId: string | null }>([
    [target.path.toLowerCase(), { ok: true, folderId: target.id }],
  ]);
  for (const fp of [...destDirs].sort((a, b) => a.split("/").length - b.split("/").length)) {
    const parent = allowedDir.get(dirname(fp).toLowerCase());
    if (!parent?.ok) {
      allowedDir.set(fp.toLowerCase(), { ok: false, folderId: null });
      continue;
    }
    let folder = await findFolderByPath(pool, source.vault_id, fp);
    if (!folder) {
      const loc = await resolveFolderParent(pool, source.vault_id, fp, null);
      try {
        await pool.query(
          `INSERT INTO folders (id, vault_id, parent_id, name, path, sort, created_by)
           VALUES ($1, $2, $3, $4, $5, 0, $6)`,
          [randomUUID(), source.vault_id, loc.folderId, basename(fp), loc.relPath, creator],
        );
        structural = true;
      } catch (err) {
        if ((err as { code?: string }).code !== "23505") throw err; // lost a race: it exists now
      }
      folder = await findFolderByPath(pool, source.vault_id, fp);
    }
    const ok = !!folder && (await canCreateIn(creator, source.vault_id, folder.id));
    allowedDir.set(fp.toLowerCase(), { ok, folderId: folder?.id ?? null });
  }
  for (const p of placements) {
    if (!p.final || (p.existing && !p.move)) continue;
    if (allowedDir.get(dirname(p.final).toLowerCase())?.ok) continue;
    if (p.existing) {
      // Refused move: stay put, keep the move pending.
      reserved.delete(p.final.toLowerCase());
      p.final = p.livePath!;
      p.move = false;
      p.plannedNext = p.existing.planned_path;
      conflict(p.item, p.existing.doc_id, "no_write_access");
    } else {
      reserved.delete(p.final.toLowerCase());
      p.final = "";
      p.refused = true;
      conflict(p.item, undefined, "no_write_access");
    }
  }

  // ── links ──
  const stemById = new Map<string, string>();
  const stemByTitle = new Map<string, string>();
  // Link targets are vault-relative PATHS (without `.md`), never bare
  // basenames: another note of the same name anywhere in the vault would
  // otherwise win the link (resolution is path, then basename, then title).
  for (const p of placements) {
    if (!p.final) continue;
    const stem = p.final.replace(/\.md$/, "");
    stemById.set(p.item.externalId, stem);
    const key = p.item.title.trim().toLowerCase();
    if (!stemByTitle.has(key)) stemByTitle.set(key, stem);
  }
  const links: LinkIndex = {
    byId: (id) => stemById.get(id) ?? null,
    byTitle: (t) => stemByTitle.get(t.trim().toLowerCase()) ?? null,
  };

  // ── write ──
  const gapMap = new Map<string, number>();
  const actor = { userId: creator };
  const principal = { kind: "user" as const, userId: creator, organizationId: source.org_id };
  await mapLimit(placements, WRITE_CONCURRENCY, async (p) => {
    const it = p.item;
    if (p.refused) return;
    // Set once a NEW note row is committed, so a later failure still names it.
    let createdDocId: string | undefined;
    try {
      if (p.existing && !p.livePath) {
        counts.skipped++;
        await pool.query(
          `UPDATE source_items SET external_version = $3, missing_since = NULL, last_synced_at = now()
            WHERE source_id = $1 AND external_id = $2`,
          [source.id, it.externalId, it.version],
        );
        return;
      }
      if (it.body.length > MAX_ITEM_BYTES) throw new SourceError(422, "page_too_large", "Page too large");
      const body = frontmatter(provider.id, it) + provider.toMarkdown(it, links, gapMap);
      const hash = createHash("sha256").update(body).digest("hex");

      if (p.existing) {
        const docId = p.existing.doc_id;
        if (!(await canEditDoc(creator, docId))) {
          conflict(it, docId, "no_write_access");
          return;
        }
        let plannedNext = p.plannedNext;
        if (p.move) {
          const note = await findNote(pool, docId);
          const destFolderId = allowedDir.get(dirname(p.final).toLowerCase())?.folderId ?? null;
          const egress = note
            ? await managedMoveCheck(principal, {
                kind: "note",
                id: docId,
                sourceFolderId: note.folder_id,
                destFolderId,
                // The creator is checked to be owner/admin at the start of every
                // run, so this audits and never refuses today (the refusal
                // branch is unreachable while that holds; a known gap).
                isAdmin: true,
              })
            : { allowed: false as const, reason: "unknown_note" };
          if (!egress.allowed) {
            plannedNext = p.existing.planned_path;
            conflict(it, docId, egress.reason);
          } else {
            try {
              await moveNote(pool, docId, { relPath: p.final });
              counts.moved++;
              structural = true;
            } catch (err) {
              if (!(err instanceof TreeOpError)) throw err;
              plannedNext = p.existing.planned_path;
              conflict(it, docId, "move_failed");
            }
          }
        }
        let revision = p.existing.last_revision;
        if (hash === p.existing.content_hash) {
          if (!p.move) counts.unchanged++;
        } else {
          try {
            const res = await deps.docWriter.editContent(
              source.vault_id,
              docId,
              (current) => {
                // Already the text we want (a retry after a lost bookkeeping write).
                if (current === body) return [];
                if (revisionOf(current) !== p.existing!.last_revision) throw new LockedEdit();
                return minimalOps(current, body);
              },
              actor,
              { durable: true },
            );
            revision = res.revision;
            counts.updated++;
          } catch (err) {
            if (!(err instanceof LockedEdit)) throw err;
            conflict(it, docId, "edited_in_noam");
            // Keep the old hash and revision: the next run reports it again
            // until someone resolves it (or the upstream text matches).
            await pool.query(
              `UPDATE source_items SET external_version = $3, missing_since = NULL, last_synced_at = now(),
                      planned_path = $4, upstream_url = $5
                WHERE source_id = $1 AND external_id = $2`,
              [source.id, it.externalId, it.version, plannedNext, it.url],
            );
            return;
          }
        }
        await pool.query(
          `UPDATE source_items SET external_version = $3, content_hash = $4, last_revision = $5, planned_path = $6,
                  upstream_url = $7, missing_since = NULL, last_synced_at = now()
            WHERE source_id = $1 AND external_id = $2`,
          [source.id, it.externalId, it.version, hash, revision, plannedNext, it.url],
        );
        return;
      }

      // New note. The note row AND its mapping commit together, BEFORE the
      // fallible content write: if that write fails (or the process dies), the
      // next run finds the mapping, sees an untouched empty note (last_revision
      // = the empty text's) and fills in the SAME doc instead of a duplicate.
      const docId = randomUUID();
      const dest = allowedDir.get(dirname(p.final).toLowerCase());
      const loc = dest?.folderId ? await findFolder(pool, dest.folderId) : null;
      if (!loc) throw new SourceError(409, "folder_missing", "Destination folder missing");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
           VALUES ($1, $2, $3, NULL, $4, $1, $5)`,
          [docId, source.vault_id, loc.id, `${loc.path}/${basename(p.final)}`, creator],
        );
        await client.query(
          `INSERT INTO source_items
             (source_id, external_id, doc_id, external_version, content_hash, last_revision, upstream_url, planned_path)
           VALUES ($1, $2, $3, $4, '', $5, $6, $7)`,
          [source.id, it.externalId, docId, it.version, EMPTY_REVISION, it.url, p.plannedNext],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      structural = true;
      createdDocId = docId;
      let res: { revision: string };
      try {
        res = await deps.docWriter.editContent(
          source.vault_id,
          docId,
          (current) => {
            // The note is visible from the commit above; someone may already
            // have typed into it. Only a still-empty note is filled.
            if (revisionOf(current) !== EMPTY_REVISION) throw new LockedEdit();
            return minimalOps(current, body);
          },
          actor,
          { durable: true },
        );
      } catch (err) {
        if (!(err instanceof LockedEdit)) throw err;
        conflict(it, docId, "edited_in_noam");
        return;
      }
      await pool.query(
        `UPDATE source_items SET content_hash = $3, last_revision = $4, last_synced_at = now()
          WHERE source_id = $1 AND external_id = $2`,
        [source.id, it.externalId, hash, res.revision],
      );
      counts.created++;
    } catch (err) {
      counts.failed++;
      if (!(err instanceof SourceError)) console.error(`[sources] item ${it.externalId} of ${source.id} failed:`, err);
      pushCapped(report.failures, {
        externalId: it.externalId,
        // Record the note this failure touched, so the run report can still be
        // redacted by note after the source_items mapping is gone.
        ...((p.existing?.doc_id ?? createdDocId) ? { docId: p.existing?.doc_id ?? createdDocId } : {}),
        title: it.title,
        reason: err instanceof SourceError ? err.code : "write_failed",
      });
    }
  });
  report.gaps = Object.fromEntries([...gapMap.entries()].sort());

  // ── gone upstream ──
  if (report.complete) {
    const gone = mapped.filter((m) => !seenIds.has(m.external_id));
    const purge: string[] = [];
    for (const g of gone) {
      if (!g.live_path) {
        // Deleted in Noam and gone upstream: nothing left to track.
        await pool.query("DELETE FROM source_items WHERE source_id = $1 AND external_id = $2", [source.id, g.external_id]);
        continue;
      }
      let reason = "kept";
      if (source.delete_missing) {
        if (!(await canEditDoc(creator, g.doc_id))) reason = "no_write_access";
        else {
          // The untouched check and the soft delete run under the doc
          // writer's per-doc lock, like the conflict check of an update, so no
          // other DOC-WRITER edit (MCP, factories, another run on this
          // process) lands between them. A live Hocuspocus edit does not take
          // that lock: one typed in the instant between the check and the
          // UPDATE can still be soft-deleted with the note (recoverable; a
          // known gap).
          let deleted = false;
          try {
            await deps.docWriter.editContent(
              source.vault_id,
              g.doc_id,
              (current) => {
                if (revisionOf(current) !== g.last_revision) throw new LockedEdit();
                return [];
              },
              actor,
              {
                afterApply: async () => {
                  const r = await pool.query(
                    "UPDATE notes SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL",
                    [g.doc_id],
                  );
                  deleted = (r.rowCount ?? 0) > 0;
                },
              },
            );
          } catch (err) {
            if (!(err instanceof LockedEdit)) throw err;
            reason = "edited_in_noam";
          }
          if (deleted) {
            await pool.query("DELETE FROM source_items WHERE source_id = $1 AND external_id = $2", [source.id, g.external_id]);
            purge.push(g.doc_id);
            counts.deleted++;
            structural = true;
            continue;
          }
        }
      }
      pushCapped(report.missing, { externalId: g.external_id, docId: g.doc_id, reason });
      counts.missing++;
      await pool.query(
        "UPDATE source_items SET missing_since = COALESCE(missing_since, now()) WHERE source_id = $1 AND external_id = $2",
        [source.id, g.external_id],
      );
    }
    await purgeNoteIndex(purge);
  }

  if (structural) deps.onRegistryChanged?.(source.vault_id, null);
}

function pushCapped(list: Problem[], p: Problem) {
  if (list.length < REPORT_CAP) list.push(p);
}
