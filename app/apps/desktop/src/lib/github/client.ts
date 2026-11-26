/**
 * A thin GitHub REST client: exactly the calls vault sync needs, nothing else.
 *
 * Runs in the webview — `api.github.com` answers CORS for any origin — with an
 * injectable `fetch` so the engine's tests drive a fake GitHub. The token is
 * the user's device-flow token from the keychain (see `auth.ts`).
 *
 * Reads use the Git Data API (refs → commit → recursive tree → blobs) because
 * a tree lists every file's blob sha in one call: that is what lets a sync pass
 * on an unchanged vault cost one request. Writes build one commit per pass
 * (blobs → tree on top of the head's tree → commit → fast-forward the ref), so
 * a pass is atomic on GitHub: either all of it lands or none of it does.
 */

export const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

/** The ref moved under us (someone pushed): re-plan and try again. */
export class NotFastForwardError extends GitHubError {
  constructor() {
    super("GitHub branch moved during sync", 422);
    this.name = "NotFastForwardError";
  }
}

export interface GitHubUser {
  login: string;
  name: string | null;
  avatarUrl: string;
}

export interface GitHubRepo {
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  canPush: boolean;
  updatedAt: string;
  htmlUrl: string;
}

export interface TreeFile {
  path: string;
  sha: string;
  size: number;
  /**
   * Git mode: "100644" or "100755" for a file, "120000" for a symlink,
   * "160000" for a submodule; absent when unknown.
   */
  mode?: string;
}

/** A plain file, the only kind sync reads or writes. Symlinks and submodules only take up a name. */
export const isRegularFile = (f: TreeFile): boolean => !f.mode || f.mode === "100644" || f.mode === "100755";

type Fetch = typeof fetch;

/** base64 ↔ bytes without Node's Buffer (this runs in the webview). */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const enc = encodeURIComponent;

function toRepo(r: any): GitHubRepo {
  return {
    owner: r.owner?.login ?? "",
    name: r.name,
    fullName: r.full_name,
    private: !!r.private,
    defaultBranch: r.default_branch ?? "main",
    canPush: r.permissions ? !!r.permissions.push : true,
    updatedAt: r.pushed_at ?? r.updated_at ?? "",
    htmlUrl: r.html_url ?? `https://github.com/${r.full_name}`,
  };
}

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: Fetch = (...a) => fetch(...a),
  ) {}

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    okStatuses: number[] = [],
  ): Promise<{ status: number; data: T }> {
    const res = await this.fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok || okStatuses.includes(res.status)) return { status: res.status, data };
    const msg = (data && typeof data.message === "string" && data.message) || `HTTP ${res.status}`;
    if (res.status === 401) throw new GitHubError("GitHub sign-in expired or was revoked", 401);
    if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") {
      throw new GitHubError("GitHub rate limit reached; sync will retry later", 403);
    }
    throw new GitHubError(`GitHub: ${msg}`, res.status);
  }

  async user(): Promise<GitHubUser> {
    const { data } = await this.call<any>("GET", "/user");
    return { login: data.login, name: data.name ?? null, avatarUrl: data.avatar_url ?? "" };
  }

  /** Repos the user can see, most recently pushed first. */
  async listRepos(maxPages = 5): Promise<GitHubRepo[]> {
    const out: GitHubRepo[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const { data } = await this.call<any[]>(
        "GET",
        `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`,
      );
      out.push(...data.map(toRepo));
      if (data.length < 100) break;
    }
    return out;
  }

  async repo(owner: string, name: string): Promise<GitHubRepo> {
    const { data } = await this.call<any>("GET", `/repos/${enc(owner)}/${enc(name)}`);
    return toRepo(data);
  }

  /** A new private repo with a first commit, so the Git Data API works on it. */
  async createRepo(name: string, description: string): Promise<GitHubRepo> {
    const { data } = await this.call<any>("POST", "/user/repos", {
      name,
      description,
      private: true,
      auto_init: true,
    });
    return toRepo(data);
  }

  /**
   * Head commit of a branch; null only when the whole repo is empty (409). A
   * missing branch in a repo that has commits is an error, never "empty":
   * treating it as empty would commit to the default branch instead.
   */
  async branchHead(owner: string, name: string, branch: string): Promise<string | null> {
    const { status, data } = await this.call<any>(
      "GET",
      `/repos/${enc(owner)}/${enc(name)}/git/ref/heads/${branch.split("/").map(enc).join("/")}`,
      undefined,
      [404, 409],
    );
    if (status === 409) return null;
    if (status === 404) {
      throw new GitHubError(`The branch "${branch}" no longer exists on GitHub. Link the workspace again to pick one.`, 404);
    }
    return data?.object?.sha ?? null;
  }

  async commitTree(owner: string, name: string, commit: string): Promise<string> {
    const { data } = await this.call<any>(
      "GET",
      `/repos/${enc(owner)}/${enc(name)}/git/commits/${enc(commit)}`,
    );
    return data.tree.sha;
  }

  /**
   * Every file under the tree, symlinks and submodules included: sync never
   * reads or writes those ({@link isRegularFile}), but a push must not land on
   * their names.
   */
  async tree(owner: string, name: string, treeSha: string): Promise<TreeFile[]> {
    const { data } = await this.call<any>(
      "GET",
      `/repos/${enc(owner)}/${enc(name)}/git/trees/${enc(treeSha)}?recursive=1`,
    );
    if (data.truncated) {
      throw new GitHubError("This repository is too large for GitHub sync (tree truncated)", 413);
    }
    return (data.tree as any[])
      .filter((e) => e.type === "blob" || e.type === "commit")
      .map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0, mode: e.mode }));
  }

  async blob(owner: string, name: string, sha: string): Promise<Uint8Array> {
    const { data } = await this.call<any>(
      "GET",
      `/repos/${enc(owner)}/${enc(name)}/git/blobs/${enc(sha)}`,
    );
    if (data.encoding === "base64") return base64ToBytes(data.content);
    return new TextEncoder().encode(data.content ?? "");
  }

  async createBlob(owner: string, name: string, bytes: Uint8Array): Promise<string> {
    const { data } = await this.call<any>("POST", `/repos/${enc(owner)}/${enc(name)}/git/blobs`, {
      content: bytesToBase64(bytes),
      encoding: "base64",
    });
    return data.sha;
  }

  async createTree(
    owner: string,
    name: string,
    baseTree: string,
    entries: { path: string; sha: string | null; mode?: string }[],
  ): Promise<string> {
    const { data } = await this.call<any>("POST", `/repos/${enc(owner)}/${enc(name)}/git/trees`, {
      base_tree: baseTree,
      tree: entries.map((e) => ({ path: e.path, mode: e.mode ?? "100644", type: "blob", sha: e.sha })),
    });
    return data.sha;
  }

  async createCommit(
    owner: string,
    name: string,
    message: string,
    tree: string,
    parents: string[],
  ): Promise<string> {
    const { data } = await this.call<any>(
      "POST",
      `/repos/${enc(owner)}/${enc(name)}/git/commits`,
      { message, tree, parents },
    );
    return data.sha;
  }

  /** Fast-forward only. A moved branch surfaces as {@link NotFastForwardError}. */
  async updateBranch(owner: string, name: string, branch: string, sha: string): Promise<void> {
    try {
      await this.call(
        "PATCH",
        `/repos/${enc(owner)}/${enc(name)}/git/refs/heads/${branch.split("/").map(enc).join("/")}`,
        { sha, force: false },
      );
    } catch (e) {
      if (e instanceof GitHubError && e.status === 422) throw new NotFastForwardError();
      throw e;
    }
  }

  /**
   * First file into an EMPTY repo. The Git Data API refuses every write until
   * a repo has one commit; the contents API is the one door that creates it.
   */
  async putFirstFile(
    owner: string,
    name: string,
    path: string,
    bytes: Uint8Array,
    message: string,
  ): Promise<void> {
    // No `branch`: an empty repo has none yet, and naming one is refused. The
    // first commit lands on the repo's default branch, which is what we link.
    await this.call(
      "PUT",
      `/repos/${enc(owner)}/${enc(name)}/contents/${path.split("/").map(enc).join("/")}`,
      { message, content: bytesToBase64(bytes) },
    );
  }
}
