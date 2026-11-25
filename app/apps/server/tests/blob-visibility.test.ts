import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { canReadAttachment, filterReadableBlobs } from "../src/permissions/http-gates.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers/db.js";
import {
  seedDeny,
  seedItemPrivate,
  seedMember,
  seedNote,
  seedOrg,
  seedUser,
  seedVault,
  seedVaultGrant,
} from "./helpers/seed.js";

/**
 * `filterReadableBlobs` decides which attachments a SCOPED member (no vault-wide
 * grant) may see: only those referenced by a note they can read. It used to pull
 * every readable note's body into one JS string and substring-search it; the
 * reference test now runs in Postgres. These tests pin the semantics that swap
 * had to preserve — including the LIKE-escaping the SQL form newly needs, since
 * a rel_path is user-controlled and `%`/`_` are wildcards there but were literal
 * characters to `String.includes`.
 */

/** A derived index row — what the reference check actually reads. */
async function seedIndex(vaultId: string, docId: string, content: string): Promise<void> {
  await pool.query(
    "INSERT INTO note_index (doc_id, vault_id, title, content) VALUES ($1, $2, $3, $4)",
    [docId, vaultId, docId, content],
  );
}

/** The shape the blobs route hands in (only `rel_path` is load-bearing). */
const blob = (rel_path: string | null) => ({ id: `blob:${rel_path}`, rel_path });

describe("filterReadableBlobs (attachment visibility)", () => {
  let org: string;
  let owner: string;
  let member: string;
  let vault: string;
  let ownerNote: string;
  let memberNote: string;

  beforeEach(async () => {
    await resetDb();
    org = await seedOrg("Blobs Co", "blobs-co");
    owner = await seedUser("owner@blobvis.test");
    await seedMember(org, owner, "owner");
    // A plain member with no shares: the vault is private by default, so their
    // readable set is exactly the notes they created.
    member = await seedUser("member@blobvis.test");
    await seedMember(org, member, "member");
    vault = await seedVault(org);
    ownerNote = await seedNote(vault, null, "Owner.md", owner);
    memberNote = await seedNote(vault, null, "Member.md", member);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("shows a blob referenced by a note the member can read", async () => {
    await seedIndex(vault, memberNote, "![](attachments/pic.png)\n");
    const out = await filterReadableBlobs(member, vault, [blob("attachments/pic.png")]);
    expect(out.map((b) => b.rel_path)).toEqual(["attachments/pic.png"]);
  });

  it("hides a blob no readable note references", async () => {
    await seedIndex(vault, memberNote, "no attachments here");
    const out = await filterReadableBlobs(member, vault, [blob("attachments/orphan.png")]);
    expect(out).toEqual([]);
  });

  it("grants presentation assets only through a readable note's current index", async () => {
    const icon = "attachments/noam/icons/shared.png";
    const cover = "attachments/noam/covers/shared.webp";
    const retainedSource = "attachments/noam/covers/shared-source.jpg";
    const privateCover = "attachments/noam/covers/private.webp";
    await seedIndex(vault, memberNote, [
      "---", "noam_presentation_version: 1",
      `noam_icon: \"asset:${icon}\"`, `noam_cover: ${cover}`,
      `noam_cover_source: ${retainedSource}`, "---", "Shared note",
    ].join("\n"));
    await seedIndex(vault, ownerNote, `---\nnoam_cover: ${privateCover}\n---\nPrivate note`);
    const candidates = [icon, cover, retainedSource, privateCover].map(blob);
    expect((await filterReadableBlobs(member, vault, candidates)).map((entry) => entry.rel_path)).toEqual([icon, cover, retainedSource]);
    expect(await canReadAttachment(member, vault, icon)).toBe(true);
    expect(await canReadAttachment(member, vault, cover)).toBe(true);
    expect(await canReadAttachment(member, vault, retainedSource)).toBe(true);
    expect(await canReadAttachment(member, vault, privateCover)).toBe(false);

    await pool.query("UPDATE note_index SET content = 'Presentation removed' WHERE doc_id = $1", [memberNote]);
    expect(await filterReadableBlobs(member, vault, candidates)).toEqual([]);
    expect(await canReadAttachment(member, vault, cover)).toBe(false);
  });

  it("hides a blob referenced only by a note the member cannot read", async () => {
    await seedIndex(vault, ownerNote, "![](attachments/secret.png)");
    await seedIndex(vault, memberNote, "nothing of interest");
    const out = await filterReadableBlobs(member, vault, [blob("attachments/secret.png")]);
    expect(out).toEqual([]);
  });

  it("filters a mixed batch in one pass", async () => {
    await seedIndex(vault, memberNote, "![](attachments/mine.png) and ![](attachments/also.pdf)");
    await seedIndex(vault, ownerNote, "![](attachments/theirs.png)");
    const out = await filterReadableBlobs(member, vault, [
      blob("attachments/mine.png"),
      blob("attachments/theirs.png"),
      blob("attachments/also.pdf"),
      blob("attachments/orphan.png"),
      blob(null), // legacy blob with no path — never matchable
    ]);
    expect(out.map((b) => b.rel_path).sort()).toEqual([
      "attachments/also.pdf",
      "attachments/mine.png",
    ]);
  });

  it("treats % and _ in a rel_path as literal characters, not LIKE wildcards", async () => {
    await seedIndex(
      vault,
      memberNote,
      // The literal path with the metacharacters, plus two decoys that a
      // WILDCARD interpretation of the other two paths would match.
      "![](attachments/50%_off.png)\n![](attachments/aXYZb.png)\n![](attachments/aXb.png)\n",
    );
    const out = await filterReadableBlobs(member, vault, [
      blob("attachments/50%_off.png"), // literally present -> visible
      blob("attachments/a%b.png"), // only matches if % is a wildcard -> hidden
      blob("attachments/a_b.png"), // only matches if _ is a wildcard -> hidden
    ]);
    expect(out.map((b) => b.rel_path)).toEqual(["attachments/50%_off.png"]);
  });

  it("treats a backslash in a rel_path literally", async () => {
    // `\` is the ESCAPE character in the LIKE, so an unescaped one would eat the
    // next character and silently change what is matched.
    await seedIndex(vault, memberNote, "![](attachments/a\\%b.png)");
    const out = await filterReadableBlobs(member, vault, [
      blob("attachments/a\\%b.png"),
      blob("attachments/ab.png"),
    ]);
    expect(out.map((b) => b.rel_path)).toEqual(["attachments/a\\%b.png"]);
  });

  it("gives a vault-wide reader every blob, referenced or not", async () => {
    // "Vault-wide" is the org grant, not the role. The rest of this file keeps
    // the vault Private on purpose — that is what gives the member an empty
    // readable set — so the grant goes on here and nowhere else. Before
    // Private stopped exempting owners, the role alone answered this and the
    // distinction was invisible.
    await seedVaultGrant(org, "edit");
    const all = [blob("attachments/pic.png"), blob("attachments/orphan.png"), blob(null)];
    // Owner: no note_index rows at all, and still sees everything.
    expect(await filterReadableBlobs(owner, vault, all)).toEqual(all);
  });

  it("withholds from a vault-wide reader what only a note hidden from them embeds", async () => {
    // A Shared vault (the team grant makes the member a vault-wide reader), with
    // one note hidden from this member by name.
    await seedVaultGrant(org, "edit");
    const hidden = await seedNote(vault, null, "Hidden.md", owner);
    await seedDeny(org, "file", hidden, member);
    await seedIndex(vault, hidden, "![](/attachments/secret.png) and ![](/attachments/both.png)");
    await seedIndex(vault, memberNote, "![](/attachments/both.png)");
    const all = [
      blob("attachments/secret.png"),
      blob("attachments/both.png"),
      blob("attachments/orphan.png"),
      blob(null),
    ];
    // Embedded only by the hidden note: gone. Also embedded by a readable note,
    // or by no note at all (an orphan, a legacy row): still there.
    expect((await filterReadableBlobs(member, vault, all)).map((b) => b.rel_path)).toEqual([
      "attachments/both.png",
      "attachments/orphan.png",
      null,
    ]);
    expect(await canReadAttachment(member, vault, "attachments/secret.png")).toBe(false);
    expect(await canReadAttachment(member, vault, "attachments/both.png")).toBe(true);
    expect(await canReadAttachment(member, vault, "attachments/orphan.png")).toBe(true);
    expect(await canReadAttachment(member, vault, null)).toBe(true);
    // Whoever can still read the note keeps its attachment.
    expect(await canReadAttachment(owner, vault, "attachments/secret.png")).toBe(true);
    expect((await filterReadableBlobs(owner, vault, all)).length).toBe(4);
  });

  it("withholds an item set Private's attachments from the vault-wide team", async () => {
    await seedVaultGrant(org, "edit");
    const privateNote = await seedNote(vault, null, "Private.md", owner);
    await seedItemPrivate(org, "file", privateNote);
    await seedIndex(vault, privateNote, "![](/attachments/private.png)");
    expect(await filterReadableBlobs(member, vault, [blob("attachments/private.png")])).toEqual([]);
    expect(await canReadAttachment(member, vault, "attachments/private.png")).toBe(false);
  });

  it("withholds a hidden note's URL-encoded embed from a vault-wide reader", async () => {
    // Markdown has to write a space in a link target as %20, so the stored path
    // `attachments/My Pic.png` appears in the note as `attachments/My%20Pic.png`.
    await seedVaultGrant(org, "edit");
    const hidden = await seedNote(vault, null, "Hidden.md", owner);
    await seedDeny(org, "file", hidden, member);
    await seedIndex(vault, hidden, "![](/attachments/My%20Pic.png)");
    expect(await filterReadableBlobs(member, vault, [blob("attachments/My Pic.png")])).toEqual([]);
    expect(await canReadAttachment(member, vault, "attachments/My Pic.png")).toBe(false);
    expect(await canReadAttachment(owner, vault, "attachments/My Pic.png")).toBe(true);
  });

  it("withholds a hidden note's embed written in a different case from a vault-wide reader", async () => {
    await seedVaultGrant(org, "edit");
    const hidden = await seedNote(vault, null, "Hidden.md", owner);
    await seedDeny(org, "file", hidden, member);
    await seedIndex(vault, hidden, "<img src=\"/Attachments/BOARD.PNG\">");
    expect(await filterReadableBlobs(member, vault, [blob("attachments/board.png")])).toEqual([]);
    expect(await canReadAttachment(member, vault, "attachments/board.png")).toBe(false);
  });

  it("grants a scoped member a blob their readable note embeds URL-encoded, never in another case", async () => {
    // Every spelling counts on the grant side; case does not (see the next test).
    await seedIndex(
      vault,
      memberNote,
      "![](attachments/My%20Pic.png) ![](attachments/Q%232.png) ![](ATTACHMENTS/Other.png)",
    );
    const out = await filterReadableBlobs(member, vault, [
      blob("attachments/My Pic.png"),
      blob("attachments/Q#2.png"),
      blob("attachments/other.png"),
      blob("attachments/unrelated.png"),
    ]);
    expect(out.map((b) => b.rel_path)).toEqual(["attachments/My Pic.png", "attachments/Q#2.png"]);
    expect(await canReadAttachment(member, vault, "attachments/My Pic.png")).toBe(true);
    expect(await canReadAttachment(member, vault, "attachments/Q#2.png")).toBe(true);
    expect(await canReadAttachment(member, vault, "attachments/other.png")).toBe(false);
  });

  it("withholds a hidden note's per-segment-encoded embed (%23 for #) from a vault-wide reader", async () => {
    // encodeURI leaves `#` alone, so only the encodeURIComponent spelling of
    // `attachments/Q#2.png` is `attachments/Q%232.png`, which is what the web paste writes.
    await seedVaultGrant(org, "edit");
    const hidden = await seedNote(vault, null, "Hidden.md", owner);
    await seedDeny(org, "file", hidden, member);
    await seedIndex(vault, hidden, "![](/attachments/Q%232.png)");
    expect(await filterReadableBlobs(member, vault, [blob("attachments/Q#2.png")])).toEqual([]);
    expect(await canReadAttachment(member, vault, "attachments/Q#2.png")).toBe(false);
    expect(await canReadAttachment(owner, vault, "attachments/Q#2.png")).toBe(true);
  });

  it("grants only the exact-case blob: a readable board.png never frees a hidden note's Board.png", async () => {
    const hidden = await seedNote(vault, null, "Hidden.md", owner);
    await seedIndex(vault, memberNote, "![](/attachments/board.png)");
    await seedIndex(vault, hidden, "![](/attachments/Board.png)");
    const both = [blob("attachments/board.png"), blob("attachments/Board.png")];

    // A scoped member (this vault is Private; the hidden note is the owner's).
    expect((await filterReadableBlobs(member, vault, both)).map((b) => b.rel_path)).toEqual([
      "attachments/board.png",
    ]);
    expect(await canReadAttachment(member, vault, "attachments/board.png")).toBe(true);
    expect(await canReadAttachment(member, vault, "attachments/Board.png")).toBe(false);

    // A vault-wide member, with the note hidden from them by name: the same.
    await seedVaultGrant(org, "edit");
    await seedDeny(org, "file", hidden, member);
    expect((await filterReadableBlobs(member, vault, both)).map((b) => b.rel_path)).toEqual([
      "attachments/board.png",
    ]);
    expect(await canReadAttachment(member, vault, "attachments/board.png")).toBe(true);
    expect(await canReadAttachment(member, vault, "attachments/Board.png")).toBe(false);
  });

  it("gives a non-member nothing", async () => {
    const outsider = await seedUser("outsider@blobvis.test");
    await seedIndex(vault, memberNote, "![](attachments/pic.png)");
    expect(await filterReadableBlobs(outsider, vault, [blob("attachments/pic.png")])).toEqual([]);
  });

  it("gives a member with an empty readable set nothing", async () => {
    // A member who created nothing has no readable docs, so no blob can be
    // justified — short-circuited before any query.
    const bystander = await seedUser("bystander@blobvis.test");
    await seedMember(org, bystander, "member");
    await seedIndex(vault, memberNote, "![](attachments/pic.png)");
    expect(await filterReadableBlobs(bystander, vault, [blob("attachments/pic.png")])).toEqual([]);
  });
});
