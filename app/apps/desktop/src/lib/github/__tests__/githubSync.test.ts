import { describe, expect, it } from "vitest";
import { BulkDeleteError, gitBlobSha, sync, syncOnce, type LinkState } from "../engine";
import { merge3 } from "../merge";
import { isSyncablePath } from "../paths";
import { conflictCopyPath, deleteCap, planSync } from "../plan";
import { bytes, FakeDisk, FakeGitHub, text } from "./fakes";

const freshLink = (): LinkState => ({
  version: 1,
  owner: "me",
  repo: "notes",
  branch: "main",
  htmlUrl: "https://github.com/me/notes",
  base: { commit: null, files: {} },
});

const opts = { stamp: "20261006-120000" };

describe("merge3", () => {
  const base = "# Title\n\nPara one.\n\nPara two.\n\nPara three.\n";
  it("takes each side's edit to different paragraphs", () => {
    const ours = base.replace("Para one.", "Para one, edited here.");
    const theirs = base.replace("Para three.", "Para three, edited on GitHub.");
    expect(merge3(base, ours, theirs)).toBe(
      "# Title\n\nPara one, edited here.\n\nPara two.\n\nPara three, edited on GitHub.\n",
    );
  });
  it("takes an identical change once", () => {
    const both = base + "\nAdded.\n";
    expect(merge3(base, both, both)).toBe(both);
    const ours = base.replace("Para one.", "X") + "\nAdded.\n";
    const theirs = base + "\nAdded.\n";
    expect(merge3(base, ours, theirs)).toBe(ours);
  });
  it("gives up when both changed the same lines differently", () => {
    expect(merge3(base, base.replace("Para two.", "A"), base.replace("Para two.", "B"))).toBeNull();
  });
  it("gives up when both inserted different lines at the same spot", () => {
    expect(merge3("a\nb\n", "a\nX\nb\n", "a\nY\nb\n")).toBeNull();
  });
  it("merges a delete with an append", () => {
    expect(merge3("a\nb\nc\n", "a\nc\n", "a\nb\nc\nd\n")).toBe("a\nc\nd\n");
    // A last line without its newline is a different line: no guessing.
    expect(merge3("a\nb\nc", "a\nc", "a\nb\nc\nd")).toBeNull();
  });
});

describe("planSync", () => {
  const m = (o: Record<string, string>) => new Map(Object.entries(o));
  it("covers every case", () => {
    const plan = planSync(
      m({ same: "1", pull: "1", push: "1", dl: "1", dr: "1", both: "1", editDel: "1", delEdit: "1" }),
      m({ same: "1", pull: "1", push: "2", dl: "1", both: "2", editDel: "2", newL: "9" }),
      m({ same: "1", pull: "2", push: "1", dr: "1", both: "3", delEdit: "2", newR: "8" }),
    );
    const byPath = Object.fromEntries(plan.actions.map((a) => [a.path, a.kind]));
    expect(byPath).toEqual({
      same: "same",
      pull: "pull",
      push: "push",
      dl: "deleteLocal",
      dr: "deleteRemote",
      both: "merge",
      editDel: "push",
      delEdit: "pull",
      newL: "push",
      newR: "pull",
    });
    expect([plan.deleteLocal, plan.deleteRemote]).toEqual([1, 1]);
  });
  it("never deletes with an empty base", () => {
    const plan = planSync(m({}), m({ a: "1", c: "3" }), m({ b: "2", c: "4" }));
    expect(plan.actions.map((a) => a.kind)).toEqual(["push", "pull", "merge"]);
  });
  it("caps deletes at max(5, 20%)", () => {
    expect(deleteCap(0)).toBe(5);
    expect(deleteCap(100)).toBe(20);
    expect(deleteCap(101)).toBe(21);
  });
});

describe("paths", () => {
  it("mirrors the vault's file rules", () => {
    expect(isSyncablePath("Notes/a.md")).toBe(true);
    expect(isSyncablePath("attachments/p.png")).toBe(true);
    expect(isSyncablePath("README")).toBe(false);
    expect(isSyncablePath(".github/workflows/x.yml")).toBe(false);
    expect(isSyncablePath(".obsidian/app.json")).toBe(false);
    expect(isSyncablePath("node_modules/a.md")).toBe(false);
    expect(isSyncablePath("a/../b.md")).toBe(false);
  });
  it("names conflict copies past existing ones", () => {
    const taken = new Set(["a/Note (GitHub conflict).md"]);
    expect(conflictCopyPath("a/Note.md", (p) => taken.has(p))).toBe("a/Note (GitHub conflict 2).md");
    expect(conflictCopyPath("img.png", () => false)).toBe("img (GitHub conflict).png");
  });
});

describe("gitBlobSha", () => {
  it("matches git hash-object", async () => {
    expect(await gitBlobSha(bytes("hello\n"))).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});

describe("sync engine", () => {
  it("first link combines both sides and deletes nothing", async () => {
    const gh = new FakeGitHub();
    await gh.seed({
      "remote.md": "from github",
      "shared.md": "same",
      "clash.md": "github version",
      README: "not a vault file",
      ".github/ci.yml": "x",
    });
    const disk = new FakeDisk({ "local.md": "from here", "shared.md": "same", "clash.md": "local version" });

    const { link, summary } = await sync(gh, disk, freshLink(), opts);

    expect(summary.pulled).toEqual(["remote.md"]);
    expect(summary.pushed).toEqual(["local.md"]);
    expect(summary.conflicts).toEqual(["clash.md"]);
    expect(disk.snapshot()).toEqual({
      "clash (GitHub conflict).md": "github version",
      "clash.md": "local version",
      "local.md": "from here",
      "remote.md": "from github",
      "shared.md": "same",
    });
    // GitHub keeps what sync doesn't manage, and gains everything from here.
    expect(gh.files()).toEqual({
      ...disk.snapshot(),
      README: "not a vault file",
      ".github/ci.yml": "x",
    });
    expect(link.base.commit).toBe(gh.head);
    expect(Object.keys(link.base.files).sort()).toEqual(Object.keys(disk.snapshot()).sort());
    expect(gh.commits.get(gh.head!)!.message).toMatch(/^Sync 2 files from Noam/);
  });

  it("an unchanged vault costs one request", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a" });
    const disk = new FakeDisk({ "a.md": "a" });
    const first = await sync(gh, disk, freshLink(), opts);
    gh.calls = [];
    const second = await sync(gh, disk, first.link, opts);
    expect(gh.calls).toEqual(["branchHead"]);
    expect(second.summary.commit).toBeNull();
  });

  it("pulls, pushes and merges in one pass with one commit", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a1", "b.md": "b1", "c.md": "one\n\ntwo\n\nthree\n" });
    const disk = new FakeDisk(gh.files());
    let { link } = await sync(gh, disk, freshLink(), opts);

    await gh.seed({ ...gh.files(), "a.md": "a2", "c.md": "one\n\ntwo\n\nthree (gh)\n" });
    disk.files.set("b.md", bytes("b2"));
    disk.files.set("c.md", bytes("one (here)\n\ntwo\n\nthree\n"));

    const before = gh.commits.size;
    const res = await sync(gh, disk, link, opts);
    link = res.link;
    expect(res.summary).toMatchObject({ pulled: ["a.md"], pushed: ["b.md"], merged: ["c.md"] });
    expect(gh.commits.size).toBe(before + 1);
    expect(disk.snapshot()).toEqual({ "a.md": "a2", "b.md": "b2", "c.md": "one (here)\n\ntwo\n\nthree (gh)\n" });
    expect(gh.files()).toEqual(disk.snapshot());

    // Settled: the next pass finds nothing to do.
    const again = await sync(gh, disk, link, opts);
    expect(again.summary.commit).toBeNull();
  });

  it("propagates deletes both ways and trashes the local copy", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a", "b.md": "b", "c.md": "c" });
    const disk = new FakeDisk(gh.files());
    const { link } = await sync(gh, disk, freshLink(), opts);

    const remoteNow = gh.files();
    delete remoteNow["a.md"];
    await gh.seed(remoteNow);
    disk.files.delete("b.md");

    const res = await sync(gh, disk, link, opts);
    expect(res.summary.deletedLocal).toEqual(["a.md"]);
    expect(res.summary.deletedRemote).toEqual(["b.md"]);
    expect(disk.trash).toEqual([`${opts.stamp}/a.md`]);
    expect(gh.files()).toEqual({ "c.md": "c" });
    expect(res.link.base.files).toEqual({ "c.md": res.link.base.files["c.md"] });
  });

  it("an edit beats a delete on the other side", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a" });
    const disk = new FakeDisk(gh.files());
    const { link } = await sync(gh, disk, freshLink(), opts);
    await gh.seed({});
    disk.files.set("a.md", bytes("a, edited"));
    await sync(gh, disk, link, opts);
    expect(gh.files()).toEqual({ "a.md": "a, edited" });
    expect(disk.trash).toEqual([]);
  });

  it("stops before a bulk delete unless the user allows it", async () => {
    const gh = new FakeGitHub();
    const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n${i}.md`, `${i}`]));
    await gh.seed(files);
    const disk = new FakeDisk(files);
    const { link } = await sync(gh, disk, freshLink(), opts);
    disk.files.clear(); // an unmounted folder looks exactly like this

    await expect(sync(gh, disk, link, opts)).rejects.toBeInstanceOf(BulkDeleteError);
    expect(Object.keys(gh.files())).toHaveLength(10);

    const res = await sync(gh, disk, link, { ...opts, allowBulkDelete: true });
    expect(res.summary.deletedRemote).toHaveLength(10);
  });

  it("leaves a file the editor changed mid-pass for the next pass", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a1" });
    const disk = new FakeDisk(gh.files());
    const { link } = await sync(gh, disk, freshLink(), opts);
    await gh.seed({ "a.md": "a2" });
    disk.refuse.add("a.md");

    const res = await sync(gh, disk, link, opts);
    expect(res.summary.skipped).toEqual([{ path: "a.md", reason: "changed on this device during sync" }]);
    expect(res.link.base.files["a.md"]).toBe(link.base.files["a.md"]);

    const next = await sync(gh, disk, res.link, opts);
    expect(next.summary.pulled).toEqual(["a.md"]);
    expect(text(disk.files.get("a.md")!)).toBe("a2");
  });

  it("starts an empty repo from the vault", async () => {
    const gh = new FakeGitHub();
    const disk = new FakeDisk({ "a.md": "a", "b.md": "b" });
    const res = await sync(gh, disk, freshLink(), opts);
    expect(gh.calls).toContain("putFirstFile");
    expect(gh.files()).toEqual({ "a.md": "a", "b.md": "b" });
    expect(res.link.base.commit).toBe(gh.head);
  });

  it("re-plans when someone pushes during the pass", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a" });
    const disk = new FakeDisk(gh.files());
    const { link } = await sync(gh, disk, freshLink(), opts);
    disk.files.set("mine.md", bytes("mine"));
    gh.beforeUpdate = async () => gh.seed({ ...gh.files(), "theirs.md": "theirs" });

    const res = await sync(gh, disk, link, opts);
    expect(gh.files()).toEqual({ "a.md": "a", "mine.md": "mine", "theirs.md": "theirs" });
    expect(disk.snapshot()).toEqual(gh.files());
    expect(res.link.base.commit).toBe(gh.head);
  });

  it("leaves alone a GitHub file that differs from another only by case", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "Note.md": "upper\n", "note.md": "lower on GitHub\n" });
    const disk = new FakeDisk({ "note.md": "lower here\n" });
    const res = await sync(gh, disk, freshLink(), opts);
    expect(gh.files()["note.md"]).toBe("lower on GitHub\n");
    expect(disk.snapshot()["note.md"]).toBe("lower here\n");
    expect(res.summary.skipped.map((s) => s.path)).toContain("note.md");
  });

  it("never deletes a note iCloud offloaded from this device", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a\n", "b.md": "b\n" });
    const disk = new FakeDisk({ "a.md": "a\n", "b.md": "b\n" });
    const first = await sync(gh, disk, freshLink(), opts);
    // iCloud evicts b.md: Rust lists it with an empty sha.
    disk.files.delete("b.md");
    const list = disk.listFiles.bind(disk);
    disk.listFiles = async () => [...(await list()), { path: "b.md", size: 0, sha: "" }];
    const res = await sync(gh, disk, first.link, opts);
    expect(gh.files()["b.md"]).toBe("b\n");
    expect(res.summary.deletedRemote).toEqual([]);
    expect(res.link.base.files["b.md"]).toBe(first.link.base.files["b.md"]);
  });

  it("still sees a GitHub delete made while a note was offloaded, once it downloads", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "a.md": "a\n", "b.md": "b\n" });
    const disk = new FakeDisk({ "a.md": "a\n", "b.md": "b\n" });
    const first = await sync(gh, disk, freshLink(), opts);
    await gh.seed({ "a.md": "a\n" }); // b.md deleted on GitHub
    const saved = disk.files.get("b.md")!;
    disk.files.delete("b.md");
    const list = disk.listFiles.bind(disk);
    disk.listFiles = async () => [...(await list()), { path: "b.md", size: 0, sha: "" }];
    const mid = await sync(gh, disk, first.link, opts);
    // iCloud brings it back before the next pass.
    disk.listFiles = list;
    disk.files.set("b.md", saved);
    const res = await sync(gh, disk, mid.link, opts);
    expect(res.summary.deletedLocal).toEqual(["b.md"]);
  });

  it("skips one file the disk refuses and still syncs the rest", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "bad.md": "x\n", "good.md": "y\n" });
    const disk = new FakeDisk({ "mine.md": "z\n" });
    const write = disk.writeFile.bind(disk);
    disk.writeFile = async (path, expected, b) => {
      if (path === "bad.md") throw new Error("illegal file name");
      return write(path, expected, b);
    };
    const res = await sync(gh, disk, freshLink(), opts);
    expect(disk.snapshot()["good.md"]).toBe("y\n");
    expect(gh.files()["mine.md"]).toBe("z\n");
    expect(res.summary.skipped).toEqual([{ path: "bad.md", reason: "illegal file name" }]);
    // The skipped path is retried: the base doesn't claim it.
    expect(res.link.base.files["bad.md"]).toBeUndefined();
  });

  it("keeps both versions of a binary both sides changed", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "p.png": "\u0000one" });
    const disk = new FakeDisk(gh.files());
    const { link } = await syncOnce(gh, disk, freshLink(), opts);
    await gh.seed({ "p.png": "\u0000two" });
    disk.files.set("p.png", bytes("\u0000three"));
    const res = await syncOnce(gh, disk, link, opts);
    expect(res.summary.conflicts).toEqual(["p.png"]);
    expect(disk.snapshot()).toEqual({ "p (GitHub conflict).png": "\u0000two", "p.png": "\u0000three" });
    expect(gh.files()).toEqual(disk.snapshot());
  });

  it("leaves a conflict alone, every pass, when this device's side is too big to upload", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "p.png": "\u0000one" });
    const disk = new FakeDisk(gh.files());
    let { link } = await syncOnce(gh, disk, freshLink(), opts);
    await gh.seed({ "p.png": "\u0000two" });
    disk.files.set("p.png", bytes("\u0000three, too big"));

    for (let pass = 0; pass < 3; pass++) {
      const res = await syncOnce(gh, disk, link, { ...opts, maxFileBytes: 10 });
      expect(res.summary.skipped).toEqual([{ path: "p.png", reason: "larger than 50 MB" }]);
      expect(res.summary.conflicts).toEqual([]);
      link = res.link;
    }
    expect(disk.snapshot()).toEqual({ "p.png": "\u0000three, too big" });
    expect(gh.files()).toEqual({ "p.png": "\u0000two" });
  });

  it("leaves both spellings of a case clash alone, on every side, every pass", async () => {
    const gh = new FakeGitHub();
    await gh.seed({ "Note.md": "upper", "note.md": "lower", "other.md": "o" });
    // A case-sensitive disk can hold both, like GitHub.
    const disk = new FakeDisk(gh.files());

    const first = await sync(gh, disk, freshLink(), opts);
    expect(first.summary.skipped.map((s) => s.path).sort()).toEqual(["Note.md", "note.md"]);
    // A clash means the base can't stand in for the tree next time.
    expect(first.link.base.commit).toBeNull();

    disk.files.set("Note.md", bytes("upper, edited here"));
    const second = await sync(gh, disk, first.link, opts);
    expect(second.summary.pushed).toEqual([]);
    expect(second.summary.deletedLocal).toEqual([]);
    expect(disk.trash).toEqual([]);
    expect(disk.snapshot()).toEqual({ "Note.md": "upper, edited here", "note.md": "lower", "other.md": "o" });
    expect(gh.files()).toEqual({ "Note.md": "upper", "note.md": "lower", "other.md": "o" });
  });
});
