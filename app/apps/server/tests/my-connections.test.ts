import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import { setVaultBinding } from "../src/mcp/oauth.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedAgentParticipant, seedMember, seedOrg } from "./helpers/seed.js";

/**
 * Your settings › Connections (`/api/orgs/:orgId/connections/me`,
 * src/connections/mine.ts) and MCP `list_my_connections`: the AI tools that
 * act as the caller in one workspace, and signing one out.
 */

const writer = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);
const app = createApp(testAppDeps({ docWriter: writer }));

async function req(user: TestUser | null, method: string, path: string) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(new Request(`http://local/api${path}`, { method, headers }));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

let rpcId = 0;
async function call(token: string, name: string) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: {} } }),
    }),
  );
  const body = (await res.json()) as any;
  return { isError: (body.result?.isError ?? false) as boolean, data: body.result?.structuredContent as any, text: body.result?.content?.[0]?.text ?? "" };
}

/** An OAuth client the user signed in with, as the Better Auth `mcp` plugin stores it. */
async function seedSignIn(
  userId: string,
  name: string,
  opts: { orgId?: string; expired?: boolean; scopes?: string; accessExpired?: boolean } = {},
): Promise<string> {
  const clientId = `client-${randomUUID()}`;
  await pool.query(
    `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "userId")
     VALUES ($1, $2, $3, 'http://127.0.0.1/cb', 'public', $4)`,
    [randomUUID(), name, clientId, userId],
  );
  const refreshEnds = opts.expired ? "now() - interval '1 day'" : "now() + interval '30 days'";
  const accessEnds = opts.expired || opts.accessExpired ? "now() - interval '1 hour'" : "now() + interval '1 hour'";
  await pool.query(
    `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
     VALUES ($1, $2, $3, ${accessEnds}, ${refreshEnds}, $4, $5, $6)`,
    [randomUUID(), randomUUID(), randomUUID(), clientId, userId, opts.scopes ?? "openid offline_access"],
  );
  await pool.query(
    `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "consentGiven") VALUES ($1, $2, $3, 'openid', true)`,
    [randomUUID(), clientId, userId],
  );
  if (opts.orgId) await setVaultBinding(clientId, userId, opts.orgId);
  return clientId;
}

const count = async (sql: string, args: unknown[]) => Number((await pool.query(sql, args)).rows[0].n);

describe("Your settings › Connections", () => {
  let owner: TestUser;
  let member: TestUser;
  let org: string;
  let other: string;

  beforeEach(async () => {
    await resetDb();
    owner = await signUp("conn-owner@example.com");
    member = await signUp("conn-member@example.com");
    org = await seedOrg("Acme", "acme");
    other = await seedOrg("Other", "other");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, member.userId, "member");
  });

  it("needs a session and membership", async () => {
    expect((await req(null, "GET", `/orgs/${org}/connections/me`)).status).toBe(401);
    const stranger = await signUp("conn-stranger@example.com");
    const r = await req(stranger, "GET", `/orgs/${org}/connections/me`);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("not_a_member");
  });

  it("lists the caller's own sign-ins and personal tokens, never anyone else's or agent tokens", async () => {
    const claude = await seedSignIn(member.userId, "Claude Code", { orgId: org });
    await seedSignIn(member.userId, "Elsewhere", { orgId: other });
    await seedSignIn(member.userId, "Old", { orgId: org, expired: true });
    // An access token gone stale with a refresh token it may not use is no connection.
    await seedSignIn(member.userId, "No refresh", { orgId: org, accessExpired: true, scopes: "openid" });
    await seedSignIn(owner.userId, "Owner's Codex", { orgId: org });
    await createMcpToken({ userId: member.userId, organizationId: org }, "Laptop script");
    const agent = await seedAgentParticipant(org, "Docs bot", owner.userId);
    await createAgentToken({ organizationId: org, mintedBy: owner.userId, participantId: agent, name: "bot", scopes: [] }).catch(() => null);

    const r = await req(member, "GET", `/orgs/${org}/connections/me`);
    expect(r.status).toBe(200);
    expect(r.body.mcpUrl).toMatch(/\/api\/mcp$/);
    const names = r.body.connections.map((c: any) => `${c.kind}:${c.name}`);
    expect(names.sort()).toEqual(["signin:Claude Code", "token:Laptop script"]);
    expect(r.body.connections.find((c: any) => c.kind === "signin").id).toBe(claude);
    // No secret of any kind is in the answer.
    expect(JSON.stringify(r.body)).not.toMatch(/mcp_[A-Za-z0-9_-]{20}/);

    const o = await req(owner, "GET", `/orgs/${org}/connections/me`);
    expect(o.body.connections.map((c: any) => c.name)).toEqual(["Owner's Codex"]);
  });

  it("counts an unbound sign-in only while this is the person's only workspace", async () => {
    await seedSignIn(member.userId, "Unbound");
    expect((await req(member, "GET", `/orgs/${org}/connections/me`)).body.connections.map((c: any) => c.name)).toEqual(["Unbound"]);
    await seedMember(other, member.userId, "member");
    expect((await req(member, "GET", `/orgs/${org}/connections/me`)).body.connections).toEqual([]);
  });

  it("signs a client out of this workspace only", async () => {
    const here = await seedSignIn(member.userId, "Claude Code", { orgId: org });
    const r = await req(member, "DELETE", `/orgs/${org}/connections/me/signin/${here}`);
    expect(r.status).toBe(200);
    expect(r.body.connections).toEqual([]);
    expect(await count(`SELECT count(*) AS n FROM "oauthAccessToken" WHERE "clientId" = $1`, [here])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM "oauthConsent" WHERE "clientId" = $1`, [here])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM mcp_oauth_vault WHERE client_id = $1`, [here])).toBe(0);

    // A client bound to another workspace, or someone else's, is not found here.
    await seedMember(other, member.userId, "member");
    const there = await seedSignIn(member.userId, "Elsewhere", { orgId: other });
    const theirs = await seedSignIn(owner.userId, "Owner's", { orgId: org });
    expect((await req(member, "DELETE", `/orgs/${org}/connections/me/signin/${there}`)).status).toBe(404);
    expect((await req(member, "DELETE", `/orgs/${org}/connections/me/signin/${theirs}`)).status).toBe(404);
    expect(await count(`SELECT count(*) AS n FROM "oauthAccessToken" WHERE "clientId" = ANY($1)`, [[there, theirs]])).toBe(2);
  });

  it("revokes only the caller's own personal token", async () => {
    const mine = await createMcpToken({ userId: member.userId, organizationId: org }, "mine");
    const ownerTok = await createMcpToken({ userId: owner.userId, organizationId: org }, "owner's");
    expect((await req(member, "DELETE", `/orgs/${org}/connections/me/token/${ownerTok.row.id}`)).status).toBe(404);
    expect((await req(member, "DELETE", `/orgs/${org}/connections/me/bogus/${mine.row.id}`)).status).toBe(404);
    const r = await req(member, "DELETE", `/orgs/${org}/connections/me/token/${mine.row.id}`);
    expect(r.status).toBe(200);
    expect(await count(`SELECT count(*) AS n FROM mcp_tokens WHERE id = $1`, [mine.row.id])).toBe(0);
    expect(await count(`SELECT count(*) AS n FROM mcp_tokens WHERE id = $1`, [ownerTok.row.id])).toBe(1);
  });

  it("list_my_connections answers the person's own token and refuses an agent token", async () => {
    await seedSignIn(member.userId, "Claude Code", { orgId: org });
    const mine = await createMcpToken({ userId: member.userId, organizationId: org }, "mine");
    const r = await call(mine.token, "list_my_connections");
    expect(r.isError).toBe(false);
    expect(r.data.connections.map((c: any) => c.name).sort()).toEqual(["Claude Code", "mine"]);
    expect(JSON.stringify(r.data)).not.toContain("client-");

    const agent = await seedAgentParticipant(org, "Docs bot", owner.userId);
    const tok = await createAgentToken({ organizationId: org, mintedBy: owner.userId, participantId: agent, name: "bot", scopes: [] });
    const refused = await call(tok.token, "list_my_connections");
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/forbidden|person/);
  });
});
