import { McpToolError } from "../mcp/service.js";
import { parseKnowledgeArgs } from "../mcp/tools.js";
import { MAX_FACTORY_SOURCES, type SourceSelector } from "./sources.js";
import { FactoryError } from "./store.js";

/**
 * Validate a recipe's source selector at PUBLISH time, so a version that is
 * pinned can always run. `query` takes exactly `query_knowledge`'s input shape
 * (without `vaultId`, which is the factory's) and is checked by the same parser
 * the MCP tool uses; `cursor` is refused (a recipe pages through its results
 * itself). `docIds` are explicit notes. At least one of the two is required.
 */
export function parseSourceSelector(raw: unknown, vaultId: string): SourceSelector {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FactoryError(400, "invalid_selector", "sourceSelector must be an object");
  }
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!["query", "docIds", "maxSources"].includes(k)) {
      throw new FactoryError(400, "invalid_selector", `Unknown sourceSelector field: ${k}`);
    }
  }
  const out: SourceSelector = {};
  if (o.query !== undefined) {
    if (!o.query || typeof o.query !== "object" || Array.isArray(o.query)) {
      throw new FactoryError(400, "invalid_selector", "sourceSelector.query must be an object");
    }
    const q = o.query as Record<string, unknown>;
    if ("vaultId" in q || "cursor" in q || "limit" in q) {
      throw new FactoryError(
        400,
        "invalid_selector",
        "sourceSelector.query takes no vaultId, cursor or limit (use maxSources)",
      );
    }
    try {
      out.query = parseKnowledgeArgs({ ...q, vaultId }).query;
    } catch (err) {
      if (err instanceof McpToolError) {
        throw new FactoryError(400, "invalid_selector", `sourceSelector.query: ${err.message}`);
      }
      throw err;
    }
  }
  if (o.docIds !== undefined) {
    if (
      !Array.isArray(o.docIds) ||
      o.docIds.length > MAX_FACTORY_SOURCES ||
      o.docIds.some((d) => typeof d !== "string" || d.length === 0 || d.length > 256)
    ) {
      throw new FactoryError(400, "invalid_selector", `sourceSelector.docIds must be up to ${MAX_FACTORY_SOURCES} ids`);
    }
    out.docIds = [...new Set(o.docIds as string[])];
  }
  if (o.maxSources !== undefined) {
    if (!Number.isInteger(o.maxSources) || (o.maxSources as number) < 1 || (o.maxSources as number) > MAX_FACTORY_SOURCES) {
      throw new FactoryError(400, "invalid_selector", `sourceSelector.maxSources must be 1-${MAX_FACTORY_SOURCES}`);
    }
    out.maxSources = o.maxSources as number;
  }
  if (!out.query && !out.docIds?.length) {
    throw new FactoryError(400, "invalid_selector", "sourceSelector needs a query or docIds");
  }
  return out;
}
