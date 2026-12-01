import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { canReadAttachment, filterReadableBlobs, isEmbeddedInVault } from "../src/permissions/http-gates.js";
import { listPublishedReadableDocsInVault, listReadableDocsInVault } from "../src/permissions/vault-docs.js";
import { testAppDeps } from "./helpers/app.js";
import { signUp, type TestUser } from "./helpers/auth.js";
import { pool, resetDb } from "./helpers/db.js";
import {
  seedDeny,
  seedFolder,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedOrg,
  seedShare,
  seedUser,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * Attachments of knowledge base pages for PUBLISHED-ONLY readers. Such a page
 * is capped out of the reader's live readable set (`knowledge/base.ts`), so the
 * attachment gates (`permissions/http-gates.ts`) used to treat it as hidden:
 * a vault-wide reader had every image its DRAFT embeds withheld, and a scoped
 * reader had no readable note granting any of them. Now the page's CURRENT
 * approval (the newest `note_approvals` row) grants what it embeds, and
 * nothing else: the draft, superseded approvals and pages the reader cannot
 * read at all grant nothing.
 *
 * Both postures are run: "vault-wide" is a Read-only workspace (org-wide
 * `view`), "scoped" a never-shared one where the reader holds `view` on the
 * knowledge base folder by name. In both the editor writes drafts there.
 */

const app = createApp(testAppDeps());

async function get(user: TestUser, path: string) {
  return app.fetch(new Request(`http://local${path}`, { headers: { authorization: `Bearer ${user.token}` } }));
}

async function seedIndex(vaultId: string, docId: string, content: string): Promise<void> {
  await pool.query(
    `INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $1, $3)
     ON CONFLICT (doc_id) DO UPDATE SET content = EXCLUDED.content`,
    [docId, vaultId, content],
  );
}

async function seedApproval(vaultId: string, docId: string, content: string, by: string): Promise<void> {
  await pool.query(
    `INSERT INTO note_approvals (doc_id, vault_id, revision, content, approved_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [docId, vaultId, createHash("sha256").update(content).digest("hex"), content, by],
  );
}

/** A stored attachment; returns its id. */
async function seedBlob(vaultId: string, orgId: string, relPath: string): Promise<string> {
  const id = randomUUID();
  const bytes = Buffer.from(`bytes of ${relPath}`);
  await pool.query(
    `INSERT INTO blobs (id, vault_id, org_id, sha256, size, mime, data, rel_path, filename)
     VALUES ($1, $2, $3, $4, $5, 'image/png', $6, $7, $8)`,
    [id, vaultId, orgId, createHash("sha256").update(bytes).digest("hex"), bytes.byteLength, bytes, relPath, relPath.split("/").pop()],
  );
  return id;
}

const P = {
  pubCover: "attachments/cover-published.png",
  pubInline: "attachments/Q3 chart.png", // embedded URL-encoded
  pubWiki: "attachments/diagram.png", // embedded as ![[…]]
  keptByPublished: "attachments/dropped-from-draft.png",
  draftCover: "attachments/cover-draft.png",
  draftInline: "attachments/draft-only.png",
  superseded: "attachments/old-version.png",
  unapproved: "attachments/unapproved.png",
  denied: "attachments/denied-published.png",
} as const;

const OLD_APPROVAL = `---\nnoam_presentation_version: 1\nnoam_cover: ${P.pubCover}\n---\n# Rules\n\n![](${P.superseded})\n`;
const PUBLISHED = [
  "---",
  "noam_presentation_version: 1",
  `noam_cover: ${P.pubCover}`,
  "---",
  "# Rules",
  "",
  "![](attachments/Q3%20chart.png)",
  "",
  `![[${P.pubWiki}]]`,
  "",
  `![](${P.keptByPublished})`,
  "",
].join("\n");
// The draft moved on: a new cover, a new image, the old-version image back in,
// and one published image dropped.
const DRAFT = [
  "---",
  "noam_presentation_version: 1",
  `noam_cover: ${P.draftCover}`,
  "---",
  "# Rules",
  "",
  "![](attachments/Q3%20chart.png)",
  "",
  `![[${P.pubWiki}]]`,
  "",
  `![](${P.draftInline}) ![](${P.superseded})`,
  "",
].join("\n");

type Mode = "vault-wide" | "scoped";

async function fixture(mode: Mode) {
  const owner = await signUp(`owner-${randomUUID()}@kbatt.test`);
  const editor = await signUp(`editor-${randomUUID()}@kbatt.test`);
  const reader = await signUp(`reader-${randomUUID()}@kbatt.test`);
  const org = await seedOrg("KB Att Co", `kbatt-${randomUUID()}`);
  await seedMember(org, owner.userId, "owner");
  await seedMember(org, editor.userId, "member");
  await seedMember(org, reader.userId, "member");
  if (mode === "vault-wide") await seedVaultGrant(org, "view");
  const vault = await seedVault(org);
  const kb = await seedFolder(vault, null, "Knowledge base", "Knowledge base");
  await pool.query(
    "INSERT INTO knowledge_bases (folder_id, org_id, vault_id, created_by) VALUES ($1, $2, $3, $4)",
    [kb, org, vault, owner.userId],
  );
  await seedShare(org, "folder", kb, editor.userId, "edit");
  if (mode === "scoped") await seedShare(org, "folder", kb, reader.userId, "view");

  // The published page: two approvals (the older one superseded), a newer draft.
  const page = await seedNote(vault, kb, "Knowledge base/Rules.md", editor.userId);
  await seedApproval(vault, page, OLD_APPROVAL, owner.userId);
  await seedApproval(vault, page, PUBLISHED, owner.userId);
  await seedIndex(vault, page, DRAFT);
  // A page never approved.
  const draftPage = await seedNote(vault, kb, "Knowledge base/Draft.md", editor.userId);
  await seedIndex(vault, draftPage, `---\nnoam_cover: ${P.unapproved}\n---\n![](${P.unapproved})\n`);
  // A published page hidden from the reader: its approval still shows an image
  // its draft dropped.
  const deniedPage = await seedNote(vault, kb, "Knowledge base/Secret.md", editor.userId);
  await seedApproval(vault, deniedPage, `![](${P.denied})\n`, owner.userId);
  await seedIndex(vault, deniedPage, "image removed\n");
  await seedDeny(org, "file", deniedPage, reader.userId);

  const blobs: Record<string, string> = {};
  for (const p of Object.values(P)) blobs[p] = await seedBlob(vault, org, p);
  return { owner, editor, reader, org, vault, page, draftPage, deniedPage, blobs };
}

const READER_SEES = [P.pubCover, P.pubInline, P.pubWiki, P.keptByPublished];
const READER_NEVER = [P.draftCover, P.draftInline, P.superseded, P.unapproved, P.denied];

beforeEach(async () => {
  await resetDb();
});
afterAll(async () => {
  await pool.end();
});

describe.each<Mode>(["vault-wide", "scoped"])("published-only knowledge base reader (%s)", (mode) => {
  it("the fixture really makes the reader published-only on the page, and denied the secret one", async () => {
    const f = await fixture(mode);
    const live = await listReadableDocsInVault(f.reader.userId, f.vault);
    const published = await listPublishedReadableDocsInVault(f.reader.userId, f.vault);
    expect(live.has(f.page)).toBe(false);
    expect(published.has(f.page)).toBe(true);
    expect(published.has(f.draftPage)).toBe(true);
    expect(published.has(f.deniedPage)).toBe(false);
    expect((await listReadableDocsInVault(f.editor.userId, f.vault)).has(f.page)).toBe(true);
  });

  it("lists and serves exactly the current approval's cover and inline images", async () => {
    const f = await fixture(mode);
    const list = await get(f.reader, `/api/vaults/${f.vault}/blobs`);
    expect(list.status).toBe(200);
    const listed = ((await list.json()) as { blobs: { relPath?: string; rel_path?: string }[] }).blobs
      .map((b) => b.relPath ?? b.rel_path)
      .sort();
    expect(listed).toEqual([...READER_SEES].sort());

    for (const p of READER_SEES) {
      const res = await get(f.reader, `/api/blobs/${f.blobs[p]}`);
      expect(res.status, p).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).toString()).toBe(`bytes of ${p}`);
      expect(await canReadAttachment(f.reader.userId, f.vault, p), p).toBe(true);
    }
    for (const p of READER_NEVER) {
      expect((await get(f.reader, `/api/blobs/${f.blobs[p]}`)).status, p).toBe(403);
      expect(await canReadAttachment(f.reader.userId, f.vault, p), p).toBe(false);
    }
  });

  it("a newer approval moves the reader's images with it", async () => {
    const f = await fixture(mode);
    // Publish the draft: its images become the reader's, the old cover goes.
    await seedApproval(f.vault, f.page, DRAFT, f.owner.userId);
    const out = await filterReadableBlobs(f.reader.userId, f.vault, Object.values(P).map((rel_path) => ({ rel_path })));
    // The old cover and the dropped image are now embedded by no text at all:
    // orphans, which only a vault-wide reader sees (as before this change).
    const orphans = mode === "vault-wide" ? [P.pubCover, P.keptByPublished] : [];
    expect(out.map((b) => b.rel_path).sort()).toEqual(
      [P.draftCover, P.draftInline, P.pubInline, P.pubWiki, P.superseded, ...orphans].sort(),
    );
    expect(await canReadAttachment(f.reader.userId, f.vault, P.pubCover)).toBe(mode === "vault-wide");
    // Still hidden: the never-approved page's draft and the denied page.
    expect(await canReadAttachment(f.reader.userId, f.vault, P.unapproved)).toBe(false);
    expect(await canReadAttachment(f.reader.userId, f.vault, P.denied)).toBe(false);
  });

  it("a superseded approval grants nothing, even when nothing else embeds the image", async () => {
    const f = await fixture(mode);
    await seedIndex(f.vault, f.page, PUBLISHED); // the draft no longer names old-version.png
    // Scoped: nothing grants it. Vault-wide: an image no text embeds is an
    // orphan, which vault-wide readers have always seen (attachment sync).
    expect(await canReadAttachment(f.reader.userId, f.vault, P.superseded)).toBe(mode === "vault-wide");
  });

  it("writers still see the draft's images", async () => {
    const f = await fixture(mode);
    for (const p of [P.draftCover, P.draftInline, P.pubCover, P.unapproved]) {
      expect(await canReadAttachment(f.editor.userId, f.vault, p), p).toBe(true);
    }
    const listed = await filterReadableBlobs(f.editor.userId, f.vault, Object.values(P).map((rel_path) => ({ rel_path })));
    expect(listed.map((b) => b.rel_path)).toEqual(expect.arrayContaining([P.draftCover, P.draftInline, P.unapproved]));
    if (mode === "vault-wide") {
      // An owner reads every draft in a Read-only workspace.
      for (const p of [P.draftCover, P.draftInline, P.unapproved, P.denied]) {
        expect(await canReadAttachment(f.owner.userId, f.vault, p), p).toBe(true);
      }
    }
  });
});

describe("isEmbeddedInVault", () => {
  it("counts a live page's current approval, so adopting a new path never breaks a published image", async () => {
    const f = await fixture("vault-wide");
    expect(await isEmbeddedInVault(f.vault, P.keptByPublished)).toBe(true); // only in the approval
    expect(await isEmbeddedInVault(f.vault, P.denied)).toBe(true); // a hidden page's approval still counts
    expect(await isEmbeddedInVault(f.vault, "attachments/nowhere.png")).toBe(false);
    await pool.query("UPDATE notes SET deleted_at = now() WHERE id = $1", [f.page]);
    expect(await isEmbeddedInVault(f.vault, P.keptByPublished)).toBe(false);
  });
});

/** Blob paths `userId` gets from the list route, sorted. */
async function listed(user: TestUser, vault: string): Promise<string[]> {
  const res = await get(user, `/api/vaults/${vault}/blobs`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { blobs: { relPath?: string; rel_path?: string }[] }).blobs
    .map((b) => (b.relPath ?? b.rel_path)!)
    .sort();
}

describe.each<Mode>(["vault-wide", "scoped"])("what counts as naming a path (%s)", (mode) => {
  it("a published path that only STARTS with a draft-only path grants nothing for it", async () => {
    const f = await fixture(mode);
    const short = "attachments/cover.png";
    const long1 = "attachments/cover.png.webp";
    const long2 = "attachments/cover.png-v2.png";
    await seedApproval(f.vault, f.page, `---\nnoam_cover: ${long1}\n---\n![](${long2})\n`, f.owner.userId);
    await seedIndex(f.vault, f.page, `---\nnoam_cover: ${short}\n---\n![](${long2})\n`);
    const ids = { short: await seedBlob(f.vault, f.org, short), long1: await seedBlob(f.vault, f.org, long1) };
    await seedBlob(f.vault, f.org, long2);

    const got = await listed(f.reader, f.vault);
    expect(got).toEqual(expect.arrayContaining([long1, long2]));
    expect(got).not.toContain(short);
    expect((await get(f.reader, `/api/blobs/${ids.short}`)).status).toBe(403);
    expect((await get(f.reader, `/api/blobs/${ids.long1}`)).status).toBe(200);
    // The writer reads the draft, which names the short path whole.
    expect(await canReadAttachment(f.editor.userId, f.vault, short)).toBe(true);
  });

  it("a page-relative image in the published version is the reader's; a draft-only one is not", async () => {
    const f = await fixture(mode);
    const office = await seedFolder(f.vault, (await pool.query("SELECT folder_id FROM notes WHERE id = $1", [f.page])).rows[0].folder_id, "Office", "Knowledge base/Office");
    const guide = await seedNote(f.vault, office, "Knowledge base/Office/Guide.md", f.editor.userId);
    await seedApproval(f.vault, guide, "![Floor plan](./floor%20plan.png)\n\n![[maps/site.png|400]]\n", f.owner.userId);
    await seedIndex(f.vault, guide, "![Floor plan](./floor%20plan.png)\n\n![](./draft-plan.png)\n");
    const plan = "Knowledge base/Office/floor plan.png";
    const site = "Knowledge base/Office/maps/site.png";
    const draft = "Knowledge base/Office/draft-plan.png";
    const ids = { plan: await seedBlob(f.vault, f.org, plan), draft: await seedBlob(f.vault, f.org, draft) };
    await seedBlob(f.vault, f.org, site);
    // The same file name elsewhere is a different file: never granted by these.
    const elsewhere = await seedBlob(f.vault, f.org, "Pages/floor plan.png");

    const got = await listed(f.reader, f.vault);
    expect(got).toEqual(expect.arrayContaining([plan, site]));
    expect(got).not.toContain(draft);
    expect((await get(f.reader, `/api/blobs/${ids.plan}`)).status).toBe(200);
    expect((await get(f.reader, `/api/blobs/${ids.draft}`)).status).toBe(403);
    expect(await canReadAttachment(f.editor.userId, f.vault, draft)).toBe(true);
    if (mode === "scoped") expect((await get(f.reader, `/api/blobs/${elsewhere}`)).status).toBe(403);
  });

  it("an item set Private keeps its published image from a reader it hides it from", async () => {
    const f = await fixture(mode);
    const privatePage = await seedNote(f.vault, (await pool.query("SELECT folder_id FROM notes WHERE id = $1", [f.page])).rows[0].folder_id, "Knowledge base/Private.md", f.editor.userId);
    await seedApproval(f.vault, privatePage, "![](attachments/private-published.png)\n", f.owner.userId);
    await seedIndex(f.vault, privatePage, "draft dropped the image\n");
    await seedItemPrivate(f.org, "file", privatePage);
    const id = await seedBlob(f.vault, f.org, "attachments/private-published.png");

    const reaches = (await listPublishedReadableDocsInVault(f.reader.userId, f.vault)).has(privatePage);
    // Read-only workspace: Private takes the page out of the team's reach. A
    // scoped reader's share BY NAME on the folder survives Private by design,
    // so for them the image follows the page.
    if (mode === "vault-wide") expect(reaches).toBe(false);
    expect((await listed(f.reader, f.vault)).includes("attachments/private-published.png")).toBe(reaches);
    expect((await get(f.reader, `/api/blobs/${id}`)).status).toBe(reaches ? 200 : 403);
  });
});

describe("a scoped reader of an ordinary approved note, no knowledge base", () => {
  it("gets the image only the current approval names, as GET /approval?content=1 gives them its text", async () => {
    const owner = await signUp(`owner-${randomUUID()}@kbatt.test`);
    const reader = await signUp(`reader-${randomUUID()}@kbatt.test`);
    const org = await seedOrg("No KB Co", `nokb-${randomUUID()}`);
    await seedMember(org, owner.userId, "owner");
    await seedMember(org, reader.userId, "member");
    const vault = await seedVault(org); // never shared: the reader is scoped
    const folder = await seedFolder(vault, null, "Pages", "Pages");
    const note = await seedNote(vault, folder, "Pages/Policy.md", owner.userId);
    await seedShare(org, "file", note, reader.userId, "view");
    await seedApproval(vault, note, "![](attachments/approved-only.png)\n", owner.userId);
    await seedApproval(vault, note, "![](attachments/current.png)\n", owner.userId);
    await seedIndex(vault, note, "the draft names no image\n");
    const current = await seedBlob(vault, org, "attachments/current.png");
    const superseded = await seedBlob(vault, org, "attachments/approved-only.png");

    expect((await pool.query("SELECT 1 FROM knowledge_bases WHERE vault_id = $1", [vault])).rowCount).toBe(0);
    const approval = await get(reader, `/api/notes/${note}/approval?content=1`);
    expect(approval.status).toBe(200);
    expect(((await approval.json()) as { content: string }).content).toContain("attachments/current.png");
    expect(await listed(reader, vault)).toEqual(["attachments/current.png"]);
    expect((await get(reader, `/api/blobs/${current}`)).status).toBe(200);
    expect((await get(reader, `/api/blobs/${superseded}`)).status).toBe(403);
  });
});

/** The folder the fixture's published page lives in (the knowledge base). */
async function kbFolderOf(page: string): Promise<string> {
  return (await pool.query("SELECT folder_id FROM notes WHERE id = $1", [page])).rows[0].folder_id;
}

describe.each<Mode>(["vault-wide", "scoped"])("where a named path starts and climbs (%s)", (mode) => {
  it("a published path that only ENDS with a draft-only path grants nothing for it", async () => {
    const f = await fixture(mode);
    const short = "attachments/cover.png";
    await seedApproval(
      f.vault, f.page,
      "![](/archive/attachments/cover.png)\n\n![](old/attachments/cover.png)\n\n![](my-attachments/cover.png)\n",
      f.owner.userId,
    );
    await seedIndex(f.vault, f.page, `---\nnoam_cover: ${short}\n---\n`);
    const id = await seedBlob(f.vault, f.org, short);
    expect(await listed(f.reader, f.vault)).not.toContain(short);
    expect((await get(f.reader, `/api/blobs/${id}`)).status).toBe(403);
  });

  it("every ordinary way of naming a full path still grants it", async () => {
    const f = await fixture(mode);
    const forms = {
      "attachments/icon.png": 'noam_icon: "asset:attachments/icon.png"',
      "attachments/rooted.png": "![](/attachments/rooted.png)",
      "attachments/climb.png": "![](../attachments/climb.png)",
      "attachments/cover-yaml.png": "noam_cover: attachments/cover-yaml.png",
      "attachments/plain.png": "![](attachments/plain.png)",
    };
    await seedApproval(
      f.vault, f.page,
      `---\n${forms["attachments/icon.png"]}\n${forms["attachments/cover-yaml.png"]}\n---\n${Object.values(forms).slice(1).filter((l) => l.startsWith("!")).join("\n\n")}\n`,
      f.owner.userId,
    );
    for (const p of Object.keys(forms)) await seedBlob(f.vault, f.org, p);
    expect(await listed(f.reader, f.vault)).toEqual(expect.arrayContaining(Object.keys(forms)));
  });

  it("../ from a subfolder names the parent folder's file, never a sibling folder's", async () => {
    const f = await fixture(mode);
    const office = await seedFolder(f.vault, await kbFolderOf(f.page), "Office", "Knowledge base/Office");
    const guide = await seedNote(f.vault, office, "Knowledge base/Office/Guide.md", f.editor.userId);
    await seedApproval(f.vault, guide, "![](../diagram.png)\n", f.owner.userId);
    await seedIndex(f.vault, guide, "![](../diagram.png)\n\n![](../draft-diagram.png)\n");
    const published = await seedBlob(f.vault, f.org, "Knowledge base/diagram.png");
    const draftOnly = await seedBlob(f.vault, f.org, "Knowledge base/draft-diagram.png");
    await seedBlob(f.vault, f.org, "Other/diagram.png");

    const got = await listed(f.reader, f.vault);
    expect(got).toContain("Knowledge base/diagram.png");
    expect((await get(f.reader, `/api/blobs/${published}`)).status).toBe(200);
    // Vault-wide: the hidden draft's ../ reference withholds it, it is no orphan.
    expect(got).not.toContain("Knowledge base/draft-diagram.png");
    expect((await get(f.reader, `/api/blobs/${draftOnly}`)).status).toBe(403);
    expect(await canReadAttachment(f.editor.userId, f.vault, "Knowledge base/draft-diagram.png")).toBe(true);
    // A sibling folder's file of the same name: no text names it (an orphan,
    // which only a vault-wide reader sees, as before).
    expect(await canReadAttachment(f.reader.userId, f.vault, "Other/diagram.png")).toBe(mode === "vault-wide");
  });
});

describe("isEmbeddedInVault and adopting a path", () => {
  it("counts a published page-relative image, so a re-upload never moves it", async () => {
    const f = await fixture("scoped");
    const office = await seedFolder(f.vault, await kbFolderOf(f.page), "Office", "Knowledge base/Office");
    const guide = await seedNote(f.vault, office, "Knowledge base/Office/Guide.md", f.editor.userId);
    await seedApproval(f.vault, guide, "![](./plan.png)\n\n![](../diagram.png)\n", f.owner.userId);
    await seedIndex(f.vault, guide, "the draft dropped both\n");
    const plan = "Knowledge base/Office/plan.png";
    const planId = await seedBlob(f.vault, f.org, plan);
    await seedBlob(f.vault, f.org, "Knowledge base/diagram.png");
    expect(await isEmbeddedInVault(f.vault, plan)).toBe(true);
    expect(await isEmbeddedInVault(f.vault, "Knowledge base/diagram.png")).toBe(true);
    expect(await isEmbeddedInVault(f.vault, "Other/diagram.png")).toBe(false);

    // The same bytes uploaded under attachments/ must not take the row's path.
    const res = await app.fetch(new Request(`http://local/api/vaults/${f.vault}/blobs`, {
      method: "POST",
      headers: { authorization: `Bearer ${f.owner.token}`, "content-type": "image/png", "x-rel-path": "attachments/plan.png" },
      body: Buffer.from(`bytes of ${plan}`),
    }));
    expect(res.status).toBeLessThan(300);
    expect((await pool.query("SELECT rel_path FROM blobs WHERE id = $1", [planId])).rows[0].rel_path).toBe(plan);
    expect(await listed(f.reader, f.vault)).toContain(plan);
  });
});

/** A subfolder of the fixture's knowledge base with one page in it. */
async function officeGuide(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const office = await seedFolder(f.vault, await kbFolderOf(f.page), "Office", "Knowledge base/Office");
  return seedNote(f.vault, office, "Knowledge base/Office/Guide.md", f.editor.userId);
}

describe.each<Mode>(["vault-wide", "scoped"])("destinations resolve exactly as the editor reads them (%s)", (mode) => {
  it("../ from a subfolder names only the path it resolves to, never the root's", async () => {
    const f = await fixture(mode);
    const guide = await officeGuide(f);
    await seedApproval(f.vault, guide, "![](../attachments/cover.png)\n", f.owner.userId);
    await seedIndex(f.vault, guide, "---\nnoam_cover: attachments/cover.png\n---\n![](../attachments/cover.png)\n");
    const kbCover = await seedBlob(f.vault, f.org, "Knowledge base/attachments/cover.png");
    const rootCover = await seedBlob(f.vault, f.org, "attachments/cover.png");
    const got = await listed(f.reader, f.vault);
    expect(got).toContain("Knowledge base/attachments/cover.png");
    expect(got).not.toContain("attachments/cover.png");
    expect((await get(f.reader, `/api/blobs/${kbCover}`)).status).toBe(200);
    expect((await get(f.reader, `/api/blobs/${rootCover}`)).status).toBe(403);
  });

  it("mid-path .. and %2e-encoded names are resolved, on the withhold side and once approved", async () => {
    const f = await fixture(mode);
    const guide = await officeGuide(f);
    const draft = "![](../maps/../draft-diagram.png)\n\n![](../chart%2epng)\n";
    await seedApproval(f.vault, guide, "nothing yet\n", f.owner.userId);
    await seedIndex(f.vault, guide, draft);
    const diagram = await seedBlob(f.vault, f.org, "Knowledge base/draft-diagram.png");
    const chart = await seedBlob(f.vault, f.org, "Knowledge base/chart.png");
    // Draft only: withheld from the vault-wide reader too (it is no orphan).
    let got = await listed(f.reader, f.vault);
    expect(got).not.toContain("Knowledge base/draft-diagram.png");
    expect(got).not.toContain("Knowledge base/chart.png");
    expect((await get(f.reader, `/api/blobs/${diagram}`)).status).toBe(403);
    expect((await get(f.reader, `/api/blobs/${chart}`)).status).toBe(403);
    expect(await isEmbeddedInVault(f.vault, "Knowledge base/draft-diagram.png")).toBe(true);
    expect(await isEmbeddedInVault(f.vault, "Knowledge base/chart.png")).toBe(true);
    // Published: both are the reader's.
    await seedApproval(f.vault, guide, draft, f.owner.userId);
    got = await listed(f.reader, f.vault);
    expect(got).toEqual(expect.arrayContaining(["Knowledge base/draft-diagram.png", "Knowledge base/chart.png"]));
    expect((await get(f.reader, `/api/blobs/${chart}`)).status).toBe(200);
  });

  // One form per case, each its own file, so one form cannot hide another breaking.
  it.each([
    ["an <angle> destination", "![](</attachments/cover.png(1).png>)", "attachments/cover.png(1).png"],
    ["a wikilink embed", "![[attachments/cover.png(2).png]]", "attachments/cover.png(2).png"],
    ["an encoded space before (n)", "![](/attachments/cover%20(3).png)", "attachments/cover (3).png"],
  ])("%s with filename punctuation never names its shorter prefix", async (_form, embed, whole) => {
    const f = await fixture(mode);
    await seedApproval(f.vault, f.page, `${embed}\n`, f.owner.userId);
    await seedIndex(f.vault, f.page, "---\nnoam_cover: attachments/cover.png\n---\n");
    const wholeId = await seedBlob(f.vault, f.org, whole);
    const short = await seedBlob(f.vault, f.org, "attachments/cover.png");
    const got = await listed(f.reader, f.vault);
    expect(got).toContain(whole);
    expect(got).not.toContain("attachments/cover.png");
    expect((await get(f.reader, `/api/blobs/${wholeId}`)).status).toBe(200);
    expect((await get(f.reader, `/api/blobs/${short}`)).status).toBe(403);
  });

  it("a decoded escape names only the decoded file, never one literally spelled with the escape", async () => {
    const f = await fixture(mode);
    await seedApproval(f.vault, f.page, "![](attachments/chart%20final.png)\n", f.owner.userId);
    // The draft embeds the literally named file (`%25` is "%"), so it is no orphan either.
    await seedIndex(f.vault, f.page, "![](attachments/chart%2520final.png)\n");
    const decoded = await seedBlob(f.vault, f.org, "attachments/chart final.png");
    const literal = await seedBlob(f.vault, f.org, "attachments/chart%20final.png");
    const got = await listed(f.reader, f.vault);
    expect(got).toContain("attachments/chart final.png");
    expect(got).not.toContain("attachments/chart%20final.png");
    expect((await get(f.reader, `/api/blobs/${decoded}`)).status).toBe(200);
    expect((await get(f.reader, `/api/blobs/${literal}`)).status).toBe(403);
  });

  it("a backslash-escaped name reaches the parser: withheld as a draft, granted once approved", async () => {
    const f = await fixture(mode);
    const guide = await officeGuide(f);
    const draft = "![](./chart\\(1\\).png)\n";
    await seedApproval(f.vault, guide, "nothing yet\n", f.owner.userId);
    await seedIndex(f.vault, guide, draft);
    const chart = await seedBlob(f.vault, f.org, "Knowledge base/Office/chart(1).png");
    expect(await listed(f.reader, f.vault)).not.toContain("Knowledge base/Office/chart(1).png");
    expect((await get(f.reader, `/api/blobs/${chart}`)).status).toBe(403);
    expect(await isEmbeddedInVault(f.vault, "Knowledge base/Office/chart(1).png")).toBe(true);
    await seedApproval(f.vault, guide, draft, f.owner.userId);
    expect(await listed(f.reader, f.vault)).toContain("Knowledge base/Office/chart(1).png");
    expect((await get(f.reader, `/api/blobs/${chart}`)).status).toBe(200);
  });

  it.each([
    ['a quoted value with a comment', 'noam_cover: "attachments/banner.png" # office banner'],
    ["a plain value with a comment", "noam_cover: attachments/banner.png # chosen cover"],
  ])("frontmatter %s names the cover", async (_form, line) => {
    const f = await fixture(mode);
    const text = `---\nnoam_presentation_version: 1\n${line}\n---\n# Office\n`;
    await seedApproval(f.vault, f.page, text, f.owner.userId);
    await seedIndex(f.vault, f.page, text); // the draft names it too, so vault-wide must be rescued
    const banner = await seedBlob(f.vault, f.org, "attachments/banner.png");
    expect(await listed(f.reader, f.vault)).toContain("attachments/banner.png");
    expect((await get(f.reader, `/api/blobs/${banner}`)).status).toBe(200);
  });
});

describe("many paths sharing one file name", () => {
  it("reads each text once: rows scale with texts plus paths, not texts times paths", async () => {
    const org = await seedOrg("Fan Co", `fan-${randomUUID()}`);
    const member = await seedUser(`member-${randomUUID()}@kbatt.test`);
    await seedMember(org, member, "member");
    const vault = await seedVault(org); // never shared: the member reads what they wrote
    const N = 200;
    const prefix = `fan-${randomUUID()}-`; // note_index outlives resetDb, so ids must be fresh
    await pool.query(
      `INSERT INTO notes (id, vault_id, folder_id, title, rel_path, doc_id, created_by)
       SELECT $4 || i, $1, NULL, 'N' || i, 'N' || i || '.md', $4 || i, $2 FROM generate_series(1, $3) AS i`,
      [vault, member, N, prefix],
    );
    await pool.query(
      `INSERT INTO note_index (doc_id, vault_id, title, content)
       SELECT $3 || i, $1, 'N' || i, '![](dir' || i || '/diagram.png)' FROM generate_series(1, $2) AS i`,
      [vault, N, prefix],
    );
    const blobs = Array.from({ length: N }, (_, i) => ({ rel_path: `dir${i + 1}/diagram.png` }));
    let rowsSeen = 0;
    const counting = {
      query: async (...args: Parameters<typeof pool.query>) => {
        const result = await (pool.query as (...a: unknown[]) => Promise<{ rows: unknown[] }>)(...args);
        rowsSeen += result.rows.length;
        return result;
      },
    } as unknown as typeof pool;
    const out = await filterReadableBlobs(member, vault, blobs, counting);
    expect(out).toHaveLength(N);
    // Every text and every path a few times over is fine; N x N (40,000) is not.
    expect(rowsSeen).toBeLessThan(10 * N);
  });
});
