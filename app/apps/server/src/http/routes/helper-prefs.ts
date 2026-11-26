import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  describeInstructionsPage,
  HelperValidationError,
  MAX_HELPER_BODY_BYTES,
  parseHelperPrefs,
  readHelperPrefs,
  writeHelperPrefs,
  type HelperPrefs,
} from "../../helper/prefs.js";
import { getSession } from "../session.js";

/**
 * Your helper (migration 050, src/helper/). Session only; the user id comes
 * from the session, never from the request, so a caller can only ever read
 * or write their own row.
 *
 *   GET /api/me/helper   { name, color, accessory, tone, customInstructions,
 *                          instructionsDocId, instructionsPage, updatedAt }
 *   PUT /api/me/helper   replace it in full (same body, minus the read-only
 *                        `instructionsPage` / `updatedAt`, which are ignored)
 *
 * Refusals: 401 (no session, checked before the body's size), 400 with a `code` (validation), 413
 * `body_too_large` over 8 KB. `instructionsPage` names the style page only
 * while the caller can read it (else `{ docId, restricted: true }`).
 */
type HelperEnv = { Variables: { helperUserId: string } };

export function createHelperPrefsRoutes(): Hono<HelperEnv> {
  const routes = new Hono<HelperEnv>();

  async function view(userId: string, prefs: HelperPrefs, updatedAt: Date | null) {
    return {
      ...prefs,
      instructionsPage: await describeInstructionsPage(userId, prefs.instructionsDocId),
      updatedAt: updatedAt ? updatedAt.toISOString() : null,
    };
  }

  async function sessionUser(c: Context): Promise<string | Response> {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    return session.userId;
  }

  routes.get("/me/helper", async (c) => {
    const userId = await sessionUser(c);
    if (userId instanceof Response) return userId;
    const { prefs, updatedAt } = await readHelperPrefs(userId);
    return c.json(await view(userId, prefs, updatedAt));
  });

  routes.put(
    "/me/helper",
    // The session first: a caller with none is 401 whatever the body's size.
    async (c, next) => {
      const userId = await sessionUser(c);
      if (userId instanceof Response) return userId;
      c.set("helperUserId", userId);
      await next();
    },
    bodyLimit({
      maxSize: MAX_HELPER_BODY_BYTES,
      onError: (c) => c.json({ error: "Your helper's settings are too large", code: "body_too_large" }, 413),
    }),
    async (c) => {
      const userId = c.get("helperUserId");
      const body = await c.req.json().catch(() => undefined);
      let prefs: HelperPrefs;
      try {
        prefs = parseHelperPrefs(body);
      } catch (err) {
        if (err instanceof HelperValidationError) return c.json({ error: err.message, code: err.code }, 400);
        throw err;
      }
      const updatedAt = await writeHelperPrefs(userId, prefs);
      return c.json(await view(userId, prefs, updatedAt));
    },
  );

  return routes;
}
