import { describe, expect, it } from "vitest";
import { ApiClient } from "../../lib/api";
import { webPanelApi } from "../panelApi";

// The version history, Access and invite calls, made by the web shell's
// cookie-session client: each one's method, path and body, that no bearer
// token rides along, and how the answers are shaped.

const ORIGIN = "https://notes.example.com";

interface Call {
  method: string;
  path: string;
  body: unknown;
  authorization: string | undefined;
}

function client(routes: Record<string, unknown | ((call: Call) => { status: number; body: unknown })>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: Call = {
      method: init.method ?? "GET",
      path: u.pathname + u.search,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      authorization: headers.Authorization,
    };
    calls.push(call);
    const key = `${call.method} ${u.pathname}`;
    const route = routes[key];
    if (route === undefined) return new Response(JSON.stringify({ error: `no route ${key}` }), { status: 404 });
    const res = typeof route === "function" ? (route as (c: Call) => { status: number; body: unknown })(call) : { status: 200, body: route };
    return new Response(JSON.stringify(res.body), { status: res.status });
  }) as unknown as typeof fetch;
  const api = new ApiClient({ baseUrl: ORIGIN, cookieSession: true, fetchImpl });
  return { panel: webPanelApi(api), calls };
}

const version = (id: number) => ({
  id,
  docId: "d1",
  sha256: `s${id}`,
  size: 10,
  cause: "idle",
  authorId: "u1",
  authorName: "Sample Writer",
  createdAt: "2026-11-01T10:00:00Z",
});

describe("web version history calls", () => {
  it("lists, previews and restores, then re-reads the list", async () => {
    const { panel, calls } = client({
      "GET /api/notes/d1/versions": { versions: [version(2), version(1)] },
      "GET /api/notes/d1/versions/1": { ...version(1), content: "# Old text" },
      "POST /api/notes/d1/versions/1/revert": { ok: true, preRevertVersionId: 3 },
    });
    expect((await panel.versions.list("d1")).map((v) => v.id)).toEqual([2, 1]);
    expect(await panel.versions.preview("d1", 1)).toEqual({ versionId: 1, content: "# Old text" });
    const restored = await panel.versions.restore("d1", 1);
    expect(restored.preRevertVersionId).toBe(3);
    expect(restored.versions.map((v) => v.id)).toEqual([2, 1]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/notes/d1/versions",
      "GET /api/notes/d1/versions/1",
      "POST /api/notes/d1/versions/1/revert",
      "GET /api/notes/d1/versions",
    ]);
    expect(calls.every((c) => c.authorization === undefined)).toBe(true);
  });

  it("a list that cannot load reads as no versions; a refused restore throws", async () => {
    const { panel } = client({
      "GET /api/notes/d1/versions": () => ({ status: 403, body: { error: "no access" } }),
      "POST /api/notes/d1/versions/1/revert": () => ({ status: 403, body: { error: "locked" } }),
    });
    expect(await panel.versions.list("d1")).toEqual([]);
    await expect(panel.versions.restore("d1", 1)).rejects.toMatchObject({ status: 403 });
  });
});

describe("web Access calls", () => {
  it("reads team access, the tree, an item's shares and who can access it", async () => {
    const { panel, calls } = client({
      "GET /api/orgs/o1/team-access": { mode: "open", grantId: "g1", overrides: [] },
      "GET /api/vaults/v1/access-tree": { folders: [], notes: [{ id: "d1", relPath: "Whiteboard.md" }] },
      "GET /api/shares": { shares: [{ id: "s1", permission: "locked" }] },
      "GET /api/resolve-access": { members: [{ userId: "u2", permission: "view" }] },
      "GET /api/vaults/v1/locks": { locks: [] },
      "GET /api/auth/organization/list-members": { members: [{ userId: "u2" }] },
    });
    expect((await panel.access.teamAccess("o1")).mode).toBe("open");
    expect((await panel.access.accessTree("v1")).notes).toHaveLength(1);
    expect(await panel.access.shares("file", "d1")).toEqual([{ id: "s1", permission: "locked" }]);
    expect((await panel.access.whoCanAccess("file", "d1")).members).toHaveLength(1);
    expect(await panel.access.overlay("v1")).toEqual([]);
    expect(await panel.access.members("o1")).toHaveLength(1);
    expect(calls.map((c) => c.path)).toEqual([
      "/api/orgs/o1/team-access",
      "/api/vaults/v1/access-tree",
      "/api/shares?resourceType=file&resourceId=d1",
      "/api/resolve-access?resourceType=file&resourceId=d1",
      "/api/vaults/v1/locks",
      "/api/auth/organization/list-members?organizationId=o1",
    ]);
    expect(calls.every((c) => c.authorization === undefined)).toBe(true);
  });

  it("writes a per-user row, the team's row, removes one, and sets the vault mode", async () => {
    const { panel, calls } = client({
      "POST /api/shares": (c: Call) => ({ status: 201, body: { id: "new", ...(c.body as object) } }),
      "DELETE /api/shares/s%201": { ok: true },
      "PUT /api/orgs/o1/team-access": { mode: "open", cleared: 0, disconnectedDocs: 0, postureChanged: false },
    });
    await panel.access.setShare({ kind: "file", resourceId: "d1", userId: "u2", permission: "locked" });
    await panel.access.setShare({ kind: "folder", resourceId: "f1", permission: "denied" });
    await panel.access.removeShare("s 1");
    const result = await panel.access.setTeamAccess("o1", "open");
    expect(result).toEqual({ mode: "open", cleared: 0, disconnectedDocs: 0, postureChanged: false });
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/shares", { resourceType: "file", resourceId: "d1", permission: "locked", principalType: "user", principalId: "u2" }],
      ["POST", "/api/shares", { resourceType: "folder", resourceId: "f1", permission: "denied", principalType: "org" }],
      ["DELETE", "/api/shares/s%201", undefined],
      ["PUT", "/api/orgs/o1/team-access", { mode: "open" }],
    ]);
  });
});

describe("web invite calls", () => {
  it("invites to a named vault, lists and cancels pending invitations", async () => {
    const { panel, calls } = client({
      "POST /api/auth/organization/invite-member": (c: Call) => ({ status: 200, body: { id: "i1", ...(c.body as object) } }),
      "GET /api/auth/organization/list-invitations": [{ id: "i1", email: "new@example.com" }],
      "POST /api/auth/organization/cancel-invitation": { ok: true },
    });
    const inv = await panel.invites.invite("o1", "new@example.com", "member");
    expect(inv.id).toBe("i1");
    expect(await panel.invites.pending("o1")).toEqual([{ id: "i1", email: "new@example.com" }]);
    await panel.invites.cancel("i1");
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/auth/organization/invite-member", { email: "new@example.com", role: "member", organizationId: "o1" }],
      ["GET", "/api/auth/organization/list-invitations?organizationId=o1", undefined],
      ["POST", "/api/auth/organization/cancel-invitation", { invitationId: "i1" }],
    ]);
  });

  it("the join code is for the named vault: it is made active first", async () => {
    const { panel, calls } = client({
      "POST /api/auth/organization/set-active": { id: "o1" },
      "GET /api/orgs/join-code": { code: "ABCD-1234" },
    });
    expect(await panel.invites.joinCode("o1")).toBe("ABCD-1234");
    expect(calls.map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/auth/organization/set-active", { organizationId: "o1" }],
      ["GET", "/api/orgs/join-code", undefined],
    ]);
  });
});
