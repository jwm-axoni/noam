import { McpToolError, egressGate, type McpContext, type McpToolErrorCode } from "../mcp/service.js";
import { mcpReadEgress, mcpWriteCheck } from "../egress/policy.js";
import { mcpDocPermission, mcpFolderScope } from "../permissions/mcp-access.js";
import { canSubmit, canViewRequests } from "./access.js";
import {
  FactoryError,
  factoryView,
  getFactory,
  getRequest,
  listFactoriesInOrg,
  pinnedVersion,
  requestTrace,
  requestView,
  submitRequest,
  type FactoryRow,
} from "./store.js";

/**
 * The three factory MCP tools: `list_factories`, `submit_factory_request` and
 * `get_factory_request`. Review is NOT here — a person approves, over HTTP.
 *
 * Same gates as HTTP for the token's user, plus, for an agent token, its scope
 * on the output folder (`mcpFolderScope`): an agent scoped away from where the
 * result lands can neither submit nor watch it. The trace's sources are
 * labelled with the CALLER's access (`mcpDocPermission`), so a source the
 * caller cannot read shows only its id, revision and approval status.
 */

function toolError(err: unknown): never {
  if (err instanceof FactoryError) {
    const code: McpToolErrorCode =
      err.status === 403 ? "forbidden" : err.status === 404 ? "not_found" : "invalid";
    throw new McpToolError(err.message, { code, data: { code: err.code, ...(err.data ?? {}) } });
  }
  throw err;
}

async function inScope(ctx: McpContext, factory: FactoryRow | null): Promise<FactoryRow> {
  if (!factory || factory.organization_id !== ctx.auth.organizationId) {
    throw new McpToolError("Unknown factory", { code: "not_found" });
  }
  return factory;
}

async function agentCanReach(ctx: McpContext, factory: FactoryRow): Promise<boolean> {
  if (!factory.output_folder_id) return false;
  return (await mcpFolderScope(ctx.auth, factory.output_folder_id)) !== "none";
}

export async function listFactoriesTool(ctx: McpContext, vaultId?: string) {
  const out = [];
  for (const f of await listFactoriesInOrg(ctx.auth.organizationId, vaultId)) {
    if (!(await canViewRequests(ctx.auth.userId, f)) || !(await agentCanReach(ctx, f))) continue;
    out.push({
      ...factoryView(f, await pinnedVersion(f.id)),
      canSubmit: await canSubmit(ctx.auth.userId, f),
    });
  }
  return { factories: out };
}

export async function submitFactoryRequestTool(
  ctx: McpContext,
  factoryId: string,
  inputs: unknown,
  idempotencyKey: string | undefined,
) {
  const factory = await inScope(ctx, await getFactory(factoryId));
  if (!(await canSubmit(ctx.auth.userId, factory)) || !(await agentCanReach(ctx, factory))) {
    throw new McpToolError("You cannot submit to this factory (you need read access to its output folder)", {
      code: "forbidden",
    });
  }
  // A request's `inputs` land where the output folder's readers see them
  // (listings and traces), so submitting is a write into that folder: the
  // run's managed taint and service-identity approval apply as for create_note.
  await egressGate(() => mcpWriteCheck(ctx.auth, factory.output_folder_id, [], "submit_factory_request"));
  try {
    const { request, created } = await submitRequest({
      factory,
      userId: ctx.auth.userId,
      via: "mcp",
      inputs,
      idempotencyKey: idempotencyKey ?? null,
    });
    return { created, request: requestView(request) };
  } catch (err) {
    toolError(err);
  }
}

export async function getFactoryRequestTool(ctx: McpContext, requestId: string) {
  const request = await getRequest(requestId);
  if (!request) throw new McpToolError("Unknown request", { code: "not_found" });
  const factory = await inScope(ctx, await getFactory(request.factory_id));
  if (!(await canViewRequests(ctx.auth.userId, factory)) || !(await agentCanReach(ctx, factory))) {
    throw new McpToolError("Unknown request", { code: "not_found" });
  }
  const trace = await requestTrace(request, (docId) => mcpDocPermission(ctx.auth, docId));
  // A readable draft (and the review reason that follows its gate) carries
  // its sources' text, so returning it is a READ of those sources: account it
  // like read_note, which taints the run for managed ones and refuses a
  // service token whose model may not receive them.
  if (trace.draft && !trace.draft.restricted) {
    const attempt = trace.attempts.find((a) => a.attemptNumber === trace.draft!.attemptNumber);
    const docIds = (attempt?.sources ?? []).map((s) => s.docId);
    await egressGate(() => mcpReadEgress(ctx.auth, docIds, "get_factory_request"));
  }
  return trace;
}
