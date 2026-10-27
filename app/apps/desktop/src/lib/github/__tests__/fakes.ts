/** In-memory GitHub + vault disk for the GitHub sync engine tests. */
import { NotFastForwardError } from "../client";
import { gitBlobSha, type GitHubPort, type LocalFile, type LocalIO } from "../engine";

const te = new TextEncoder();
const td = new TextDecoder();
export const bytes = (s: string) => te.encode(s);
export const text = (b: Uint8Array) => td.decode(b);

let counter = 0;
const id = (p: string) => `${p}${(++counter).toString(16).padStart(8, "0")}`;

export class FakeGitHub implements GitHubPort {
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  head: string | null = null;
  calls: string[] = [];
  /** Git modes by path for entries that aren't plain files (a symlink is 120000). */
  modes = new Map<string, string>();
  /** Run just before the next updateBranch: simulate a concurrent push. */
  beforeUpdate: (() => Promise<void>) | null = null;

  /** Seed the branch with files (as one commit). */
  async seed(files: Record<string, string>): Promise<void> {
    const tree = new Map<string, string>();
    for (const [p, c] of Object.entries(files)) tree.set(p, await this.putBlob(bytes(c)));
    const t = id("t");
    this.trees.set(t, tree);
    const c = id("c");
    this.commits.set(c, { tree: t, parents: this.head ? [this.head] : [], message: "seed" });
    this.head = c;
  }

  async putBlob(b: Uint8Array): Promise<string> {
    const sha = await gitBlobSha(b);
    this.blobs.set(sha, b);
    return sha;
  }

  files(): Record<string, string> {
    if (!this.head) return {};
    const tree = this.trees.get(this.commits.get(this.head)!.tree)!;
    return Object.fromEntries([...tree].map(([p, s]) => [p, text(this.blobs.get(s)!)]));
  }

  async branchHead() {
    this.calls.push("branchHead");
    return this.head;
  }
  async commitTree(_o: string, _r: string, commit: string) {
    this.calls.push("commitTree");
    return this.commits.get(commit)!.tree;
  }
  async tree(_o: string, _r: string, sha: string) {
    this.calls.push("tree");
    return [...this.trees.get(sha)!].map(([path, s]) => ({
      path,
      sha: s,
      size: this.blobs.get(s)!.length,
      ...(this.modes.has(path) ? { mode: this.modes.get(path) } : {}),
    }));
  }
  async blob(_o: string, _r: string, sha: string) {
    this.calls.push("blob");
    const b = this.blobs.get(sha);
    if (!b) throw new Error(`no blob ${sha}`);
    return b;
  }
  async createBlob(_o: string, _r: string, b: Uint8Array) {
    this.calls.push("createBlob");
    return this.putBlob(b);
  }
  async createTree(_o: string, _r: string, baseTree: string, entries: { path: string; sha: string | null }[]) {
    this.calls.push("createTree");
    const t = new Map(this.trees.get(baseTree)!);
    for (const e of entries) {
      if (e.sha === null) t.delete(e.path);
      else {
        if (!this.blobs.has(e.sha)) throw new Error(`tree names unknown blob ${e.sha}`);
        // Like GitHub: an entry replaces whatever sits at its path, a whole
        // folder included, and a file where one of its folders should be.
        for (const p of [...t.keys()]) if (p.startsWith(`${e.path}/`) || e.path.startsWith(`${p}/`)) t.delete(p);
        t.set(e.path, e.sha);
        this.modes.delete(e.path);
      }
    }
    const sha = id("t");
    this.trees.set(sha, t);
    return sha;
  }
  async createCommit(_o: string, _r: string, message: string, tree: string, parents: string[]) {
    this.calls.push("createCommit");
    const sha = id("c");
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }
  async updateBranch(_o: string, _r: string, _b: string, sha: string) {
    this.calls.push("updateBranch");
    if (this.beforeUpdate) {
      const f = this.beforeUpdate;
      this.beforeUpdate = null;
      await f();
    }
    const parent = this.commits.get(sha)!.parents[0];
    if (parent !== this.head) throw new NotFastForwardError();
    this.head = sha;
  }
  async putFirstFile(_o: string, _r: string, path: string, b: Uint8Array) {
    this.calls.push("putFirstFile");
    if (this.head) throw new Error("not empty");
    await this.seed({ [path]: text(b) });
  }
}

export class FakeDisk implements LocalIO {
  files = new Map<string, Uint8Array>();
  trash: string[] = [];
  /** Paths whose next write/trash should be refused (the editor got there first). */
  refuse = new Set<string>();

  constructor(init: Record<string, string> = {}) {
    for (const [p, c] of Object.entries(init)) this.files.set(p, bytes(c));
  }
  snapshot(): Record<string, string> {
    return Object.fromEntries([...this.files].map(([p, b]) => [p, text(b)]).sort());
  }
  async listFiles(): Promise<LocalFile[]> {
    const out: LocalFile[] = [];
    for (const [path, b] of this.files) out.push({ path, size: b.length, sha: await gitBlobSha(b) });
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }
  async readFile(path: string) {
    const b = this.files.get(path);
    if (!b) throw new Error(`no file ${path}`);
    return b;
  }
  async writeFile(path: string, expected: string | null, b: Uint8Array) {
    if (this.refuse.delete(path)) return false;
    const cur = this.files.get(path);
    const curSha = cur ? await gitBlobSha(cur) : null;
    if (curSha !== expected) return false;
    this.files.set(path, b);
    return true;
  }
  async trashFile(path: string, expected: string, stamp: string) {
    if (this.refuse.delete(path)) return false;
    const cur = this.files.get(path);
    if (!cur || (await gitBlobSha(cur)) !== expected) return false;
    this.files.delete(path);
    this.trash.push(`${stamp}/${path}`);
    return true;
  }
}
