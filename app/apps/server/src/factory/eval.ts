import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { revisionOf, type DocWriter } from "../mcp/doc-writer.js";
import { isReviewer } from "./access.js";
import {
  assertEgressAllowed,
  BUILTIN_GENERATORS,
  resolveGenerator,
  type FactoryGenerator,
} from "./generator.js";
import { readFactorySources } from "./sources.js";
import {
  attemptSources,
  canReadAllSources,
  FactoryError,
  getRecipe,
  requireFactory,
  type FactoryRow,
} from "./store.js";

/**
 * Evaluation cases: a rejected draft turned into a test for the next recipe.
 *
 * A case keeps the request's inputs, the rejected output (and its revision),
 * the reviewer's reason and the EXPECTED PROPERTIES a better output must have.
 * Running a recipe version's cases is a dry run: each case's inputs go through
 * that version's generator over sources read now as the factory owner — no
 * request, no draft, no note — and every expectation is checked. The run and
 * its per-case results are stored, so "v3 passes the case v2 failed" is a
 * record, not a recollection.
 *
 * The sources are read as the factory OWNER, and the expectations are chosen
 * by whoever saves the case, so a case is a substring oracle over text the
 * factory read: "does the output contain X?" answered case by case. Hence:
 *   - saving a case needs the caller to read every source behind the rejected
 *     draft, and rejecting needs it too (review.ts), else 403
 *     `sources_restricted`;
 *   - running needs the caller to read every source the run reads (checked
 *     once before anything is generated), else 403 `sources_restricted`;
 *   - and, in depth, a case whose sources the caller cannot read (access can
 *     change mid-run) comes back as `{ caseId, restricted: true }` ONLY: no
 *     passed, failures, output, revision, length or sources, and the run's
 *     totals are withheld (`passed: null, failed: null`) since one case's
 *     verdict would be readable from them. The stored run keeps the real
 *     verdicts; no route returns stored runs.
 * The saved rejected output is never returned by any route.
 */

export interface EvalExpectations {
  /** Each must appear in the output (case-insensitive). */
  mustInclude?: string[];
  /** None may appear in the output (case-insensitive). */
  mustNotInclude?: string[];
  /** The output must not be byte-identical to the rejected one. Default true. */
  differsFromRejected?: boolean;
  /** At least this many sources must have been read. */
  minSources?: number;
  /** The output must be at most this long. */
  maxChars?: number;
}

function strList(v: unknown, label: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 32 || v.some((s) => typeof s !== "string" || !s || s.length > 500)) {
    throw new FactoryError(400, "invalid_expected", `${label} must be up to 32 non-empty strings`);
  }
  return v as string[];
}

function posInt(v: unknown, label: string): number | undefined {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 10_000_000) {
    throw new FactoryError(400, "invalid_expected", `${label} must be a non-negative integer`);
  }
  return v as number;
}

export function normalizeExpectations(raw: unknown): EvalExpectations {
  if (raw === undefined || raw === null) return { differsFromRejected: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new FactoryError(400, "invalid_expected", "expected must be an object");
  }
  const o = raw as Record<string, unknown>;
  const known = new Set(["mustInclude", "mustNotInclude", "differsFromRejected", "minSources", "maxChars"]);
  for (const k of Object.keys(o)) {
    if (!known.has(k)) throw new FactoryError(400, "invalid_expected", `Unknown expectation: ${k}`);
  }
  if (o.differsFromRejected !== undefined && typeof o.differsFromRejected !== "boolean") {
    throw new FactoryError(400, "invalid_expected", "differsFromRejected must be a boolean");
  }
  const out: EvalExpectations = {
    differsFromRejected: (o.differsFromRejected as boolean | undefined) ?? true,
  };
  const inc = strList(o.mustInclude, "mustInclude");
  const exc = strList(o.mustNotInclude, "mustNotInclude");
  const min = posInt(o.minSources, "minSources");
  const max = posInt(o.maxChars, "maxChars");
  if (inc) out.mustInclude = inc;
  if (exc) out.mustNotInclude = exc;
  if (min !== undefined) out.minSources = min;
  if (max !== undefined) out.maxChars = max;
  return out;
}

export function checkExpectations(
  expected: EvalExpectations,
  output: string,
  rejectedRevision: string,
  sourceCount: number,
): Array<{ check: string; detail: string }> {
  const failures: Array<{ check: string; detail: string }> = [];
  const lower = output.toLowerCase();
  for (const s of expected.mustInclude ?? []) {
    if (!lower.includes(s.toLowerCase())) failures.push({ check: "mustInclude", detail: s });
  }
  for (const s of expected.mustNotInclude ?? []) {
    if (lower.includes(s.toLowerCase())) failures.push({ check: "mustNotInclude", detail: s });
  }
  if ((expected.differsFromRejected ?? true) && revisionOf(output) === rejectedRevision) {
    failures.push({ check: "differsFromRejected", detail: "the output is identical to the rejected draft" });
  }
  if (expected.minSources !== undefined && sourceCount < expected.minSources) {
    failures.push({ check: "minSources", detail: `read ${sourceCount}, expected at least ${expected.minSources}` });
  }
  if (expected.maxChars !== undefined && output.length > expected.maxChars) {
    failures.push({ check: "maxChars", detail: `${output.length} characters, expected at most ${expected.maxChars}` });
  }
  return failures;
}

function restricted(what: string) {
  return new FactoryError(
    403,
    "sources_restricted",
    `You cannot read every source this automation reads, so you cannot ${what}`,
  );
}

async function requireReviewer(userId: string, factory: FactoryRow) {
  if (!(await isReviewer(userId, factory))) {
    throw new FactoryError(403, "not_reviewer", "Only the automation owner or a workspace owner/admin can do this");
  }
}

/** Save a REJECTED request's draft as an evaluation case (once per request). */
export async function saveEvalCase(input: {
  factoryId: string;
  requestId: string;
  userId: string;
  reason?: unknown;
  expected?: unknown;
}) {
  const factory = await requireFactory(input.factoryId);
  await requireReviewer(input.userId, factory);
  const expected = normalizeExpectations(input.expected);
  const { rows } = await pool.query<{
    factory_id: string;
    status: string;
    inputs: Record<string, string>;
    content: string | null;
    revision: string | null;
    recipe_version: number | null;
    attempt_id: string | null;
    decision: string | null;
    review_reason: string | null;
  }>(
    `SELECT r.factory_id, r.status, r.inputs, d.content, d.revision, d.recipe_version, d.attempt_id,
            rv.decision, rv.reason AS review_reason
       FROM factory_requests r
       LEFT JOIN factory_drafts d ON d.request_id = r.id
       LEFT JOIN factory_reviews rv ON rv.request_id = r.id
      WHERE r.id = $1`,
    [input.requestId],
  );
  const r = rows[0];
  if (!r || r.factory_id !== factory.id) throw new FactoryError(404, "not_found", "Unknown request");
  if (
    r.decision !== "reject" ||
    r.content === null ||
    r.revision === null ||
    r.recipe_version === null ||
    r.attempt_id === null
  ) {
    throw new FactoryError(409, "not_rejected", "Only a rejected draft can be saved as an evaluation case");
  }
  // The expectations are the caller's choice and are checked against text
  // built from the owner's reads: only someone who could read all of it may
  // set them. Sources that are not all visible fail closed.
  const { ids: sourceIds } = await attemptSources(r.attempt_id);
  if (sourceIds === null || !(await canReadAllSources(input.userId, sourceIds))) {
    throw restricted("save this draft as an evaluation case");
  }
  const reason =
    (typeof input.reason === "string" && input.reason.trim()) || r.review_reason?.trim() || "";
  if (!reason) {
    throw new FactoryError(400, "reason_required", "Say why the draft was wrong (reason)");
  }
  const id = randomUUID();
  try {
    await pool.query(
      `INSERT INTO factory_eval_cases
         (id, factory_id, request_id, recipe_version, inputs, rejected_output, rejected_revision,
          reason, expected, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        factory.id,
        input.requestId,
        r.recipe_version,
        JSON.stringify(r.inputs),
        r.content,
        r.revision,
        reason.slice(0, 4_000),
        JSON.stringify(expected),
        input.userId,
      ],
    );
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new FactoryError(409, "already_saved", "This request is already an evaluation case");
    }
    throw err;
  }
  return { id, factoryId: factory.id, requestId: input.requestId, recipeVersion: r.recipe_version, reason, expected };
}

/**
 * The saved cases, as `viewerId` may see them. A case's reason and
 * expectations were chosen by someone who read every source behind its
 * rejected draft and can quote that text, so each case is gated the same way
 * saving it was: a viewer who cannot read all of those sources (or whose
 * sources are no longer fully on record, e.g. the request was deleted) gets
 * `{ id, restricted: true }` and nothing else.
 */
export async function listEvalCases(factoryId: string, viewerId: string) {
  const { rows } = await pool.query<{
    id: string;
    request_id: string | null;
    attempt_id: string | null;
    recipe_version: number;
    inputs: Record<string, string>;
    rejected_revision: string;
    reason: string;
    expected: EvalExpectations;
    created_by: string | null;
    created_at: Date;
  }>(
    `SELECT c.id, c.request_id, d.attempt_id, c.recipe_version, c.inputs, c.rejected_revision, c.reason,
            c.expected, c.created_by, c.created_at
       FROM factory_eval_cases c
       LEFT JOIN factory_drafts d ON d.request_id = c.request_id
      WHERE c.factory_id = $1 ORDER BY c.created_at ASC, c.id ASC`,
    [factoryId],
  );
  const out = [];
  for (const c of rows) {
    const sourceIds = c.attempt_id === null ? null : (await attemptSources(c.attempt_id)).ids;
    if (sourceIds === null || !(await canReadAllSources(viewerId, sourceIds))) {
      out.push({ id: c.id, restricted: true as const });
      continue;
    }
    out.push({
      id: c.id,
      restricted: false as const,
      requestId: c.request_id,
      recipeVersion: c.recipe_version,
      inputs: c.inputs,
      rejectedRevision: c.rejected_revision,
      reason: c.reason,
      expected: c.expected,
      createdBy: c.created_by,
      createdAt: new Date(c.created_at).toISOString(),
    });
  }
  return out;
}

/** Dry-run a recipe version over every saved case of its factory and record the result. */
export async function runEvalCases(input: {
  factoryId: string;
  version: number;
  userId: string;
  docWriter: DocWriter;
  generators?: readonly FactoryGenerator[];
  /** Test seam: runs before each case's sources are read. */
  beforeCase?: (caseId: string) => Promise<void>;
}) {
  const factory = await requireFactory(input.factoryId);
  await requireReviewer(input.userId, factory);
  const recipe = await getRecipe(factory.id, input.version);
  if (!recipe) throw new FactoryError(404, "unknown_version", `No recipe version ${input.version}`);
  const generator = resolveGenerator(recipe.generator, input.generators ?? BUILTIN_GENERATORS);
  assertEgressAllowed(generator);
  const { rows: folder } = await pool.query<{ path: string }>("SELECT path FROM folders WHERE id = $1", [
    factory.output_folder_id,
  ]);
  const { rows: cases } = await pool.query<{
    id: string;
    attempt_id: string | null;
    inputs: Record<string, string>;
    rejected_revision: string;
    expected: EvalExpectations;
    created_at: Date;
  }>(
    `SELECT c.id, d.attempt_id, c.inputs, c.rejected_revision, c.expected, c.created_at
       FROM factory_eval_cases c
       LEFT JOIN factory_drafts d ON d.request_id = c.request_id
      WHERE c.factory_id = $1 ORDER BY c.created_at ASC, c.id ASC`,
    [factory.id],
  );
  // A case's expectations (and so its failure details) can quote the sources
  // of the draft it was saved from, not only what this run reads: the caller
  // must be able to read those too, or the case is restricted like listing it.
  const caseReadable = async (attemptId: string | null) => {
    const ids = attemptId === null ? null : (await attemptSources(attemptId)).ids;
    return ids !== null && (await canReadAllSources(input.userId, ids));
  };

  const read = () =>
    readFactorySources({
      ownerUserId: factory.owner_user_id,
      runAsParticipantId: factory.run_as_participant_id,
      vaultId: factory.vault_id,
      outputFolderPath: folder[0]?.path ?? null,
      selector: recipe.source_selector,
      docWriter: input.docWriter,
    });
  // The gate: the caller must read everything this run will read. Checked
  // before any output exists, so a refused caller learns nothing.
  if (cases.length > 0) {
    const { sources } = await read();
    if (!(await canReadAllSources(input.userId, sources.map((s) => s.docId)))) {
      throw restricted("run its evaluation cases");
    }
  }

  const results: Array<{
    caseId: string;
    passed: boolean;
    failures: Array<{ check: string; detail: string }>;
    outputRevision: string;
    output: string;
    restricted: boolean;
    sources: Array<{ docId: string; revision: string }>;
  }> = [];
  for (const c of cases) {
    await input.beforeCase?.(c.id);
    const { sources } = await read();
    const output = await generator.generate({
      factory: { id: factory.id, name: factory.name },
      recipe: { version: recipe.version, instructions: recipe.instructions, outputTemplate: recipe.output_template },
      inputs: c.inputs,
      sources,
      requestedAt: new Date(c.created_at),
    });
    const failures = checkExpectations(c.expected, output, c.rejected_revision, sources.length);
    const readable =
      (await canReadAllSources(
        input.userId,
        sources.map((s) => s.docId),
      )) && (await caseReadable(c.attempt_id));
    results.push({
      caseId: c.id,
      passed: failures.length === 0,
      failures,
      outputRevision: revisionOf(output),
      output,
      restricted: !readable,
      sources: sources.map((s) => ({ docId: s.docId, revision: s.revision })),
    });
  }

  const passed = results.filter((r) => r.passed).length;
  const client = await pool.connect();
  let runId: number;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO factory_eval_runs (factory_id, recipe_version, passed, failed, run_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [factory.id, recipe.version, passed, results.length - passed, input.userId],
    );
    runId = Number(rows[0].id);
    for (const r of results) {
      await client.query(
        `INSERT INTO factory_eval_results (run_id, case_id, passed, failures, output_revision, sources)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [runId, r.caseId, r.passed, JSON.stringify(r.failures), r.outputRevision, JSON.stringify(r.sources)],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  // What the CALLER sees. A restricted case is its id and nothing else, and
  // with any restricted case the totals go too (they would give its verdict).
  const anyRestricted = results.some((r) => r.restricted);
  return {
    runId,
    factoryId: factory.id,
    version: recipe.version,
    passed: anyRestricted ? null : passed,
    failed: anyRestricted ? null : results.length - passed,
    restricted: anyRestricted,
    results: results.map(evalResultView),
  };
}

/** One case's result as returned to the caller (see the module comment). */
export function evalResultView(r: {
  caseId: string;
  passed: boolean;
  failures: Array<{ check: string; detail: string }>;
  outputRevision: string;
  output: string;
  restricted: boolean;
  sources: Array<{ docId: string; revision: string }>;
}) {
  if (r.restricted) return { caseId: r.caseId, restricted: true as const };
  return {
    caseId: r.caseId,
    passed: r.passed,
    failures: r.failures,
    outputRevision: r.outputRevision,
    output: r.output,
    restricted: false as const,
    sources: r.sources,
  };
}
