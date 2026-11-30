import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  AiSettingsError,
  parseAnthropicKey,
  setAnthropicKey,
  setPersonalTools,
  type PersonalTools,
} from "../../connections/ai-settings.js";
import { connectionsOverview } from "../../connections/overview.js";
import { orgRole } from "../../permissions/lookup.js";
import { getSession } from "../session.js";

/**
 * The admin Connections page (src/connections/). Owner/admin only.
 *
 *   GET    /api/orgs/:orgId/connections          the page in one read (overview.ts)
 *   PUT    /api/orgs/:orgId/connections/ai       { personalTools: "allowed" | "company_only" }
 *          → { signedOut: { tools, people }, overview }; "company_only" signs
 *          every person's own tools out of this workspace in the same step
 *   PUT    /api/orgs/:orgId/connections/ai/key   { key } → { overview }; stored encrypted
 *   DELETE /api/orgs/:orgId/connections/ai/key   → { overview }
 *
 * The key is never returned, only where it comes from and its last four
 * characters. While the server sets ASK_ANTHROPIC_API_KEY the key routes are
 * 409 `server_key_set` (the server's key wins, so a stored one would do
 * nothing). Refusals: 401, 404 unknown workspace, 403 `not_admin`, 400 with a
 * `code`, 413 `body_too_large` over 4 KB (checked after the role).
 */
type Env = { Variables: { gate: { userId: string; orgId: string } } };

const MAX_BODY_BYTES = 4096;

export function createAiSettingsRoutes(): Hono<Env> {
  const routes = new Hono<Env>();

  async function adminGate(c: Context<Env>): Promise<{ userId: string; orgId: string } | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const orgId = c.req.param("orgId") ?? "";
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Unknown workspace" }, 404);
    if (role !== "owner" && role !== "admin") {
      return c.json({ error: "Only a workspace owner or admin can change connections", code: "not_admin" }, 403);
    }
    return { userId: session.userId, orgId };
  }

  const gated = [
    async (c: Context<Env>, next: () => Promise<void>) => {
      const g = await adminGate(c);
      if (g instanceof Response) return g;
      c.set("gate", g);
      await next();
    },
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "Request body too large", code: "body_too_large" }, 413),
    }),
  ] as const;

  routes.get("/orgs/:orgId/connections", async (c) => {
    const g = await adminGate(c);
    if (g instanceof Response) return g;
    return c.json(await connectionsOverview(g.orgId));
  });

  routes.put("/orgs/:orgId/connections/ai", ...gated, async (c) => {
    const { userId, orgId } = c.get("gate");
    const b = (await c.req.json().catch(() => null)) as { personalTools?: unknown } | null;
    const value = b?.personalTools;
    if (value !== "allowed" && value !== "company_only") {
      return c.json({ error: 'personalTools must be "allowed" or "company_only"', code: "invalid_policy" }, 400);
    }
    const { signedOut } = await setPersonalTools(orgId, value as PersonalTools, userId);
    return c.json({ signedOut, overview: await connectionsOverview(orgId) });
  });

  function serverKeySet(): boolean {
    return Boolean(process.env.ASK_ANTHROPIC_API_KEY?.trim());
  }
  const serverKeyRefusal = (c: Context<Env>) =>
    c.json(
      { error: "This server sets its own API key, which always wins, so a workspace key would not be used", code: "server_key_set" },
      409,
    );

  routes.put("/orgs/:orgId/connections/ai/key", ...gated, async (c) => {
    const { userId, orgId } = c.get("gate");
    if (serverKeySet()) return serverKeyRefusal(c);
    const b = (await c.req.json().catch(() => null)) as { key?: unknown } | null;
    try {
      await setAnthropicKey(orgId, parseAnthropicKey(b?.key), userId);
    } catch (err) {
      if (err instanceof AiSettingsError) return c.json({ error: err.message, code: err.code }, 400);
      throw err;
    }
    return c.json({ overview: await connectionsOverview(orgId) });
  });

  routes.delete("/orgs/:orgId/connections/ai/key", async (c) => {
    const g = await adminGate(c);
    if (g instanceof Response) return g;
    if (serverKeySet()) return serverKeyRefusal(c);
    await setAnthropicKey(g.orgId, null, g.userId);
    return c.json({ overview: await connectionsOverview(g.orgId) });
  });

  return routes;
}
