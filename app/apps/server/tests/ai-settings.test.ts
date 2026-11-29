import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { askProviderForOrg } from "../src/connections/ai-settings.js";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import { setVaultBinding } from "../src/mcp/oauth.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedAgentParticipant, seedMember, seedOrg } from "./helpers/seed.js";

/**
 * The admin Connections page (`/api/orgs/:orgId/connections`,
 * src/connections/ai-settings.ts + overview.ts): whose AI people can use
 * (picked option A, one company-wide choice), the Ask's API key, and MCP
 * `get_ai_settings` / `set_ai_policy`.
 */

const writer = createDocWriter({ hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>);
// No askProvider in deps: the app resolves it per workspace, as in production.
const deps = testAppDeps({ docWriter: writer });
delete (deps as { askProvider?: unknown }).askProvider;
const app = createApp(deps);

const KEY = "sk-ant-api03-" + "x".repeat(40) + "WXYZ";

async function req(user: TestUser | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  const res = await app.fetch(
    new Request(`http://local/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: json, text };
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return {
    status: res.status,
    error: body.error,
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

async function seedSignIn(userId: string, orgId: string | null): Promise<string> {
  const clientId = `client-${randomUUID()}`;
  await pool.query(
    `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "userId")
     VALUES ($1, 'Claude Code', $2, 'http://127.0.0.1/cb', 'public', $3)`,
    [randomUUID(), clientId, userId],
  );
  await pool.query(
    `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
     VALUES ($1, $2, $3, now() + interval '1 hour', now() + interval '30 days', $4, $5, 'openid offline_access')`,
    [randomUUID(), randomUUID(), randomUUID(), clientId, userId],
  );
  await pool.query(
    `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "consentGiven") VALUES ($1, $2, $3, 'openid', true)`,
    [randomUUID(), clientId, userId],
  );
  if (orgId) await setVaultBinding(clientId, userId, orgId);
  return clientId;
}

const count = async (sql: string, args: unknown[]) => Number((await pool.query(sql, args)).rows[0].n);

describe("admin Connections", () => {
  let owner: TestUser;
  let admin: TestUser;
  let member: TestUser;
  let org: string;
  let other: string;
  const savedEnvKey = process.env.ASK_ANTHROPIC_API_KEY;

  beforeEach(async () => {
    delete process.env.ASK_ANTHROPIC_API_KEY;
    await resetDb();
    owner = await signUp("ai-owner@example.com");
    admin = await signUp("ai-admin@example.com");
    member = await signUp("ai-member@example.com");
    org = await seedOrg("Acme", "acme");
    other = await seedOrg("Other", "other");
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, admin.userId, "admin");
    await seedMember(org, member.userId, "member");
  });

  afterEach(() => {
    if (savedEnvKey === undefined) delete process.env.ASK_ANTHROPIC_API_KEY;
    else process.env.ASK_ANTHROPIC_API_KEY = savedEnvKey;
  });

  it("is for owners and admins only", async () => {
    expect((await req(null, "GET", `/orgs/${org}/connections`)).status).toBe(401);
    const stranger = await signUp("ai-stranger@example.com");
    expect((await req(stranger, "GET", `/orgs/${org}/connections`)).status).toBe(404);
    const m = await req(member, "GET", `/orgs/${org}/connections`);
    expect(m.status).toBe(403);
    expect(m.body.code).toBe("not_admin");
    expect((await req(member, "PUT", `/orgs/${org}/connections/ai`, { personalTools: "company_only" })).status).toBe(403);
    expect((await req(member, "PUT", `/orgs/${org}/connections/ai/key`, { key: KEY })).status).toBe(403);
    expect((await req(member, "DELETE", `/orgs/${org}/connections/ai/key`)).status).toBe(403);
    expect((await req(admin, "GET", `/orgs/${org}/connections`)).status).toBe(200);
  });

  it("reads the defaults, the sign-in addresses and the directory status", async () => {
    const r = await req(owner, "GET", `/orgs/${org}/connections`);
    expect(r.status).toBe(200);
    expect(r.body.ai).toMatchObject({
      personalTools: "allowed",
      anthropicKey: { source: null, last4: null, unreadable: false },
      signOutPreview: { tools: 0, people: 0 },
    });
    expect(r.body.signIn.emailPassword).toBe(true);
    expect(r.body.signIn.google.redirectUrl).toMatch(/\/api\/auth\/callback\/google$/);
    expect(r.body.signIn.sso.redirectUrl).toMatch(/\/api\/auth\/sso\/oidc\/callback$/);
    expect(r.body.signIn.sso.initiateUrl).toMatch(/\/api\/auth\/sso\/oidc\/initiate$/);
    expect(r.body.directory).toMatchObject({ tokens: 0, lastUsedAt: null });
    expect(r.body.directory.scimUrl).toMatch(/\/scim\/v2$/);
    expect(r.body.agents).toEqual({ serviceIdentities: 0 });
  });

  it("company AI only signs people's own tools out here, refuses them at /api/mcp, and keeps company agents", async () => {
    const memberClient = await seedSignIn(member.userId, org);
    const adminClient = await seedSignIn(admin.userId, org);
    const elsewhere = await seedSignIn(member.userId, other);
    await seedMember(other, member.userId, "member");
    const memberTok = await createMcpToken({ userId: member.userId, organizationId: org }, "laptop");
    const otherTok = await createMcpToken({ userId: member.userId, organizationId: other }, "there");
    const agent = await seedAgentParticipant(org, "Docs bot", owner.userId);
    const agentTok = await createAgentToken({ organizationId: org, mintedBy: owner.userId, participantId: agent, name: "bot", scopes: [] });

    const before = await req(owner, "GET", `/orgs/${org}/connections`);
    expect(before.body.ai.signOutPreview).toEqual({ tools: 3, people: 2 });

    const bad = await req(owner, "PUT", `/orgs/${org}/connections/ai`, { personalTools: "nobody" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("invalid_policy");

    const r = await req(owner, "PUT", `/orgs/${org}/connections/ai`, { personalTools: "company_only" });
    expect(r.status).toBe(200);
    expect(r.body.signedOut).toEqual({ tools: 3, people: 2 });
    expect(r.body.overview.ai.personalTools).toBe("company_only");
    expect(r.body.overview.ai.signOutPreview).toEqual({ tools: 0, people: 0 });

    for (const c of [memberClient, adminClient]) {
      expect(await count(`SELECT count(*) AS n FROM "oauthAccessToken" WHERE "clientId" = $1`, [c])).toBe(0);
      expect(await count(`SELECT count(*) AS n FROM mcp_oauth_vault WHERE client_id = $1`, [c])).toBe(0);
    }
    // Another workspace's sign-in and token are untouched.
    expect(await count(`SELECT count(*) AS n FROM "oauthAccessToken" WHERE "clientId" = $1`, [elsewhere])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM mcp_tokens WHERE id = $1`, [otherTok.row.id])).toBe(1);
    expect(await count(`SELECT count(*) AS n FROM mcp_tokens WHERE id = $1`, [memberTok.row.id])).toBe(0);

    // A personal token minted afterwards (or one that slipped in) is refused at the door.
    const late = await createMcpToken({ userId: member.userId, organizationId: org }, "late");
    const refused = await call(late.token, "list_vaults");
    expect(refused.status).toBe(403);
    expect(refused.error.data.code).toBe("personal_tools_off");
    // Company agents keep working.
    const ok = await call(agentTok.token, "list_vaults");
    expect(ok.status).toBe(200);
    expect(ok.isError).toBe(false);
    // The other workspace still allows people's own tools.
    expect((await call(otherTok.token, "list_vaults")).status).toBe(200);

    // The person's own page says so.
    const mine = await req(member, "GET", `/orgs/${org}/connections/me`);
    expect(mine.body.ownToolsAllowed).toBe(false);

    // And back: nothing is signed out, people's tools are let in again.
    const back = await req(owner, "PUT", `/orgs/${org}/connections/ai`, { personalTools: "allowed" });
    expect(back.body.signedOut).toEqual({ tools: 0, people: 0 });
    expect((await call(late.token, "list_vaults")).status).toBe(200);
    expect((await req(member, "GET", `/orgs/${org}/connections/me`)).body.ownToolsAllowed).toBe(true);
  });

  it("stores the Ask key encrypted, never returns it, and turns the Ask on", async () => {
    expect((await req(member, "GET", `/orgs/${org}/ask/status`)).body.configured).toBe(false);

    for (const key of [undefined, "short", "has a space in it but is long enough"]) {
      const bad = await req(owner, "PUT", `/orgs/${org}/connections/ai/key`, { key });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("invalid_key");
    }

    const r = await req(owner, "PUT", `/orgs/${org}/connections/ai/key`, { key: `  ${KEY}  ` });
    expect(r.status).toBe(200);
    expect(r.body.overview.ai.anthropicKey).toEqual({ source: "workspace", last4: "WXYZ", unreadable: false });
    expect(r.text).not.toContain(KEY);
    expect((await req(owner, "GET", `/orgs/${org}/connections`)).text).not.toContain(KEY.slice(0, 30));

    const stored = (await pool.query(`SELECT anthropic_key_enc FROM org_ai_settings WHERE org_id = $1`, [org])).rows[0];
    expect(stored.anthropic_key_enc).toMatch(/^v1:/);
    expect(stored.anthropic_key_enc).not.toContain(KEY);

    expect(await askProviderForOrg(org)).not.toBeNull();
    expect(await askProviderForOrg(other)).toBeNull();
    expect((await req(member, "GET", `/orgs/${org}/ask/status`)).body.configured).toBe(true);
    expect((await req(owner, "GET", `/orgs/${other}/ask/status`)).status).not.toBe(200);

    // A key copied to another workspace's row does not decrypt there (the org id is bound in), and
    // a key the server can no longer read says so instead of claiming the Ask is on.
    await pool.query(
      `INSERT INTO org_ai_settings (org_id, anthropic_key_enc, anthropic_key_last4) VALUES ($1, $2, 'WXYZ')
       ON CONFLICT (org_id) DO UPDATE SET anthropic_key_enc = EXCLUDED.anthropic_key_enc`,
      [other, stored.anthropic_key_enc],
    );
    expect(await askProviderForOrg(other)).toBeNull();
    const copied = await req(owner, "GET", `/orgs/${other}/connections`);
    if (copied.status === 200) expect(copied.body.ai.anthropicKey.unreadable).toBe(true);
    await pool.query(`UPDATE org_ai_settings SET anthropic_key_enc = 'v1:garbage' WHERE org_id = $1`, [org]);
    expect((await req(owner, "GET", `/orgs/${org}/connections`)).body.ai.anthropicKey).toEqual({ source: "workspace", last4: "WXYZ", unreadable: true });
    expect(await askProviderForOrg(org)).toBeNull();

    const del = await req(owner, "DELETE", `/orgs/${org}/connections/ai/key`);
    expect(del.status).toBe(200);
    expect(del.body.overview.ai.anthropicKey).toEqual({ source: null, last4: null, unreadable: false });
    expect(await askProviderForOrg(org)).toBeNull();
  });

  it("the server's own key wins, and the key routes say so", async () => {
    process.env.ASK_ANTHROPIC_API_KEY = KEY;
    const r = await req(owner, "GET", `/orgs/${org}/connections`);
    expect(r.body.ai.anthropicKey).toEqual({ source: "server", last4: null, unreadable: false });
    const put = await req(owner, "PUT", `/orgs/${org}/connections/ai/key`, { key: KEY });
    expect(put.status).toBe(409);
    expect(put.body.code).toBe("server_key_set");
    expect((await req(owner, "DELETE", `/orgs/${org}/connections/ai/key`)).status).toBe(409);
    expect(await askProviderForOrg(org)).not.toBeNull();
  });

  it("get_ai_settings and set_ai_policy are for owners/admins and their agents", async () => {
    const memberTok = await createMcpToken({ userId: member.userId, organizationId: org }, "m");
    const refused = await call(memberTok.token, "get_ai_settings");
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/owner or admin/);

    const agent = await seedAgentParticipant(org, "Ops bot", admin.userId);
    const narrow = await createAgentToken({ organizationId: org, mintedBy: admin.userId, participantId: agent, name: "narrow", scopes: [] });
    const tok = await createAgentToken({
      organizationId: org,
      mintedBy: admin.userId,
      participantId: agent,
      name: "ops",
      scopes: [{ resourceType: "vault", resourceId: org, permission: "edit" }],
    });
    const read = await call(narrow.token, "get_ai_settings");
    expect(read.isError).toBe(false);
    expect(read.data).toMatchObject({ personalTools: "allowed", askKey: "not set", wouldSignOut: { tools: 1, people: 1 } });
    // A token that cannot change the whole vault reads but does not change it.
    const narrowSet = await call(narrow.token, "set_ai_policy", { personalTools: "company_only" });
    expect(narrowSet.isError).toBe(true);
    expect(narrowSet.text).toMatch(/whole vault/);

    const set = await call(tok.token, "set_ai_policy", { personalTools: "company_only" });
    expect(set.isError).toBe(false);
    expect(set.data).toMatchObject({ personalTools: "company_only", signedOut: { tools: 1, people: 1 } });
    // The member's personal token was signed out with the switch.
    expect((await call(memberTok.token, "list_vaults")).status).toBe(401);
    expect((await call(tok.token, "set_ai_policy", { personalTools: "maybe" })).isError).toBe(true);
  });

  it("a person's own sign-in stops right after the call that switches to company AI only", async () => {
    const clientId = await seedSignIn(owner.userId, org);
    const { accessToken } = (
      await pool.query(`SELECT "accessToken" AS "accessToken" FROM "oauthAccessToken" WHERE "clientId" = $1`, [clientId])
    ).rows[0];
    const res = await app.fetch(
      new Request("http://local/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_ai_policy", arguments: { personalTools: "company_only" } } },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_vaults", arguments: {} } },
        ]),
      }),
    );
    const [first, second] = (await res.json()) as any[];
    expect(first.result?.structuredContent ?? first).toMatchObject({ personalTools: "company_only" });
    expect(second.error.data.code).toBe("personal_tools_off");
  });
});
