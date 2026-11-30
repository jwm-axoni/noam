import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { resweepNotes } from "./sweep.js";
import { setLifecycle, withLifecycleLock, type Verifier } from "./verification.js";

/**
 * The verified lock (migration 057; the web's byline + Edit button, MCP's
 * `editVerified`). A page whose badge says Verified is LOCKED: it opens
 * read-only on the web, agents must say `editVerified: true` to write it, and
 * the first real change to it sends it back to review
 * (`note_lifecycle` in_review, origin `edited_after_verified`), so the page
 * shows "Changed since verified" and lands in its reviewer's Inbox.
 *
 * Locked = all of
 *   - the org has a governance policy and the note's effective rule is
 *     `recurring` or `approval` (not off, not none);
 *   - the sweep's verdict is `fresh` (not due, overdue, stale, unapproved, in
 *     review) and someone confirmed or approved it (`last_reviewed_at`, the
 *     newest of the approval and "Still accurate");
 *   - no lifecycle row: neither in review nor obsolete;
 *   - not in a personal space (My notes: private pages stay freely editable);
 *   - not inside a knowledge base, which has its own Published / Draft flow.
 *
 * `verified` is the same test without the last two: what MCP `read_note`
 * reports as `verified`, and what the web draws as the blue "Verified".
 *
 * The SYNC SOCKET IS NOT HARD-LOCKED: a Mac's disk edit or an offline edit
 * cannot be refused without losing it, so any socket edit of a locked page
 * sends it back to review, whether or not its author pressed Edit
 * (`createVerifiedEditWatcher`, fed by the sync server's `onDocEdited` and
 * the doc writer's `onDocWritten`).
 */

type Queryable = Pick<pg.Pool, "query">;

export const VERIFIED_LOCKED_CODE = "verified_locked";
export const VERIFIED_LOCKED_MESSAGE =
  "This page is verified. Pass editVerified: true to edit it; the page goes back to review.";
export const EDITED_AFTER_VERIFIED_MESSAGE = "Edited after it was verified";
export const RENAME_VERIFIED_LOCKED_MESSAGE =
  "This page is verified, and renaming it breaks links to it. Pass editVerified: true to rename it; the page goes back to review.";

export interface VerifiedLockInput {
  governed: boolean;
  /** The effective rule's mode (`note_freshness.mode`), null before the first sweep. */
  mode: string | null;
  /** The sweep's verdict (`note_freshness.state`). */
  state: string | null;
  /** `note_lifecycle.state`, null when there is no row. */
  lifecycle: string | null;
  lastReviewedAt: Date | string | null;
  inPersonalSpace: boolean;
  inKnowledgeBase: boolean;
}

/** The badge's "Verified", as the server sees it (the web's `badgeFor` verified tone). */
export function isVerified(i: VerifiedLockInput): boolean {
  if (!i.governed) return false;
  if (i.mode !== "recurring" && i.mode !== "approval") return false;
  if (i.lifecycle !== null) return false;
  if (i.state !== "fresh") return false;
  return i.lastReviewedAt !== null && !Number.isNaN(new Date(i.lastReviewedAt).getTime());
}

/** Verified, and neither private (My notes) nor in a knowledge base (its own flow). */
export function isVerifiedLocked(i: VerifiedLockInput): boolean {
  return isVerified(i) && !i.inPersonalSpace && !i.inKnowledgeBase;
}

/**
 * Who a change goes to, in plain words: the rule's named verifiers ("Dana
 * Ruiz", "Legal stewards, Dana Ruiz", "Legal stewards and 2 more"), else the
 * folder or vault rule's group, else the note's owner, else the workspace's
 * owners and admins (as the Needs review feed routes it).
 */
export function reviewerLabel(r: {
  verifierNames: readonly (string | null)[];
  reviewerKind: string | null;
  groupName: string | null;
  ownerName: string | null;
  /**
   * The person whose change is (or would be) reviewed is the owner the rule
   * routes to, or was its only named verifier: they cannot sign off their own
   * change, so it goes to the workspace admins (`maySignOffEdit`).
   */
  editorIsReviewer?: boolean;
}): string {
  const names = r.verifierNames.map((n) => n ?? "a former member");
  if (names.length > 0) return names.length <= 2 ? names.join(", ") : `${names[0]} and ${names.length - 1} more`;
  if (r.editorIsReviewer) return "the workspace admins";
  if (r.reviewerKind === "group" && r.groupName) return r.groupName;
  if (r.reviewerKind === "admins" || (r.reviewerKind === "group" && !r.groupName)) return "the workspace admins";
  return r.ownerName ?? "the workspace admins";
}

/**
 * Who reviews a change once the editor is taken out of the list: the named
 * verifiers other than them; when they were the only one, or the rule routes
 * to the owner and they ARE the owner, the workspace admins.
 */
export function reviewerExcludingEditor(r: {
  verifiers: readonly Verifier[];
  reviewerKind: string | null;
  ownerId: string | null;
  editorId: string | null;
}): { verifiers: Verifier[]; editorIsReviewer: boolean } {
  if (!r.editorId) return { verifiers: [...r.verifiers], editorIsReviewer: false };
  const others = r.verifiers.filter((v) => !(v.kind === "user" && v.id === r.editorId));
  if (r.verifiers.length > 0) return { verifiers: others, editorIsReviewer: others.length === 0 };
  return { verifiers: [], editorIsReviewer: r.reviewerKind === "owner" && r.ownerId === r.editorId };
}

/**
 * SQL over `f` (note_freshness), `n` (notes) and `lc` (note_lifecycle, in
 * review): the review is for an edit made while verified, and the person it
 * routes to IS its editor (the owner the rule routes to, or every named
 * verifier) — who cannot sign it off, so it goes to the owners and admins.
 */
export const EDITOR_IS_REVIEWER_SQL = `(lc.origin = 'edited_after_verified' AND lc.set_by IS NOT NULL AND (
     (jsonb_array_length(f.verifiers) = 0 AND f.reviewer_kind = 'owner' AND n.created_by = lc.set_by)
  OR (jsonb_array_length(f.verifiers) > 0 AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(f.verifiers) ev
         WHERE NOT (ev->>'kind' = 'user' AND ev->>'id' = lc.set_by)))))`;

export interface VerifiedLock {
  docId: string;
  orgId: string;
  vaultId: string;
  verified: boolean;
  locked: boolean;
  /** Who reviews a change (`reviewerLabel`), never the editor themselves. */
  reviewer: string;
  /** The newest confirmation or approval (`note_freshness.last_reviewed_at`). */
  lastReviewedAt: Date | null;
  /** The note's owner: its creator as the registry knows them. */
  owner: { userId: string; name: string } | null;
  inPersonalSpace: boolean;
  inKnowledgeBase: boolean;
}

/**
 * The lock of one live note, or null when there is no such note. One round
 * trip, plus names. `reviewer` leaves the editor out: the person who sent it
 * back when it is in review for an edit, else `viewerId` (the person who
 * would be editing it).
 */
export async function readVerifiedLock(
  docId: string,
  db: Queryable = defaultPool,
  opts: { viewerId?: string | null } = {},
): Promise<VerifiedLock | null> {
  const { rows } = await db.query<{
    vault_id: string;
    org_id: string;
    created_by: string | null;
    owner_name: string | null;
    owner_email: string | null;
    governed: boolean;
    mode: string | null;
    state: string | null;
    last_reviewed_at: Date | null;
    verifiers: Verifier[] | null;
    reviewer_kind: string | null;
    group_name: string | null;
    lifecycle: string | null;
    lifecycle_origin: string | null;
    lifecycle_set_by: string | null;
    personal: boolean;
    kb: boolean;
  }>(
    `WITH RECURSIVE chain AS (
        SELECT f.id, f.parent_id, 0 AS depth FROM folders f JOIN notes n ON n.folder_id = f.id WHERE n.id = $1
        UNION ALL
        SELECT p.id, p.parent_id, c.depth + 1 FROM chain c JOIN folders p ON p.id = c.parent_id WHERE c.depth < 256
     )
     SELECT n.vault_id, v.organization_id AS org_id, n.created_by,
            u.name AS owner_name, u.email AS owner_email,
            EXISTS (SELECT 1 FROM governance_policies gp WHERE gp.org_id = v.organization_id) AS governed,
            f.mode, f.state, f.last_reviewed_at, f.verifiers, f.reviewer_kind,
            (SELECT g.name FROM groups g WHERE g.id = f.reviewer_group_id AND g.deleted_at IS NULL) AS group_name,
            lc.state AS lifecycle, lc.origin AS lifecycle_origin, lc.set_by AS lifecycle_set_by,
            EXISTS (SELECT 1 FROM chain c JOIN personal_spaces ps ON ps.folder_id = c.id) AS personal,
            EXISTS (SELECT 1 FROM chain c JOIN knowledge_bases k ON k.folder_id = c.id) AS kb
       FROM notes n
       JOIN vaults v ON v.id = n.vault_id
       LEFT JOIN "user" u ON u.id = n.created_by
       LEFT JOIN note_freshness f ON f.doc_id = n.id
       LEFT JOIN note_lifecycle lc ON lc.doc_id = n.id
      WHERE n.id = $1 AND n.deleted_at IS NULL`,
    [docId],
  );
  const r = rows[0];
  if (!r) return null;
  const input: VerifiedLockInput = {
    governed: r.governed,
    mode: r.mode,
    state: r.state,
    lifecycle: r.lifecycle,
    lastReviewedAt: r.last_reviewed_at,
    inPersonalSpace: r.personal,
    inKnowledgeBase: r.kb,
  };
  const ownerName = r.created_by ? r.owner_name || r.owner_email || null : null;
  const editorId = r.lifecycle_origin === "edited_after_verified" ? r.lifecycle_set_by : (opts.viewerId ?? null);
  const routed = reviewerExcludingEditor({
    verifiers: r.verifiers ?? [],
    reviewerKind: r.reviewer_kind,
    ownerId: r.created_by,
    editorId,
  });
  return {
    docId,
    orgId: r.org_id,
    vaultId: r.vault_id,
    verified: isVerified(input),
    locked: isVerifiedLocked(input),
    reviewer: reviewerLabel({
      verifierNames: await verifierDisplayNames(r.org_id, routed.verifiers, db),
      reviewerKind: r.reviewer_kind,
      groupName: r.group_name,
      ownerName,
      editorIsReviewer: routed.editorIsReviewer,
    }),
    lastReviewedAt: r.last_reviewed_at,
    owner: r.created_by && ownerName ? { userId: r.created_by, name: ownerName } : null,
    inPersonalSpace: r.personal,
    inKnowledgeBase: r.kb,
  };
}

async function verifierDisplayNames(orgId: string, verifiers: Verifier[], db: Queryable): Promise<(string | null)[]> {
  if (verifiers.length === 0) return [];
  const users = verifiers.filter((v) => v.kind === "user").map((v) => v.id);
  const groups = verifiers.filter((v) => v.kind === "group").map((v) => v.id);
  const names = new Map<string, string>();
  if (users.length > 0) {
    const { rows } = await db.query<{ id: string; name: string | null; email: string }>(
      `SELECT u.id, u.name, u.email FROM "user" u
         JOIN member m ON m."userId" = u.id AND m."organizationId" = $1
        WHERE u.id = ANY($2::text[])`,
      [orgId, users],
    );
    for (const u of rows) names.set(`user:${u.id}`, u.name || u.email);
  }
  if (groups.length > 0) {
    const { rows } = await db.query<{ id: string; name: string }>(
      "SELECT id, name FROM groups WHERE org_id = $1 AND deleted_at IS NULL AND id = ANY($2::text[])",
      [orgId, groups],
    );
    for (const g of rows) names.set(`group:${g.id}`, g.name);
  }
  return verifiers.map((v) => names.get(`${v.kind}:${v.id}`) ?? null);
}

/** The person who last confirmed or approved the note, by name, or null. */
export async function lastVerifiedBy(docId: string, db: Queryable = defaultPool): Promise<string | null> {
  const { rows } = await db.query<{ name: string | null; email: string }>(
    `SELECT u.name, u.email FROM (
        SELECT user_id AS uid, created_at AS at FROM note_reviews WHERE doc_id = $1 AND action = 'still_accurate'
        UNION ALL
        SELECT approved_by, approved_at FROM note_approvals WHERE doc_id = $1
     ) x JOIN "user" u ON u.id = x.uid
     ORDER BY x.at DESC LIMIT 1`,
    [docId],
  );
  const r = rows[0];
  return r ? r.name || r.email : null;
}

/**
 * May `userId` end an `edited_after_verified` review (with "Still accurate",
 * an approval, or by withdrawing it)? The people the change went to: a named
 * verifier of the effective rule, a member of the folder or vault rule's
 * group, or the note's owner when the rule routes to them — but NEVER the
 * person who made the change (`note_lifecycle.set_by`), whatever else they
 * are. Workspace owners and admins are the one exception: they can change
 * the rules anyway, and a one-person workspace must not be stuck.
 */
export async function maySignOffEdit(
  userId: string,
  docId: string,
  isAdmin: boolean,
  db: Queryable = defaultPool,
  /** The editor, when the change is not (yet) on the lifecycle row: the watcher's pending edit. */
  editorId: string | null = null,
): Promise<boolean> {
  if (isAdmin) return true;
  if (editorId !== null && editorId === userId) return false;
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM note_freshness f JOIN notes n ON n.id = f.doc_id
        WHERE f.doc_id = $1
          AND NOT EXISTS (
                SELECT 1 FROM note_lifecycle lc
                 WHERE lc.doc_id = $1 AND lc.origin = 'edited_after_verified' AND lc.set_by = $2)
          AND (
              EXISTS (
                SELECT 1 FROM jsonb_array_elements(f.verifiers) vf
                 WHERE (vf->>'kind' = 'user' AND vf->>'id' = $2)
                    OR (vf->>'kind' = 'group' AND EXISTS (
                          SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
                           WHERE gm.group_id = vf->>'id' AND gm.user_id = $2)))
           OR (jsonb_array_length(f.verifiers) = 0 AND f.reviewer_kind = 'owner' AND n.created_by = $2)
           OR (jsonb_array_length(f.verifiers) = 0 AND f.reviewer_kind = 'group' AND EXISTS (
                 SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
                  WHERE gm.group_id = f.reviewer_group_id AND gm.user_id = $2))
        )
     ) AS ok`,
    [docId, userId],
  );
  return rows[0]?.ok === true;
}

export type UnlockChannel = "web" | "mcp" | "http";

/** One knowing choice to edit a verified page (audit only; the lock never reads it). */
export async function recordUnlock(
  lock: Pick<VerifiedLock, "docId" | "orgId">,
  actor: { userId: string | null; participantId?: string | null },
  channel: UnlockChannel,
  db: Queryable = defaultPool,
): Promise<void> {
  await db.query(
    `INSERT INTO verified_edit_unlocks (doc_id, org_id, user_id, participant_id, channel) VALUES ($1, $2, $3, $4, $5)`,
    [lock.docId, lock.orgId, actor.userId, actor.participantId ?? null, channel],
  );
}

/**
 * Send a locked page back to review because it was edited: `in_review`,
 * origin `edited_after_verified`, set by the editor. The lock is re-read under
 * the note's lifecycle lock, so two edits racing here write one request, and a
 * page that stopped being locked meanwhile (someone already sent it, retired
 * it) is left alone. Returns whether it wrote.
 */
export async function sendBackToReview(
  docId: string,
  actor: { userId: string | null },
  revision: string | null,
  /** When the edit landed. An edit older than the page's latest verification was seen by it, so it is left alone. */
  editedAt?: Date,
): Promise<boolean> {
  let orgId: string | null = null;
  const wrote = await withLifecycleLock(docId, async (current, db) => {
    if (current) return false;
    const lock = await readVerifiedLock(docId, db);
    if (!lock?.locked) return false;
    if (
      editedAt &&
      editedBeforeVerified(editedAt, lock.lastReviewedAt) &&
      (await confirmationCovers(docId, lock.orgId, actor.userId, revision, db))
    ) {
      return false;
    }
    orgId = lock.orgId;
    await setLifecycle(
      docId,
      lock.orgId,
      "in_review",
      { revision, message: EDITED_AFTER_VERIFIED_MESSAGE, userId: actor.userId, origin: "edited_after_verified" },
      db,
    );
    return true;
  });
  if (wrote && orgId) await resweepNotes(orgId, [docId]);
  return wrote === true;
}

/**
 * Does the latest confirmation or approval cover an edit by `editorId`? Only
 * when it confirmed the text the page holds now (`revision`): a confirmation
 * whose text was read before the edit landed, though stamped after it, saw
 * the old text. And only when its author may sign off that editor's change
 * (`maySignOffEdit`): an editor's own "Still accurate", pressed before the
 * back-to-review check ran, covers nothing unless they are a workspace owner
 * or admin.
 */
export async function confirmationCovers(
  docId: string,
  orgId: string,
  editorId: string | null,
  revision: string | null,
  db: Queryable = defaultPool,
): Promise<boolean> {
  if (revision === null) return false;
  const { rows } = await db.query<{ uid: string | null; role: string | null; revision: string | null }>(
    `SELECT x.uid, x.revision, m.role FROM (
        SELECT user_id AS uid, created_at AS at, revision FROM note_reviews WHERE doc_id = $1 AND action = 'still_accurate'
        UNION ALL
        SELECT approved_by, approved_at, revision FROM note_approvals WHERE doc_id = $1
     ) x LEFT JOIN member m ON m."userId" = x.uid AND m."organizationId" = $2
     ORDER BY x.at DESC LIMIT 1`,
    [docId, orgId],
  );
  const r = rows[0];
  if (!r?.uid || r.revision !== revision) return false;
  return maySignOffEdit(r.uid, docId, r.role === "owner" || r.role === "admin", db, editorId);
}

/** The edit landed before (or at) the latest confirmation or approval, which therefore covered it. */
export function editedBeforeVerified(editedAt: Date, lastReviewedAt: Date | string | null): boolean {
  if (!lastReviewedAt) return false;
  const t = new Date(lastReviewedAt).getTime();
  return !Number.isNaN(t) && editedAt.getTime() <= t;
}

export interface VerifiedEditWatcher {
  /** An edit landed on this doc (sync socket or doc writer). Cheap and synchronous; never throws. */
  touch(vaultId: string, docId: string, actor: { userId: string | null; participantId: string | null }): void;
  /** Run every pending check now (tests). */
  flush(): Promise<void>;
  /**
   * Shutdown: stop taking new edits, run every pending check now and wait for
   * them (at most `timeoutMs`, default 5 s), so a send-back still inside the
   * throttle window is not lost on SIGTERM.
   */
  close(timeoutMs?: number): Promise<void>;
  /** Drop pending checks without running them (tests). */
  stop(): void;
}

/**
 * The back-to-review half of the lock for edits that arrive on the sync
 * socket (or any detached write). Each doc is checked at most once per
 * `delayMs` while it is being edited: the first edit arms a timer, edits in
 * the window ride along (the FIRST editor is the one the request names), and
 * the check reads the lock, then the live text for the request's revision.
 * Best-effort: a failure is logged and the edit itself is never touched.
 */
export function createVerifiedEditWatcher(deps: {
  peekContent: (vaultId: string, docId: string) => Promise<string | null>;
  revisionOf: (text: string) => string;
  delayMs?: number;
  /** Test seam: what a check does (default: read the lock, send it back). */
  onSentBack?: (docId: string) => void;
  /** How long a vault whose org has no governance policy skips the lock query (default 5 s). */
  ungovernedTtlMs?: number;
  /** Test seam for the clock. */
  now?: () => number;
}): VerifiedEditWatcher {
  const delay = deps.delayMs ?? 1000;
  const ungovernedTtl = deps.ungovernedTtlMs ?? 5_000;
  const now = deps.now ?? Date.now;
  const pending = new Map<
    string,
    { vaultId: string; actor: { userId: string | null }; lastEditAt: number; timer: ReturnType<typeof setTimeout> }
  >();
  const running = new Set<Promise<void>>();
  // vaultId -> until when it is known ungoverned. Only "no policy" is cached:
  // nothing in such an org can be verified, and a policy that appears is
  // picked up within the TTL, long before the first sweep could verify a page.
  const ungoverned = new Map<string, number>();
  let closed = false;

  async function governed(vaultId: string): Promise<boolean> {
    const until = ungoverned.get(vaultId);
    if (until !== undefined && until > now()) return false;
    const { rows } = await defaultPool.query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM vaults v JOIN governance_policies gp ON gp.org_id = v.organization_id WHERE v.id = $1
       ) AS ok`,
      [vaultId],
    );
    if (rows[0]?.ok) {
      ungoverned.delete(vaultId);
      return true;
    }
    ungoverned.set(vaultId, now() + ungovernedTtl);
    return false;
  }

  async function check(vaultId: string, docId: string, actor: { userId: string | null }, lastEditAt: number) {
    try {
      if (!(await governed(vaultId))) return;
      const lock = await readVerifiedLock(docId);
      if (!lock?.locked) return;
      const editedAt = new Date(lastEditAt);
      const text = await deps.peekContent(vaultId, docId);
      if (await sendBackToReview(docId, actor, text === null ? null : deps.revisionOf(text), editedAt)) {
        deps.onSentBack?.(docId);
      }
    } catch (err) {
      console.error(`[verified-lock] back-to-review check failed for ${docId}:`, err);
    }
  }

  function fire(docId: string) {
    const p = pending.get(docId);
    if (!p) return;
    pending.delete(docId);
    const run = check(p.vaultId, docId, p.actor, p.lastEditAt).finally(() => running.delete(run));
    running.add(run);
  }

  async function flushAll() {
    for (const [docId, p] of [...pending]) {
      clearTimeout(p.timer);
      fire(docId);
    }
    await Promise.all([...running]);
  }

  return {
    touch(vaultId, docId, actor) {
      if (closed) return;
      try {
        const p = pending.get(docId);
        if (p) {
          p.lastEditAt = now();
          return;
        }
        const timer = setTimeout(() => fire(docId), delay);
        timer.unref?.();
        pending.set(docId, { vaultId, actor: { userId: actor.userId }, lastEditAt: now(), timer });
      } catch (err) {
        console.error("[verified-lock] touch failed:", err);
      }
    },
    flush: flushAll,
    async close(timeoutMs = 5_000) {
      closed = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.error(`[verified-lock] shutdown: ${running.size + pending.size} back-to-review check(s) still running`);
          resolve();
        }, timeoutMs);
        timer.unref?.();
      });
      try {
        await Promise.race([flushAll(), timedOut]);
      } finally {
        clearTimeout(timer);
      }
    },
    stop() {
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
  };
}
