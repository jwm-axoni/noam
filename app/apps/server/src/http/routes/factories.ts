import { Hono, type Context } from "hono";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import { canSubmit, canViewRequests, isManager, isReviewer } from "../../factory/access.js";
import { listEvalCases, runEvalCases, saveEvalCase } from "../../factory/eval.js";
import { reviewRequest } from "../../factory/review.js";
import { parseSourceSelector } from "../../factory/selector.js";
import {
  cancelRequest,
  createFactory,
  FactoryError,
  factoryView,
  listFactoriesInOrg,
  listPins,
  listRecipes,
  listRequests,
  pinnedVersion,
  pinRecipe,
  publishRecipe,
  recipeView,
  requestTrace,
  requestView,
  requireFactory,
  requireRequestOf,
  retryRequest,
  setFactoryRunAs,
  setFactoryStatus,
  submitRequest,
  triggerDocVisible,
  userDocPermission,
  type FactoryRow,
} from "../../factory/store.js";
import { pool } from "../../db/pool.js";
import { BUILTIN_GENERATORS, GeneratorError } from "../../factory/generator.js";
import { getSession, type SessionInfo } from "../session.js";
import {
  createTrigger,
  deleteTrigger,
  fireTriggerNow,
  listTriggers,
  requireTriggerOf,
  triggerView,
  updateTrigger,
} from "../../factory/triggers.js";

/**
 * Factories over HTTP (session-authenticated). Who may do what is in
 * src/factory/access.ts: CREATE = org owner/admin (who becomes the factory
 * OWNER), CHANGE WHAT IT READS (recipes, pin, rollback) = the factory owner
 * only, PAUSE/RESUME = org owner/admin, REVIEW = factory owner + org
 * owner/admin, SUBMIT/VIEW = any member who can read the output folder.
 * Anyone who may not view a factory gets 404 on every `:id` route.
 *
 *   POST /factories                                    create (manage; the caller is the owner) [+ first recipe]
 *   GET  /factories?vaultId=                           list (members; filtered to what they may view)
 *   GET  /factories/:id                                factory + recipes + pin history
 *   POST /factories/:id/recipes                        publish next version (factory owner)
 *   POST /factories/:id/pin            { version }     pin / roll back (factory owner; a new pin row)
 *   POST /factories/:id/pause | /resume                (manage)
 *   POST /factories/:id/run-as         { participantId | null }  run as an agent (factory owner; migration 041)
 *   POST /factories/:id/requests       { inputs, idempotencyKey, via }   submit
 *   GET  /factories/:id/requests                       list with attempts
 *   GET  /factories/:id/requests/:rid                  trace
 *   POST /factories/:id/requests/:rid/reviews { decision, expectedRevision, reason }  (review)
 *   POST /factories/:id/requests/:rid/cancel | /retry  (manage, or the submitter)
 *   POST /factories/:id/requests/:rid/eval-case { reason, expected }  (review)
 *   GET  /factories/:id/eval-cases                     (review)
 *   POST /factories/:id/recipes/:version/eval-runs     dry run over saved cases (review)
 *   GET  /factories/:id/triggers                       list (anyone who can view the factory)
 *   POST /factories/:id/triggers       { kind, config, enabled }  (review: factory owner + org owner/admin;
 *                                                       the caller becomes the creator, who must be able to submit)
 *   PATCH/DELETE /factories/:id/triggers/:tid          { enabled, config } (review; a config change makes
 *                                                       the caller the creator, after the submit check)
 *   POST /factories/:id/triggers/:tid/fire             manual test fire, schedule only (review; submitted
 *                                                       by the caller, who must be able to submit)
 */

export interface FactoryRouteDeps {
  docWriter: DocWriter;
  onRegistryChanged?: (vaultId: string, originId: string | null) => void;
}

type Handler = (c: Context, session: SessionInfo) => Promise<Response>;

function wrap(fn: Handler) {
  return async (c: Context) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    try {
      return await fn(c, session);
    } catch (err) {
      if (err instanceof FactoryError) {
        return c.json({ error: err.message, code: err.code, ...(err.data ?? {}) }, err.status);
      }
      if (err instanceof GeneratorError) {
        return c.json({ error: err.message, code: "generator_unavailable" }, 422);
      }
      throw err;
    }
  };
}

/** A path parameter (Hono's untyped Context reports them as possibly undefined). */
function param(c: Context, name: string): string {
  return c.req.param(name) ?? "";
}

async function body(c: Context): Promise<Record<string, unknown>> {
  const b = await c.req.json().catch(() => ({}));
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

async function requireManager(userId: string, f: FactoryRow) {
  if (!(await isManager(userId, f.organization_id))) {
    throw new FactoryError(403, "not_manager", "Only a workspace owner or admin can manage automations");
  }
}

/**
 * Recipes and pins decide what the factory READS, and it reads as its owner.
 * So only the owner may change them: an admin who could re-point someone
 * else's factory would read through that person's access.
 */
async function requireFactoryOwner(userId: string, f: FactoryRow) {
  if (f.owner_user_id !== userId || !(await orgRole(f.organization_id, userId))) {
    throw new FactoryError(
      403,
      "not_factory_owner",
      "Only the automation's owner can change its recipe, because the automation reads with the owner's access",
    );
  }
}

async function requireViewer(userId: string, f: FactoryRow) {
  // A member who may not view gets the same 404 as a stranger: a factory's
  // existence is not something to confirm to someone who cannot use it.
  if (!(await canViewRequests(userId, f))) throw new FactoryError(404, "not_found", "Unknown factory");
}

function reqString(v: unknown, label: string, max: number): string {
  if (typeof v !== "string" || v.trim().length === 0 || v.length > max) {
    throw new FactoryError(400, "invalid_request", `${label} must be a non-empty string of at most ${max} characters`);
  }
  return v;
}

function recipeInput(b: Record<string, unknown>, vaultId: string) {
  const generator = b.generator === undefined ? undefined : reqString(b.generator, "generator", 100);
  // Refused at PUBLISH, like an invalid selector, so a pinned version can run.
  if (generator !== undefined && !BUILTIN_GENERATORS.some((g) => g.id === generator)) {
    throw new FactoryError(400, "unknown_generator", `Unknown generator: ${generator}`);
  }
  return {
    instructions: reqString(b.instructions, "instructions", 20_000),
    outputTemplate: reqString(b.outputTemplate, "outputTemplate", 50_000),
    sourceSelector: parseSourceSelector(b.sourceSelector, vaultId),
    generator,
  };
}

export function createFactoryRoutes(deps: FactoryRouteDeps): Hono {
  const r = new Hono();
  const reviewDeps = {
    docWriter: deps.docWriter,
    onRegistryChanged: (vaultId: string) => deps.onRegistryChanged?.(vaultId, null),
  };

  r.post(
    "/factories",
    wrap(async (c, s) => {
      const b = await body(c);
      const vaultId = reqString(b.vaultId, "vaultId", 256);
      const { rows } = await pool.query<{ organization_id: string }>(
        "SELECT organization_id FROM vaults WHERE id = $1",
        [vaultId],
      );
      const org = rows[0]?.organization_id;
      if (!org || !(await orgRole(org, s.userId))) throw new FactoryError(404, "not_found", "Unknown workspace");
      if (!(await isManager(s.userId, org))) {
        throw new FactoryError(403, "not_manager", "Only a workspace owner or admin can create automations");
      }
      // The factory reads as its owner, so the owner is always the person who
      // creates it: naming someone else would borrow their access.
      if (b.ownerUserId !== undefined && b.ownerUserId !== s.userId) {
        throw new FactoryError(
          400,
          "invalid_owner",
          "An automation is owned by the person who creates it (ownerUserId must be you or left out)",
        );
      }
      const ownerUserId = s.userId;
      if (b.recipe !== undefined && (!b.recipe || typeof b.recipe !== "object" || Array.isArray(b.recipe))) {
        throw new FactoryError(400, "invalid_request", "recipe must be an object");
      }
      const recipe = b.recipe === undefined ? null : recipeInput(b.recipe as Record<string, unknown>, vaultId);
      if (b.runAsParticipantId !== undefined && b.runAsParticipantId !== null && typeof b.runAsParticipantId !== "string") {
        throw new FactoryError(400, "invalid_run_as", "runAsParticipantId must be a string or null");
      }
      // Validated before anything is written, so a bad id leaves no factory.
      if (typeof b.runAsParticipantId === "string") {
        const { rows: a } = await pool.query(
          `SELECT 1 FROM participants
            WHERE id = $1 AND organization_id = $2 AND kind = 'agent' AND deactivated_at IS NULL`,
          [b.runAsParticipantId, org],
        );
        if (!a[0]) throw new FactoryError(400, "invalid_run_as", "runAsParticipantId must be a live agent of this workspace");
      }
      let factory = await createFactory({
        vaultId,
        name: reqString(b.name, "name", 120),
        outputFolderId: reqString(b.outputFolderId, "outputFolderId", 256),
        ownerUserId,
        createdBy: s.userId,
      });
      if (typeof b.runAsParticipantId === "string") factory = await setFactoryRunAs(factory, b.runAsParticipantId);
      const published = recipe ? await publishRecipe({ factoryId: factory.id, ...recipe, userId: s.userId }) : null;
      return c.json(
        { factory: factoryView(factory, published?.pinned ? published.version : null), recipeVersion: published?.version ?? null },
        201,
      );
    }),
  );

  r.get(
    "/factories",
    wrap(async (c, s) => {
      const vaultId = c.req.query("vaultId");
      if (!vaultId) throw new FactoryError(400, "invalid_request", "vaultId is required");
      const { rows } = await pool.query<{ organization_id: string }>(
        "SELECT organization_id FROM vaults WHERE id = $1",
        [vaultId],
      );
      const org = rows[0]?.organization_id;
      if (!org || !(await orgRole(org, s.userId))) throw new FactoryError(404, "not_found", "Unknown workspace");
      const out = [];
      for (const f of await listFactoriesInOrg(org, vaultId)) {
        if (!(await canViewRequests(s.userId, f))) continue;
        out.push({
          ...factoryView(f, await pinnedVersion(f.id)),
          canSubmit: await canSubmit(s.userId, f),
          canReview: await isReviewer(s.userId, f),
          canManage: await isManager(s.userId, f.organization_id),
          canEditRecipe: f.owner_user_id === s.userId,
        });
      }
      return c.json({ factories: out });
    }),
  );

  r.get(
    "/factories/:id",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      return c.json({
        factory: factoryView(f, await pinnedVersion(f.id)),
        recipes: (await listRecipes(f.id)).map(recipeView),
        pins: await listPins(f.id),
      });
    }),
  );

  r.post(
    "/factories/:id/recipes",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      await requireFactoryOwner(s.userId, f);
      const b = await body(c);
      const out = await publishRecipe({
        factoryId: f.id,
        ...recipeInput(b, f.vault_id),
        pin: b.pin === true,
        userId: s.userId,
      });
      return c.json(out, 201);
    }),
  );

  r.post(
    "/factories/:id/pin",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      await requireFactoryOwner(s.userId, f);
      const b = await body(c);
      if (!Number.isInteger(b.version)) throw new FactoryError(400, "invalid_request", "version must be an integer");
      return c.json(await pinRecipe({ factoryId: f.id, version: b.version as number, userId: s.userId }));
    }),
  );

  r.post(
    "/factories/:id/run-as",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      // What the factory reads is min(owner, run-as agent): only the owner
      // may choose the agent, like recipes and pins.
      await requireFactoryOwner(s.userId, f);
      const b = await body(c);
      if (b.participantId !== null && typeof b.participantId !== "string") {
        throw new FactoryError(400, "invalid_run_as", "participantId must be a string or null");
      }
      const updated = await setFactoryRunAs(f, b.participantId as string | null);
      return c.json({ factory: factoryView(updated, await pinnedVersion(f.id)) });
    }),
  );

  for (const [path, status] of [
    ["pause", "paused"],
    ["resume", "active"],
  ] as const) {
    r.post(
      `/factories/:id/${path}`,
      wrap(async (c, s) => {
        const f = await requireFactory(param(c, "id"));
        await requireViewer(s.userId, f);
        await requireManager(s.userId, f);
        const updated = await setFactoryStatus(f.id, status);
        return c.json({ factory: factoryView(updated, await pinnedVersion(f.id)) });
      }),
    );
  }

  r.post(
    "/factories/:id/requests",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      if (!(await canSubmit(s.userId, f))) {
        await requireViewer(s.userId, f);
        throw new FactoryError(403, "not_submitter", "You need read access to this automation's output folder to submit");
      }
      const b = await body(c);
      const via = b.via === undefined ? "api" : b.via;
      if (via !== "ui" && via !== "api") throw new FactoryError(400, "invalid_request", "via must be ui or api");
      if (b.idempotencyKey !== undefined && typeof b.idempotencyKey !== "string") {
        throw new FactoryError(400, "invalid_idempotency_key", "idempotencyKey must be a string");
      }
      const { request, created } = await submitRequest({
        factory: f,
        userId: s.userId,
        via,
        inputs: b.inputs,
        idempotencyKey: (b.idempotencyKey as string | undefined) ?? null,
      });
      return c.json({ created, request: requestView(request) }, created ? 201 : 200);
    }),
  );

  r.get(
    "/factories/:id/requests",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      const limit = Number(c.req.query("limit") ?? 50);
      return c.json({ requests: await listRequests(f.id, Number.isFinite(limit) ? limit : 50, userDocPermission(s.userId)) });
    }),
  );

  r.get(
    "/factories/:id/requests/:rid",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      const req = await requireRequestOf(f.id, param(c, "rid"));
      return c.json(await requestTrace(req, userDocPermission(s.userId)));
    }),
  );

  r.post(
    "/factories/:id/requests/:rid/reviews",
    wrap(async (c, s) => {
      await requireViewer(s.userId, await requireFactory(param(c, "id")));
      const b = await body(c);
      const out = await reviewRequest(reviewDeps, {
        factoryId: param(c, "id"),
        requestId: param(c, "rid"),
        reviewerId: s.userId,
        decision: b.decision as "approve" | "reject",
        expectedRevision: b.expectedRevision,
        reason: b.reason,
      });
      return c.json(out, 201);
    }),
  );

  for (const [path, run] of [
    ["cancel", cancelRequest],
    ["retry", retryRequest],
  ] as const) {
    r.post(
      `/factories/:id/requests/:rid/${path}`,
      wrap(async (c, s) => {
        const f = await requireFactory(param(c, "id"));
        await requireViewer(s.userId, f);
        const req = await requireRequestOf(f.id, param(c, "rid"));
        if (req.submitted_by !== s.userId && !(await isManager(s.userId, f.organization_id))) {
          throw new FactoryError(403, "not_allowed", "Only the submitter or a workspace owner/admin can do this");
        }
        const out = await run(req.id);
        return c.json({
          request: requestView(out, { triggerDocVisible: await triggerDocVisible(out, userDocPermission(s.userId)) }),
        });
      }),
    );
  }

  r.post(
    "/factories/:id/requests/:rid/eval-case",
    wrap(async (c, s) => {
      await requireViewer(s.userId, await requireFactory(param(c, "id")));
      const b = await body(c);
      const out = await saveEvalCase({
        factoryId: param(c, "id"),
        requestId: param(c, "rid"),
        userId: s.userId,
        reason: b.reason,
        expected: b.expected,
      });
      return c.json(out, 201);
    }),
  );

  r.get(
    "/factories/:id/eval-cases",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      if (!(await isReviewer(s.userId, f))) {
        throw new FactoryError(403, "not_reviewer", "Only the automation owner or a workspace owner/admin can do this");
      }
      return c.json({ cases: await listEvalCases(f.id, s.userId) });
    }),
  );

  r.post(
    "/factories/:id/recipes/:version/eval-runs",
    wrap(async (c, s) => {
      await requireViewer(s.userId, await requireFactory(param(c, "id")));
      const version = Number(param(c, "version"));
      if (!Number.isInteger(version)) throw new FactoryError(400, "invalid_request", "version must be an integer");
      const out = await runEvalCases({
        factoryId: param(c, "id"),
        version,
        userId: s.userId,
        docWriter: deps.docWriter,
      });
      return c.json(out, 201);
    }),
  );

  // ── triggers ─────────────────────────────────────────────────────────────

  async function requireTriggerManager(userId: string, f: FactoryRow) {
    if (!(await isReviewer(userId, f))) {
      throw new FactoryError(403, "not_trigger_manager", "Only the automation owner or a workspace owner/admin can manage triggers");
    }
  }

  r.get(
    "/factories/:id/triggers",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      return c.json({ triggers: (await listTriggers(f.id)).map(triggerView) });
    }),
  );

  r.post(
    "/factories/:id/triggers",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      await requireTriggerManager(s.userId, f);
      // A trigger submits AS its creator, so the creator must be able to submit.
      if (!(await canSubmit(s.userId, f))) {
        throw new FactoryError(403, "not_submitter", "You need read access to this automation's output folder");
      }
      const b = await body(c);
      const t = await createTrigger({ factory: f, kind: b.kind, config: b.config, enabled: b.enabled, userId: s.userId });
      return c.json({ trigger: triggerView(t) }, 201);
    }),
  );

  r.patch(
    "/factories/:id/triggers/:tid",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      await requireTriggerManager(s.userId, f);
      const t = await requireTriggerOf(f.id, param(c, "tid"));
      const b = await body(c);
      if (b.kind !== undefined && b.kind !== t.kind) {
        throw new FactoryError(400, "invalid_trigger", "A trigger's kind cannot change");
      }
      return c.json({ trigger: triggerView(await updateTrigger(t, f, { enabled: b.enabled, config: b.config }, s.userId)) });
    }),
  );

  r.delete(
    "/factories/:id/triggers/:tid",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      await requireTriggerManager(s.userId, f);
      await deleteTrigger(await requireTriggerOf(f.id, param(c, "tid")));
      return c.json({ deleted: true });
    }),
  );

  r.post(
    "/factories/:id/triggers/:tid/fire",
    wrap(async (c, s) => {
      const f = await requireFactory(param(c, "id"));
      await requireViewer(s.userId, f);
      await requireTriggerManager(s.userId, f);
      const t = await requireTriggerOf(f.id, param(c, "tid"));
      return c.json({ request: requestView(await fireTriggerNow(t, f, s.userId)) }, 201);
    }),
  );

  return r;
}
