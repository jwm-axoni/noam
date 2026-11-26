import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { mcpReadEgress, mcpWriteCheck } from "../egress/policy.js";
import { McpToolError, egressGate, type McpContext } from "../mcp/service.js";
import { mcpDocPermission } from "../permissions/mcp-access.js";
import { orgRole } from "../permissions/lookup.js";
import {
  HomeValidationError,
  MAX_FEATURED,
  parseHomeSettings,
  readHomeSettings,
  storedAsInput,
  updateHome,
  type HomeSettingsInput,
  type LinkTarget,
  type NewsInput,
} from "./settings.js";

/**
 * The MCP side of the company Home page (migration 049): read_home,
 * feature_page, unfeature_page, post_news, edit_news, remove_news. They make
 * exactly the changes the Edit home panel's Featured and News tabs make, one
 * item at a time, through the same validation (`parseHomeSettings`) and the
 * same lock (`updateHome`), so a panel save and an agent's post never
 * interleave.
 *
 * Who: changing Home is an owner/admin action on the web, so here it is a
 * person's own token (or OAuth) whose role is owner/admin, or an agent token
 * minted by one. A service identity has no person behind it and gets nothing;
 * neither does the web Ask. Reading Home is open to any member's token.
 *
 * Every page is resolved for the TOKEN (`mcpDocPermission`, so an agent token
 * sees only its scope), and an agent may only feature or link a page it can
 * read itself. Featured excerpts quote the page, so they pass `mcpReadEgress`
 * like `read_note`. News text is the agent's own words, so `post_news` and
 * `edit_news` refuse a run tainted by a managed read (`textWriteGate`). Each
 * edit checks only the pages and teams it adds (`checkOnlyNew`), and refuses a
 * Home that would outgrow what the panel can save back.
 */

function person(ctx: McpContext): void {
  const { auth } = ctx;
  if (auth.kind === "service" || auth.channel === "ask") {
    throw new McpToolError("Home is changed by people and their agents; this credential has no person behind it", {
      code: "forbidden",
    });
  }
}

async function adminGate(ctx: McpContext): Promise<void> {
  person(ctx);
  const role = await orgRole(ctx.auth.organizationId, ctx.auth.userId);
  if (role !== "owner" && role !== "admin") {
    throw new McpToolError("Only a workspace owner or admin, or an agent one of them set up, can change Home", {
      code: "forbidden",
    });
  }
}

const ONLY_NEW = { checkOnlyNew: true };

/**
 * News text is the agent's own words, shown to every member. A run that has
 * read a managed space may not write outside it (`managed_taint`), and Home
 * is outside every space, so a tainted run cannot post or edit news.
 */
async function textWriteGate(ctx: McpContext, tool: string): Promise<void> {
  await egressGate(() => mcpWriteCheck(ctx.auth, null, [], tool));
}

const canRead = (ctx: McpContext) => async (docId: string) => (await mcpDocPermission(ctx.auth, docId)) !== "none";

/** A note of this org the caller can read, with its vault. */
async function readableNote(ctx: McpContext, docId: string): Promise<{ docId: string; vaultId: string }> {
  const { rows } = await pool.query<{ vault_id: string }>(
    `SELECT n.vault_id FROM notes n JOIN vaults v ON v.id = n.vault_id
      WHERE n.id = $1 AND v.organization_id = $2 AND n.deleted_at IS NULL`,
    [docId, ctx.auth.organizationId],
  );
  if (!rows[0] || !(await canRead(ctx)(docId))) {
    throw new McpToolError(`Unknown note: ${docId}`, { code: "not_found" });
  }
  return { docId, vaultId: rows[0].vault_id };
}

async function liveGroups(orgId: string): Promise<{ id: string; name: string }[]> {
  const { rows } = await pool.query<{ id: string; name: string }>(
    "SELECT id, name FROM groups WHERE org_id = $1 AND deleted_at IS NULL ORDER BY lower(name)",
    [orgId],
  );
  return rows;
}

/** A team named by id or by name (any case); null clears it. */
async function teamId(ctx: McpContext, team: string | null): Promise<string | null> {
  if (team === null || team.trim() === "") return null;
  const groups = await liveGroups(ctx.auth.organizationId);
  const hit = groups.find((g) => g.id === team) ?? groups.find((g) => g.name.toLowerCase() === team.trim().toLowerCase());
  if (!hit) {
    throw new McpToolError(
      `No team called "${team}". Teams: ${groups.map((g) => g.name).join(", ") || "none yet"}`,
      { code: "invalid" },
    );
  }
  return hit.id;
}

async function linkOf(ctx: McpContext, docId: string | undefined, url: string | undefined): Promise<LinkTarget | null> {
  if (docId && url) throw new McpToolError("Pass docId or url, not both", { code: "invalid" });
  if (docId) return { kind: "note", ...(await readableNote(ctx, docId)) };
  if (url) return { kind: "url", href: url };
  return null;
}

/** Validate a whole Home exactly as the PUT does; refusals become tool errors. */
function validated(home: HomeSettingsInput): HomeSettingsInput {
  try {
    return parseHomeSettings(JSON.parse(JSON.stringify(home)));
  } catch (err) {
    if (err instanceof HomeValidationError) {
      throw new McpToolError(`${err.code}: ${err.message}`, { code: "invalid" });
    }
    throw err;
  }
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HomeValidationError) {
      throw new McpToolError(`${err.code}: ${err.message}`, { code: "invalid" });
    }
    throw err;
  }
}

export async function readHomeTool(ctx: McpContext) {
  person(ctx);
  const orgId = ctx.auth.organizationId;
  const home = await readHomeSettings(orgId, ctx.auth.userId, undefined, (v, d) => ctx.docWriter.peekContent(v, d), canRead(ctx));
  // Every page whose title, path or text this call returns: featured cards and News links alike, so a
  // managed page's metadata read here taints the run like its text (and a later post_news is refused).
  const shown = [
    ...new Set([
      ...home.featured.filter((f) => !f.restricted).map((f) => f.docId),
      ...home.news.flatMap((n) => (n.target && n.target.kind === "note" && !n.target.restricted ? [n.target.docId] : [])),
    ]),
  ];
  if (shown.length > 0) await egressGate(() => mcpReadEgress(ctx.auth, shown, "read_home"));
  const role = await orgRole(orgId, ctx.auth.userId);
  const target = (t: (typeof home.news)[number]["target"]) =>
    !t ? null : t.kind === "url" ? { url: t.href } : t.restricted ? { docId: t.docId, restricted: true } : { docId: t.docId, title: t.title, path: t.relPath };
  return {
    banner: home.banner ? { title: home.banner.title, body: home.banner.body } : null,
    featured: home.featured.map((f) =>
      f.restricted
        ? { docId: f.docId, restricted: true }
        : { docId: f.docId, title: f.title, path: f.relPath, team: f.team, excerpt: f.excerpt, verified: f.verified },
    ),
    news: home.news.map((n) => ({
      id: n.id,
      title: n.title,
      body: n.body,
      team: n.group?.name ?? null,
      link: target(n.target),
      postedBy: n.postedBy?.name ?? null,
      postedAt: n.postedAt,
    })),
    canEdit: role === "owner" || role === "admin",
    ...(role === "owner" || role === "admin" ? { teams: (await liveGroups(orgId)).map((g) => g.name) } : {}),
  };
}

export async function featurePageTool(ctx: McpContext, docId: string, position: number | undefined) {
  await adminGate(ctx);
  const note = await readableNote(ctx, docId);
  return guarded(async () =>
    (await updateHome(ctx.auth.organizationId, ctx.auth.userId, async (row) => {
      const home = storedAsInput(row);
      const rest = home.featured.filter((f) => f.docId !== docId);
      if (rest.length >= MAX_FEATURED) {
        throw new McpToolError(`Home already features ${MAX_FEATURED} pages; unfeature one first`, { code: "invalid" });
      }
      const at = position === undefined ? rest.length : Math.min(Math.max(1, Math.floor(position)), rest.length + 1) - 1;
      const featured = [...rest.slice(0, at), note, ...rest.slice(at)];
      return { input: validated({ ...home, featured }), result: { docId, position: at + 1, featured: featured.map((f) => f.docId) } };
    }, ONLY_NEW))!,
  );
}

export async function unfeaturePageTool(ctx: McpContext, docId: string) {
  await adminGate(ctx);
  return guarded(async () =>
    (await updateHome(ctx.auth.organizationId, ctx.auth.userId, async (row) => {
      const home = storedAsInput(row);
      if (!home.featured.some((f) => f.docId === docId)) {
        throw new McpToolError(`That page is not featured on Home: ${docId}`, { code: "not_found" });
      }
      const featured = home.featured.filter((f) => f.docId !== docId);
      return { input: validated({ ...home, featured }), result: { docId, featured: featured.map((f) => f.docId) } };
    }, ONLY_NEW))!,
  );
}

export async function postNewsTool(
  ctx: McpContext,
  a: { title: string; body: string; team: string | null; docId?: string; url?: string },
) {
  await adminGate(ctx);
  await textWriteGate(ctx, "post_news");
  const groupId = await teamId(ctx, a.team);
  const target = await linkOf(ctx, a.docId, a.url);
  const id = randomUUID();
  return guarded(async () =>
    (await updateHome(ctx.auth.organizationId, ctx.auth.userId, async (row) => {
      const home = storedAsInput(row);
      const post: NewsInput = { id: null, title: a.title, body: a.body, groupId, target };
      const input = validated({ ...home, news: [post, ...home.news] });
      input.news[0] = { ...input.news[0], assignId: id };
      return { input, result: { id, title: input.news[0].title } };
    }, ONLY_NEW))!,
  );
}

export async function editNewsTool(
  ctx: McpContext,
  a: { id: string; title?: string; body?: string; team?: string | null; docId?: string; url?: string; removeLink?: boolean },
) {
  await adminGate(ctx);
  await textWriteGate(ctx, "edit_news");
  const groupId = a.team === undefined ? undefined : await teamId(ctx, a.team);
  if (a.removeLink && (a.docId || a.url)) {
    throw new McpToolError("Pass removeLink, or a new docId/url, not both", { code: "invalid" });
  }
  const target = a.docId || a.url ? await linkOf(ctx, a.docId, a.url) : a.removeLink ? null : undefined;
  return guarded(async () =>
    (await updateHome(ctx.auth.organizationId, ctx.auth.userId, async (row) => {
      const home = storedAsInput(row);
      const i = home.news.findIndex((n) => n.id === a.id);
      if (i < 0) throw new McpToolError(`No news post with id ${a.id}`, { code: "not_found" });
      const old = home.news[i];
      const news = [...home.news];
      news[i] = {
        ...old,
        title: a.title ?? old.title,
        body: a.body ?? old.body,
        groupId: groupId === undefined ? old.groupId : groupId,
        target: target === undefined ? old.target : target,
      };
      return { input: validated({ ...home, news }), result: { id: a.id, title: news[i].title } };
    }, ONLY_NEW))!,
  );
}

export async function removeNewsTool(ctx: McpContext, id: string) {
  await adminGate(ctx);
  return guarded(async () =>
    (await updateHome(ctx.auth.organizationId, ctx.auth.userId, async (row) => {
      const home = storedAsInput(row);
      if (!home.news.some((n) => n.id === id)) throw new McpToolError(`No news post with id ${id}`, { code: "not_found" });
      return { input: validated({ ...home, news: home.news.filter((n) => n.id !== id) }), result: { id, removed: true } };
    }, ONLY_NEW))!,
  );
}
