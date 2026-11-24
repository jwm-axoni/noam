import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter, revisionOf } from "../src/mcp/doc-writer.js";
import { createAgentToken, createMcpToken } from "../src/mcp/tokens.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedAgentParticipant,
  seedMember,
  seedOrg,
  seedUser,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * The approved-knowledge scenario, end to end through the MCP endpoint:
 *
 *   "Which SOP governs the Sales Playbook? Give me the approved guidance and
 *    its revision. Which visible factories depend on it?"
 *
 * Everything is written and read through `POST /api/mcp` with real tokens: the
 * owner's user token builds the vault, and a folder-scoped AGENT token asks the
 * questions. The doc writer is the production one on its detached path (no
 * client has a note open), so a write persists the CRDT and re-indexes exactly
 * as an assistant's write does in a running server.
 *
 *   _Noam/Knowledge schema.md                 the catalog
 *   Sales/Sales Playbook.md                   governed_by → SOP
 *   SOPs/Opportunity Management SOP.md
 *   Factories/Weekly Pipeline Brief.md        uses → SOP          (a factory)
 *   Restricted/Board Forecast Brief.md        uses → SOP, OUTSIDE the agent's scope
 */

/** A sync server with no live documents, which forces the detached path. */
function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}

const app = createApp(testAppDeps({ docWriter: createDocWriter(serverWithNoLiveDocs()) }));

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.fetch(
    new Request("http://local/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  const body = (await res.json()) as {
    result?: { structuredContent?: unknown; isError?: boolean; content?: Array<{ text: string }> };
  };
  return {
    isError: body.result?.isError ?? false,
    data: body.result?.structuredContent as any,
    text: body.result?.content?.[0]?.text ?? "",
  };
}

/** A tool call that must succeed (vault construction). */
async function must(token: string, name: string, args: Record<string, unknown>) {
  const out = await call(token, name, args);
  if (out.isError) throw new Error(`${name} failed: ${out.text}`);
  return out.data;
}

const SOP_IDENTITY = "opportunity-management-sop";

const CATALOG = `---
noam_kind: knowledge-schema
noam_knowledge_version: 1
---

\`\`\`json
${JSON.stringify({
  version: 1,
  properties: [
    { id: "status", key: "status", name: "Status", type: { kind: "text", cardinality: "one" } },
  ],
  labels: [],
  relationships: [
    { id: "governed_by", name: "Governed by", cardinality: "many", inverseName: "Governs" },
    { id: "uses", name: "Uses", cardinality: "many", inverseName: "Used by" },
  ],
})}
\`\`\``;

const SOP_TEXT = `---
noam_document_id: ${SOP_IDENTITY}
---
# Opportunity Management SOP

Qualify every opportunity before it enters the pipeline.`;

const HIDDEN_BODY = "board-only forecast assumptions";

async function buildVault() {
  const owner = await seedUser("owner@scenario.test");
  const org = await seedOrg("Scenario", `scenario-${crypto.randomUUID()}`);
  await seedMember(org, owner, "owner");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org);
  const ownerToken = (await createMcpToken({ userId: owner, organizationId: org }, "owner")).token;

  const folders: Record<string, string> = {};
  for (const name of ["_Noam", "Sales", "SOPs", "Governance", "Factories", "Restricted"]) {
    folders[name] = (await must(ownerToken, "create_folder", { vaultId: vault, name, path: name }))
      .folderId;
  }
  const note = async (relPath: string, content: string): Promise<string> =>
    (await must(ownerToken, "create_note", { vaultId: vault, relPath, content })).docId;

  const catalog = await note("_Noam/Knowledge schema.md", CATALOG);
  const sop = await note("SOPs/Opportunity Management SOP.md", SOP_TEXT);
  const playbook = await note(
    "Sales/Sales Playbook.md",
    `---\nnoam_document_id: sales-playbook\nnoam_relationships: ["governed_by:${SOP_IDENTITY}"]\n---\n# Sales Playbook\n\nHow we sell.`,
  );
  const factory = await note(
    "Factories/Weekly Pipeline Brief.md",
    `---\nnoam_document_id: weekly-pipeline-brief\nnoam_relationships: ["uses:${SOP_IDENTITY}"]\n---\n# Weekly Pipeline Brief\n\nSummarise the pipeline every Monday.`,
  );
  const hidden = await note(
    "Restricted/Board Forecast Brief.md",
    `---\nnoam_document_id: board-forecast-brief\nnoam_relationships: ["uses:${SOP_IDENTITY}"]\n---\n# Board Forecast Brief\n\n${HIDDEN_BODY}`,
  );

  // The agent: minted by the owner, scoped to every folder EXCEPT `Restricted`.
  const participantId = await seedAgentParticipant(org, "Pipeline agent", owner);
  const agentToken = (
    await createAgentToken({
      organizationId: org,
      mintedBy: owner,
      participantId,
      name: "pipeline-agent",
      scopes: ["_Noam", "Sales", "SOPs", "Governance", "Factories"].map((name) => ({
        resourceType: "folder" as const,
        resourceId: folders[name],
        permission: "view" as const,
      })),
    })
  ).token;

  return { owner, org, vault, folders, ownerToken, agentToken, catalog, sop, playbook, factory, hidden };
}

type Vault = Awaited<ReturnType<typeof buildVault>>;

/** "Which SOP governs the playbook?" — outgoing over `governed_by`. */
function governing(v: Vault) {
  return call(v.agentToken, "query_knowledge", {
    vaultId: v.vault,
    traverse: {
      fromDocId: v.playbook,
      relationshipIds: ["governed_by"],
      direction: "outgoing",
      maxDepth: 1,
    },
  });
}

/** "Which factories depend on the SOP?" — incoming over `uses`. */
function dependents(v: Vault, token = v.agentToken) {
  return call(token, "query_knowledge", {
    vaultId: v.vault,
    traverse: { fromDocId: v.sop, relationshipIds: ["uses"], direction: "incoming", maxDepth: 1 },
  });
}

// File-level: both suites below share the one pool.
afterAll(async () => {
  await pool.end();
});

describe("approved-knowledge scenario: what the graph answers today", () => {
  let v: Vault;
  beforeEach(async () => {
    await resetDb();
    v = await buildVault();
  });

  it("outgoing traversal from the playbook over governed_by returns the SOP", async () => {
    const page = await governing(v);
    expect(page.isError, page.text).toBe(false);
    expect(page.data.count).toBe(1);
    expect(page.data.items.map((item: any) => item.docId)).toEqual([v.sop]);
    expect(page.data.items[0]).toMatchObject({
      documentId: SOP_IDENTITY,
      path: "SOPs/Opportunity Management SOP.md",
      indexState: "current",
    });
  });

  it("incoming traversal from the SOP over uses returns the factory", async () => {
    const page = await dependents(v);
    expect(page.isError, page.text).toBe(false);
    expect(page.data.count).toBe(1);
    expect(page.data.items.map((item: any) => item.docId)).toEqual([v.factory]);
    expect(page.data.items[0]).toMatchObject({
      documentId: "weekly-pipeline-brief",
      path: "Factories/Weekly Pipeline Brief.md",
    });
  });

  it("identity: after move_note renames and moves the SOP, both lookups return the same docId", async () => {
    const before = {
      governing: (await governing(v)).data.items.map((item: any) => item.docId),
      dependents: (await dependents(v)).data.items.map((item: any) => item.docId),
    };
    expect(before).toEqual({ governing: [v.sop], dependents: [v.factory] });

    const moved = await call(v.ownerToken, "move_note", {
      docId: v.sop,
      relPath: "Governance/Opportunity Handling Standard.md",
      title: "Opportunity Handling Standard",
    });
    expect(moved.isError, moved.text).toBe(false);
    expect(moved.data).toMatchObject({
      docId: v.sop,
      relPath: "Governance/Opportunity Handling Standard.md",
      folderId: v.folders.Governance,
    });

    const governingAfter = await governing(v);
    expect(governingAfter.isError, governingAfter.text).toBe(false);
    expect(governingAfter.data.items.map((item: any) => item.docId)).toEqual([v.sop]);
    // The evidence follows the note to its new path.
    expect(governingAfter.data.items[0].path).toBe("Governance/Opportunity Handling Standard.md");

    const dependentsAfter = await dependents(v);
    expect(dependentsAfter.isError, dependentsAfter.text).toBe(false);
    expect(dependentsAfter.data.items.map((item: any) => item.docId)).toEqual([v.factory]);
  });

  it("visibility: a dependent record outside the agent's scope appears in neither items, count, paths nor any citation", async () => {
    // The hidden record really is a second dependent: its minter, unscoped, sees both.
    const asOwner = await dependents(v, v.ownerToken);
    expect(asOwner.isError, asOwner.text).toBe(false);
    expect(asOwner.data.items.map((item: any) => item.docId).sort()).toEqual(
      [v.factory, v.hidden].sort(),
    );
    expect(asOwner.data.count).toBe(2);

    const page = await dependents(v);
    expect(page.isError, page.text).toBe(false);
    expect(page.data.items.map((item: any) => item.docId)).toEqual([v.factory]);
    expect(page.data.count).toBe(1);
    expect(page.data.nextCursor).toBeNull();
    expect(page.data.items.map((item: any) => item.path)).toEqual([
      "Factories/Weekly Pipeline Brief.md",
    ]);
    // Nothing of the hidden record anywhere in the reply: id, identity, path, title, body.
    for (const raw of [JSON.stringify(page.data), page.text]) {
      expect(raw).not.toContain(v.hidden);
      expect(raw).not.toContain("board-forecast-brief");
      expect(raw).not.toContain("Board Forecast Brief");
      expect(raw).not.toContain("Restricted");
      expect(raw).not.toContain(HIDDEN_BODY);
    }
  });
});

/**
 * The whole question, answered the way an agent would: follow `governed_by`
 * from the playbook, read the APPROVED text of what it finds, then list the
 * visible records that `uses` it.
 */
async function answer(v: Vault) {
  const sopPage = await governing(v);
  if (sopPage.isError) throw new Error(sopPage.text);
  const sop = sopPage.data.items[0];
  const approved = await call(v.agentToken, "read_approved_note", { docId: sop.docId });
  if (approved.isError) throw new Error(approved.text);
  const factories = await call(v.agentToken, "query_knowledge", {
    vaultId: v.vault,
    traverse: { fromDocId: sop.docId, relationshipIds: ["uses"], direction: "incoming", maxDepth: 1 },
  });
  if (factories.isError) throw new Error(factories.text);
  return {
    governingSop: { docId: sop.docId, title: sop.title, path: sop.path },
    approved: approved.data,
    dependents: {
      count: factories.data.count,
      items: factories.data.items.map((item: any) => ({
        docId: item.docId,
        title: item.title,
        path: item.path,
      })),
    },
  };
}

describe("approved-knowledge scenario: the governed answer", () => {
  let v: Vault;
  beforeEach(async () => {
    await resetDb();
    v = await buildVault();
  });

  /** An admin reviews the SOP as it stands and approves that revision. */
  async function approveSop() {
    const reviewer = await signUp("reviewer@scenario.test", undefined, "Rita Reviewer");
    await seedMember(v.org, reviewer.userId, "admin");
    const res = await app.fetch(
      new Request(`http://local/api/notes/${v.sop}/approvals`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${reviewer.token}` },
        body: JSON.stringify({ expectedRevision: revisionOf(SOP_TEXT) }),
      }),
    );
    expect(res.status).toBe(201);
    return reviewer;
  }

  it("answers with the governing SOP, its approved text and revision, and only the visible dependent", async () => {
    const reviewer = await approveSop();
    // The SOP moves on after approval: the answer must still carry revision A.
    const draft = `${SOP_TEXT}\n\nDRAFT: skip qualification for inbound leads.`;
    const edited = await call(v.ownerToken, "update_note", { docId: v.sop, content: draft });
    expect(edited.isError, edited.text).toBe(false);

    const result = await answer(v);
    expect(result.governingSop).toEqual({
      docId: v.sop,
      title: "Opportunity Management SOP",
      path: "SOPs/Opportunity Management SOP.md",
    });
    expect(result.approved).toMatchObject({
      docId: v.sop,
      status: "approved",
      content: SOP_TEXT,
      revision: revisionOf(SOP_TEXT),
      approvedBy: { id: reviewer.userId, name: "Rita Reviewer" },
      liveRevision: revisionOf(draft),
      liveChanged: true,
    });
    expect(result.dependents).toEqual({
      count: 1,
      items: [
        { docId: v.factory, title: "Weekly Pipeline Brief", path: "Factories/Weekly Pipeline Brief.md" },
      ],
    });
    const raw = JSON.stringify(result);
    expect(raw).not.toContain("DRAFT: skip qualification");
    expect(raw).not.toContain(v.hidden);
    expect(raw).not.toContain("Board Forecast Brief");
  });

  it("repeatability: the whole scenario answer is identical when asked twice", async () => {
    await approveSop();
    const first = await answer(v);
    const second = await answer(v);
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.approved.status).toBe("approved");
  });

  it("without an approval the answer says so instead of offering the live SOP text", async () => {
    const result = await answer(v);
    expect(result.governingSop.docId).toBe(v.sop);
    expect(result.approved.status).toBe("none");
    expect(result.approved).not.toHaveProperty("content");
    expect(JSON.stringify(result.approved)).not.toContain("Qualify every opportunity");
  });
});
