import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { pool } from "../../../src/db/pool.js";
import { sweepOrg } from "../../../src/governance/sweep.js";
import { backfillIndex } from "../../../src/index/indexer.js";
import { setVaultBinding } from "../../../src/mcp/oauth.js";
import { createServiceIdentity, mintServiceToken } from "../../../src/mcp/service-tokens.js";
import { appendUpdate } from "../../../src/yjs/persistence.js";
import { buildTeam } from "../../../scripts/demo/config.js";
import { buildIndexNotes, folderPathsFor, synthesizeNotes } from "../../../scripts/demo/content.js";
import { seedShowcase } from "../../../scripts/demo/showcase.js";
import { signUp, type TestUser } from "../../helpers/auth.js";
import { seedItemPrivate, seedMember, seedOrg, seedShare, seedVault, seedVaultGrant } from "../../helpers/seed.js";
import { FIXTURES } from "./gold.js";

/**
 * The workspace the retrieval eval runs over: the demo seed
 * (`scripts/demo/seed-demo-org.ts`) without its outside source vault.
 *
 * What the demo seed builds and this keeps, in the same order: 15 people with
 * real logins (owner, two admins, twelve members), one vault shared with the
 * whole team for editing, the synthetic "Team Journal" activity notes and
 * their index pages (the bulk part, here only `distractors` of them, so the
 * handbook pages have to be found among look-alikes), then the whole
 * showcase (`seedShowcase`: the handbook, teams, the Sales and company
 * knowledge bases, approvals, managed HR and Legal spaces, the owner's My
 * notes), the search index and a governance sweep. It leaves out what
 * retrieval never reads: the Home page, the factory runs and the System showcase. The bulk import
 * from `DEMO_SOURCE_VAULT` is left out because it lives outside this repo.
 *
 * On top it adds the fixtures the permission cases need and the demo has no
 * page for (`FIXTURES`): a note set to Private, a Private folder shared with
 * two people by name, and a service identity scoped to HR whose model the
 * managed spaces do not allow.
 */

/** The eval's own owner and workspace name, fixed whatever the environment says. */
const EVAL_OWNER = { name: "Demo Owner", email: "owner@retrieval-eval.test" };
const EVAL_WORKSPACE_NAME = "Demo Workspace";

/** The Ask model the managed HR and Legal spaces allow (the showcase's allowlist). */
export const APPROVED_MODEL = "assistant-large";
/** On the workspace's allowlist, but not allowed in the managed spaces. */
export const UNAPPROVED_MODEL = "assistant-small";

export interface EvalWorkspace {
  orgId: string;
  vaultId: string;
  /** Seed order (owner first), as `scripts/demo/config.ts buildTeam` lists them. */
  people: TestUser[];
  names: string[];
  docIdByPath: Map<string, string>;
  /**
   * An MCP bearer per person, in seed order: an OAuth sign-in bound to this
   * workspace, the way a person's MCP client connects (personal `mcp_`
   * tokens are retired).
   */
  mcpTokens: string[];
  /** Service tokens on one identity scoped to HR: one per model. */
  serviceTokens: { approved: string; unapproved: string };
  /** Notes in the vault (all of them, hidden kinds included). */
  noteCount: number;
}

async function writeBody(docId: string, body: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, body);
  await appendUpdate(docId, Y.encodeStateAsUpdate(doc));
  doc.destroy();
}

async function ensureFolder(vaultId: string, path: string): Promise<string> {
  const found = await pool.query<{ id: string }>("SELECT id FROM folders WHERE vault_id = $1 AND lower(path) = lower($2)", [
    vaultId,
    path,
  ]);
  if (found.rows[0]) return found.rows[0].id;
  const slash = path.lastIndexOf("/");
  const parent = slash < 0 ? null : await ensureFolder(vaultId, path.slice(0, slash));
  const id = randomUUID();
  await pool.query("INSERT INTO folders (id, vault_id, parent_id, name, path) VALUES ($1, $2, $3, $4, $5)", [
    id,
    vaultId,
    parent,
    path.slice(slash + 1),
    path,
  ]);
  return id;
}

async function insertNote(vaultId: string, relPath: string, title: string, createdBy: string, body: string): Promise<string> {
  const dir = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : null;
  const folderId = dir ? await ensureFolder(vaultId, dir) : null;
  const docId = randomUUID();
  await pool.query(
    `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $1, $6)`,
    [docId, vaultId, folderId, title, relPath, createdBy],
  );
  await writeBody(docId, body);
  return docId;
}

/** A person's MCP client sign-in (OAuth), bound to `orgId`; returns the access token. */
async function seedOAuthSignIn(userId: string, orgId: string): Promise<string> {
  const clientId = `retrieval-eval-${randomUUID()}`;
  const accessToken = randomUUID();
  await pool.query(
    `INSERT INTO "oauthApplication" (id, name, "clientId", "redirectUrls", type, "userId")
     VALUES ($1, 'Retrieval eval', $2, 'http://127.0.0.1/cb', 'public', $3)`,
    [randomUUID(), clientId, userId],
  );
  await pool.query(
    `INSERT INTO "oauthAccessToken" (id, "accessToken", "refreshToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "clientId", "userId", scopes)
     VALUES ($1, $2, $3, now() + interval '1 day', now() + interval '30 days', $4, $5, 'openid offline_access')`,
    [randomUUID(), accessToken, randomUUID(), clientId, userId],
  );
  await pool.query(
    `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "consentGiven") VALUES ($1, $2, $3, 'openid', true)`,
    [randomUUID(), clientId, userId],
  );
  await setVaultBinding(clientId, userId, orgId);
  return accessToken;
}

export async function seedEvalWorkspace(opts: { distractors: number; extraModels?: string[] }): Promise<EvalWorkspace> {
  // Always synthetic: the owner's name and email (and the workspace names) are
  // pinned here, never read from DEMO_OWNER_* / DEMO_ORG_NAME / DEMO_VAULT_NAME,
  // so a developer's own details never land in a note an opt-in provider is sent.
  const team = buildTeam("retrieval-eval.test").map((m) =>
    m.role === "owner" ? { ...m, name: EVAL_OWNER.name, email: EVAL_OWNER.email } : m,
  );
  const people: TestUser[] = [];
  for (const m of team) people.push(await signUp(m.email, undefined, m.name));
  const ownerId = people[0].userId;
  const orgId = await seedOrg(EVAL_WORKSPACE_NAME, `retrieval-eval-${randomUUID()}`);
  for (const [i, m] of team.entries()) await seedMember(orgId, people[i].userId, m.role);
  const vaultId = await seedVault(orgId, EVAL_WORKSPACE_NAME);
  await seedVaultGrant(orgId, "edit");

  // The bulk part: synthetic activity notes and their index pages, as the seed writes them.
  const synth = synthesizeNotes(opts.distractors, team, []);
  const bulk = [...synth, ...buildIndexNotes(synth.map((n) => n.relPath))];
  // The synthesizer can repeat a path (two meetings on one day); the seed renames those, here they are dropped.
  const unique = [...new Map(bulk.map((n) => [n.relPath.toLowerCase(), n])).values()];
  for (const folder of folderPathsFor(unique.map((n) => n.relPath))) await ensureFolder(vaultId, folder);
  for (const n of unique) await insertNote(vaultId, n.relPath, n.title, people[n.authorIndex]?.userId ?? ownerId, n.body);

  const showcase = await seedShowcase({
    orgId,
    vaultId,
    ownerId,
    userIds: people.map((p) => p.userId),
    names: team.map((m) => m.name),
    system: false,
  });
  const docIdByPath = new Map(showcase.docIdByPath);

  // R2: a note set to Private, which only its author reads (by name).
  const ip = FIXTURES.itemPrivate;
  const ipAuthor = people[ip.author].userId;
  const ipDoc = await insertNote(vaultId, ip.path, "Kestrel reorg proposal", ipAuthor, ip.body);
  await seedItemPrivate(orgId, "file", ipDoc);
  await seedShare(orgId, "file", ipDoc, ipAuthor, "edit");
  docIdByPath.set(ip.path, ipDoc);

  // R3: a Private folder that two people read by name.
  const rf = FIXTURES.restrictedFolder;
  const rfFolder = await ensureFolder(vaultId, rf.folder);
  await seedItemPrivate(orgId, "folder", rfFolder);
  for (const r of rf.readers) await seedShare(orgId, "folder", rfFolder, people[r].userId, "view");
  docIdByPath.set(rf.path, await insertNote(vaultId, rf.path, "Board minutes - November", people[rf.readers[0]].userId, rf.body));

  // R4: one service identity scoped to the managed HR space, a token per model.
  const identity = await createServiceIdentity({
    organizationId: orgId,
    createdBy: ownerId,
    name: "Retrieval eval reader",
    maxPermission: "view",
    folderIds: [await ensureFolder(vaultId, "HR")],
  });
  const mint = async (model: string) =>
    (await mintServiceToken({ organizationId: orgId, identityId: identity.id, createdBy: ownerId, model })).token;
  const serviceTokens = { approved: await mint(APPROVED_MODEL), unapproved: await mint(UNAPPROVED_MODEL) };

  // An opt-in real Ask model must be approved like the demo's own large model.
  for (const model of opts.extraModels ?? []) {
    await pool.query(
      "INSERT INTO egress_allowlist (org_id, kind, name, created_by) VALUES ($1, 'model', $2, $3) ON CONFLICT DO NOTHING",
      [orgId, model, ownerId],
    );
    await pool.query("UPDATE managed_folders SET allowed_models = allowed_models || $2::text WHERE org_id = $1", [orgId, model]);
  }

  const mcpTokens: string[] = [];
  for (const p of people) mcpTokens.push(await seedOAuthSignIn(p.userId, orgId));

  await backfillIndex();
  await sweepOrg(orgId);

  // Every path the eval names, including pages the showcase reused from the bulk part.
  const { rows } = await pool.query<{ id: string; rel_path: string }>(
    "SELECT id, rel_path FROM notes WHERE vault_id = $1 AND deleted_at IS NULL",
    [vaultId],
  );
  for (const r of rows) if (!docIdByPath.has(r.rel_path)) docIdByPath.set(r.rel_path, r.id);

  return {
    orgId,
    vaultId,
    people,
    names: team.map((m) => m.name),
    docIdByPath,
    mcpTokens,
    serviceTokens,
    noteCount: rows.length,
  };
}
