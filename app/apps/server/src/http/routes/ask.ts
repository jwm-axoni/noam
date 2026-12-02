import { Hono, type Context } from "hono";
import type { DocWriter } from "../../mcp/doc-writer.js";
import { orgRole } from "../../permissions/lookup.js";
import type { AskProvider } from "../../ask/provider.js";
import {
  AskError,
  defaultAskLimits,
  orgAllowsModel,
  parseAskInput,
  runAsk,
  type AskLimits,
} from "../../ask/service.js";
import { getSession } from "../session.js";

/**
 * The web Ask (src/ask/). Session auth, members only.
 *
 *   GET  /api/orgs/:orgId/ask/status   { configured, model, allowed }
 *   POST /api/orgs/:orgId/ask          { question, vaultId, docId?, selection?, history?, since? }
 *        → { answer, model, citations: [{ docId, title, relPath, revision, approved, headingPath, blockId, passages }],
 *            suggestions?, changes? }
 *
 * `since: "last_read"` (with `docId`) adds what changed in the open note since
 * the caller last read it (`src/reads/`), measured inside the same gates.
 *
 * Refusals: 401 (no session), 403 `not_a_member`, 503 `ask_not_configured`
 * (no `ASK_ANTHROPIC_API_KEY`), 400 (input), 429 `rate_limited`, 403
 * `egress_blocked` + `reason`, `no_access`, `stale_hidden`, 404, 502
 * `ask_provider_error` / `ask_refused`. No route returns the provider key or
 * anything the provider said about a failure.
 */

export interface AskRouteDeps {
  docWriter: DocWriter;
  /**
   * null = Ask is off on this server. A function picks the provider per
   * workspace (the server's key, else the workspace's stored one,
   * `connections/ai-settings.ts askProviderForOrg`).
   */
  provider: AskProvider | null | ((orgId: string) => Promise<AskProvider | null>);
  limits?: Partial<AskLimits>;
}

export function createAskRoutes(deps: AskRouteDeps): Hono {
  const routes = new Hono();
  const providerFor = async (orgId: string): Promise<AskProvider | null> =>
    typeof deps.provider === "function" ? deps.provider(orgId) : deps.provider;

  async function memberGate(c: Context): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    if (!(await orgRole(orgId, session.userId))) return c.json({ error: "not_a_member" }, 403);
    return { userId: session.userId, orgId };
  }

  routes.get("/orgs/:orgId/ask/status", async (c) => {
    const gate = await memberGate(c);
    if (gate instanceof Response) return gate;
    const provider = await providerFor(gate.orgId);
    if (!provider) return c.json({ configured: false, model: null, allowed: false });
    return c.json({
      configured: true,
      model: provider.model,
      // False when this org's egress allowlist names models but not this one.
      allowed: await orgAllowsModel(gate.orgId, provider.model),
    });
  });

  routes.post("/orgs/:orgId/ask", async (c) => {
    const gate = await memberGate(c);
    if (gate instanceof Response) return gate;
    const provider = await providerFor(gate.orgId);
    if (!provider) return c.json({ error: "ask_not_configured" }, 503);
    const limits = { ...defaultAskLimits(), ...deps.limits };
    try {
      const input = parseAskInput(await c.req.json().catch(() => undefined), limits);
      const result = await runAsk(
        { provider, docWriter: deps.docWriter, limits },
        { userId: gate.userId, orgId: gate.orgId },
        input,
      );
      return c.json(result);
    } catch (err) {
      if (err instanceof AskError) {
        return c.json({ error: err.code, ...err.extra }, err.status as 400 | 403 | 404 | 429 | 502);
      }
      throw err;
    }
  });

  return routes;
}
