import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HocuspocusProvider } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createSyncServer, disconnectDoc, disconnectUserDoc, type SyncContext } from "../src/sync/hocuspocus.js";
import { formatDocName } from "../src/sync/doc-name.js";
import { appendUpdate } from "../src/yjs/persistence.js";
import { indexDoc } from "../src/index/indexer.js";
import { createMcpToken } from "../src/mcp/tokens.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { recordingAppDeps } from "./helpers/app.js";
import { authHeaders, signUp, type TestUser } from "./helpers/auth.js";
import { sealVault, seedFolder, seedMember, seedNote, seedOrg, seedVault } from "./helpers/seed.js";

/**
 * The handoff's Session 3 proof, for the identity half:
 *
 *   "Move an employee between departments and revoke access during a run.
 *    Test search, graph counts, sockets, attachments, tokens and publication."
 *
 * An employee in Sales holds an MCP token and is mid-run (read_note /
 * search_notes calls), with a live sync socket open on a Sales note. The IdP
 * moves them to HR with ONE SCIM PATCH on the HR group (joining a department
 * leaves the previous one). The very next call on every surface sees the new
 * answer: nothing about the old department survives, HR becomes readable, and
 * an unrelated socket stays up (narrowing only, never a blanket kick).
 *
 * The vault is SEALED (the Access panel's Private), so authorship confers
 * nothing and every read below comes from a group grant — including the Sales
 * note the employee wrote themselves.
 */

const PORT = 3981;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let syncServer: Server<SyncContext>;
const rec = recordingAppDeps({
  disconnectDoc: (vaultId, docId) => disconnectDoc(syncServer, vaultId, docId),
  disconnectUserDoc: (vaultId, docId, userId) => void disconnectUserDoc(syncServer, vaultId, docId, userId),
});
const app = createApp(rec.deps);

beforeAll(async () => {
  syncServer = createSyncServer(PORT);
  await syncServer.listen();
});
afterAll(async () => {
  await syncServer.destroy();
  await pool.end();
});

const providers: HocuspocusProvider[] = [];
afterEach(() => {
  for (const p of providers.splice(0)) p.destroy();
});

function waitFor(cond: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timeout: ${label}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

function req(user: TestUser, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: authHeaders(user),
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

function scim(token: string, method: string, path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://local/scim/v2${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

let rpcId = 0;
async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  const body = (await res.json()) as any;
  return {
    isError: (body.result?.isError ?? false) as boolean,
    data: body.result?.structuredContent as any,
    raw: JSON.stringify(body.result ?? body),
  };
}

async function writeBody(vaultId: string, docId: string, text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
  rec.docWriter.store.set(docId, text);
  await indexDoc(docId);
}

async function seedBlob(vaultId: string, orgId: string, relPath: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
     VALUES ($1, $2, $3, $4, 3, 'image/png', '\\x010203', $5, $6)`,
    [id, vaultId, orgId, id.replace(/-/g, ""), relPath, relPath.split("/").pop()],
  );
  return id;
}

interface Live {
  provider: HocuspocusProvider;
  token: string;
  closed: () => boolean;
  refused: () => boolean;
}

async function openSocket(user: TestUser, vaultId: string, docId: string, reuse?: string): Promise<Live> {
  let token = reuse;
  if (!token) {
    const minted = await req(user, "POST", "/api/sync-token", { docId });
    expect(minted.status).toBe(200);
    token = ((await minted.json()) as { token: string }).token;
  }
  let closed = false;
  let refused = false;
  const provider = new HocuspocusProvider({
    url: WS_URL,
    name: formatDocName(vaultId, docId),
    token,
    document: new Y.Doc(),
    WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    onClose: () => {
      closed = true;
    },
    onAuthenticationFailed: () => {
      refused = true;
    },
  });
  providers.push(provider);
  const live = { provider, token, closed: () => closed, refused: () => refused };
  if (reuse) {
    await waitFor(() => refused || provider.isSynced, `replayed token answered (${docId})`);
  } else {
    await waitFor(() => provider.isSynced, `socket synced (${docId})`);
  }
  return live;
}

describe("SCIM department move revokes everything at once (Session 3 proof)", () => {
  beforeEach(async () => {
    await resetDb();
    rec.reset();
  });

  it("Sales → HR via one SCIM PATCH: search, knowledge, graph, notes, blobs, sockets, tokens, embeds, publication", async () => {
    // ── fixture: Sample Co, a sealed vault, Sales/HR departments ───────────
    const owner = await signUp("owner@example.com");
    const employee = await signUp("employee@example.com");
    const org = await seedOrg("Sample Co", "sample-co-move");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await sealVault(org);

    const salesFolder = await seedFolder(vault, null, "Sales", "Sales");
    const hrFolder = await seedFolder(vault, null, "HR", "HR");
    const pipeline = await seedNote(vault, salesFolder, "Sales/Pipeline.md", employee.userId);
    const targets = await seedNote(vault, salesFolder, "Sales/Targets.md");
    const handbook = await seedNote(vault, hrFolder, "HR/Handbook.md");
    const general = await seedNote(vault, null, "General.md");
    await writeBody(vault, pipeline, "# Pipeline\n\nQuarterly pipeline forecast. See [[Targets]].\n\n![chart](attachments/sales-chart.png)\n");
    await writeBody(vault, targets, "# Targets\n\nRegional pipeline targets.\n");
    await writeBody(vault, handbook, "# Handbook\n\nLeave policy handbook.\n\n![org](attachments/hr-chart.png)\n");
    await writeBody(vault, general, "# General\n\n![[Pipeline]]\n");
    const salesBlob = await seedBlob(vault, org, "attachments/sales-chart.png");
    const hrBlob = await seedBlob(vault, org, "attachments/hr-chart.png");

    // The owner connects the IdP: one SCIM token, shown once.
    const minted = await req(owner, "POST", `/api/orgs/${org}/scim-tokens`, { name: "IdP" });
    expect(minted.status).toBe(201);
    const scimToken = ((await minted.json()) as { token: string }).token;

    // The IdP provisions the employee (an existing account, linked by email)
    // and the three groups.
    const u = await scim(scimToken, "POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "employee@example.com",
      externalId: "emp-001",
      emails: [{ value: "employee@example.com", primary: true }],
      active: true,
    });
    expect(u.status).toBe(201);
    expect(((await u.json()) as { id: string }).id).toBe(employee.userId);

    const ext = "urn:noam:params:scim:schemas:extension:2.0:Group";
    const mkGroup = async (displayName: string, kind: "department" | "group", members: string[]) => {
      const res = await scim(scimToken, "POST", "/Groups", {
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group", ext],
        displayName,
        members: members.map((value) => ({ value })),
        [ext]: { kind },
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const sales = await mkGroup("Sales", "department", [employee.userId]);
    const hr = await mkGroup("HR", "department", []);
    const staff = await mkGroup("All Staff", "group", [employee.userId]);

    // The owner shares each folder with its department, and the lobby note
    // with everyone.
    const share = async (resourceType: string, resourceId: string, groupId: string, permission: string) => {
      const res = await req(owner, "POST", "/api/shares", {
        resourceType,
        resourceId,
        principalType: "group",
        principalId: groupId,
        permission,
      });
      expect(res.status).toBe(201);
    };
    await share("folder", salesFolder, sales, "edit");
    await share("folder", hrFolder, hr, "edit");
    await share("file", general, staff, "view");

    // ── mid-run, as Sales ─────────────────────────────────────────────────────
    const mcpToken = (await createMcpToken({ userId: employee.userId, organizationId: org }, "agent run")).token;
    expect((await mcp(mcpToken, "read_note", { docId: pipeline })).isError).toBe(false);
    const searchBefore = await mcp(mcpToken, "search_notes", { vaultId: vault, query: "pipeline forecast" });
    expect(searchBefore.raw).toContain(pipeline);
    expect((await mcp(mcpToken, "query_knowledge", { vaultId: vault, text: "pipeline" })).raw).toContain(pipeline);
    expect((await mcp(mcpToken, "read_note", { docId: handbook })).isError).toBe(true);
    const blocksBefore = await mcp(mcpToken, "list_blocks", { docId: general });
    expect(JSON.stringify(blocksBefore.data)).toContain(pipeline);

    const graphBefore = (await (await req(employee, "GET", `/api/vaults/${vault}/graph`)).json()) as {
      nodes: Array<{ docId: string }>;
      links: Array<{ fromDoc: string; toDocId: string | null }>;
    };
    expect(graphBefore.nodes.map((n) => n.docId).sort()).toEqual([general, pipeline, targets].sort());
    expect(graphBefore.links.some((l) => l.fromDoc === pipeline && l.toDocId === targets)).toBe(true);

    expect((await req(employee, "GET", `/api/blobs/${salesBlob}`)).status).toBe(200);
    expect((await req(employee, "GET", `/api/blobs/${hrBlob}`)).status).toBe(403);

    // Publication: the employee wrote the pipeline note and may publish it.
    const link = await req(employee, "POST", `/api/notes/${pipeline}/public-link`);
    expect(link.status).toBe(201);
    expect((await req(employee, "DELETE", `/api/notes/${pipeline}/public-link`)).status).toBe(200);

    const salesSocket = await openSocket(employee, vault, pipeline);
    const lobbySocket = await openSocket(employee, vault, general);
    rec.aclBroadcasts.length = 0;

    // ── the IdP moves them: ONE PATCH, add to HR ──────────────────────────────
    const move = await scim(scimToken, "PATCH", `/Groups/${hr}`, {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
      Operations: [{ op: "add", path: "members", value: [{ value: employee.userId }] }],
    });
    expect(move.status).toBe(200);
    const salesAfter = (await (await scim(scimToken, "GET", `/Groups/${sales}`)).json()) as { members: unknown[] };
    expect(salesAfter.members).toEqual([]); // joining a department left the old one

    // Live socket on the Sales doc: closed now. Replaying the token it held
    // (still inside its TTL) is refused, because the sync server re-resolves
    // the permission at connect.
    await waitFor(salesSocket.closed, "sales socket closed");
    const replay = await openSocket(employee, vault, pipeline, salesSocket.token);
    expect(replay.refused()).toBe(true);
    expect(replay.provider.isSynced).toBe(false);
    // The lobby note is still readable: its socket was never touched.
    expect(lobbySocket.closed()).toBe(false);
    expect(lobbySocket.provider.isSynced).toBe(true);
    // …and the vault channel was told to re-resolve.
    expect(rec.aclBroadcasts).toContain(vault);

    // Same MCP token, next calls.
    const read = await mcp(mcpToken, "read_note", { docId: pipeline });
    expect(read.isError).toBe(true);
    const searchAfter = await mcp(mcpToken, "search_notes", { vaultId: vault, query: "pipeline forecast" });
    expect(searchAfter.isError).toBe(false);
    expect(searchAfter.raw).not.toContain(pipeline);
    expect(searchAfter.raw).not.toContain(targets);
    const knowledge = await mcp(mcpToken, "query_knowledge", { vaultId: vault, text: "pipeline" });
    expect(knowledge.raw).not.toContain(pipeline);
    expect(knowledge.raw).not.toContain(targets);
    const blocksAfter = await mcp(mcpToken, "list_blocks", { docId: general });
    const embed = blocksAfter.data.blocks.find((b: any) => b.embeds)?.embeds[0];
    expect(embed).toEqual({ kind: "embed", restricted: true });
    expect(JSON.stringify(blocksAfter.data)).not.toContain(pipeline);

    // HR is readable on the same token.
    expect((await mcp(mcpToken, "read_note", { docId: handbook })).isError).toBe(false);
    expect((await mcp(mcpToken, "search_notes", { vaultId: vault, query: "leave policy handbook" })).raw).toContain(handbook);

    // Graph counts.
    const graphAfter = (await (await req(employee, "GET", `/api/vaults/${vault}/graph`)).json()) as typeof graphBefore;
    expect(graphAfter.nodes.map((n) => n.docId).sort()).toEqual([general, handbook].sort());
    expect(JSON.stringify(graphAfter.links)).not.toContain(pipeline);
    expect(JSON.stringify(graphAfter.links)).not.toContain(targets);

    // The registry pull.
    const notes = (await (await req(employee, "GET", `/api/notes?vaultId=${vault}`)).json()) as {
      notes: Array<{ id: string }>;
    };
    expect(notes.notes.map((n) => n.id).sort()).toEqual([general, handbook].sort());

    // Attachments.
    expect((await req(employee, "GET", `/api/blobs/${salesBlob}`)).status).toBe(403);
    expect((await req(employee, "GET", `/api/blobs/${hrBlob}`)).status).toBe(200);

    // Tokens: a fresh sync token for the Sales doc is refused; HR mints.
    expect((await req(employee, "POST", "/api/sync-token", { docId: pipeline })).status).toBe(403);
    expect((await req(employee, "POST", "/api/sync-token", { docId: handbook })).status).toBe(200);

    // Publication: authorship alone no longer lets them publish the Sales note.
    expect((await req(employee, "POST", `/api/notes/${pipeline}/public-link`)).status).toBe(403);
  });
});
