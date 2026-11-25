import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { lockKey } from "../src/sources/runner.js";
import { runSourcesTick } from "../src/sources/store.js";
import { recordingAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import { seedDeny, seedFolder, seedMember, seedOrg, seedVault, seedVaultGrant } from "./helpers/seed.js";
import {
  BASE,
  fakeConfluence,
  privateLookup,
  publicLookup,
  sampleExportZip,
  type FakeConfluence,
} from "./fixtures/sources/confluence.js";

/**
 * Connected sources end to end (migration 040): CRUD and its gates, secrets
 * never returned, a Confluence Cloud import over an injected fetch (hierarchy,
 * wikilinks, frontmatter, draft status), idempotent re-runs keyed by doc_id,
 * upstream edits/renames/deletes, local-edit conflicts, SSRF refusals, the
 * export upload and its size cap, the per-source lock and the schedule tick.
 */

function serverWithNoLiveDocs(): Server<SyncContext> {
  return { hocuspocus: { documents: new Map() } } as unknown as Server<SyncContext>;
}
const docWriter = createDocWriter(serverWithNoLiveDocs());
let fake: FakeConfluence = fakeConfluence();
const rec = recordingAppDeps({
  docWriter,
  sources: {
    fetch: ((...a: Parameters<typeof fetch>) => fake.fetch(...a)) as typeof fetch,
    lookup: publicLookup,
    allowPrivateNetworks: false,
    uploadMaxBytes: 64 * 1024,
  },
});
const app = createApp(rec.deps);

const TOKEN = "test-token-not-real-0001";

async function http(user: TestUser | null, method: string, path: string, body?: unknown, raw?: Buffer) {
  const headers: Record<string, string> = {};
  if (user) headers.authorization = `Bearer ${user.token}`;
  if (raw) headers["content-type"] = "application/zip";
  else if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`http://local/api${path}`, {
      method,
      headers,
      ...(raw ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json, text };
}

async function fixture() {
  const owner = await signUp(`owner-${randomUUID()}@example.com`);
  const admin = await signUp(`admin-${randomUUID()}@example.com`);
  const member = await signUp(`member-${randomUUID()}@example.com`);
  const outsider = await signUp(`outsider-${randomUUID()}@example.com`);
  const org = await seedOrg("Sample Co", `sample-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, admin.userId, "admin");
  await seedMember(org, member.userId, "member");
  await seedVaultGrant(org, "edit");
  const vault = await seedVault(org, "Knowledge");
  const imports = await seedFolder(vault, null, "Imports", "Imports", owner.userId);
  return { owner, admin, member, outsider, org, vault, imports };
}

function cloudBody(vault: string, folder: string, extra: Record<string, unknown> = {}) {
  return {
    vaultId: vault,
    targetFolderId: folder,
    provider: "confluence",
    name: "Engineering space",
    config: { baseUrl: BASE, spaceKey: "ENG", email: "importer@example.com", apiToken: TOKEN },
    ...extra,
  };
}

async function notesIn(vault: string) {
  const { rows } = await pool.query<{ id: string; rel_path: string; created_by: string; folder_id: string }>(
    "SELECT id, rel_path, created_by, folder_id FROM notes WHERE vault_id = $1 AND deleted_at IS NULL ORDER BY rel_path",
    [vault],
  );
  return rows;
}

beforeEach(async () => {
  await resetDb();
  fake = fakeConfluence();
  rec.registryBroadcasts.length = 0;
});
afterAll(async () => {
  await pool.end();
});

describe("source CRUD and gates", () => {
  it("lets owners/admins manage sources, refuses members (403) and outsiders (404), never returns the token", async () => {
    const f = await fixture();
    expect((await http(f.member, "POST", "/sources", cloudBody(f.vault, f.imports))).status).toBe(403);
    expect((await http(f.outsider, "POST", "/sources", cloudBody(f.vault, f.imports))).status).toBe(404);
    expect((await http(null, "POST", "/sources", cloudBody(f.vault, f.imports))).status).toBe(401);

    const created = await http(f.admin, "POST", "/sources", cloudBody(f.vault, f.imports));
    expect(created.status).toBe(201);
    const id = created.body.source.id;
    expect(created.body.source).toMatchObject({
      provider: "confluence",
      hasSecret: true,
      createdBy: f.admin.userId,
      config: { baseUrl: BASE, spaceKey: "ENG", email: "importer@example.com" },
    });
    expect(created.text).not.toContain(TOKEN);

    for (const path of [`/sources/${id}`, `/sources?orgId=${f.org}`, `/sources/${id}/runs`]) {
      const r = await http(f.owner, "GET", path);
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(TOKEN);
    }
    // Stored encrypted, not in config.
    const { rows } = await pool.query("SELECT config, secret_enc FROM sources WHERE id = $1", [id]);
    expect(JSON.stringify(rows[0].config)).not.toContain(TOKEN);
    expect(rows[0].secret_enc).toMatch(/^v1:/);
    expect(rows[0].secret_enc).not.toContain(TOKEN);

    expect((await http(f.member, "GET", `/sources/${id}`)).status).toBe(403);
    expect((await http(f.outsider, "GET", `/sources/${id}`)).status).toBe(404);
    expect((await http(f.member, "POST", `/sources/${id}/run`)).status).toBe(403);
    expect((await http(f.member, "GET", `/sources?orgId=${f.org}`)).status).toBe(403);

    const patched = await http(f.owner, "PATCH", `/sources/${id}`, { name: "Renamed", scheduleMinutes: 60 });
    expect(patched.status).toBe(200);
    expect(patched.body.source).toMatchObject({ name: "Renamed", scheduleMinutes: 60, createdBy: f.admin.userId });
    // A config change re-binds the creator to the caller; a PATCH without a token keeps the stored one.
    const rebound = await http(f.owner, "PATCH", `/sources/${id}`, { config: { spaceKey: "ENG" } });
    expect(rebound.body.source).toMatchObject({ createdBy: f.owner.userId, hasSecret: true });
    expect((await http(f.owner, "DELETE", `/sources/${id}`)).status).toBe(200);
    expect((await http(f.owner, "GET", `/sources/${id}`)).status).toBe(404);
  });

  it("validates input: provider, https base URL, target folder of the vault, schedule on uploads", async () => {
    const f = await fixture();
    expect((await http(f.owner, "POST", "/sources", { ...cloudBody(f.vault, f.imports), provider: "nope" })).body.code).toBe("unknown_provider");
    const http1 = await http(f.owner, "POST", "/sources", {
      ...cloudBody(f.vault, f.imports),
      config: { baseUrl: "http://wiki.example.com", spaceKey: "ENG", email: "a@example.com", apiToken: TOKEN },
    });
    expect(http1).toMatchObject({ status: 400, body: { code: "invalid_base_url" } });
    const noToken = await http(f.owner, "POST", "/sources", {
      ...cloudBody(f.vault, f.imports),
      config: { baseUrl: BASE, spaceKey: "ENG", email: "a@example.com" },
    });
    expect(noToken.body.code).toBe("invalid_api_token");
    const otherVault = await seedVault(f.org, "Other");
    const foreign = await seedFolder(otherVault, null, "X", "X", f.owner.userId);
    expect((await http(f.owner, "POST", "/sources", cloudBody(f.vault, foreign))).body.code).toBe("invalid_target");
    const exp = await http(f.owner, "POST", "/sources", {
      vaultId: f.vault,
      targetFolderId: f.imports,
      provider: "confluence_export",
      name: "Export",
      scheduleMinutes: 60,
    });
    expect(exp.body.code).toBe("invalid_schedule");
  });

  it("respects canCreateIn on the target folder for the creator", async () => {
    const f = await fixture();
    await seedDeny(f.org, "folder", f.imports, f.admin.userId);
    const r = await http(f.admin, "POST", "/sources", cloudBody(f.vault, f.imports));
    expect(r).toMatchObject({ status: 403, body: { code: "no_write_access" } });

    // A source whose creator later loses write access fails its run, writing nothing.
    const ok = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    await seedDeny(f.org, "folder", f.imports, f.owner.userId);
    const run = await http(f.owner, "POST", `/sources/${ok.body.source.id}/run`);
    expect(run.body.run).toMatchObject({ status: "failed" });
    expect(run.body.run.error).toMatch(/^no_write_access/);
    expect(await notesIn(f.vault)).toEqual([]);
  });
});

describe("Confluence Cloud import", () => {
  async function createAndRun(f: Awaited<ReturnType<typeof fixture>>, extra: Record<string, unknown> = {}) {
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports, extra));
    expect(created.status).toBe(201);
    const id = created.body.source.id as string;
    const run = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(run.status).toBe(200);
    return { id, run: run.body.run };
  }

  it("imports the page tree as folders and notes, with frontmatter, wikilinks and no approval", async () => {
    const f = await fixture();
    const { run } = await createAndRun(f);
    expect(run.status).toBe("succeeded");
    expect(run.counts).toMatchObject({ seen: 4, created: 4, updated: 0, failed: 0 });
    expect(run.report.gaps).toEqual({ attachment: 1, "macro:roadmap-planner": 1 });
    // Pagination was followed (2 pages per response), with basic auth on the configured origin only.
    expect(fake.calls.every((u) => u.startsWith(`${BASE}/wiki/api/v2/`))).toBe(true);
    expect(fake.calls.filter((u) => u.includes("/pages")).length).toBe(2);

    const notes = await notesIn(f.vault);
    expect(notes.map((n) => n.rel_path)).toEqual([
      "Imports/Engineering Handbook.md",
      "Imports/Engineering Handbook/Onboarding.md",
      "Imports/Engineering Handbook/Onboarding/First Week.md",
      "Imports/Release Process.md",
    ]);
    expect(notes.every((n) => n.created_by === f.owner.userId)).toBe(true);
    const { rows: folders } = await pool.query(
      "SELECT path, created_by FROM folders WHERE vault_id = $1 ORDER BY path",
      [f.vault],
    );
    expect(folders.map((x: any) => x.path)).toEqual([
      "Imports",
      "Imports/Engineering Handbook",
      "Imports/Engineering Handbook/Onboarding",
    ]);
    // rel_path and folder_id agree.
    const onboarding = notes.find((n) => n.rel_path.endsWith("/Onboarding.md"))!;
    const { rows: of } = await pool.query("SELECT path FROM folders WHERE id = $1", [onboarding.folder_id]);
    expect(of[0].path).toBe("Imports/Engineering Handbook");

    const handbook = notes.find((n) => n.rel_path === "Imports/Engineering Handbook.md")!;
    const text = await docWriter.readContent(f.vault, handbook.id);
    expect(text.startsWith(
      `---\nsource: "confluence"\nsource_id: "100"\nsource_url: "${BASE}/wiki/spaces/ENG/pages/100"\n---\n`,
    )).toBe(true);
    expect(text).toContain("[[Onboarding|our onboarding guide]]");
    expect(text).toContain("[[Release Process]]");
    expect(text).not.toMatch(/<\/?(ac|ri):/);

    // Draft: no approval row, so the Needs review flow sees it as unapproved.
    const approval = await http(f.owner, "GET", `/notes/${handbook.id}/approval`);
    expect(approval.status).toBe(200);
    expect(approval.body.status).not.toBe("approved");
    // Structure changed → one registry broadcast for the vault.
    expect(rec.registryBroadcasts.some((b) => b.vaultId === f.vault)).toBe(true);
  });

  it("re-runs idempotently: same doc_ids, no duplicates, nothing rewritten", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const before = await notesIn(f.vault);
    const { rows: updatesBefore } = await pool.query("SELECT count(*)::int AS n FROM doc_updates");
    const again = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(again.body.run.counts).toMatchObject({ seen: 4, created: 0, updated: 0, unchanged: 4 });
    expect(await notesIn(f.vault)).toEqual(before);
    const { rows: updatesAfter } = await pool.query("SELECT count(*)::int AS n FROM doc_updates");
    expect(updatesAfter[0].n).toBe(updatesBefore[0].n);
    const runs = await http(f.owner, "GET", `/sources/${id}/runs`);
    expect(runs.body.runs.map((r: any) => r.trigger)).toEqual(["manual", "manual"]);
  });

  it("applies an upstream edit and rename to the SAME note", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await notesIn(f.vault)).find((n) => n.rel_path === "Imports/Release Process.md")!;
    fake.pages[3] = { ...fake.pages[3], title: "Release Checklist", version: 2, body: "<p>Releases go out on <em>Thursdays</em>.</p>" };
    // Confluence rewrites title links in storage on a rename.
    fake.pages[0] = {
      ...fake.pages[0],
      version: 2,
      body: fake.pages[0].body.replace('ri:content-title="Release Process"', 'ri:content-title="Release Checklist"'),
    };
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    // The renamed page, plus the handbook whose wikilink to it follows the rename.
    expect(r.body.run.counts).toMatchObject({ updated: 2, moved: 1, created: 0, unchanged: 2 });
    const after = (await notesIn(f.vault)).find((n) => n.id === release.id)!;
    expect(after.rel_path).toBe("Imports/Release Checklist.md");
    const text = await docWriter.readContent(f.vault, release.id);
    expect(text).toContain("Releases go out on *Thursdays*.");
    // The handbook's link follows the rename.
    const handbook = (await notesIn(f.vault)).find((n) => n.rel_path === "Imports/Engineering Handbook.md")!;
    expect(await docWriter.readContent(f.vault, handbook.id)).toContain("[[Release Checklist]]");
  });

  it("never moves a note back from where a person put it, and never overwrites a note edited in Noam", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await notesIn(f.vault)).find((n) => n.rel_path === "Imports/Release Process.md")!;
    await pool.query("UPDATE notes SET rel_path = 'Imports/Moved by hand.md' WHERE id = $1", [release.id]);
    await docWriter.appendContent(f.vault, release.id, "\nA local note.\n", { userId: f.member.userId });
    fake.pages[3] = { ...fake.pages[3], version: 2, body: "<p>Changed upstream.</p>" };
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    // Only the handbook is rewritten (its wikilink now names where the note really is).
    expect(r.body.run.counts).toMatchObject({ conflicts: 1, updated: 1, moved: 0 });
    expect(r.body.run.report.conflicts).toEqual([
      expect.objectContaining({ externalId: "400", docId: release.id, reason: "edited_in_noam" }),
    ]);
    const text = await docWriter.readContent(f.vault, release.id);
    expect(text).toContain("A local note.");
    expect(text).not.toContain("Changed upstream");
    const after = (await notesIn(f.vault)).find((n) => n.id === release.id)!;
    expect(after.rel_path).toBe("Imports/Moved by hand.md");
    const handbook = (await notesIn(f.vault)).find((n) => n.rel_path === "Imports/Engineering Handbook.md")!;
    expect(await docWriter.readContent(f.vault, handbook.id)).toContain("[[Moved by hand|Release Process]]");
  });

  it("reports a page deleted upstream and keeps the note, unless deleteMissing is on", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await notesIn(f.vault)).find((n) => n.rel_path === "Imports/Release Process.md")!;
    fake.pages.splice(3, 1);
    const kept = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(kept.body.run.counts).toMatchObject({ missing: 1, deleted: 0 });
    expect(kept.body.run.report.missing).toEqual([expect.objectContaining({ externalId: "400", reason: "kept" })]);
    expect((await notesIn(f.vault)).some((n) => n.id === release.id)).toBe(true);

    await http(f.owner, "PATCH", `/sources/${id}`, { deleteMissing: true });
    const del = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(del.body.run.counts).toMatchObject({ deleted: 1 });
    const { rows } = await pool.query("SELECT deleted_at FROM notes WHERE id = $1", [release.id]);
    expect(rows[0].deleted_at).not.toBeNull();
  });

  it("refuses private addresses at create and at run time, off-origin cursors and redirects", async () => {
    const f = await fixture();
    const privateApp = createApp(
      recordingAppDeps({ docWriter, sources: { fetch: fake.fetch, lookup: privateLookup } }).deps,
    );
    const res = await privateApp.fetch(
      new Request("http://local/api/sources", {
        method: "POST",
        headers: { authorization: `Bearer ${f.owner.token}`, "content-type": "application/json" },
        body: JSON.stringify(cloudBody(f.vault, f.imports)),
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("private_address");

    // Created while the host was public; it now resolves privately → the run is refused before any fetch.
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id;
    const runRes = await privateApp.fetch(
      new Request(`http://local/api/sources/${id}/run`, {
        method: "POST",
        headers: { authorization: `Bearer ${f.owner.token}` },
      }),
    );
    const run = (await runRes.json()).run;
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/^private_address/);
    expect(fake.calls).toEqual([]);

    fake.override = (u) =>
      u.includes("/pages")
        ? Response.json({ results: [], _links: { next: "https://elsewhere.example.net/wiki/api/v2/x" } })
        : null;
    const bad = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(bad.body.run.error).toMatch(/^bad_cursor/);
    expect(fake.calls.some((u) => u.includes("elsewhere"))).toBe(false);

    fake.override = () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    const redirected = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(redirected.body.run.error).toMatch(/^upstream_redirect/);
  });

  it("allows one run per source at a time", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id;
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey(id)]);
      const r = await http(f.owner, "POST", `/sources/${id}/run`);
      expect(r).toMatchObject({ status: 409, body: { code: "run_in_progress" } });
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey(id)]);
      holder.release();
    }
  });

  it("runs due scheduled sources from the tick", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports, { scheduleMinutes: 60 }));
    const id = created.body.source.id;
    const tick = await runSourcesTick({ docWriter, fetch: fake.fetch, lookup: publicLookup });
    expect(tick).toEqual({ ran: true, runs: 1 });
    const got = await http(f.owner, "GET", `/sources/${id}`);
    expect(got.body.source.lastRunStatus).toBe("succeeded");
    expect(new Date(got.body.source.nextRunAt).getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(got.body.runs[0].trigger).toBe("schedule");
    // Not due any more.
    expect(await runSourcesTick({ docWriter, fetch: fake.fetch, lookup: publicLookup })).toEqual({ ran: true, runs: 0 });
  });

  it("fails a run whose creator is no longer an owner or admin", async () => {
    const f = await fixture();
    const created = await http(f.admin, "POST", "/sources", cloudBody(f.vault, f.imports));
    await pool.query(`UPDATE member SET role = 'member' WHERE "userId" = $1`, [f.admin.userId]);
    const run = await http(f.owner, "POST", `/sources/${created.body.source.id}/run`);
    expect(run.body.run.error).toMatch(/^creator_not_admin/);
  });
});

describe("Confluence export upload", () => {
  async function exportSource(f: Awaited<ReturnType<typeof fixture>>) {
    const created = await http(f.owner, "POST", "/sources", {
      vaultId: f.vault,
      targetFolderId: f.imports,
      provider: "confluence_export",
      name: "Engineering export",
    });
    expect(created.status).toBe(201);
    expect(created.body.source).toMatchObject({ upload: true, hasSecret: false });
    return created.body.source.id as string;
  }

  it("imports an uploaded HTML export into the tree, then updates the same notes on a re-upload", async () => {
    const f = await fixture();
    const id = await exportSource(f);
    expect((await http(f.owner, "POST", `/sources/${id}/run`)).body.code).toBe("upload_required");
    const r = await http(f.owner, "POST", `/sources/${id}/upload`, undefined, sampleExportZip());
    expect(r.status).toBe(200);
    expect(r.body.run).toMatchObject({ status: "succeeded", counts: { created: 4 } });
    expect(r.body.run.report.gaps).toEqual({ attachment: 1 });
    const notes = await notesIn(f.vault);
    expect(notes.map((n) => n.rel_path)).toEqual([
      "Imports/Engineering Handbook.md",
      "Imports/Engineering Handbook/Onboarding.md",
      "Imports/Engineering Handbook/Onboarding/First Week.md",
      "Imports/Release Process.md",
    ]);
    const handbook = notes[0];
    const text = await docWriter.readContent(f.vault, handbook.id);
    expect(text).toContain('source: "confluence_export"');
    expect(text).toContain("[[Onboarding]]");
    expect(text).not.toContain("source_url");

    const again = await http(f.owner, "POST", `/sources/${id}/upload`, undefined, sampleExportZip());
    expect(again.body.run.counts).toMatchObject({ created: 0, unchanged: 4 });
    expect((await notesIn(f.vault)).map((n) => n.id)).toEqual(notes.map((n) => n.id));
  });

  it("caps the upload size (413) and rejects a non-zip (failed run, nothing written)", async () => {
    const f = await fixture();
    const id = await exportSource(f);
    const big = Buffer.alloc(65 * 1024, 1);
    const tooBig = await http(f.owner, "POST", `/sources/${id}/upload`, undefined, big);
    expect(tooBig).toMatchObject({ status: 413, body: { code: "upload_too_large" } });
    const junk = await http(f.owner, "POST", `/sources/${id}/upload`, undefined, Buffer.from("definitely not a zip"));
    expect(junk.body.run.status).toBe("failed");
    expect(junk.body.run.error).toMatch(/^invalid_export/);
    expect(await notesIn(f.vault)).toEqual([]);
    expect((await http(f.member, "POST", `/sources/${id}/upload`, undefined, sampleExportZip())).status).toBe(403);
  });
});
