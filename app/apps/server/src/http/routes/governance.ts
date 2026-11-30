import { renamesNeedReviewFor } from "../../governance/rename-review.js";
import { Hono, type Context } from "hono";
import { auditByUser } from "../../system/audit.js";
import { inPersonalSpace, resourceLabel } from "../../system/describe.js";
import { pool } from "../../db/pool.js";
import {
  checkReferences,
  parsePolicy,
  PolicyValidationError,
  readPolicy,
  writePolicy,
} from "../../governance/policy.js";
import { resweepNotes, sweepOrg } from "../../governance/sweep.js";
import {
  checkVerifierRefs,
  inheritedRule,
  isNamedVerifier,
  nonAdminRuleRefusal,
  noteTypesForSweep,
  MAX_LIFECYCLE_MESSAGE,
  parseRule,
  readLifecycle,
  type Lifecycle,
  readPageRule,
  readTypeRules,
  setLifecycle,
  withLifecycleLock,
  writePageRule,
  type Verifier,
} from "../../governance/verification.js";
import {
  lastVerifiedBy,
  EDITOR_IS_REVIEWER_SQL,
  maySignOffEdit,
  readVerifiedLock,
  recordUnlock,
} from "../../governance/verified-lock.js";
import { revisionOf, type DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { effectivePermission } from "../../permissions/resolver.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { EXCERPT_CONCURRENCY, excerptOf, mapLimit, teamOf } from "../../portal/excerpt.js";
import { getSession } from "../session.js";

/**
 * Freshness governance + the Needs review feed (migration 035, src/governance/).
 *
 *   GET  /api/orgs/:orgId/governance          owner/admin: the policy (+ updatedBy/At)
 *   PUT  /api/orgs/:orgId/governance          owner/admin: replace it in full, then sweep
 *   POST /api/orgs/:orgId/governance/sweep    owner/admin: run the sweep now
 *   GET  /api/orgs/:orgId/needs-review        any member: THEIR feed
 *   POST /api/notes/:docId/review             { action: still_accurate | snooze, days? }
 *   GET  /api/notes/:docId/verification       any reader: the effective rule + lifecycle
 *   PUT  /api/notes/:docId/verification       { rule: {mode, reviewIntervalDays, verifiers} | null }
 *   POST /api/notes/:docId/lifecycle          { action: request_review | withdraw | obsolete | restore }
 *   POST /api/notes/:docId/verification/edit  edit: the knowing "Edit page" on a verified page
 *
 * The feed is computed over the caller's readable set (`listReadableDocsInVault`)
 * FIRST: a note they cannot read never appears, not even as a count, whatever
 * the policy says about recipients.
 */

export const FEED_LIMIT = 500;
export const MAX_SNOOZE_DAYS = 90;
const DEFAULT_SNOOZE_DAYS = 7;
/** Needs review excerpts are a little longer than the Home feed's. */
export const NEEDS_REVIEW_EXCERPT_CHARS = 280;
/**
 * How much of a note's indexed text is read to cut an excerpt (a prefix, so a
 * 500-item feed never moves 500 whole notes out of Postgres).
 */
export const NEEDS_REVIEW_EXCERPT_SOURCE_CHARS = 8000;
/**
 * At most this many notes per response with NO `note_index` row are loaded
 * from their CRDT state to excerpt them; the rest get `excerpt: null`.
 */
export const NEEDS_REVIEW_PEEK_CAP = 20;

export interface GovernanceRouteDeps {
  docWriter: Pick<DocWriter, "peekContent">;
}

const STATE_RANK = `CASE f.state WHEN 'in_review' THEN 0 WHEN 'overdue' THEN 1 WHEN 'stale' THEN 2 WHEN 'unapproved' THEN 3 WHEN 'due' THEN 4 ELSE 5 END`;

/** SQL: user `$3` is named in `f.verifiers` (directly or through a live group). */
const NAMED_VERIFIER_SQL = `EXISTS (
  SELECT 1 FROM jsonb_array_elements(f.verifiers) vf
   WHERE (vf->>'kind' = 'user' AND vf->>'id' = $3)
      OR (vf->>'kind' = 'group' AND EXISTS (
            SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
             WHERE gm.group_id = vf->>'id' AND gm.user_id = $3)))`;

/** The caller is on the verdict's "Also tell" list, directly or through a live group. */
const WATCHER_SQL = `EXISTS (
  SELECT 1 FROM jsonb_array_elements(f.watchers) w
   WHERE (w->>'kind' = 'user' AND w->>'id' = $3)
      OR (w->>'kind' = 'group' AND EXISTS (
            SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
             WHERE gm.group_id = w->>'id' AND gm.user_id = $3)))`;

export function createGovernanceRoutes(deps: GovernanceRouteDeps): Hono {
  const routes = new Hono();

  async function adminGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    const role = await orgRole(orgId, session.userId);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a workspace owner or admin can manage review policy" }, 403);
    }
    return { userId: session.userId, orgId };
  }

  routes.get("/orgs/:orgId/governance", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json(await readPolicy(gate.orgId));
  });

  routes.put("/orgs/:orgId/governance", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    const body = await c.req.json().catch(() => undefined);
    try {
      const policy = parsePolicy(body);
      await checkReferences(gate.orgId, policy);
      await writePolicy(gate.orgId, policy, gate.userId);
      await auditByUser(gate.userId, {
        orgId: gate.orgId,
        area: "verification",
        action: "review_rules.set",
        summary: "Changed the workspace's review rules",
      });
    } catch (err) {
      if (err instanceof PolicyValidationError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }
    const sweep = await sweepOrg(gate.orgId);
    return c.json({ ...(await readPolicy(gate.orgId)), sweep });
  });

  routes.post("/orgs/:orgId/governance/sweep", async (c) => {
    const gate = await adminGate(c);
    if (gate instanceof Response) return gate;
    return c.json(await sweepOrg(gate.orgId));
  });

  routes.get("/orgs/:orgId/needs-review", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId");
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Not a member of this workspace" }, 403);
    const isAdmin = role === "owner" || role === "admin";

    const { rows: vaults } = await pool.query<{ id: string }>(
      "SELECT id FROM vaults WHERE organization_id = $1",
      [orgId],
    );
    const readable: string[] = [];
    for (const v of vaults) {
      for (const id of await listReadableDocsInVault(session.userId, v.id)) readable.push(id);
    }
    const empty = {
      items: [],
      counts: { in_review: 0, overdue: 0, stale: 0, unapproved: 0, due: 0, total: 0 },
      truncated: false,
    };
    if (readable.length === 0) return c.json(empty);

    // Recipient: the note's effective reviewer, or a class the org's policy
    // names in feed_recipients. Snoozed (by THIS caller) items are left out.
    const { rows } = await pool.query<{
      doc_id: string;
      vault_id: string;
      title: string | null;
      rel_path: string;
      state: string;
      reasons: string[];
      since: Date | null;
      last_reviewed_at: Date | null;
      review_due_at: Date | null;
      last_edited_at: Date | null;
      rule_source: string | null;
      mode: string | null;
      can_approve: boolean;
      requested_by: string | null;
      requested_at: Date | null;
      request_message: string | null;
      renamed_from: string | null;
      renamed_by: string | null;
      renamed_at: Date | null;
      request_origin: string | null;
      counts: Record<string, number>;
    }>(
      `WITH m AS (
       SELECT f.doc_id, f.vault_id, n.title, n.rel_path, f.state, f.reasons, f.since,
              f.last_reviewed_at, f.review_due_at, n.last_edited_at, f.rule_source, f.mode,
              -- The approvals POST's own gate for this caller: an owner or admin, or a named verifier
              -- who is not the editor of an edited-after-verified review (nobody approves their own change).
              ($4 OR (${NAMED_VERIFIER_SQL}
                      AND NOT (lc.origin IS NOT DISTINCT FROM 'edited_after_verified' AND lc.set_by IS NOT DISTINCT FROM $3))) AS can_approve,
              -- Who asked for this version to be approved, while the request stands.
              ru.name AS requested_by, lc.set_at AS requested_at, lc.message AS request_message,
              lc.renamed_from, rn.name AS renamed_by, lc.renamed_at, lc.origin AS request_origin
         FROM note_freshness f
         JOIN notes n ON n.id = f.doc_id AND n.deleted_at IS NULL
         JOIN governance_policies p ON p.org_id = f.org_id
         LEFT JOIN note_lifecycle lc ON lc.doc_id = f.doc_id AND lc.state = 'in_review'
         LEFT JOIN "user" ru ON ru.id = lc.set_by
         LEFT JOIN "user" rn ON rn.id = lc.renamed_by
        WHERE f.org_id = $1
          AND f.doc_id = ANY($2::text[])
          AND f.state <> 'fresh'
          AND (
                (f.reviewer_kind = 'owner' AND n.created_by = $3)
             OR (f.reviewer_kind = 'owner' AND n.created_by IS NULL AND $4)
             OR (f.reviewer_kind = 'admins' AND $4)
             OR (f.reviewer_kind = 'group' AND EXISTS (
                   SELECT 1 FROM group_members gm
                    WHERE gm.group_id = f.reviewer_group_id AND gm.user_id = $3))
             OR (f.reviewer_kind = 'verifiers' AND ${NAMED_VERIFIER_SQL})
             -- A knowledge base's "Also tell" (migration 061): told, never an approver.
             OR ${WATCHER_SQL}
             OR ('note_owner' = ANY(p.feed_recipients) AND n.created_by = $3)
             OR ('admins' = ANY(p.feed_recipients) AND $4)
             -- Edited after it was verified by the very person it routes to: the admins sign it off.
             OR (${EDITOR_IS_REVIEWER_SQL} AND $4)
          )
          AND NOT EXISTS (
                SELECT 1 FROM note_reviews r
                 WHERE r.doc_id = f.doc_id AND r.user_id = $3 AND r.action = 'snooze'
                   AND r.snoozed_until > now())
       ), c AS (SELECT state, count(*)::int AS n FROM m GROUP BY state)
       SELECT f.*, (SELECT json_object_agg(state, n) FROM c) AS counts
         FROM m f
        ORDER BY ${STATE_RANK}, f.since ASC NULLS LAST, f.doc_id
        LIMIT $5`,
      [orgId, readable, session.userId, isAdmin, FEED_LIMIT + 1],
    );
    const counts = { in_review: 0, overdue: 0, stale: 0, unapproved: 0, due: 0, total: 0 };
    const byState = rows[0]?.counts ?? {};
    for (const k of ["in_review", "overdue", "stale", "unapproved", "due"] as const) counts[k] = Number(byState[k] ?? 0);
    counts.total = counts.in_review + counts.overdue + counts.stale + counts.unapproved + counts.due;
    const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
    const page = rows.slice(0, FEED_LIMIT);
    // Every row is already in the caller's readable set (filtered above), so
    // its text is theirs to preview. The excerpt comes from `note_index` — the
    // text the indexer derives from the stored CRDT (debounced, so it can lag
    // the newest keystrokes by a couple of seconds) — reading only a prefix.
    // A note with no index row yet (never indexed, or never synced) is loaded
    // through the doc writer, for at most NEEDS_REVIEW_PEEK_CAP of them, and
    // stays null when the server never received its content. Loading every
    // note's CRDT here made a 500-item feed take seconds.
    const indexed = new Map<string, string>();
    if (page.length > 0) {
      const { rows: idx } = await pool.query<{ doc_id: string; vault_id: string; head: string }>(
        "SELECT doc_id, vault_id, left(content, $2) AS head FROM note_index WHERE doc_id = ANY($1::text[])",
        [page.map((r) => r.doc_id), NEEDS_REVIEW_EXCERPT_SOURCE_CHARS],
      );
      const vaultOf = new Map(page.map((r) => [r.doc_id, r.vault_id]));
      for (const x of idx) if (vaultOf.get(x.doc_id) === x.vault_id) indexed.set(x.doc_id, x.head);
    }
    const toPeek = page.filter((r) => !indexed.has(r.doc_id)).slice(0, NEEDS_REVIEW_PEEK_CAP);
    const peeked = new Map<string, string | null>();
    const lives = await mapLimit(toPeek, EXCERPT_CONCURRENCY, (r) => deps.docWriter.peekContent(r.vault_id, r.doc_id));
    toPeek.forEach((r, i) => peeked.set(r.doc_id, lives[i]));
    // A page a rename sent back under a RECURRING check is ended by "Still accurate", whose gate is not the
    // approvals one (an owner the rule routes to may confirm it without being a named verifier). Ask the
    // review route's own checks, for those rows only.
    const confirmable = page.filter((r) => r.renamed_from && r.mode === "recurring" && r.request_origin === "edited_after_verified");
    const confirmFlags = await mapLimit(confirmable, EXCERPT_CONCURRENCY, async (r) => {
      if (!(await maySignOffEdit(session.userId, r.doc_id, isAdmin))) return false;
      if ((await effectivePermission(session.userId, r.doc_id)) === "edit") return true;
      return isNamedVerifier(session.userId, r.doc_id);
    });
    const canConfirm = new Map(confirmable.map((r, i) => [r.doc_id, confirmFlags[i]]));
    const excerpts = page.map((r) => {
      const text = indexed.get(r.doc_id) ?? peeked.get(r.doc_id) ?? null;
      return text === null ? null : excerptOf(text, NEEDS_REVIEW_EXCERPT_CHARS);
    });
    return c.json({
      items: page.map((r, i) => ({
        docId: r.doc_id,
        vaultId: r.vault_id,
        title: r.title ?? r.rel_path.replace(/^.*\//, "").replace(/\.[^.]+$/, ""),
        relPath: r.rel_path,
        state: r.state,
        reasons: r.reasons,
        since: iso(r.since),
        lastReviewedAt: iso(r.last_reviewed_at),
        reviewDueAt: iso(r.review_due_at),
        lastEditedAt: iso(r.last_edited_at),
        team: teamOf(r.rel_path),
        excerpt: excerpts[i],
        ruleSource: r.rule_source,
        mode: r.mode,
        canApprove: r.can_approve,
        ...(canConfirm.has(r.doc_id) ? { canConfirm: canConfirm.get(r.doc_id) } : {}),
        // A page that has gone stale keeps that state while a request stands (stale outranks it), so
        // the request is told by itself: it is what "waiting on your approval" means.
        request: r.requested_at
          ? {
              by: r.requested_by,
              at: iso(r.requested_at),
              message: r.request_message,
              renamedFrom: r.renamed_from,
              renamedBy: r.renamed_from ? r.renamed_by : null,
              renamedAt: r.renamed_from ? iso(r.renamed_at) : null,
            }
          : null,
      })),
      counts,
      truncated: rows.length > FEED_LIMIT,
    });
  });

  routes.post("/notes/:docId/review", async (c) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId");
    const { rows } = await pool.query<{ vault_id: string; organization_id: string }>(
      `SELECT n.vault_id, v.organization_id
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = $1 AND n.deleted_at IS NULL`,
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const action = body?.action;
    if (action !== "still_accurate" && action !== "snooze") {
      return c.json({ error: "action must be still_accurate or snooze", code: "invalid_action" }, 400);
    }
    const perm = await effectivePermission(session.userId, docId);
    if (perm === "none") return c.json({ error: "You do not have access to this note" }, 403);

    if (action === "still_accurate") {
      if (perm !== "edit" && !(await isNamedVerifier(session.userId, docId))) {
        return c.json(
          { error: "Confirming a note needs edit access to it, or being one of its verifiers", code: "no_write_access" },
          403,
        );
      }
      const live = await deps.docWriter.peekContent(note.vault_id, docId);
      const confirmed = live === null ? null : revisionOf(live);
      const { rows: inserted } = await pool.query<{ id: string; created_at: Date }>(
        `INSERT INTO note_reviews (doc_id, org_id, vault_id, user_id, action, revision)
         VALUES ($1, $2, $3, $4, 'still_accurate', $5) RETURNING id, created_at`,
        [docId, note.organization_id, note.vault_id, session.userId, confirmed],
      );
      // A page sent back to review because it was edited while verified has
      // nothing to approve under a RECURRING check: its reviewer's "Still
      // accurate" ends that request. Only theirs (`maySignOffEdit`), never the
      // editor's own; under approval steps the new revision needs a real
      // approval, and a request someone ASKED for always does. It ends only
      // when the text it confirmed is still the live text under the lock: an
      // edit that landed after the read above was never seen by this
      // confirmation, so its review stays (or the watcher still sends it).
      const role = await orgRole(note.organization_id, session.userId);
      if (await maySignOffEdit(session.userId, docId, role === "owner" || role === "admin")) {
        await withLifecycleLock(docId, async (current, db) => {
          if (current?.state !== "in_review" || current.origin !== "edited_after_verified") return;
          const { rows: m } = await db.query<{ mode: string | null }>(
            "SELECT mode FROM note_freshness WHERE doc_id = $1",
            [docId],
          );
          if (m[0]?.mode !== "recurring") return;
          if (confirmed === null) return;
          const now = await deps.docWriter.peekContent(note.vault_id, docId, db);
          if (now === null || revisionOf(now) !== confirmed) return;
          await setLifecycle(docId, note.organization_id, null, { userId: session.userId }, db);
        });
      }
      await resweepNotes(note.organization_id, [docId]);
      return c.json(
        {
          id: Number(inserted[0].id),
          docId,
          action,
          reviewedAt: new Date(inserted[0].created_at).toISOString(),
          freshness: await freshnessRow(docId),
        },
        201,
      );
    }

    const daysRaw = body?.days ?? DEFAULT_SNOOZE_DAYS;
    if (typeof daysRaw !== "number" || !Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > MAX_SNOOZE_DAYS) {
      return c.json({ error: `days must be an integer from 1 to ${MAX_SNOOZE_DAYS}`, code: "invalid_days" }, 400);
    }
    const { rows: inserted } = await pool.query<{ id: string; snoozed_until: Date }>(
      `INSERT INTO note_reviews (doc_id, org_id, vault_id, user_id, action, snoozed_until)
       VALUES ($1, $2, $3, $4, 'snooze', now() + make_interval(days => $5::int))
       RETURNING id, snoozed_until`,
      [docId, note.organization_id, note.vault_id, session.userId, daysRaw],
    );
    return c.json(
      {
        id: Number(inserted[0].id),
        docId,
        action,
        snoozedUntil: new Date(inserted[0].snoozed_until).toISOString(),
      },
      201,
    );
  });

  /** The note, its org, and the caller's read permission; or a ready response. */
  async function noteGate(c: Context) {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const docId = c.req.param("docId") ?? "";
    const { rows } = await pool.query<{ vault_id: string; organization_id: string; created_by: string | null }>(
      `SELECT n.vault_id, v.organization_id, n.created_by
         FROM notes n JOIN vaults v ON v.id = n.vault_id
        WHERE n.id = $1 AND n.deleted_at IS NULL`,
      [docId],
    );
    const note = rows[0];
    if (!note) return c.json({ error: "Unknown note" }, 404);
    const perm = await effectivePermission(session.userId, docId);
    if (perm === "none") return c.json({ error: "You do not have access to this note" }, 403);
    const role = await orgRole(note.organization_id, session.userId);
    const isAdmin = role === "owner" || role === "admin";
    const governed =
      (await pool.query("SELECT 1 FROM governance_policies WHERE org_id = $1", [note.organization_id])).rowCount === 1;
    return { userId: session.userId, docId, note, perm, isAdmin, governed };
  }
  type NoteCtx = Exclude<Awaited<ReturnType<typeof noteGate>>, Response>;

  /**
   * Who may set a page's own rule: an owner/admin, or the note's creator with
   * edit access, who may only make it stricter (`nonAdminRuleRefusal`).
   */
  const canEditRule = (g: NoteCtx) => g.isAdmin || (g.perm === "edit" && g.note.created_by === g.userId);

  async function verificationView(g: NoteCtx) {
    const [page, lifecycle, fresh] = await Promise.all([
      readPageRule(g.docId),
      readLifecycle(g.docId),
      pool.query<{
        state: string;
        reasons: string[];
        rule_source: string | null;
        mode: string | null;
        verifiers: Verifier[];
        reviewer_kind: string | null;
        reviewer_group_id: string | null;
        last_reviewed_at: Date | null;
        review_due_at: Date | null;
        review_interval_days: number | null;
      }>(
        `SELECT state, reasons, rule_source, mode, verifiers, reviewer_kind, reviewer_group_id,
                last_reviewed_at, review_due_at, review_interval_days
           FROM note_freshness WHERE doc_id = $1`,
        [g.docId],
      ),
    ]);
    const f = fresh.rows[0] ?? null;
    const named = g.governed ? await isNamedVerifier(g.userId, g.docId) : false;
    const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
    const inheritedType = f?.rule_source === "type" || f?.rule_source === "page" ? await typeRuleOf(g) : null;
    const lock = await readVerifiedLock(g.docId, pool, { viewerId: g.userId });
    return {
      governed: g.governed,
      // The verified lock (governance/verified-lock.ts): `locked` pages open
      // read-only and an edit sends them back to `reviewer`.
      locked: lock?.locked ?? false,
      reviewer: lock?.reviewer ?? null,
      // Renaming it now would send it to `reviewer` (governance/rename-review.ts): the web's rename window says so first.
      renameNeedsReview: lock?.locked
        ? await renamesNeedReviewFor({ docId: g.docId, vaultId: lock.vaultId, orgId: lock.orgId })
        : false,
      owner: lock?.owner ?? null,
      verifiedBy: lock?.verified ? await lastVerifiedBy(g.docId) : null,
      canEdit: g.perm === "edit",
      effective: f
        ? {
            source: f.rule_source,
            mode: f.mode,
            reviewIntervalDays: f.review_interval_days,
            verifiers: await verifierNames(g.note.organization_id, f.verifiers),
            // A group reviewer carries its name (null once the group is gone,
            // when the feed falls back to admins), so the window can say who
            // actually gets the review.
            reviewer:
              f.reviewer_kind === "group"
                ? { kind: "group", groupId: f.reviewer_group_id, name: await groupName(g.note.organization_id, f.reviewer_group_id) }
                : { kind: f.reviewer_kind },
            state: f.state,
            reasons: f.reasons,
            lastReviewedAt: iso(f.last_reviewed_at),
            reviewDueAt: iso(f.review_due_at),
          }
        : null,
      pageRule: page ? { ...page, verifiers: await verifierNames(g.note.organization_id, page.verifiers) } : null,
      typeRule: inheritedType,
      lifecycle,
      canEditRule: g.governed && canEditRule(g),
      canTurnOff: g.governed && g.isAdmin,
      canVerify: g.perm === "edit" || named,
      canApprove: g.isAdmin || (named && !editedBy(lifecycle, g.userId)),
      canRetire: g.isAdmin || named,
    };
  }

  /** The type rule this note would follow without a page rule (for "Use type default"). */
  async function typeRuleOf(g: NoteCtx) {
    const t = (await noteTypesForSweep(g.note.organization_id, [g.docId])).get(g.docId);
    if (!t) return null;
    const rule = (await readTypeRules(g.note.organization_id)).find((r) => r.type === t);
    return rule ? { ...rule, verifiers: await verifierNames(g.note.organization_id, rule.verifiers) } : null;
  }

  routes.get("/notes/:docId/verification", async (c) => {
    const g = await noteGate(c);
    if (g instanceof Response) return g;
    return c.json(await verificationView(g));
  });

  routes.put("/notes/:docId/verification", async (c) => {
    const g = await noteGate(c);
    if (g instanceof Response) return g;
    if (!g.governed) {
      return c.json({ error: "Turn on verification for this workspace first", code: "governance_off" }, 409);
    }
    if (!canEditRule(g)) {
      return c.json(
        { error: "Only a workspace owner or admin, or the note's author, can change how it is verified", code: "not_allowed" },
        403,
      );
    }
    const body = await c.req.json().catch(() => undefined);
    if (!body || typeof body !== "object" || !("rule" in body)) {
      return c.json({ error: "Body must be { rule: {...} | null }", code: "invalid_rule" }, 400);
    }
    try {
      let rule = body.rule === null ? null : parseRule(body.rule, "rule");
      let adminSet = g.isAdmin;
      if (!g.isAdmin) {
        // The author may only tighten: against what the page inherits AND
        // against a rule an owner/admin put on the page, which they can
        // neither clear nor loosen, and whose named verifiers stay.
        const existing = await readPageRule(g.docId);
        const locked = existing?.adminSet ? existing : null;
        if (!rule) {
          if (locked) {
            return c.json(
              { error: "A workspace owner or admin set this page's rule; only they can remove it", code: "not_allowed" },
              403,
            );
          }
        } else {
          const refusal =
            nonAdminRuleRefusal(rule, await inheritedRule(g.note.organization_id, g.docId)) ??
            (locked ? nonAdminRuleRefusal(rule, locked) : null);
          if (refusal) return c.json({ error: refusal, code: "not_allowed" }, 403);
          if (locked) {
            rule = { ...rule, verifiers: locked.verifiers };
            adminSet = true;
          }
        }
      }
      if (rule) await checkVerifierRefs(g.note.organization_id, rule.verifiers);
      await writePageRule(g.docId, g.note.organization_id, rule, g.userId, adminSet);
      await auditByUser(g.userId, {
        orgId: g.note.organization_id,
        area: "verification",
        action: rule ? "page_rule.set" : "page_rule.clear",
        summary: `${rule ? "Changed how" : "Reset how"} ${await resourceLabel("file", g.docId)} is verified`,
        target: (await inPersonalSpace("file", g.docId).catch(() => true)) ? null : { type: "note", id: g.docId },
        details: rule ? { mode: rule.mode } : undefined,
      });
    } catch (err) {
      if (err instanceof PolicyValidationError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }
    await resweepNotes(g.note.organization_id, [g.docId]);
    return c.json(await verificationView(g));
  });

  /**
   * The knowing choice behind the web's "Edit page" on a verified page: needs
   * edit (403 `no_write_access`), records who chose to edit (audit only) and
   * answers the view. Nothing about the page changes here: Cancel, or Edit with
   * no typing, leaves it Verified; the first real change sends it back to
   * review (`verified-lock.ts createVerifiedEditWatcher`). A page that is not
   * locked answers the same view and records nothing.
   */
  routes.post("/notes/:docId/verification/edit", async (c) => {
    const g = await noteGate(c);
    if (g instanceof Response) return g;
    if (g.perm !== "edit") {
      return c.json({ error: "You can read this page but not change it", code: "no_write_access" }, 403);
    }
    const lock = await readVerifiedLock(g.docId);
    if (lock?.locked) await recordUnlock(lock, { userId: g.userId }, "web");
    return c.json(await verificationView(g));
  });

  routes.post("/notes/:docId/lifecycle", async (c) => {
    const g = await noteGate(c);
    if (g instanceof Response) return g;
    if (!g.governed) {
      return c.json({ error: "Turn on verification for this workspace first", code: "governance_off" }, 409);
    }
    const body = await c.req.json().catch(() => ({}));
    const action = body?.action;
    const message = body?.message ?? null;
    if (message !== null && (typeof message !== "string" || message.length > MAX_LIFECYCLE_MESSAGE)) {
      return c.json({ error: `message must be a string of at most ${MAX_LIFECYCLE_MESSAGE} characters`, code: "invalid_message" }, 400);
    }
    if (!["request_review", "withdraw", "obsolete", "restore"].includes(action)) {
      return c.json(
        { error: "action must be request_review, withdraw, obsolete or restore", code: "invalid_action" },
        400,
      );
    }
    const named = await isNamedVerifier(g.userId, g.docId);
    const org = g.note.organization_id;
    let live: string | null = null;
    if (action === "request_review") {
      if (g.perm !== "edit") {
        return c.json({ error: "Asking for a review needs edit access to the note", code: "no_write_access" }, 403);
      }
      if ((await readLifecycle(g.docId))?.state === "obsolete") {
        return c.json({ error: "Restore the note before asking for a review", code: "note_obsolete" }, 409);
      }
      live = await deps.docWriter.peekContent(g.note.vault_id, g.docId);
      if (live === null) {
        return c.json({ error: "This note's content has not reached the server yet", code: "content_not_on_server" }, 409);
      }
    } else if ((action === "obsolete" || action === "restore") && !(g.isAdmin || named)) {
      return c.json({ error: "Only a verifier or an admin can retire or restore a note", code: "not_allowed" }, 403);
    }
    // Every check on the CURRENT lifecycle and its write happen under the
    // note's row lock (`withLifecycleLock`), so a transition decided on a read
    // made before an await can never land over one that committed meanwhile.
    const refusal = await withLifecycleLock(g.docId, async (current, db) => {
      if (action === "request_review") {
        if (current?.state === "obsolete") {
          return c.json({ error: "Restore the note before asking for a review", code: "note_obsolete" }, 409);
        }
        await setLifecycle(g.docId, org, "in_review", { revision: revisionOf(live!), message, userId: g.userId }, db);
      } else if (action === "withdraw") {
        if (current?.state !== "in_review") return c.json({ error: "No review is pending", code: "not_in_review" }, 409);
        // A page sent back because it was edited is ended only by the people it
        // went to (`maySignOffEdit`: never its editor, unless an owner/admin);
        // the editor withdrawing it would put "Verified" back on text nobody
        // checked. No requester exemption there, and a named verifier who made
        // the change is the editor too.
        const allowed =
          current.origin === "edited_after_verified"
            ? await maySignOffEdit(g.userId, g.docId, g.isAdmin, db)
            : g.isAdmin || named || current.setBy === g.userId;
        if (!allowed) {
          return c.json(
            current.origin === "edited_after_verified"
              ? { error: "Someone other than the person who changed it has to review this page", code: "self_sign_off" }
              : { error: "Only the requester, a verifier or an admin can withdraw it", code: "not_allowed" },
            403,
          );
        }
        await setLifecycle(g.docId, org, null, { userId: g.userId }, db);
      } else if (action === "obsolete") {
        await setLifecycle(g.docId, org, "obsolete", { message, userId: g.userId }, db);
      } else {
        if (current?.state !== "obsolete") return c.json({ error: "The note is not obsolete", code: "not_obsolete" }, 409);
        await setLifecycle(g.docId, org, null, { userId: g.userId }, db);
      }
      return undefined;
    });
    if (refusal === null) return c.json({ error: "Unknown note" }, 404);
    if (refusal) return refusal;
    await resweepNotes(org, [g.docId]);
    return c.json(await verificationView(g));
  });

  return routes;
}

/** The review is for a change this person made while the page was verified. */
function editedBy(lifecycle: Lifecycle | null, userId: string): boolean {
  return lifecycle?.state === "in_review" && lifecycle.origin === "edited_after_verified" && lifecycle.setBy === userId;
}

async function groupName(orgId: string, groupId: string | null): Promise<string | null> {
  if (!groupId) return null;
  const { rows } = await pool.query<{ name: string }>(
    "SELECT name FROM groups WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [groupId, orgId],
  );
  return rows[0]?.name ?? null;
}

async function freshnessRow(docId: string) {
  const { rows } = await pool.query<{ state: string; reasons: string[] }>(
    "SELECT state, reasons FROM note_freshness WHERE doc_id = $1",
    [docId],
  );
  return rows[0] ?? null;
}

/** Verifiers with display names, for the setup window. Unknown ids keep `name: null`. */
async function verifierNames(orgId: string, verifiers: Verifier[]) {
  const users = verifiers.filter((v) => v.kind === "user").map((v) => v.id);
  const groups = verifiers.filter((v) => v.kind === "group").map((v) => v.id);
  const names = new Map<string, { name: string | null; detail: string | null }>();
  if (users.length > 0) {
    const { rows } = await pool.query<{ id: string; name: string | null; email: string }>(
      `SELECT u.id, u.name, u.email FROM "user" u
         JOIN member m ON m."userId" = u.id AND m."organizationId" = $1
        WHERE u.id = ANY($2::text[])`,
      [orgId, users],
    );
    for (const r of rows) names.set(`user:${r.id}`, { name: r.name || r.email, detail: r.email });
  }
  if (groups.length > 0) {
    const { rows } = await pool.query<{ id: string; name: string; n: number }>(
      `SELECT g.id, g.name, (SELECT count(*)::int FROM group_members gm WHERE gm.group_id = g.id) AS n
         FROM groups g WHERE g.org_id = $1 AND g.deleted_at IS NULL AND g.id = ANY($2::text[])`,
      [orgId, groups],
    );
    for (const r of rows) names.set(`group:${r.id}`, { name: r.name, detail: `${r.n} ${r.n === 1 ? "person" : "people"}` });
  }
  return verifiers.map((v) => ({ ...v, ...(names.get(`${v.kind}:${v.id}`) ?? { name: null, detail: null }) }));
}
