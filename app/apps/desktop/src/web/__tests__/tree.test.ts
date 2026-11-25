import { describe, expect, it } from "vitest";
import { ApiClient, type RegisteredFolder, type RegisteredNote } from "../../lib/api";
import { ancestorPaths, buildTree, findNote, firstNote, flattenNotes, loadTree, loadVaults, toWebVaults, webTreeAccessEntries } from "../tree";

// Rows exactly as the server's registry routes return them (snake_case).
const folders = [
  { id: "f-eng", vault_id: "v1", parent_id: null, name: "Engineering", path: "Engineering" },
  { id: "f-ops", vault_id: "v1", parent_id: "f-eng", name: "Ops", path: "Engineering/Ops" },
] as unknown as RegisteredFolder[];
const notes = [
  { id: "n-welcome", doc_id: "n-welcome", title: "Welcome.md", rel_path: "Welcome.md" },
  { id: "n-check", doc_id: "n-check", title: "x", rel_path: "Onboarding checklist.md" },
  { id: "n-release", doc_id: "n-release", title: "x", rel_path: "Engineering/Release process.md" },
  { id: "n-oncall", doc_id: "n-oncall", title: "x", rel_path: "Engineering/Ops/On-call guide.md" },
  { id: "n-page", doc_id: "n-page", title: "x", rel_path: "Dashboard.html" },
] as unknown as RegisteredNote[];

describe("buildTree", () => {
  it("nests notes under their folders, folders first, alphabetical", () => {
    const tree = buildTree(folders, notes);
    expect(tree.map((n) => n.label)).toEqual(["Engineering", "Onboarding checklist", "Welcome"]);
    const eng = tree[0];
    expect(eng.kind === "folder" && eng.id).toBe("f-eng");
    expect(eng.kind === "folder" && eng.children.map((c) => c.label)).toEqual(["Ops", "Release process"]);
    expect(flattenNotes(tree).map((n) => n.docId)).toEqual(["n-oncall", "n-release", "n-check", "n-welcome"]);
  });

  it("lists markdown only and invents folders a note's path implies", () => {
    const tree = buildTree([], [
      ...notes,
      { id: "n-deep", doc_id: "n-deep", title: "x", rel_path: "Unlisted/Deep.md" } as unknown as RegisteredNote,
    ]);
    expect(findNote(tree, "n-page")).toBeNull();
    const unlisted = tree.find((n) => n.label === "Unlisted");
    expect(unlisted?.kind).toBe("folder");
    expect(findNote(tree, "n-deep")?.path).toBe("Unlisted/Deep.md");
  });

  it("finds the first note and a note's ancestors", () => {
    const tree = buildTree(folders, notes);
    expect(firstNote(tree)?.docId).toBe("n-oncall");
    expect(firstNote([])).toBeNull();
    expect(ancestorPaths("Engineering/Ops/On-call guide.md")).toEqual(["Engineering", "Engineering/Ops"]);
    expect(ancestorPaths("Welcome.md")).toEqual([]);
  });
});

describe("webTreeAccessEntries (the Access list for a non-manager)", () => {
  it("lists exactly the readable tree, keyed by doc_id and folder id", () => {
    expect(webTreeAccessEntries(buildTree(folders, notes))).toEqual([
      { kind: "folder", id: "f-eng", path: "Engineering", hasChildren: true },
      { kind: "folder", id: "f-ops", path: "Engineering/Ops", hasChildren: true },
      { kind: "file", id: "n-oncall", path: "Engineering/Ops/On-call guide.md" },
      { kind: "file", id: "n-release", path: "Engineering/Release process.md" },
      { kind: "file", id: "n-check", path: "Onboarding checklist.md" },
      { kind: "file", id: "n-welcome", path: "Welcome.md" },
    ]);
  });

  it("leaves out a folder the registry never named (no id to set access on), keeping its notes", () => {
    const implied = buildTree([], [{ id: "n-x", doc_id: "n-x", title: "x", rel_path: "Drafts/Idea.md" }] as unknown as RegisteredNote[]);
    expect(webTreeAccessEntries(implied)).toEqual([{ kind: "file", id: "n-x", path: "Drafts/Idea.md" }]);
  });

  it("is empty for an empty vault", () => {
    expect(webTreeAccessEntries([])).toEqual([]);
  });
});

describe("toWebVaults", () => {
  it("joins collections to their org slugs, dropping a slug two collections share", () => {
    const out = toWebVaults(
      [
        { id: "v1", organization_id: "o1", name: "Team Handbook" },
        { id: "v2", organization_id: "o2", name: "A" },
        { id: "v3", organization_id: "o2", name: "B" },
        { id: "v4", organization_id: "o9", name: "No org row" },
      ],
      [
        { id: "o1", name: "Team Handbook", slug: "team-handbook" },
        { id: "o2", name: "Shared", slug: "shared" },
      ],
    );
    expect(out.map((v) => [v.id, v.organizationId, v.slug])).toEqual([
      ["v1", "o1", "team-handbook"],
      ["v2", "o2", null],
      ["v3", "o2", null],
      ["v4", "o9", null],
    ]);
  });
});

describe("web adapters over the shared ApiClient (cookie session)", () => {
  function fakeServer() {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url: url.pathname + url.search, headers: (init?.headers ?? {}) as Record<string, string> });
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      switch (url.pathname) {
        case "/api/auth/get-session":
          return json({ user: { id: "u1", email: "a@example.com", name: "A" }, session: {} });
        case "/api/vaults":
          return json({ vaults: [{ id: "v1", organization_id: "o1", name: "Team Handbook" }] });
        case "/api/auth/organization/list":
          return json([{ id: "o1", name: "Team Handbook", slug: "team-handbook" }]);
        case "/api/folders":
          return json({ folders });
        case "/api/notes":
          return json({ notes });
        default:
          return new Response("{}", { status: 404 });
      }
    }) as unknown as typeof fetch;
    return { calls, api: new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl }) };
  }

  it("asks for the session with no token (the cookie rides along), and sends no bearer", async () => {
    const { api, calls } = fakeServer();
    const session = await api.getSession();
    expect(session?.user.id).toBe("u1");
    expect(calls[0].url).toBe("/api/auth/get-session");
    expect(calls[0].headers.Authorization).toBeUndefined();
  });

  it("a desktop client without a token still skips the round trip", async () => {
    const calls: string[] = [];
    const api = new ApiClient({
      baseUrl: "https://notes.example.com",
      fetchImpl: (async (u: string) => {
        calls.push(String(u));
        return new Response("null");
      }) as unknown as typeof fetch,
    });
    expect(await api.getSession()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("loads vaults and the tree from the registry routes", async () => {
    const { api, calls } = fakeServer();
    expect(await loadVaults(api)).toEqual([
      { id: "v1", organizationId: "o1", name: "Team Handbook", slug: "team-handbook" },
    ]);
    const tree = await loadTree(api, "v1");
    expect(firstNote(tree)?.docId).toBe("n-oncall");
    expect(calls.map((c) => c.url)).toEqual(
      expect.arrayContaining(["/api/vaults", "/api/auth/organization/list", "/api/folders?vaultId=v1", "/api/notes?vaultId=v1&flags=hidden"]),
    );
  });
});
