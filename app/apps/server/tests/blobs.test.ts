import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { testAppDeps } from "./helpers/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import { authHeaders, signUp } from "./helpers/auth.js";
import {
  seedDeny,
  seedMember,
  seedNote,
  seedOrg,
  seedVault,
  seedVaultGrant,
  seedUserVaultGrant,
} from "./helpers/seed.js";

/** Insert a note_index row so an attachment reference is discoverable by the
 *  per-attachment ACL (which scans indexed note content). */
async function indexNote(docId: string, vaultId: string, content: string) {
  await pool.query(
    `INSERT INTO note_index (doc_id, vault_id, title, content, vector, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, now())`,
    [docId, vaultId, "t", content, JSON.stringify([])],
  );
}

const app = createApp(testAppDeps());

function uploadBlob(
  token: string | null,
  vaultId: string,
  bytes: Uint8Array,
  opts: { mime?: string; relPath?: string; fileName?: string } = {},
) {
  const headers: Record<string, string> = {
    "content-type": opts.mime ?? "application/octet-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.relPath) headers["x-rel-path"] = opts.relPath;
  if (opts.fileName) headers["x-file-name"] = opts.fileName;
  return app.fetch(
    new Request(`http://local/api/vaults/${vaultId}/blobs`, {
      method: "POST",
      headers,
      body: bytes,
    }),
  );
}

function listBlobs(token: string, vaultId: string) {
  return app.fetch(
    new Request(`http://local/api/vaults/${vaultId}/blobs`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
}

function downloadBlob(token: string, id: string) {
  return app.fetch(
    new Request(`http://local/api/blobs/${id}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
}

describe("attachment blob store (spec 02 §2/§5A)", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await pool.end();
  });

  it("upload → list → download round-trips byte-identical", async () => {
    const owner = await signUp("owner@blob.com");
    const org = await seedOrg("Acme", "acme-blob1");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");

    // Non-UTF8 binary payload to prove byte fidelity.
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x42]);

    const up = await uploadBlob(owner.token, vault, bytes, {
      mime: "image/png",
      relPath: "attachments/logo.png",
      fileName: "logo.png",
    });
    expect(up.status).toBe(201);
    const created = (await up.json()) as {
      id: string;
      sha256: string;
      size: number;
      mime: string;
      relPath: string;
      deduped: boolean;
    };
    expect(created.deduped).toBe(false);
    expect(created.size).toBe(bytes.byteLength);
    expect(created.relPath).toBe("attachments/logo.png");
    expect(created.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));

    const list = await listBlobs(owner.token, vault);
    expect(list.status).toBe(200);
    const { blobs } = (await list.json()) as {
      blobs: Array<{ id: string; sha256: string; size: number; mime: string; relPath: string }>;
    };
    expect(blobs).toHaveLength(1);
    expect(blobs[0].id).toBe(created.id);
    expect(blobs[0].mime).toBe("image/png");

    const dl = await downloadBlob(owner.token, created.id);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("image/png");
    const got = new Uint8Array(await dl.arrayBuffer());
    expect(Array.from(got)).toEqual(Array.from(bytes));
  });

  it("dedupes by sha256 within a vault (returns the existing row)", async () => {
    const owner = await signUp("owner@blob2.com");
    const org = await seedOrg("Acme", "acme-blob2");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);

    const first = await uploadBlob(owner.token, vault, bytes, { relPath: "attachments/a.bin" });
    expect(first.status).toBe(201);
    const a = (await first.json()) as { id: string; deduped: boolean };
    expect(a.deduped).toBe(false);

    // Same content again (different rel path) → dedupe to the same row, 200.
    const second = await uploadBlob(owner.token, vault, bytes, { relPath: "attachments/b.bin" });
    expect(second.status).toBe(200);
    const b = (await second.json()) as { id: string; deduped: boolean };
    expect(b.deduped).toBe(true);
    expect(b.id).toBe(a.id);

    const list = await listBlobs(owner.token, vault);
    const { blobs } = (await list.json()) as { blobs: unknown[] };
    expect(blobs).toHaveLength(1);
  });

  it("gives a deduped legacy row with no attachments/ path the uploaded one", async () => {
    const owner = await signUp("owner@blob-adopt.example.com");
    const org = await seedOrg("Sample", "sample-blob-adopt");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    type Meta = { id: string; relPath: string | null; filename: string | null; deduped: boolean };
    const relOf = async (id: string) => {
      const { blobs } = (await (await listBlobs(owner.token, vault)).json()) as { blobs: Meta[] };
      return blobs.find((b) => b.id === id)?.relPath;
    };

    // No path at all (a legacy upload): the row takes the uploaded path, so the
    // embed the web client writes names a path the server has.
    const noPath = new Uint8Array([7, 7, 7]);
    const legacy = (await (await uploadBlob(owner.token, vault, noPath)).json()) as Meta;
    expect(legacy.relPath).toBeNull();
    const hit = (await (
      await uploadBlob(owner.token, vault, noPath, { relPath: "attachments/abc.png", fileName: "abc.png" })
    ).json()) as Meta;
    expect(hit).toMatchObject({ id: legacy.id, deduped: true, relPath: "attachments/abc.png", filename: "abc.png" });
    expect(await relOf(legacy.id)).toBe("attachments/abc.png");

    // Outside attachments/ and embedded by no note: moved too.
    const stray = new Uint8Array([8, 8, 8]);
    const s = (await (await uploadBlob(owner.token, vault, stray, { relPath: "images/stray.png" })).json()) as Meta;
    const sHit = (await (await uploadBlob(owner.token, vault, stray, { relPath: "attachments/stray.png" })).json()) as Meta;
    expect(sHit.relPath).toBe("attachments/stray.png");
    expect(await relOf(s.id)).toBe("attachments/stray.png");

    // Outside attachments/ but a note embeds it: never moved under that note.
    const used = new Uint8Array([9, 9, 9]);
    const u = (await (await uploadBlob(owner.token, vault, used, { relPath: "images/used.png" })).json()) as Meta;
    const note = await seedNote(vault, null, "Uses.md", owner.userId);
    await indexNote(note, vault, "![](images/used.png)");
    const uHit = (await (await uploadBlob(owner.token, vault, used, { relPath: "attachments/used.png" })).json()) as Meta;
    expect(uHit).toMatchObject({ id: u.id, deduped: true, relPath: "images/used.png" });

    // Already under attachments/: kept, whatever path the second upload names.
    const kept = new Uint8Array([6, 6, 6]);
    const k = (await (await uploadBlob(owner.token, vault, kept, { relPath: "attachments/first.png" })).json()) as Meta;
    const kHit = (await (await uploadBlob(owner.token, vault, kept, { relPath: "attachments/second.png" })).json()) as Meta;
    expect(kHit).toMatchObject({ id: k.id, relPath: "attachments/first.png" });

    // A path another blob of the vault already holds: not taken twice.
    const clash = new Uint8Array([5, 5, 5]);
    const c = (await (await uploadBlob(owner.token, vault, clash)).json()) as Meta;
    const cHit = (await (await uploadBlob(owner.token, vault, clash, { relPath: "attachments/FIRST.png" })).json()) as Meta;
    expect(cHit).toMatchObject({ id: c.id, relPath: null });
  });

  it("rejects a non-member with 403 (upload, list, and download)", async () => {
    const owner = await signUp("owner@blob3.com");
    const org = await seedOrg("Acme", "acme-blob3");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    const bytes = new Uint8Array([9, 9, 9]);
    const up = await uploadBlob(owner.token, vault, bytes, { relPath: "attachments/x.bin" });
    const created = (await up.json()) as { id: string };

    const stranger = await signUp("stranger@blob3.com"); // not a member of the org
    expect((await uploadBlob(stranger.token, vault, bytes, { relPath: "attachments/y.bin" })).status).toBe(403);
    expect((await listBlobs(stranger.token, vault)).status).toBe(403);
    expect((await downloadBlob(stranger.token, created.id)).status).toBe(403);
  });

  it("requires auth (401) and 404s an unknown vault / blob", async () => {
    const owner = await signUp("owner@blob4.com");
    const org = await seedOrg("Acme", "acme-blob4");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);

    expect((await uploadBlob(null, vault, new Uint8Array([1]))).status).toBe(401);
    expect((await uploadBlob(owner.token, "no-such-vault", new Uint8Array([1]))).status).toBe(404);
    expect((await downloadBlob(owner.token, "no-such-blob")).status).toBe(404);
  });

  // F13: a scoped member must not be able to list/download attachments of notes
  // they cannot read, while still getting attachments of notes they can.
  it("scopes a member's blob access to attachments of readable notes", async () => {
    const owner = await signUp("owner@blob5.com");
    const org = await seedOrg("Acme", "acme-blob5");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    // The vault stays PRIVATE — that is what gives the member an empty readable
    // set. The owner is a vault-wide reader by an explicit per-user grant,
    // which is what "vault-wide" means now that the role alone is not.
    await seedUserVaultGrant(org, owner.userId, "edit");
    // Private-by-default vault: a plain member with no shares.
    const member = await signUp("member@blob5.com");
    await seedMember(org, member.userId, "member");

    // Owner's private note references secret.png; member's own note references mine.png.
    const secretNote = await seedNote(vault, null, "Secret.md", owner.userId);
    await indexNote(secretNote, vault, "see ![x](/attachments/secret.png)");
    const myNote = await seedNote(vault, null, "Mine.md", member.userId);
    await indexNote(myNote, vault, "mine ![y](/attachments/mine.png)");

    const secretBlob = (await (
      await uploadBlob(owner.token, vault, new Uint8Array([1, 1]), {
        relPath: "attachments/secret.png",
      })
    ).json()) as { id: string };
    const mineBlob = (await (
      await uploadBlob(owner.token, vault, new Uint8Array([2, 2]), {
        relPath: "attachments/mine.png",
      })
    ).json()) as { id: string };

    // Owner (vault-wide) sees and downloads both.
    const ownerList = (await (await listBlobs(owner.token, vault)).json()) as {
      blobs: unknown[];
    };
    expect(ownerList.blobs).toHaveLength(2);
    expect((await downloadBlob(owner.token, secretBlob.id)).status).toBe(200);

    // Member: only the attachment of their own readable note.
    expect((await downloadBlob(member.token, secretBlob.id)).status).toBe(403);
    expect((await downloadBlob(member.token, mineBlob.id)).status).toBe(200);
    const memberList = (await (await listBlobs(member.token, vault)).json()) as {
      blobs: Array<{ relPath: string | null }>;
    };
    expect(memberList.blobs.map((b) => b.relPath)).toEqual(["attachments/mine.png"]);
  });
  // W5: a Shared vault makes every member a vault-wide reader; a note hidden
  // from one of them must take its attachments with it (name, size, bytes).
  it("hides a hidden note's attachment from a vault-wide member (list + download)", async () => {
    const owner = await signUp("owner@blob6.com");
    const org = await seedOrg("Acme", "acme-blob6");
    await seedMember(org, owner.userId, "owner");
    const vault = await seedVault(org);
    await seedVaultGrant(org, "edit");
    const member = await signUp("member@blob6.com");
    await seedMember(org, member.userId, "member");

    const hiddenNote = await seedNote(vault, null, "Hidden.md", owner.userId);
    await indexNote(hiddenNote, vault, "see ![x](/attachments/hidden.png)");
    await seedDeny(org, "file", hiddenNote, member.userId);
    const openNote = await seedNote(vault, null, "Open.md", owner.userId);
    await indexNote(openNote, vault, "see ![y](/attachments/open.png)");

    const hiddenBlob = (await (
      await uploadBlob(owner.token, vault, new Uint8Array([7, 7, 7]), { relPath: "attachments/hidden.png" })
    ).json()) as { id: string };
    const openBlob = (await (
      await uploadBlob(owner.token, vault, new Uint8Array([8, 8]), { relPath: "attachments/open.png" })
    ).json()) as { id: string };

    const hiddenRes = await downloadBlob(member.token, hiddenBlob.id);
    expect(hiddenRes.status).toBe(403);
    expect(await hiddenRes.text()).not.toContain("hidden.png");
    expect((await downloadBlob(member.token, openBlob.id)).status).toBe(200);
    const memberList = (await (await listBlobs(member.token, vault)).json()) as {
      blobs: Array<{ relPath: string | null }>;
    };
    expect(memberList.blobs.map((b) => b.relPath)).toEqual(["attachments/open.png"]);

    // The owner still reads both.
    expect((await downloadBlob(owner.token, hiddenBlob.id)).status).toBe(200);
    const ownerList = (await (await listBlobs(owner.token, vault)).json()) as { blobs: unknown[] };
    expect(ownerList.blobs).toHaveLength(2);
  });
});
