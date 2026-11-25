import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Server } from "@hocuspocus/server";
import { createApp } from "../src/http/app.js";
import { createDocWriter } from "../src/mcp/doc-writer.js";
import type { SyncContext } from "../src/sync/hocuspocus.js";
import { lockKey, runSource } from "../src/sources/runner.js";
import { revisionOf } from "../src/mcp/doc-writer.js";
import { runSourcesTick } from "../src/sources/store.js";
import { MAX_ITEM_BYTES } from "../src/sources/types.js";
import { recordingAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedDeny,
  seedFolder,
  seedLock,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";
import type { DocWriter } from "../src/mcp/doc-writer.js";
import { ensurePersonalSpace } from "../src/registry/personal-space.js";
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

    // A source whose creator later loses write access: they can no longer
    // drive it (403), and a scheduled run fails, writing nothing.
    const ok = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    await seedDeny(f.org, "folder", f.imports, f.owner.userId);
    expect((await http(f.owner, "POST", `/sources/${ok.body.source.id}/run`)).body.code).toBe("no_write_access");
    const run = { body: { run: await runSource(ok.body.source.id, { trigger: "schedule", userId: null }, { docWriter, fetch: fake.fetch, lookup: publicLookup }) } };
    expect(run.body.run).toMatchObject({ status: "failed" });
    expect(run.body.run.error).toMatch(/^no_write_access/);
    expect(await notesIn(f.vault)).toEqual([]);
    // As its creator they still see it and can delete it — but, unable to
    // read the target, never its run reports.
    const seen = await http(f.owner, "GET", `/sources/${ok.body.source.id}`);
    expect(seen.status).toBe(200);
    expect(seen.body.runs).toEqual([expect.objectContaining({ report: null, reportRestricted: true })]);
    expect((await http(f.owner, "GET", `/sources/${ok.body.source.id}/runs`)).body.runs[0].report).toBeNull();
    expect((await http(f.owner, "DELETE", `/sources/${ok.body.source.id}`)).status).toBe(200);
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
    expect(text).toContain("[[Imports/Engineering Handbook/Onboarding|our onboarding guide]]");
    expect(text).toContain("[[Imports/Release Process|Release Process]]");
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
    expect(await docWriter.readContent(f.vault, handbook.id)).toContain("[[Imports/Release Checklist|Release Checklist]]");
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
    expect(await docWriter.readContent(f.vault, handbook.id)).toContain("[[Imports/Moved by hand|Release Process]]");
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
    expect(text).toContain("[[Imports/Engineering Handbook/Onboarding|Onboarding]]");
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

describe("fix round 1: token binding, destination gates, crash safety", () => {
  async function createAndRun(f: Awaited<ReturnType<typeof fixture>>, extra: Record<string, unknown> = {}) {
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports, extra));
    expect(created.status).toBe(201);
    const id = created.body.source.id as string;
    const run = await http(f.owner, "POST", `/sources/${id}/run`);
    return { id, run: run.body.run };
  }
  const byPath = async (vault: string, path: string) => (await notesIn(vault)).find((n) => n.rel_path === path);

  it("refuses to point a stored token at another host or account without re-entering it", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id;
    const host = await http(f.admin, "PATCH", `/sources/${id}`, { config: { baseUrl: "https://collector.example.net" } });
    expect(host).toMatchObject({ status: 400, body: { code: "secret_required" } });
    const email = await http(f.admin, "PATCH", `/sources/${id}`, { config: { email: "other@example.com" } });
    expect(email).toMatchObject({ status: 400, body: { code: "secret_required" } });
    // Nothing changed: the run still goes to the original host with the original account.
    await http(f.owner, "POST", `/sources/${id}/run`);
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((u) => u.startsWith(BASE))).toBe(true);
    // With a fresh token in the same PATCH it is allowed (and re-binds the creator).
    const ok = await http(f.admin, "PATCH", `/sources/${id}`, {
      config: { baseUrl: "https://wiki2.example.com", apiToken: "test-token-not-real-0002" },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.source).toMatchObject({ createdBy: f.admin.userId, config: { baseUrl: "https://wiki2.example.com" } });
    // A space-key change on the same host needs no token.
    expect((await http(f.admin, "PATCH", `/sources/${id}`, { config: { spaceKey: "OPS" } })).status).toBe(200);
  });

  it("no response carries the ciphertext or the column name", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id;
    const { rows } = await pool.query("SELECT secret_enc FROM sources WHERE id = $1", [id]);
    const cipher = rows[0].secret_enc.slice(3);
    for (const r of [created, await http(f.owner, "GET", `/sources/${id}`), await http(f.owner, "GET", `/sources?orgId=${f.org}`)]) {
      expect(r.text).not.toContain("secret_enc");
      expect(r.text).not.toContain("secretEnc");
      expect(r.text).not.toContain(cipher);
      expect(r.text).not.toContain(TOKEN);
    }
  });

  it("PATCH targetFolderId runs canCreateIn for the caller; toggling deleteMissing re-binds the creator", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id;
    const closed = await seedFolder(f.vault, null, "Closed", "Closed", f.owner.userId);
    await seedDeny(f.org, "folder", closed, f.admin.userId);
    const r = await http(f.admin, "PATCH", `/sources/${id}`, { targetFolderId: closed });
    expect(r).toMatchObject({ status: 403, body: { code: "no_write_access" } });
    const t = await http(f.admin, "PATCH", `/sources/${id}`, { deleteMissing: true });
    expect(t.body.source).toMatchObject({ deleteMissing: true, createdBy: f.admin.userId });
  });

  for (const kind of ["locked", "denied"] as const) {
    it(`gates every destination folder: a ${kind} subfolder gets nothing written`, async () => {
      const f = await fixture();
      const sub = await seedFolder(f.vault, f.imports, "Engineering Handbook", "Imports/Engineering Handbook", f.owner.userId);
      if (kind === "locked") await seedLock(f.org, "folder", sub, { type: "user", id: f.owner.userId });
      else await seedDeny(f.org, "folder", sub, f.owner.userId);
      const { run } = await createAndRun(f);
      expect(run.counts).toMatchObject({ created: 2, conflicts: 2 });
      expect(run.report.conflicts.map((c: any) => [c.externalId, c.reason]).sort()).toEqual([
        ["200", "no_write_access"],
        ["300", "no_write_access"],
      ]);
      expect((await notesIn(f.vault)).map((n) => n.rel_path)).toEqual([
        "Imports/Engineering Handbook.md",
        "Imports/Release Process.md",
      ]);
      const { rows } = await pool.query("SELECT 1 FROM folders WHERE lower(path) = lower($1)", [
        "Imports/Engineering Handbook/Onboarding",
      ]);
      expect(rows).toEqual([]);
      // The handbook's link to a refused page is plain text, not a dangling wikilink.
      const handbook = (await byPath(f.vault, "Imports/Engineering Handbook.md"))!;
      expect(await docWriter.readContent(f.vault, handbook.id)).not.toMatch(/\[\[[^\]]*Onboarding/);
    });
  }

  it("gates moves: a page re-parented upstream into a locked folder stays put, the move stays pending", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    const sub = (await pool.query("SELECT id FROM folders WHERE path = 'Imports/Engineering Handbook'")).rows[0].id;
    await seedLock(f.org, "folder", sub, { type: "user", id: f.owner.userId });
    fake.pages[3] = { ...fake.pages[3], parentId: "100" };
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    // The move is refused (and the notes already inside the locked folder cannot be updated either).
    expect(r.body.run.report.conflicts).toEqual(
      expect.arrayContaining([expect.objectContaining({ externalId: "400", reason: "no_write_access" })]),
    );
    expect((await notesIn(f.vault)).find((n) => n.id === release.id)!.rel_path).toBe("Imports/Release Process.md");
    const { rows } = await pool.query("SELECT planned_path FROM source_items WHERE doc_id = $1", [release.id]);
    expect(rows[0].planned_path).toBe("Imports/Release Process.md");
  });

  it("applies the managed-space move check: moving out is audited, moving in is allowed", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const sub = (await pool.query("SELECT id FROM folders WHERE path = 'Imports/Engineering Handbook'")).rows[0].id;
    await pool.query("INSERT INTO managed_folders (folder_id, org_id, created_by) VALUES ($1, $2, $3)", [sub, f.org, f.owner.userId]);
    const onboarding = (await byPath(f.vault, "Imports/Engineering Handbook/Onboarding.md"))!;
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    // Onboarding leaves the managed folder; Release Process moves into it.
    fake.pages[1] = { ...fake.pages[1], parentId: null };
    fake.pages[3] = { ...fake.pages[3], parentId: "100" };
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r.body.run.counts.moved).toBe(3);
    const notes = await notesIn(f.vault);
    expect(notes.find((n) => n.id === onboarding.id)!.rel_path).toBe("Imports/Onboarding.md");
    expect(notes.find((n) => n.id === release.id)!.rel_path).toBe("Imports/Engineering Handbook/Release Process.md");
    const { rows } = await pool.query(
      "SELECT doc_ids, outcome FROM egress_audit WHERE org_id = $1 AND action = 'move' ORDER BY id",
      [f.org],
    );
    // Onboarding and its child First Week leave the managed folder: two allowed, audited moves.
    // Release Process moving IN is not an egress and writes no row.
    expect(rows.map((x: any) => x.outcome)).toEqual(["allowed", "allowed"]);
    const first = (await notesIn(f.vault)).find((n) => n.rel_path === "Imports/Onboarding/First Week.md")!;
    expect(rows.flatMap((x: any) => x.doc_ids).sort()).toEqual([onboarding.id, first.id].sort());
  });

  it("keeps a blocked move pending (move_target_taken) and completes it once the path frees up", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    const blocker = await seedNote(f.vault, f.imports, "Imports/Release Checklist.md", f.member.userId);
    fake.pages[3] = { ...fake.pages[3], title: "Release Checklist", version: 2 };
    const r1 = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r1.body.run.report.conflicts).toEqual([expect.objectContaining({ externalId: "400", reason: "move_target_taken" })]);
    const { rows: p1 } = await pool.query("SELECT planned_path FROM source_items WHERE doc_id = $1", [release.id]);
    expect(p1[0].planned_path).toBe("Imports/Release Process.md");
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [blocker]);
    const r2 = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r2.body.run.counts.moved).toBe(1);
    expect((await notesIn(f.vault)).find((n) => n.id === release.id)!.rel_path).toBe("Imports/Release Checklist.md");
  });

  it("a content write that fails after the note row leaves a mapping, and the next run fills the SAME doc", async () => {
    const f = await fixture();
    let failFor: string | null = "Release Process";
    const flaky: DocWriter = {
      ...docWriter,
      async editContent(vaultId, docId, plan, actor, opts) {
        const { rows } = await pool.query("SELECT rel_path FROM notes WHERE id = $1", [docId]);
        if (failFor && rows[0]?.rel_path?.includes(failFor)) throw new Error("injected write failure");
        return docWriter.editContent(vaultId, docId, plan, actor, opts);
      },
    };
    const flakyApp = createApp(
      recordingAppDeps({ docWriter: flaky, sources: { fetch: fake.fetch, lookup: publicLookup } }).deps,
    );
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await flakyApp.fetch(
        new Request(`http://local/api${path}`, {
          method,
          headers: { authorization: `Bearer ${f.owner.token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return (await res.json()) as any;
    };
    const created = await call("POST", "/sources", cloudBody(f.vault, f.imports));
    const r1 = (await call("POST", `/sources/${created.source.id}/run`)).run;
    expect(r1).toMatchObject({ status: "partial", counts: { created: 3, failed: 1 } });
    const half = (await byPath(f.vault, "Imports/Release Process.md"))!;
    const { rows: m } = await pool.query("SELECT doc_id FROM source_items WHERE external_id = '400'");
    expect(m[0].doc_id).toBe(half.id);
    failFor = null;
    const r2 = (await call("POST", `/sources/${created.source.id}/run`)).run;
    expect(r2).toMatchObject({ status: "succeeded", counts: { created: 0, updated: 1, conflicts: 0 } });
    expect((await notesIn(f.vault)).length).toBe(4);
    expect(await docWriter.readContent(f.vault, half.id)).toContain("Releases go out on *Tuesdays*.");
  });

  it("checks edit access per note on update", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    await seedDeny(f.org, "file", release.id, f.owner.userId);
    fake.pages[3] = { ...fake.pages[3], version: 2, body: "<p>New text.</p>" };
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r.body.run.report.conflicts).toEqual([expect.objectContaining({ externalId: "400", reason: "no_write_access" })]);
    expect(await docWriter.readContent(f.vault, release.id)).not.toContain("New text.");
  });

  it("deleteMissing deletes only untouched notes; a note deleted in Noam stays deleted", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f, { deleteMissing: true });
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    const first = (await byPath(f.vault, "Imports/Engineering Handbook/Onboarding/First Week.md"))!;
    await docWriter.appendContent(f.vault, release.id, "\nlocal\n", { userId: f.member.userId });
    fake.pages.splice(3, 1);
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r.body.run.counts).toMatchObject({ deleted: 0, missing: 1 });
    expect(r.body.run.report.missing).toEqual([expect.objectContaining({ externalId: "400", reason: "edited_in_noam" })]);
    expect((await notesIn(f.vault)).some((n) => n.id === release.id)).toBe(true);

    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [first.id]);
    const r2 = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r2.body.run.counts).toMatchObject({ skipped: 1, created: 0 });
    const { rows } = await pool.query("SELECT deleted_at FROM notes WHERE id = $1", [first.id]);
    expect(rows[0].deleted_at).not.toBeNull();
    expect((await notesIn(f.vault)).filter((n) => n.rel_path.includes("First Week"))).toEqual([]);
  });

  it("stores only fixed error text, never raw upstream detail", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    fake.override = () => {
      throw new Error("connect ECONNREFUSED 10.9.8.7:443 secret-internal-host");
    };
    const r = await http(f.owner, "POST", `/sources/${created.body.source.id}/run`);
    expect(r.body.run.error).toBe("upstream_unreachable: Could not reach the source");
    const got = await http(f.owner, "GET", `/sources/${created.body.source.id}`);
    expect(got.text).not.toContain("secret-internal-host");
  });

  it("never writes into or moves notes into someone's personal space", async () => {
    const f = await fixture();
    const ps = await ensurePersonalSpace(f.vault, f.org, f.member.userId);
    if (!ps.ok) throw new Error("personal space");
    // As a target: refused for the owner/admin creating the source.
    const asTarget = await http(f.owner, "POST", "/sources", cloudBody(f.vault, ps.folderId));
    expect(asTarget).toMatchObject({ status: 403, body: { code: "no_write_access" } });

    // As a destination below the target (a personal folder sitting where a page's children go).
    await pool.query(
      "UPDATE folders SET parent_id = $2, name = 'Private Corner', path = 'Imports/Private Corner' WHERE id = $1",
      [ps.folderId, f.imports],
    );
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id;
    await http(f.owner, "POST", `/sources/${id}/run`);
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    fake.pages.push({ id: "500", title: "Private Corner", parentId: null, version: 1, body: "<p>Corner</p>" });
    fake.pages.push({ id: "600", title: "Inside", parentId: "500", version: 1, body: "<p>Inside</p>" });
    fake.pages[3] = { ...fake.pages[3], parentId: "500" };
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r.body.run.report.conflicts.map((c: any) => [c.externalId, c.reason]).sort()).toEqual([
      ["400", "no_write_access"],
      ["600", "no_write_access"],
    ]);
    const { rows } = await pool.query(
      "SELECT rel_path FROM notes WHERE folder_id = $1 AND deleted_at IS NULL",
      [ps.folderId],
    );
    expect(rows).toEqual([]);
    expect((await notesIn(f.vault)).find((n) => n.id === release.id)!.rel_path).toBe("Imports/Release Process.md");
    expect((await byPath(f.vault, "Imports/Private Corner.md"))).toBeDefined();
  });
});

describe("fix round 2", () => {
  async function createAndRun(f: Awaited<ReturnType<typeof fixture>>) {
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id as string;
    const run = await http(f.owner, "POST", `/sources/${id}/run`);
    return { id, run: run.body.run };
  }
  const byPath = async (vault: string, path: string) => (await notesIn(vault)).find((n) => n.rel_path === path);

  it("never clobbers a human edit made between the note's commit and its first content write", async () => {
    const f = await fixture();
    const typing: DocWriter = {
      ...docWriter,
      async editContent(vaultId, docId, plan, actor, opts) {
        const { rows } = await pool.query("SELECT rel_path FROM notes WHERE id = $1", [docId]);
        if (rows[0]?.rel_path === "Imports/Release Process.md" && (await docWriter.readContent(vaultId, docId)) === "") {
          await docWriter.appendContent(vaultId, docId, "typed by a person\n", { userId: f.member.userId });
        }
        return docWriter.editContent(vaultId, docId, plan, actor, opts);
      },
    };
    const typingApp = createApp(
      recordingAppDeps({ docWriter: typing, sources: { fetch: fake.fetch, lookup: publicLookup } }).deps,
    );
    const call = async (method: string, path: string, body?: unknown) =>
      (await (
        await typingApp.fetch(
          new Request(`http://local/api${path}`, {
            method,
            headers: { authorization: `Bearer ${f.owner.token}`, "content-type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        )
      ).json()) as any;
    const created = await call("POST", "/sources", cloudBody(f.vault, f.imports));
    const run = (await call("POST", `/sources/${created.source.id}/run`)).run;
    expect(run.counts).toMatchObject({ created: 3, conflicts: 1 });
    expect(run.report.conflicts).toEqual([expect.objectContaining({ externalId: "400", reason: "edited_in_noam" })]);
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    const text = await docWriter.readContent(f.vault, release.id);
    expect(text).toBe("typed by a person\n");
  });

  it("a crash after the write and before the bookkeeping does not leave a permanent conflict", async () => {
    const f = await fixture();
    const { id } = await createAndRun(f);
    const release = (await byPath(f.vault, "Imports/Release Process.md"))!;
    // As if the process died after the content write: the mapping still says "empty, not written".
    await pool.query(
      "UPDATE source_items SET content_hash = '', last_revision = $2 WHERE doc_id = $1",
      [release.id, revisionOf("")],
    );
    const r = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(r.body.run.counts.conflicts).toBe(0);
    const text = await docWriter.readContent(f.vault, release.id);
    const { rows } = await pool.query("SELECT last_revision FROM source_items WHERE doc_id = $1", [release.id]);
    expect(rows[0].last_revision).toBe(revisionOf(text));
    const again = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(again.body.run.counts).toMatchObject({ unchanged: 4, conflicts: 0, updated: 0 });
  });

  it("skips a page over the 2 MB body cap without creating a note", async () => {
    expect(MAX_ITEM_BYTES).toBe(2 * 1024 * 1024);
    const f = await fixture();
    // One byte over: "<p>" + "</p>" is 7.
    fake.pages[3] = { ...fake.pages[3], body: "<p>" + "x".repeat(MAX_ITEM_BYTES - 6) + "</p>" };
    const { run } = await createAndRun(f);
    expect(run).toMatchObject({ status: "partial", counts: { created: 3, failed: 1 } });
    expect(run.report.failures).toEqual([expect.objectContaining({ externalId: "400", reason: "page_too_large" })]);
    expect(await byPath(f.vault, "Imports/Release Process.md")).toBeUndefined();
  });

  it("links by vault path, so a same-named note elsewhere cannot capture the link", async () => {
    const f = await fixture();
    await seedNote(f.vault, null, "Onboarding.md", f.member.userId);
    await createAndRun(f);
    const handbook = (await byPath(f.vault, "Imports/Engineering Handbook.md"))!;
    const text = await docWriter.readContent(f.vault, handbook.id);
    expect(text).toContain("[[Imports/Engineering Handbook/Onboarding|our onboarding guide]]");
    expect(text).not.toMatch(/\[\[Onboarding[|\]]/);
  });
});

describe("fix round 3: managing a source needs access to its destination", () => {
  /** Every /sources/:id action, plus the list, as `who`. */
  async function probe(who: TestUser, org: string, id: string, upload: boolean) {
    const list = await http(who, "GET", `/sources?orgId=${org}`);
    return {
      listed: (list.body.sources as any[]).some((s) => s.id === id),
      get: await http(who, "GET", `/sources/${id}`),
      runs: await http(who, "GET", `/sources/${id}/runs`),
      run: upload
        ? await http(who, "POST", `/sources/${id}/upload`, undefined, sampleExportZip())
        : await http(who, "POST", `/sources/${id}/run`),
      patch: await http(who, "PATCH", `/sources/${id}`, { name: "Renamed by someone else" }),
      del: await http(who, "DELETE", `/sources/${id}`),
    };
  }
  function expectHidden(p: Awaited<ReturnType<typeof probe>>) {
    expect(p.listed).toBe(false);
    for (const r of [p.get, p.runs, p.run, p.patch, p.del]) {
      expect(r).toMatchObject({ status: 404, body: { code: "not_found" } });
      expect(r.text).not.toContain("Engineering Handbook");
    }
  }

  it("hides a source aimed at an admin's personal space from every other admin", async () => {
    const f = await fixture();
    const adminB = await signUp(`admin-b-${randomUUID()}@example.com`);
    await seedMember(f.org, adminB.userId, "admin");
    const ps = await ensurePersonalSpace(f.vault, f.org, f.admin.userId);
    if (!ps.ok) throw new Error("personal space");

    const cloud = await http(f.admin, "POST", "/sources", cloudBody(f.vault, ps.folderId));
    expect(cloud.status).toBe(201);
    const cloudId = cloud.body.source.id as string;
    expect((await http(f.admin, "POST", `/sources/${cloudId}/run`)).body.run.counts.created).toBe(4);
    const exp = await http(f.admin, "POST", "/sources", {
      vaultId: f.vault,
      targetFolderId: ps.folderId,
      provider: "confluence_export",
      name: "Private export",
    });
    expect(exp.status).toBe(201);
    const expId = exp.body.source.id as string;
    const before = (await notesIn(f.vault)).length;

    for (const other of [adminB, f.owner]) {
      expectHidden(await probe(other, f.org, cloudId, false));
      expectHidden(await probe(other, f.org, expId, true));
    }
    // Nothing ran, nothing was written, nothing was renamed or deleted.
    expect((await notesIn(f.vault)).length).toBe(before);
    const { rows } = await pool.query("SELECT name FROM sources WHERE id = ANY($1) ORDER BY name", [[cloudId, expId]]);
    expect(rows.map((r: any) => r.name)).toEqual(["Engineering space", "Private export"]);
    const { rows: runs } = await pool.query("SELECT count(*)::int AS n FROM source_runs WHERE source_id = ANY($1)", [[cloudId, expId]]);
    expect(runs[0].n).toBe(1);

    // The creator keeps full use of both.
    const mine = await http(f.admin, "GET", `/sources?orgId=${f.org}`);
    expect(mine.body.sources.map((s: any) => s.id).sort()).toEqual([cloudId, expId].sort());
    expect((await http(f.admin, "GET", `/sources/${cloudId}`)).body).toMatchObject({ itemCount: 4 });
    expect((await http(f.admin, "GET", `/sources/${cloudId}/runs`)).body.runs).toHaveLength(1);
    expect((await http(f.admin, "POST", `/sources/${expId}/upload`, undefined, sampleExportZip())).body.run.counts.created).toBe(4);
    expect((await http(f.admin, "PATCH", `/sources/${cloudId}`, { name: "Mine" })).status).toBe(200);
  });

  it("hides a source whose target folder denies the caller, and serves admins who can reach it", async () => {
    const f = await fixture();
    const adminB = await signUp(`admin-b-${randomUUID()}@example.com`);
    await seedMember(f.org, adminB.userId, "admin");
    const restricted = await seedFolder(f.vault, null, "Restricted", "Restricted", f.owner.userId);
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, restricted));
    const id = created.body.source.id as string;
    expect((await http(f.owner, "POST", `/sources/${id}/run`)).body.run.counts.created).toBe(4);
    await seedDeny(f.org, "folder", restricted, adminB.userId);

    expectHidden(await probe(adminB, f.org, id, false));

    // An admin with access (f.admin, no deny) still manages it, as does the creator.
    expect((await http(f.admin, "GET", `/sources?orgId=${f.org}`)).body.sources.map((s: any) => s.id)).toEqual([id]);
    expect((await http(f.admin, "GET", `/sources/${id}`)).body).toMatchObject({ itemCount: 4 });
    expect((await http(f.admin, "GET", `/sources/${id}/runs`)).body.runs).toHaveLength(1);
    expect((await http(f.admin, "POST", `/sources/${id}/run`)).body.run.status).toBe("succeeded");
    expect((await http(f.owner, "PATCH", `/sources/${id}`, { name: "Still mine" })).status).toBe(200);
    expect((await http(f.owner, "DELETE", `/sources/${id}`)).status).toBe(200);
  });
});

describe("hardening: Read-only posture and report redaction", () => {
  async function setPosture(org: string, permission: "view" | "edit") {
    await pool.query(
      `UPDATE shares SET permission = $2
        WHERE resource_type = 'vault' AND resource_id = $1 AND principal_type = 'org'`,
      [org, permission],
    );
  }

  it("under a Read-only vault the creator and other admins still see and delete the source, but cannot drive it", async () => {
    const f = await fixture();
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id as string;
    expect((await http(f.owner, "POST", `/sources/${id}/run`)).body.run.counts.created).toBe(4);
    await setPosture(f.org, "view");

    for (const who of [f.owner, f.admin]) {
      const list = await http(who, "GET", `/sources?orgId=${f.org}`);
      expect(list.body.sources.map((s: any) => s.id)).toEqual([id]);
      const one = await http(who, "GET", `/sources/${id}`);
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({ itemCount: 4, source: { id } });
      // Everyone can read the target under Read-only, so reports are whole.
      expect(one.body.runs[0].report).toMatchObject({ conflicts: [], failures: [] });
      expect((await http(who, "GET", `/sources/${id}/runs`)).body.runs).toHaveLength(1);
      // Run, upload and PATCH stay gated on canCreateIn.
      expect(await http(who, "POST", `/sources/${id}/run`)).toMatchObject({ status: 403, body: { code: "no_write_access" } });
      expect(await http(who, "PATCH", `/sources/${id}`, { name: "Nope" })).toMatchObject({
        status: 403,
        body: { code: "no_write_access" },
      });
    }
    // Members stay out, whatever the posture.
    expect((await http(f.member, "GET", `/sources/${id}`)).status).toBe(403);
    const { rows: runs } = await pool.query("SELECT count(*)::int AS n FROM source_runs WHERE source_id = $1", [id]);
    expect(runs[0].n).toBe(1);
    expect((await http(f.owner, "DELETE", `/sources/${id}`)).status).toBe(200);
    expect((await http(f.owner, "GET", `/sources/${id}`)).status).toBe(404);
  });

  it("an export source under Read-only refuses the upload but can be deleted by its creator", async () => {
    const f = await fixture();
    const exp = await http(f.admin, "POST", "/sources", {
      vaultId: f.vault,
      targetFolderId: f.imports,
      provider: "confluence_export",
      name: "Export",
    });
    const id = exp.body.source.id as string;
    await setPosture(f.org, "view");
    expect(await http(f.admin, "POST", `/sources/${id}/upload`, undefined, sampleExportZip())).toMatchObject({
      status: 403,
      body: { code: "no_write_access" },
    });
    expect((await notesIn(f.vault)).length).toBe(0);
    expect((await http(f.admin, "DELETE", `/sources/${id}`)).status).toBe(200);
  });

  it("redacts report entries naming notes the viewer cannot read", async () => {
    const f = await fixture();
    const adminB = await signUp(`admin-b-${randomUUID()}@example.com`);
    await seedMember(f.org, adminB.userId, "admin");
    const created = await http(f.owner, "POST", "/sources", cloudBody(f.vault, f.imports));
    const id = created.body.source.id as string;
    expect((await http(f.owner, "POST", `/sources/${id}/run`)).body.run.counts.created).toBe(4);
    const notes = await notesIn(f.vault);
    const firstWeek = notes.find((n) => n.rel_path.endsWith("/First Week.md"))!;
    const release = notes.find((n) => n.rel_path === "Imports/Release Process.md")!;

    // Conflicts with a docId: one hidden from adminB (First Week), one not (Release Process).
    await docWriter.appendContent(f.vault, firstWeek.id, "\nLocal.\n", { userId: f.owner.userId });
    await docWriter.appendContent(f.vault, release.id, "\nLocal.\n", { userId: f.owner.userId });
    fake.pages[2] = { ...fake.pages[2], version: 2, body: "<p>Week one, revised.</p>" };
    fake.pages[3] = { ...fake.pages[3], version: 2, body: "<p>Release, revised.</p>" };
    // A failure on a mapped page that is hidden (Onboarding), and one for a
    // page that never landed in Noam (kept: it names only upstream data).
    fake.pages[1] = { ...fake.pages[1], version: 2, body: "<p>" + "x".repeat(MAX_ITEM_BYTES) + "</p>" };
    fake.pages.push({ id: "500", title: "Huge New Page", parentId: null, version: 1, body: "<p>" + "y".repeat(MAX_ITEM_BYTES) + "</p>" });
    const { rows: hb } = await pool.query("SELECT id FROM folders WHERE vault_id = $1 AND path = $2", [
      f.vault,
      "Imports/Engineering Handbook",
    ]);
    await seedDeny(f.org, "folder", hb[0].id, adminB.userId);

    const full = await http(f.owner, "POST", `/sources/${id}/run`);
    expect(full.body.run.report.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ externalId: "300", title: "First Week", docId: firstWeek.id, reason: "edited_in_noam" }),
        expect.objectContaining({ externalId: "400", title: "Release Process", docId: release.id }),
      ]),
    );
    expect(full.body.run.report.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ externalId: "200", title: "Onboarding", reason: "page_too_large" }),
        expect.objectContaining({ externalId: "500", title: "Huge New Page", reason: "page_too_large" }),
      ]),
    );
    const onboarding = notes.find((n) => n.rel_path.endsWith("/Onboarding.md"))!;
    expect(full.body.run.report.failures).toEqual(
      expect.arrayContaining([expect.objectContaining({ externalId: "200", docId: onboarding.id })]),
    );

    const check = (report: any, text: string) => {
      expect(report.conflicts).toEqual(
        expect.arrayContaining([
          { externalId: "300", reason: "edited_in_noam", restricted: true },
          expect.objectContaining({ externalId: "400", title: "Release Process", docId: release.id }),
        ]),
      );
      expect(report.failures).toEqual(
        expect.arrayContaining([
          { externalId: "200", reason: "page_too_large", restricted: true },
          expect.objectContaining({ externalId: "500", title: "Huge New Page" }),
        ]),
      );
      expect(text).not.toContain("First Week");
      expect(text).not.toContain(firstWeek.id);
      expect(text).not.toContain('"Onboarding"');
    };
    const one = await http(adminB, "GET", `/sources/${id}`);
    check(one.body.runs[0].report, one.text);
    const runs = await http(adminB, "GET", `/sources/${id}/runs`);
    check(runs.body.runs[0].report, runs.text);
    // adminB can still create in the target, so may run it: that answer is redacted too.
    const mine = await http(adminB, "POST", `/sources/${id}/run`);
    expect(mine.status).toBe(200);
    check(mine.body.run.report, mine.text);
    // The stored report is untouched: the owner still sees every name.
    const owner = await http(f.owner, "GET", `/sources/${id}/runs`);
    expect(owner.text).toContain("First Week");

    // Once the mapping is gone (the page left the source), the old report is
    // still redacted, because the failure carries the note's docId itself.
    await pool.query("DELETE FROM source_items WHERE source_id = $1", [id]);
    const later = await http(adminB, "GET", `/sources/${id}/runs`);
    expect(later.body.runs.length).toBeGreaterThanOrEqual(2);
    for (const r of later.body.runs.filter((r: any) => r.report?.failures?.length)) {
      expect(r.report.failures).toEqual(
        expect.arrayContaining([{ externalId: "200", reason: "page_too_large", restricted: true }]),
      );
    }
    expect(later.text).not.toContain('"Onboarding"');
    expect(later.text).not.toContain("First Week");
  });
});
