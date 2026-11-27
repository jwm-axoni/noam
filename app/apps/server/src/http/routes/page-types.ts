import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { sweepOrg } from "../../governance/sweep.js";
import {
  MAX_TYPE_BODY_BYTES,
  TypeValidationError,
  parseTypeName,
  parseTypeProperties,
  typeKey,
  type TypeDef,
} from "../../pagetypes/defs.js";
import { effectiveTypes, fitOf } from "../../pagetypes/match.js";
import { deleteTypeDef, listTypeDefs, readTypeDef, saveTypeDef } from "../../pagetypes/store.js";
import { orgRole, vaultOrg } from "../../permissions/lookup.js";
import { listReadableDocsInVault } from "../../permissions/vault-docs.js";
import { isHiddenHead, scanHeads } from "../../registry/note-kinds.js";
import { getSession } from "../session.js";

/**
 * Page types (migration 053, src/pagetypes/): what each of a workspace's types
 * is made of, the web's type window. Session only (401 / 404 unknown vault /
 * 403 non-member). Reading is any member's; writing is an owner's or admin's
 * (403 `not_admin`), because types are structure everyone shares.
 *
 *   GET    /api/vaults/:vaultId/page-types          { types: [{ key, name, properties, updatedAt }], canEdit }
 *   POST   /api/vaults/:vaultId/page-types/preview  { name, properties } → { filed, partial }
 *   PUT    /api/vaults/:vaultId/page-types/:key     { name, properties } → the type
 *   DELETE /api/vaults/:vaultId/page-types/:key     → { deleted }
 *
 * `:key` is the name trimmed and lowercased; a PUT whose name does not match
 * it is 400 `key_mismatch` (a type is not renamed: its pages say its name).
 * `preview` counts, over the pages the CALLER reads, the ones with no `type`
 * that the draft would file (`filed`) and the ones that carry only some of
 * its required properties, or fit another type as well (`partial`).
 *
 * A type decides how pages are grouped and listed, never who reads one.
 * Refusals are 400 with a `code` and 413 `body_too_large`.
 */

type TypeEnv = { Variables: { typeCtx: { vaultId: string; orgId: string; userId: string; admin: boolean } } };

function refused(c: Context, err: unknown): Response {
  if (err instanceof TypeValidationError) return c.json({ error: err.message, code: err.code }, 400);
  throw err;
}

const limit = bodyLimit({
  maxSize: MAX_TYPE_BODY_BYTES,
  onError: (c) => c.json({ error: "That type is too large", code: "body_too_large" }, 413),
});

function parsed(body: Record<string, unknown> | null): TypeDef {
  const name = parseTypeName(body?.name);
  return { key: typeKey(name), name, properties: parseTypeProperties(body?.properties ?? []) };
}

export function createPageTypeRoutes(): Hono<TypeEnv> {
  const routes = new Hono<TypeEnv>();

  // Who is asking comes first, on every route: no session is 401 whatever was sent.
  const gate = async (c: Context<TypeEnv>, next: () => Promise<void>) => {
    const session = await getSession(c);
    if (!session) return c.json({ error: "Authentication required" }, 401);
    const vaultId = c.req.param("vaultId") ?? "";
    const orgId = await vaultOrg(vaultId);
    if (!orgId) return c.json({ error: "Unknown workspace" }, 404);
    const role = await orgRole(orgId, session.userId);
    if (!role) return c.json({ error: "Not a member of this workspace" }, 403);
    c.set("typeCtx", { vaultId, orgId, userId: session.userId, admin: role === "owner" || role === "admin" });
    await next();
  };
  routes.use("/vaults/:vaultId/page-types", gate);
  routes.use("/vaults/:vaultId/page-types/*", gate);

  const adminOnly = (c: Context<TypeEnv>): Response | null =>
    c.get("typeCtx").admin
      ? null
      : c.json({ error: "Only a workspace owner or admin can change types", code: "not_admin" }, 403);

  routes.get("/vaults/:vaultId/page-types", async (c) => {
    const ctx = c.get("typeCtx");
    return c.json({ types: await listTypeDefs(ctx.vaultId), canEdit: ctx.admin });
  });

  routes.post("/vaults/:vaultId/page-types/preview", limit, async (c) => {
    const ctx = c.get("typeCtx");
    const no = adminOnly(c);
    if (no) return no;
    let draft: TypeDef;
    try {
      draft = parsed((await c.req.json().catch(() => null)) as Record<string, unknown> | null);
    } catch (err) {
      return refused(c, err);
    }
    const need = draft.properties.filter((p) => p.required).map((p) => p.key);
    if (need.length === 0) return c.json({ filed: 0, partial: 0 });
    // As the lists would read each page once this draft is saved: the other types, and this one in place.
    const defs = [...(await listTypeDefs(ctx.vaultId)).filter((d) => d.key !== draft.key), draft];
    const ids = [...(await listReadableDocsInVault(ctx.userId, ctx.vaultId))];
    let filed = 0;
    let partial = 0;
    await scanHeads(ids, need, (_id, head) => {
      if (isHiddenHead(head)) return;
      const fit = fitOf(head, draft);
      if (fit === "filed" && effectiveTypes(head, defs)[0] === draft.name) filed += 1;
      else if (fit === "filed" || fit === "partial") partial += 1;
    }, ctx.vaultId);
    return c.json({ filed, partial });
  });

  routes.put("/vaults/:vaultId/page-types/:key", limit, async (c) => {
    const ctx = c.get("typeCtx");
    const no = adminOnly(c);
    if (no) return no;
    let draft: TypeDef;
    try {
      draft = parsed((await c.req.json().catch(() => null)) as Record<string, unknown> | null);
      if (draft.key !== c.req.param("key")) {
        throw new TypeValidationError("key_mismatch", "A type keeps its name; make a new type instead");
      }
      const saved = await saveTypeDef(ctx.vaultId, ctx.userId, draft.name, draft.properties);
      // Review rules go by type, and which pages are of a type just changed.
      await sweepOrg(ctx.orgId);
      return c.json(saved);
    } catch (err) {
      return refused(c, err);
    }
  });

  routes.delete("/vaults/:vaultId/page-types/:key", async (c) => {
    const ctx = c.get("typeCtx");
    const no = adminOnly(c);
    if (no) return no;
    const key = c.req.param("key");
    if (!(await readTypeDef(ctx.vaultId, key)) || !(await deleteTypeDef(ctx.vaultId, key))) {
      return c.json({ error: "Unknown type", code: "type_not_found" }, 404);
    }
    await sweepOrg(ctx.orgId);
    return c.json({ deleted: key });
  });

  return routes;
}
