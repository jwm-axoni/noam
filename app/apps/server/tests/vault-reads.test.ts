import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc } from "../src/index/indexer.js";
import { resetDb } from "./helpers/db.js";
import { createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { seedDeny, seedMember, seedNote, seedVault, seedVaultGrant } from "./helpers/seed.js";
import { createMcpToken } from "../src/mcp/tokens.js";

/**
 * The server read endpoints that stand in for the desktop's local SQLite reads
 * (`src/http/routes/vault-reads.ts`). Each one is checked for its data on a
 * small vault AND for hiding a note the caller cannot read.
 */

const app = createApp(testAppDeps());

async function writeBody(docId: string, body: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, body);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
}

function get(user: TestUser | null, path: string) {
  return app.fetch(
    new Request(`http://local/api${path}`, {
      headers: user ? { authorization: `Bearer ${user.token}` } : {},
    }),
  );
}

function post(user: TestUser | null, path: string, body: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (user) headers.authorization = `Bearer ${user.token}`;
  return app.fetch(
    new Request(`http://local/api${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
  );
}

async function json<T = any>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

let rpcId = 0;
async function mcpQueryKnowledge(token: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name: "query_knowledge", arguments: args },
      }),
    }),
  );
  const body = (await res.json()) as { result?: { structuredContent?: unknown; isError?: boolean } };
  return { isError: body.result?.isError ?? false, data: body.result?.structuredContent as any };
}

interface Fixture {
  owner: TestUser;
  member: TestUser;
  stranger: TestUser;
  orgId: string;
  vault: string;
  alpha: string;
  beta: string;
  gamma: string;
  secret: string;
  companion: string;
}

let n = 0;
async function fixture(): Promise<Fixture> {
  n++;
  const owner = await signUp(`owner${n}@reads.test`);
  const member = await signUp(`member${n}@reads.test`);
  const stranger = await signUp(`stranger${n}@reads.test`);
  const org = await createOrg(owner, "Reads", `reads-${n}`);
  await seedMember(org.id, member.userId, "member");
  const vault = await seedVault(org.id);
  await seedVaultGrant(org.id, "edit");

  const alpha = await seedNote(vault, null, "Alpha.md");
  const beta = await seedNote(vault, null, "Projects/Beta.md");
  const gamma = await seedNote(vault, null, "Gamma.md");
  const secret = await seedNote(vault, null, "Secret.md");
  const companion = await seedNote(vault, null, "Projects/Projects.md");
  // A title that differs from the filename, for the title step of resolution.
  await pool.query("UPDATE notes SET title = NULL WHERE vault_id = $1", [vault]);
  await pool.query("UPDATE notes SET title = 'Launch Plan' WHERE id = $1", [gamma]);

  await writeBody(alpha, "---\ntags: [project, shared]\nstatus: active\n---\nSee [[Beta]] and [[Secret]].");
  await writeBody(beta, "---\ntags: [project]\nstatus: done\n---\nBack to [[alpha|the first]].");
  await writeBody(gamma, "Plan body, see [[Projects/Beta#Intro]].");
  await writeBody(
    secret,
    "---\ntags: [project, classified]\nstatus: hidden-value\ncodename: falcon\n---\nPoints at [[Beta]] and [[Alpha]].",
  );
  await writeBody(companion, "---\nnoam_kind: folder-presentation\n---\n");
  for (const id of [alpha, beta, gamma, secret, companion]) await indexDoc(id);

  // Deterministic "last edit" order: companion newest, then secret, gamma, beta, alpha.
  const order = [alpha, beta, gamma, secret, companion];
  for (const [i, id] of order.entries()) {
    await pool.query(
      "UPDATE notes SET last_edited_at = timestamptz '2026-01-01T00:00:00Z' + ($2 || ' minutes')::interval WHERE id = $1",
      [id, String(i)],
    );
  }

  await seedDeny(org.id, "file", secret, member.userId);
  return { owner, member, stranger, orgId: org.id, vault, alpha, beta, gamma, secret, companion };
}

describe("vault read endpoints", () => {
  let f: Fixture;
  beforeEach(async () => {
    await resetDb();
    f = await fixture();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("backlinks: resolves path, basename and alias links; hides an unreadable source", async () => {
    const ownerView = await json(await get(f.owner, `/vaults/${f.vault}/notes/${f.beta}/backlinks`));
    expect(ownerView.items.map((b: any) => b.id).sort()).toEqual([f.alpha, f.gamma, f.secret].sort());
    const fromGamma = ownerView.items.find((b: any) => b.id === f.gamma);
    expect(fromGamma).toMatchObject({ path: "Gamma.md", title: "Launch Plan", linkText: "Projects/Beta" });

    const memberView = await json(await get(f.member, `/vaults/${f.vault}/notes/${f.beta}/backlinks`));
    expect(memberView.items.map((b: any) => b.id).sort()).toEqual([f.alpha, f.gamma].sort());
    expect(JSON.stringify(memberView)).not.toContain("Secret");

    const alphaLinks = await json(await get(f.member, `/vaults/${f.vault}/notes/${f.alpha}/backlinks`));
    expect(alphaLinks.items).toEqual([
      { id: f.beta, path: "Projects/Beta.md", title: "Beta", linkText: "alpha" },
    ]);
  });

  it("backlinks: an unreadable or unknown note is 404", async () => {
    expect((await get(f.member, `/vaults/${f.vault}/notes/${f.secret}/backlinks`)).status).toBe(404);
    expect((await get(f.member, `/vaults/${f.vault}/notes/no-such-note/backlinks`)).status).toBe(404);
    expect((await get(f.owner, `/vaults/${f.vault}/notes/${f.secret}/backlinks`)).status).toBe(200);
  });

  it("tags: counts only readable notes", async () => {
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/tags`));
    expect(owner.items).toEqual([
      { name: "project", count: 3 },
      { name: "classified", count: 1 },
      { name: "shared", count: 1 },
    ]);
    const member = await json(await get(f.member, `/vaults/${f.vault}/tags`));
    expect(member.items).toEqual([
      { name: "project", count: 2 },
      { name: "shared", count: 1 },
    ]);
    const limited = await json(await get(f.owner, `/vaults/${f.vault}/tags?limit=1`));
    expect(limited.items).toHaveLength(1);
  });

  it("properties: keys and values come only from readable notes", async () => {
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/properties`));
    expect(owner.items).toEqual([
      { key: "status", count: 3 },
      { key: "tags", count: 3 },
      { key: "codename", count: 1 },
    ]);
    const member = await json(await get(f.member, `/vaults/${f.vault}/properties`));
    expect(member.items).toEqual([
      { key: "status", count: 2 },
      { key: "tags", count: 2 },
    ]);

    const ownerValues = await json(await get(f.owner, `/vaults/${f.vault}/properties/status/values`));
    expect(ownerValues.items).toEqual(["active", "done", "hidden-value"]);
    const memberValues = await json(await get(f.member, `/vaults/${f.vault}/properties/status/values`));
    expect(memberValues.items).toEqual(["active", "done"]);
    const hiddenKey = await json(await get(f.member, `/vaults/${f.vault}/properties/codename/values`));
    expect(hiddenKey.items).toEqual([]);
    const limited = await json(await get(f.owner, `/vaults/${f.vault}/properties/status/values?limit=1`));
    expect(limited.items).toEqual(["active"]);
  });

  it("recent: newest edit first, skips folder companions and unreadable notes, bounded", async () => {
    const owner = await json(await get(f.owner, `/vaults/${f.vault}/recent`));
    expect(owner.items.map((r: any) => r.id)).toEqual([f.secret, f.gamma, f.beta, f.alpha]);
    expect(owner.items[1]).toMatchObject({ path: "Gamma.md", title: "Launch Plan", kind: null });
    expect(typeof owner.items[0].mtime).toBe("number");
    expect(owner.items[0].mtime).toBeGreaterThan(owner.items[1].mtime);

    const member = await json(await get(f.member, `/vaults/${f.vault}/recent?limit=2`));
    expect(member.items.map((r: any) => r.id)).toEqual([f.gamma, f.beta]);

    const capped = await json(await get(f.owner, `/vaults/${f.vault}/recent?limit=9999`));
    expect(capped.items.length).toBeLessThanOrEqual(50);
  });

  it("titles: readable notes only, keyset-paginated", async () => {
    const all = await json(await get(f.member, `/vaults/${f.vault}/titles`));
    expect(all.items.map((t: any) => t.title)).toEqual(["Alpha", "Beta", "Launch Plan", "Projects"]);
    expect(all.nextCursor).toBeNull();

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const qs: string = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : "?limit=1";
      const page: any = await json(await get(f.member, `/vaults/${f.vault}/titles${qs}`));
      expect(page.items.length).toBeLessThanOrEqual(1);
      seen.push(...page.items.map((t: any) => t.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(all.items.map((t: any) => t.id));
    expect(seen).not.toContain(f.secret);

    const owner = await json(await get(f.owner, `/vaults/${f.vault}/titles`));
    expect(owner.items.map((t: any) => t.id)).toContain(f.secret);
    expect((await get(f.member, `/vaults/${f.vault}/titles?cursor=garbage`)).status).toBe(400);
  });

  it("resolve-link: path, basename, title, case-insensitive; never an unreadable target", async () => {
    const r = async (user: TestUser, name: string) =>
      (await json(await get(user, `/vaults/${f.vault}/resolve-link?name=${encodeURIComponent(name)}`))).link;
    expect(await r(f.member, "projects/beta")).toEqual({ id: f.beta, path: "Projects/Beta.md" });
    expect(await r(f.member, "BETA")).toEqual({ id: f.beta, path: "Projects/Beta.md" });
    expect(await r(f.member, "Alpha|shown#Heading")).toEqual({ id: f.alpha, path: "Alpha.md" });
    expect(await r(f.member, "alpha.md")).toEqual({ id: f.alpha, path: "Alpha.md" });
    expect(await r(f.member, "launch plan")).toEqual({ id: f.gamma, path: "Gamma.md" });
    expect(await r(f.member, "Ghost")).toBeNull();
    expect(await r(f.member, "Secret")).toBeNull();
    expect(await r(f.owner, "Secret")).toEqual({ id: f.secret, path: "Secret.md" });
    expect((await get(f.member, `/vaults/${f.vault}/resolve-link`)).status).toBe(400);
  });

  it("knowledge query: matches MCP query_knowledge for the same input and hides unreadable notes", async () => {
    const { token } = await createMcpToken({ userId: f.member.userId, organizationId: f.orgId }, "test");
    for (const input of [
      { text: "project" },
      { where: [{ propertyId: "status", op: "eq", value: "hidden-value" }] },
      { consistency: "allow-stale", limit: 1 },
    ]) {
      const res = await post(f.member, `/vaults/${f.vault}/knowledge/query`, input);
      expect(res.status).toBe(200);
      const http = await json(res);
      const mcp = await mcpQueryKnowledge(token, { vaultId: f.vault, ...input });
      expect(mcp.isError).toBe(false);
      expect(http).toEqual(mcp.data);
      expect(JSON.stringify(http)).not.toContain(f.secret);
    }
    const hidden = await json(await post(f.member, `/vaults/${f.vault}/knowledge/query`, {
      where: [{ propertyId: "status", op: "eq", value: "hidden-value" }],
    }));
    expect(hidden).toEqual({ items: [], count: 0, nextCursor: null });

    const ownerHidden = await json(await post(f.owner, `/vaults/${f.vault}/knowledge/query`, {
      where: [{ propertyId: "status", op: "eq", value: "hidden-value" }],
    }));
    expect(ownerHidden.count).toBe(1);
    expect(ownerHidden.items[0].docId).toBe(f.secret);

    expect((await post(f.member, `/vaults/${f.vault}/knowledge/query`, { limit: 51 })).status).toBe(400);
  });

  it("401 without a session, 403 for a non-member, 404 for an unknown vault on every route", async () => {
    const routes: Array<(u: TestUser | null, vault: string) => Promise<Response>> = [
      (u, v) => get(u, `/vaults/${v}/notes/${f.alpha}/backlinks`),
      (u, v) => get(u, `/vaults/${v}/tags`),
      (u, v) => get(u, `/vaults/${v}/properties`),
      (u, v) => get(u, `/vaults/${v}/properties/status/values`),
      (u, v) => get(u, `/vaults/${v}/recent`),
      (u, v) => get(u, `/vaults/${v}/titles`),
      (u, v) => get(u, `/vaults/${v}/resolve-link?name=Alpha`),
      (u, v) => post(u, `/vaults/${v}/knowledge/query`, {}),
    ];
    for (const route of routes) {
      expect((await route(null, f.vault)).status).toBe(401);
      const forbidden = await route(f.stranger, f.vault);
      expect(forbidden.status).toBe(403);
      expect(JSON.stringify(await forbidden.json())).not.toMatch(/Alpha|Beta|project/);
      expect((await route(f.owner, "no-such-vault")).status).toBe(404);
    }
  });
});
