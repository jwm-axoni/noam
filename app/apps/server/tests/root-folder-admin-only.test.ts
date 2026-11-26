import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { pool } from "../src/db/pool.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, createOrg, signUp, type TestUser } from "./helpers/auth.js";
import { resetDb } from "./helpers/db.js";
import { seedFolder, seedMember, seedVault, seedVaultGrant } from "./helpers/seed.js";

/**
 * Three space kinds, and only admins add shared ones. A top-level folder is a
 * company space (a team's folder), so only owners and admins add one, over HTTP
 * and MCP alike. Members keep creating folders inside folders they can edit,
 * their My notes included, and an existing root folder still re-registers.
 */

const rec = recordingAppDeps();
const app = createApp(rec.deps);

afterAll(async () => {
  await pool.end();
});

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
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
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
  };
  return { isError: body.result?.isError ?? false, text: body.result?.content?.[0]?.text ?? "" };
}

async function rootFolders(vaultId: string): Promise<string[]> {
  const { rows } = await pool.query<{ path: string }>(
    "SELECT path FROM folders WHERE vault_id = $1 AND parent_id IS NULL ORDER BY path",
    [vaultId],
  );
  return rows.map((r) => r.path);
}

describe("top-level folders are admin-only", () => {
  let owner: TestUser;
  let admin: TestUser;
  let member: TestUser;
  let org: string;
  let vault: string;
  let docs: string;

  beforeEach(async () => {
    await resetDb();
    rec.reset();
    owner = await signUp("owner@spaces.test");
    admin = await signUp("admin@spaces.test");
    member = await signUp("member@spaces.test");
    org = (await createOrg(owner, "Spaces", "spaces")).id;
    await seedMember(org, admin.userId, "admin");
    await seedMember(org, member.userId, "member");
    await seedVaultGrant(org, "edit"); // Shared: the member may write anywhere
    vault = await seedVault(org);
    docs = await seedFolder(vault, null, "Docs", "Docs");
  });

  it("refuses a member's new root folder and writes nothing", async () => {
    const res = await req(member, "POST", "/api/folders", { vaultId: vault, name: "Mine", path: "Mine" });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "root_folder_admin_only" });
    expect(await rootFolders(vault)).toEqual(["Docs"]);
  });

  it("lets owners and admins add one", async () => {
    for (const [who, name] of [[owner, "Sales"], [admin, "Legal"]] as const) {
      const res = await req(who, "POST", "/api/folders", { vaultId: vault, name, path: name });
      expect(res.status).toBe(201);
    }
    expect(await rootFolders(vault)).toEqual(["Docs", "Legal", "Sales"]);
  });

  it("still lets a member create inside a folder, and adopt an existing root folder", async () => {
    const sub = await req(member, "POST", "/api/folders", {
      vaultId: vault,
      name: "Specs",
      path: "Docs/Specs",
      parentId: docs,
    });
    expect(sub.status).toBe(201);
    // Re-registering a root folder that already exists (another device of the
    // vault's) adopts it rather than creating one.
    const again = await req(member, "POST", "/api/folders", { vaultId: vault, name: "Docs", path: "Docs" });
    expect(again.status).toBeLessThan(300);
    expect(((await again.json()) as { id: string }).id).toBe(docs);
    // Notes at the root are not spaces, so the rule leaves them alone.
    const note = await req(member, "POST", "/api/notes", { vaultId: vault, relPath: "readme.md" });
    expect(note.status).toBe(201);
  });

  it("refuses a member's move of a folder out to the root, but not a rename at the root", async () => {
    const own = await seedFolder(vault, docs, "Team", "Docs/Team");
    const out = await req(member, "PATCH", `/api/folders/${own}`, { parentId: null, name: "Team" });
    expect(out.status).toBe(403);
    expect(await out.json()).toMatchObject({ code: "root_folder_admin_only" });
    expect(await rootFolders(vault)).toEqual(["Docs"]);

    const rename = await req(member, "PATCH", `/api/folders/${docs}`, { name: "Documents" });
    expect(rename.status).toBe(200);
    expect(await rootFolders(vault)).toEqual(["Documents"]);

    const asAdmin = await req(admin, "PATCH", `/api/folders/${own}`, { parentId: null, name: "Team" });
    expect(asAdmin.status).toBe(200);
  });

  it("holds over MCP: create_folder and move_folder to the root", async () => {
    const token = (await createMcpToken({ userId: member.userId, organizationId: org }, "test")).token;
    const created = await call(token, "create_folder", { vaultId: vault, name: "Mine", path: "Mine" });
    expect(created.isError).toBe(true);
    const nested = await call(token, "create_folder", { vaultId: vault, name: "Mine", path: "Docs/Mine", parentId: docs });
    expect(nested.isError, nested.text).toBe(false);

    const inner = await seedFolder(vault, docs, "Inner", "Docs/Inner");
    const moved = await call(token, "move_folder", { folderId: inner, parentId: null });
    expect(moved.isError).toBe(true);
    expect(moved.text).toMatch(/Only owners and admins add top-level folders/);
    expect(await rootFolders(vault)).toEqual(["Docs"]);

    const adminToken = (await createMcpToken({ userId: admin.userId, organizationId: org }, "test")).token;
    const ok = await call(adminToken, "move_folder", { folderId: inner, parentId: null });
    expect(ok.isError, ok.text).toBe(false);
    expect(await rootFolders(vault)).toEqual(["Docs", "Inner"]);
  });
});
