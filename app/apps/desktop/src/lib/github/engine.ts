/**
 * One GitHub sync pass: pull → three-way plan → apply locally → one commit.
 *
 * Pure orchestration over two injected ports, so vitest runs it against a fake
 * GitHub and an in-memory disk:
 *   - `GitHubClient` (client.ts) for the repo,
 *   - `LocalIO` for the vault (production: Rust `github_*` commands, which
 *     write and trash by compare-and-swap on the blob sha).
 *
 * The persisted state is the link (`.context/github.json`): which repo/branch,
 * and the BASE — `path → blob sha` both sides agreed on at the end of the last
 * pass, plus the commit that was. It is only saved after a pass completes, and
 * it is rebuilt per path from what actually happened, so a pass that dies half
 * way (a crash, a refused write, a branch that moved) simply re-plans next time
 * from whatever is now true on each side.
 *
 * Disk writes land like any outside editor's: the watcher sees them, the bridge
 * merges them into an open note's CRDT, and the Noam sync server (if the vault
 * has one) carries them to teammates. GitHub sync never touches the CRDT.
 */
import { GitHubClient, GitHubError, isRegularFile, NotFastForwardError, type TreeFile } from "./client";
import { merge3 } from "./merge";
import { isSyncablePath } from "./paths";
import { conflictCopyPath, deleteCap, planSync, type SyncAction } from "./plan";

/** The slice of {@link GitHubClient} a pass uses (tests pass a fake). */
export type GitHubPort = Pick<
  GitHubClient,
  | "branchHead"
  | "commitTree"
  | "tree"
  | "blob"
  | "createBlob"
  | "createTree"
  | "createCommit"
  | "updateBranch"
  | "putFirstFile"
>;

export interface LocalFile {
  path: string;
  size: number;
  sha: string;
}

export interface LocalIO {
  listFiles(): Promise<LocalFile[]>;
  readFile(path: string): Promise<Uint8Array>;
  /** Write only if the file's current blob sha is `expectedSha` (null = absent). */
  writeFile(path: string, expectedSha: string | null, bytes: Uint8Array): Promise<boolean>;
  /** Move to `.context/trash/<stamp>/` only if its blob sha is still `expectedSha`. */
  trashFile(path: string, expectedSha: string, stamp: string): Promise<boolean>;
}

export interface LinkState {
  version: 1;
  owner: string;
  repo: string;
  branch: string;
  htmlUrl: string;
  base: { commit: string | null; files: Record<string, string> };
  lastSyncAt?: number;
  lastSummary?: SyncSummary;
}

export interface SyncSummary {
  commit: string | null;
  pulled: string[];
  pushed: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  merged: string[];
  /** Paths whose GitHub version was saved next to them as a conflict copy. */
  conflicts: string[];
  skipped: { path: string; reason: string }[];
}

export class BulkDeleteError extends Error {
  constructor(
    readonly side: "local" | "remote",
    readonly count: number,
  ) {
    super(
      side === "local"
        ? `GitHub sync stopped: it would delete ${count} files from this device. Check the repo, then use Sync anyway if that's right.`
        : `GitHub sync stopped: it would delete ${count} files from GitHub. Check the workspace folder, then use Sync anyway if that's right.`,
    );
    this.name = "BulkDeleteError";
  }
}

/**
 * A pass stopped (the branch moved, the network dropped, GitHub refused) after
 * it may have changed files on this device. Those came from the head the pass
 * planned against, and `link`'s base counts them as agreed with GitHub: the
 * caller must keep it, because planning from the old base would read them as
 * local edits and push them back over newer GitHub changes. `reason` is what
 * stopped the pass.
 */
export class PassStoppedError extends Error {
  constructor(
    readonly reason: unknown,
    readonly link: LinkState,
  ) {
    super(String((reason as Error)?.message ?? reason));
    this.name = "PassStoppedError";
  }
}

export interface SyncOptions {
  /** Trash stamp for files GitHub deleted (one folder per pass). */
  stamp: string;
  /** Skip the delete cap — only after the user saw {@link BulkDeleteError}. */
  allowBulkDelete?: boolean;
  /** Larger files are left out of the push (GitHub's blob API caps at 100 MB). */
  maxFileBytes?: number;
  /** Shown in the commit body ("from <device>"). */
  deviceName?: string;
}

export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Git's blob id, computed the same way Rust and GitHub do. */
export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const buf = new Uint8Array(head.length + bytes.length);
  buf.set(head, 0);
  buf.set(bytes, head.length);
  const digest = await crypto.subtle.digest("SHA-1", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** UTF-8 text with no NUL byte, or null for anything binary. */
function asText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function emptySummary(): SyncSummary {
  return {
    commit: null,
    pulled: [],
    pushed: [],
    deletedLocal: [],
    deletedRemote: [],
    merged: [],
    conflicts: [],
    skipped: [],
  };
}

export function summaryCount(s: SyncSummary): number {
  return (
    s.pulled.length +
    s.pushed.length +
    s.deletedLocal.length +
    s.deletedRemote.length +
    s.merged.length +
    s.conflicts.length
  );
}

function commitMessage(s: SyncSummary, deviceName?: string): string {
  const changed = s.pushed.length + s.deletedRemote.length + s.merged.length + s.conflicts.length;
  const title = `Sync ${changed} ${changed === 1 ? "file" : "files"} from Noam`;
  const lines = [
    ...s.pushed.map((p) => `Updated ${p}`),
    ...s.merged.map((p) => `Merged ${p}`),
    ...s.conflicts.map((p) => `Kept both versions of ${p}`),
    ...s.deletedRemote.map((p) => `Deleted ${p}`),
  ];
  const shown = lines.slice(0, 30);
  if (lines.length > shown.length) shown.push(`…and ${lines.length - shown.length} more`);
  const footer = deviceName ? [`From ${deviceName}`] : [];
  return [title, "", ...shown, ...(footer.length ? ["", ...footer] : [])].join("\n");
}

const sortedFiles = (m: Map<string, string>): Record<string, string> =>
  Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * Run one pass. Anything that stops it once it starts applying the plan comes
 * out as a {@link PassStoppedError}; see {@link sync} for a moved branch.
 */
export async function syncOnce(
  gh: GitHubPort,
  io: LocalIO,
  link: LinkState,
  opts: SyncOptions,
): Promise<{ link: LinkState; summary: SyncSummary }> {
  const { owner, repo, branch } = link;
  const maxBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
  const summary = emptySummary();

  let head = await gh.branchHead(owner, repo, branch);
  let localFiles = await io.listFiles();
  if (head === null) {
    // An empty repo: the Git Data API refuses writes until one commit exists.
    const first = localFiles.find((f) => f.sha !== "" && f.size <= maxBytes);
    if (!first) {
      return { link: { ...link, lastSyncAt: Date.now() }, summary };
    }
    await gh.putFirstFile(owner, repo, first.path, await io.readFile(first.path), "Start workspace from Noam");
    head = await gh.branchHead(owner, repo, branch);
    if (head === null) throw new Error(`GitHub branch "${branch}" wasn't created`);
    localFiles = await io.listFiles();
  }

  // Remote snapshot. An unmoved head means GitHub still holds exactly the base,
  // but the base lists only the files sync manages: a path new to this vault
  // still needs the tree, where a file or folder sync leaves alone may hold
  // its name.
  const inBase = new Set(Object.keys(link.base.files));
  let remoteFiles: TreeFile[];
  // GitHub's symlinks and submodules: never synced, but their names are taken.
  let linked: TreeFile[] = [];
  let headTree: string | null = null;
  if (head === link.base.commit && localFiles.every((f) => inBase.has(f.path))) {
    remoteFiles = Object.entries(link.base.files).map(([path, sha]) => ({ path, sha, size: 0 }));
  } else {
    headTree = await gh.commitTree(owner, repo, head);
    const entries = await gh.tree(owner, repo, headTree);
    remoteFiles = entries.filter(isRegularFile);
    linked = entries.filter((f) => !isRegularFile(f));
  }

  // Names that can't be synced as they stand stay out of the plan on all three
  // sides, everything at or under them included, until they are fixed. Leaving
  // one out of only one side would read as a delete on the next pass.
  // - Two GitHub names differing only in case, files or folders, are one on a
  //   macOS/Windows disk and two on a case-sensitive one.
  // - A name that is a file on one side and a folder on the other, GitHub
  //   files sync leaves alone included: the pull can't make the file, and
  //   pushing ours would replace what GitHub holds there without counting
  //   as a delete.
  // - A name GitHub holds as a symlink or submodule, for the same reason.
  const syncable = remoteFiles.filter((f) => isSyncablePath(f.path));
  const prefixes = (path: string) => path.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const spellings = new Map<string, Set<string>>();
  for (const f of syncable) {
    for (const p of prefixes(f.path)) {
      const lower = p.toLowerCase();
      const seen = spellings.get(lower) ?? new Set<string>();
      spellings.set(lower, seen.add(p));
    }
  }
  const everyPath = [...remoteFiles, ...linked, ...localFiles].map((f) => f.path);
  const linkNames = new Set(linked.map((f) => f.path.toLowerCase()));
  const fileNames = new Set(everyPath.map((p) => p.toLowerCase()));
  const folderNames = new Set(everyPath.flatMap((p) => prefixes(p).slice(0, -1).map((d) => d.toLowerCase())));
  const fileAndFolder = new Set([...folderNames].filter((d) => fileNames.has(d)));
  // A file iCloud offloaded from this device (Rust lists it with no sha): its
  // bytes are elsewhere, so it is neither pushed nor read as deleted.
  const evicted = new Set(localFiles.filter((f) => f.sha === "").map((f) => f.path.toLowerCase()));
  const clash = (path: string): string | null => {
    if (evicted.has(path.toLowerCase())) return "waiting for iCloud to download it to this device";
    for (const p of prefixes(path)) {
      const lower = p.toLowerCase();
      if ((spellings.get(lower)?.size ?? 0) > 1) return "differs from another file only by letter case";
      if (linkNames.has(lower)) return "is a symlink or submodule on GitHub";
      if (fileAndFolder.has(lower)) return "is a file on one side and a folder on the other";
    }
    return null;
  };
  const clashes = (path: string) => clash(path) !== null;
  const reported = new Set<string>();
  const leftOut = (path: string) => {
    const reason = clash(path);
    if (reason && !reported.has(path)) {
      reported.add(path);
      summary.skipped.push({ path, reason });
    }
    return reason !== null;
  };
  const remote = new Map<string, string>();
  const remoteSize = new Map<string, number>();
  const remoteMode = new Map<string, string>();
  for (const f of syncable) {
    if (leftOut(f.path)) continue;
    remote.set(f.path, f.sha);
    remoteSize.set(f.path, f.size);
    if (f.mode) remoteMode.set(f.path, f.mode);
  }
  const planned = localFiles.filter((f) => !leftOut(f.path));
  const local = new Map(planned.map((f) => [f.path, f.sha] as const));
  const localSize = new Map(planned.map((f) => [f.path, f.size] as const));
  const base = new Map(Object.entries(link.base.files).filter(([path]) => !clashes(path)));
  // GitHub's tree no longer matches the base for what was left out, a path
  // only the base still lists included (a file deleted here that GitHub turned
  // into a symlink), so the next pass must read the tree rather than trust an
  // unmoved head.
  const clashFound = reported.size > 0 || base.size < Object.keys(link.base.files).length;
  const plan = planSync(base, local, remote);

  const cap = deleteCap(base.size);
  if (!opts.allowBulkDelete) {
    if (plan.deleteLocal > cap) throw new BulkDeleteError("local", plan.deleteLocal);
    if (plan.deleteRemote > cap) throw new BulkDeleteError("remote", plan.deleteRemote);
  }

  // Blobs GitHub already has: pushing one of these needs no upload (a rename,
  // a revert, a conflict copy of the remote version).
  const remoteKnows = new Set<string>([...remote.values(), ...base.values()]);
  // Clashing paths keep whatever base they had; only planned paths move it.
  const newBase = new Map(Object.entries(link.base.files));
  // The base a retry needs if the commit doesn't land: the old one, moved
  // only for paths where this device already matches the head planned against.
  const settled = new Map(Object.entries(link.base.files));
  const treeEntries: { path: string; sha: string | null; mode?: string }[] = [];
  const reserved = new Set<string>();
  // Set when a path ends the pass with base != GitHub (a refused write, or a
  // case clash left out of the plan). The base is then no stand-in for the
  // head's tree, so the next pass must read the tree instead of trusting an
  // unmoved head.
  // An offloaded file left out of the plan keeps its old base entry even if
  // GitHub deleted it, so the base no longer stands in for the head's tree.
  let diverged = clashFound || evicted.size > 0;
  const skip = (path: string, reason: string, divergent = true) => {
    summary.skipped.push({ path, reason });
    if (divergent) diverged = true;
  };

  // How GitHub spells each name it keeps after this pass, unsynced paths
  // included. A push spelling a name differently (`A/x.md` beside `a/`) would
  // make GitHub hold both, which every later pass leaves out. A case-only
  // rename still goes through: its old spelling is deleted in the same commit.
  const dropped = new Set(plan.actions.flatMap((a) => (a.kind === "deleteRemote" ? [a.path] : [])));
  const spelled = new Map<string, string>();
  const keep = (path: string) => {
    for (const p of prefixes(path)) if (!spelled.has(p.toLowerCase())) spelled.set(p.toLowerCase(), p);
  };
  const respells = (path: string) => prefixes(path).some((p) => (spelled.get(p.toLowerCase()) ?? p) !== p);
  // Decided before anything is applied, so a refused push that renamed or
  // moved a note (the same path but for case, or the same bytes) holds back
  // the delete of its old path too. Otherwise GitHub would lose the note.
  // A held-back delete keeps its old spelling on GitHub, which can refuse
  // another push, so this repeats until nothing more is held back.
  const heldBack = new Set<string>();
  let refused = new Set<string>();
  for (;;) {
    spelled.clear();
    for (const f of [...remoteFiles, ...linked]) if (!dropped.has(f.path) || heldBack.has(f.path)) keep(f.path);
    refused = new Set();
    for (const a of plan.actions) {
      if (a.kind !== "push") continue;
      if (respells(a.path)) refused.add(a.path);
      else keep(a.path);
    }
    const names = new Set([...refused].map((p) => p.toLowerCase()));
    const shas = new Set(plan.actions.flatMap((a) => (a.kind === "push" && refused.has(a.path) ? [a.local] : [])));
    const before = heldBack.size;
    for (const p of dropped) if (names.has(p.toLowerCase()) || shas.has(base.get(p) ?? "")) heldBack.add(p);
    if (heldBack.size === before) break;
  }

  const upload = async (path: string, listedSha: string, bytes?: Uint8Array): Promise<string | null> => {
    if (!bytes && remoteKnows.has(listedSha)) return listedSha;
    if ((localSize.get(path) ?? 0) > maxBytes || (bytes && bytes.length > maxBytes)) {
      // Divergent only when GitHub no longer holds the base for this path (an
      // edit here beating a delete there); a plain local edit leaves it be.
      skip(path, "larger than 50 MB", remote.get(path) !== base.get(path));
      return null;
    }
    const data = bytes ?? (await io.readFile(path));
    return gh.createBlob(owner, repo, data);
  };

  const apply = async (a: SyncAction) => {
    switch (a.kind) {
      case "same":
        for (const m of [newBase, settled]) {
          if (a.sha === undefined) m.delete(a.path);
          else m.set(a.path, a.sha);
        }
        return;
      case "pull": {
        if ((remoteSize.get(a.path) ?? 0) > maxBytes) {
          skip(a.path, "larger than 50 MB on GitHub");
          return;
        }
        const bytes = await gh.blob(owner, repo, a.remote);
        if (await io.writeFile(a.path, a.local ?? null, bytes)) {
          newBase.set(a.path, a.remote);
          settled.set(a.path, a.remote);
          summary.pulled.push(a.path);
        } else {
          skip(a.path, "changed on this device during sync");
        }
        return;
      }
      case "deleteLocal":
        if (await io.trashFile(a.path, a.local, opts.stamp)) {
          newBase.delete(a.path);
          settled.delete(a.path);
          summary.deletedLocal.push(a.path);
        } else {
          skip(a.path, "changed on this device during sync");
        }
        return;
      case "push": {
        if (refused.has(a.path)) {
          const divergent = remote.get(a.path) !== base.get(a.path);
          skip(a.path, "differs from a GitHub folder or file only by letter case", divergent);
          return;
        }
        const sha = await upload(a.path, a.local);
        if (sha) {
          treeEntries.push({ path: a.path, sha });
          newBase.set(a.path, sha);
          summary.pushed.push(a.path);
        }
        return;
      }
      case "deleteRemote":
        if (heldBack.has(a.path)) {
          skip(a.path, "kept on GitHub until its new name here can be synced", false);
          return;
        }
        treeEntries.push({ path: a.path, sha: null });
        newBase.delete(a.path);
        summary.deletedRemote.push(a.path);
        return;
      case "merge":
        await mergeOne(a);
        return;
    }
  };

  const mergeOne = async (a: Extract<SyncAction, { kind: "merge" }>) => {
    // Before anything is written: refusing the upload later would leave a
    // conflict copy behind with the conflict unresolved, one more every pass.
    if ((localSize.get(a.path) ?? 0) > maxBytes) {
      skip(a.path, "larger than 50 MB");
      return;
    }
    const localBytes = await io.readFile(a.path);
    if ((await gitBlobSha(localBytes)) !== a.local) {
      skip(a.path, "changed on this device during sync");
      return;
    }
    const remoteBytes = await gh.blob(owner, repo, a.remote);
    const ours = asText(localBytes);
    const theirs = asText(remoteBytes);
    if (a.base !== undefined && ours !== null && theirs !== null) {
      const baseText = asText(await gh.blob(owner, repo, a.base));
      const merged = baseText === null ? null : merge3(baseText, ours, theirs);
      const mergedBytes = new TextEncoder().encode(merged ?? "");
      // A merge too big to upload is no merge: written here, it would leave a
      // file no pass can sync. Keep both versions instead; each side fits.
      if (merged !== null && (merged === theirs || mergedBytes.length <= maxBytes)) {
        if (merged !== ours && !(await io.writeFile(a.path, a.local, mergedBytes))) {
          skip(a.path, "changed on this device during sync");
          return;
        }
        // The file here now holds GitHub's side too.
        settled.set(a.path, a.remote);
        const sha = merged === theirs ? a.remote : await upload(a.path, a.local, mergedBytes);
        if (!sha) {
          diverged = true;
          return;
        }
        if (sha !== a.remote) treeEntries.push({ path: a.path, sha });
        newBase.set(a.path, sha);
        summary.merged.push(a.path);
        return;
      }
    }
    // Keep both: ours stays put, GitHub's lands beside it, both get committed.
    const copy = conflictCopyPath(
      a.path,
      // Any name either side already uses, as a file or a folder: a copy
      // pushed where GitHub has a folder would replace everything in it.
      (p) => [fileNames, folderNames, reserved].some((names) => names.has(p.toLowerCase())),
    );
    reserved.add(copy.toLowerCase());
    if (!(await io.writeFile(copy, null, remoteBytes))) {
      skip(a.path, "couldn't save GitHub's version beside it");
      return;
    }
    // GitHub's version is kept beside it now, so ours is a plain local edit.
    settled.set(a.path, a.remote);
    const sha = await upload(a.path, a.local, localBytes);
    if (!sha) {
      diverged = true;
      return;
    }
    treeEntries.push({ path: a.path, sha }, { path: copy, sha: a.remote });
    newBase.set(a.path, sha);
    newBase.set(copy, a.remote);
    summary.conflicts.push(a.path);
  };

  let commit = head;
  try {
    for (const a of plan.actions) {
      try {
        await apply(a);
      } catch (e) {
        // One file GitHub or the disk refuses (an illegal name here, a blob
        // GitHub won't serve) must not stop every other file from syncing.
        // Auth, rate-limit and branch-moved errors still end the pass.
        if (e instanceof NotFastForwardError) throw e;
        if (e instanceof GitHubError && (e.status === 401 || e.status === 403 || e.status >= 500)) throw e;
        if (e instanceof TypeError) throw e; // fetch failed: offline
        // What the action already changed here stays counted (a conflict copy
        // it wrote), or the next pass would do it again.
        const agreed = settled.get(a.path);
        if (agreed === undefined) newBase.delete(a.path);
        else newBase.set(a.path, agreed);
        skip(a.path, String((e as Error)?.message ?? e));
      }
    }

    if (treeEntries.length > 0) {
      const baseTree = headTree ?? (await gh.commitTree(owner, repo, head));
      // Keep each file's mode (an executable script stays executable). An
      // unmoved head skipped reading the tree, so read it now for the modes.
      if (headTree === null && treeEntries.some((e) => e.sha !== null && base.has(e.path))) {
        for (const f of await gh.tree(owner, repo, baseTree)) {
          if (f.mode && isRegularFile(f)) remoteMode.set(f.path, f.mode);
        }
      }
      for (const e of treeEntries) {
        const mode = remoteMode.get(e.path);
        if (mode && e.sha !== null) e.mode = mode;
      }
      const tree = await gh.createTree(owner, repo, baseTree, treeEntries);
      commit = await gh.createCommit(owner, repo, commitMessage(summary, opts.deviceName), tree, [head]);
      await gh.updateBranch(owner, repo, branch, commit);
      summary.commit = commit;
    }
  } catch (e) {
    throw new PassStoppedError(e, { ...link, base: { commit: null, files: sortedFiles(settled) } });
  }

  return {
    link: {
      ...link,
      base: { commit: diverged ? null : commit, files: sortedFiles(newBase) },
      lastSyncAt: Date.now(),
      lastSummary: summary,
    },
    summary,
  };
}

/** {@link syncOnce}, re-planned when someone pushed to the branch mid-pass. */
export async function sync(
  gh: GitHubPort,
  io: LocalIO,
  link: LinkState,
  opts: SyncOptions,
  attempts = 3,
): Promise<{ link: LinkState; summary: SyncSummary }> {
  // Once an attempt has changed this device, every way out of a retry must
  // carry its base, a failure before the retry applies anything included.
  let recovered = false;
  for (let i = 1; ; i++) {
    try {
      return await syncOnce(gh, io, link, opts);
    } catch (e) {
      if (!(e instanceof PassStoppedError) || !(e.reason instanceof NotFastForwardError) || i >= attempts) {
        throw recovered && !(e instanceof PassStoppedError) ? new PassStoppedError(e, link) : e;
      }
      link = e.link;
      recovered = true;
    }
  }
}
