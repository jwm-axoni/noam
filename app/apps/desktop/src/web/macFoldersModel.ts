// The Mac app's Folders section (picked option A "A Folders section in the
// sidebar", mockups + parity list in docs/design/mac-folders/): the workspace's
// folders as a tree under Types and Filters, with one line saying where they
// live on this Mac. A browser tab never draws it: folders only make sense next
// to the folder on disk the Mac app keeps.
//
// The tree is the server's folder registry (`GET /api/folders`), which is what
// the Mac app writes to disk, so a folder here is the folder in Finder. Every
// decision is here and pure; `MacFoldersBand.tsx` draws it.

/** A folder as the tree needs it: its registry id and its vault-relative path. */
import type { LocalVaultInfo } from "./localNotes";
export interface FolderRef {
  id: string;
  path: string;
}

/** Where this workspace lives on this Mac, as the host reports it. */
export type MacLocation =
  | { state: "loading" }
  | { state: "none" }
  | { state: "opening"; path: string | null }
  | { state: "ready"; path: string }
  /** The folder is known but this app is not keeping it in step yet (no sync to disk running). */
  | { state: "linked"; path: string }
  | { state: "error"; path: string | null; error?: string };

/** One drawn row of the tree. */
export interface FolderRow {
  id: string;
  path: string;
  label: string;
  depth: number;
  hasChildren: boolean;
  open: boolean;
}

interface Node {
  id: string;
  path: string;
  label: string;
  children: Node[];
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function lastSegment(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Folders nested by path, each level alphabetical (numbers in order), the way
 * Finder sorts them. A folder whose parent is not in the list (one the reader
 * cannot see) is drawn at the top, so nothing they can open goes missing.
 * Paths compare case-insensitively, like the server's unique index.
 */
export function folderForest(folders: readonly FolderRef[]): Node[] {
  const byPath = new Map<string, Node>();
  const seen = new Set<string>();
  const nodes: Node[] = [];
  for (const f of folders) {
    const path = (f.path ?? "").replace(/^\/+|\/+$/g, "");
    if (!path || !f.id) continue;
    const key = path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const node: Node = { id: f.id, path, label: lastSegment(path), children: [] };
    byPath.set(key, node);
    nodes.push(node);
  }
  const roots: Node[] = [];
  for (const node of nodes) {
    const slash = node.path.lastIndexOf("/");
    const parent = slash < 0 ? null : byPath.get(node.path.slice(0, slash).toLowerCase());
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sort = (list: Node[]) => {
    list.sort((a, b) => collator.compare(a.label, b.label));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}

/** The rows on screen: a folder's children only while it is open. */
export function visibleRows(forest: readonly Node[], open: ReadonlySet<string>): FolderRow[] {
  const out: FolderRow[] = [];
  const walk = (list: readonly Node[], depth: number) => {
    for (const n of list) {
      const isOpen = open.has(n.id) && n.children.length > 0;
      out.push({ id: n.id, path: n.path, label: n.label, depth, hasChildren: n.children.length > 0, open: isOpen });
      if (isOpen) walk(n.children, depth + 1);
    }
  };
  walk(forest, 0);
  return out;
}

/**
 * The folders to open so `path` shows: every ancestor of it. The open list's
 * folder is always reachable, even after a reload with the tree folded.
 */
export function ancestorIds(forest: readonly Node[], path: string): string[] {
  const out: string[] = [];
  const want = path.toLowerCase();
  const walk = (list: readonly Node[], trail: string[]): boolean => {
    for (const n of list) {
      if (n.path.toLowerCase() === want) {
        out.push(...trail);
        return true;
      }
      if (want.startsWith(`${n.path.toLowerCase()}/`) && walk(n.children, [...trail, n.id])) return true;
    }
    return false;
  };
  walk(forest, []);
  return out;
}

/** `/Users/user/Noam/Demo Team` → `~/Noam/Demo Team`; any other path is left as it is. */
export function tildePath(abs: string): string {
  const m = /^(\/Users\/[^/]+|\/home\/[^/]+)(\/.*)?$/.exec(abs);
  if (!m) return abs;
  return `~${m[2] ?? ""}`;
}

/** The line under the Folders head: where the folders live, and whether they are kept there. */
export function locationLine(loc: MacLocation): { text: string; title: string; tone: "ok" | "busy" | "off" | "error" } | null {
  switch (loc.state) {
    case "loading":
      return null;
    case "none":
      return { text: "Not saved on this Mac yet", title: "This workspace has no folder on this Mac yet.", tone: "off" };
    case "opening":
      return loc.path
        ? { text: `${tildePath(loc.path)} · Opening…`, title: loc.path, tone: "busy" }
        : { text: "Opening…", title: "Opening this workspace's folder on this Mac.", tone: "busy" };
    case "ready":
      return { text: `${tildePath(loc.path)} · Synced`, title: loc.path, tone: "ok" };
    case "linked":
      return { text: `${tildePath(loc.path)} · On this Mac`, title: `${loc.path} (changes here are not written to it yet)`, tone: "off" };
    case "error":
      return {
        text: loc.path ? `${tildePath(loc.path)} · Can't open` : "Can't open the folder",
        title: loc.error ? `${loc.path ?? ""}${loc.path ? ": " : ""}${loc.error}` : (loc.path ?? "The folder on this Mac could not be opened."),
        tone: "error",
      };
  }
}

/** A folder's absolute place on this Mac, or null when the workspace has no folder here. */
export function absoluteFolderPath(loc: MacLocation, rel: string): string | null {
  const root = loc.state === "ready" || loc.state === "linked" ? loc.path : null;
  if (!root) return null;
  return `${root.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;
}

export const FOLDER_NAME_MAX = 80;

/**
 * A typed folder name, or what to say instead. A folder is a folder in Finder
 * on every Mac that syncs this workspace: the names a file may not have are
 * refused here, and so is a name a sibling already has (any case).
 */
export function folderNameProblem(typed: string, siblings: readonly string[], current?: string): string | null {
  const name = typed.trim();
  if (!name) return "Give the folder a name.";
  if (name.length > FOLDER_NAME_MAX) return `Keep the name to ${FOLDER_NAME_MAX} characters or fewer.`;
  if (/[\\/:*?"<>|]/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) return 'A name can\'t contain / \\ : * ? " < > |';
  if (name.startsWith(".")) return "A name can't start with a dot.";
  if (name.endsWith(".")) return "A name can't end with a dot.";
  if (/\.(md|html?)$/i.test(name)) return "A name can't end in .md or .html.";
  const lower = name.toLowerCase();
  if (lower !== current?.toLowerCase() && siblings.some((s) => s.toLowerCase() === lower)) {
    return "There is already a folder with that name here.";
  }
  return null;
}

/** The names right inside `parentPath` ("" = the top), to check a new or renamed folder against. */
export function siblingNames(folders: readonly FolderRef[], parentPath: string): string[] {
  const prefix = parentPath ? `${parentPath.toLowerCase()}/` : "";
  const out: string[] = [];
  for (const f of folders) {
    const p = (f.path ?? "").toLowerCase();
    if (!p.startsWith(prefix)) continue;
    const rest = (f.path ?? "").slice(prefix.length);
    if (rest && !rest.includes("/")) out.push(rest);
  }
  return out;
}

/** The parent of a folder path ("" for a top-level one). */
export function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** Where a new folder named `name` goes inside `parentPath`. */
export function childPath(parentPath: string, name: string): string {
  return parentPath ? `${parentPath}/${name.trim()}` : name.trim();
}

/** The server's refusal of a folder write, in plain words. */
export function folderError(kind: "create" | "rename", error: unknown): string {
  const e = error as { status?: number; body?: { code?: string; error?: string } } | null;
  const code = e?.body?.code;
  if (code === "root_frozen") return "New folders at the top are turned off in this workspace.";
  if (code === "root_folder_admin_only") return "Only owners and admins add folders at the top. Add it inside a folder instead.";
  if (code === "no_write_access" || e?.status === 403) {
    return kind === "create" ? "You can't add a folder here." : "You can't rename this folder.";
  }
  if (e?.status === 409 || /already exists/i.test(e?.body?.error ?? "")) return "There is already a folder with that name here.";
  if (e?.status === 404) return "That folder is gone. It may have been moved or deleted.";
  return kind === "create" ? "Couldn't make the folder. Try again." : "Couldn't rename the folder. Try again.";
}

/** The right-click menu's rows, in the mockup's order. Reveal in Finder is off when the folder is not on this Mac. */
export type FolderAction = "new-page" | "new-folder" | "rename" | "reveal";

export function folderMenuEntries(revealLabel: string, onThisMac: boolean): { action: FolderAction; label: string; disabled?: boolean; note?: string }[] {
  return [
    { action: "new-page", label: "New page" },
    { action: "new-folder", label: "New folder" },
    { action: "rename", label: "Rename" },
    {
      action: "reveal",
      label: revealLabel,
      disabled: !onThisMac,
      note: onThisMac ? undefined : "This workspace isn't saved on this Mac yet.",
    },
  ];
}

/**
 * Where the Mac app's own folder seam (`localNotes.ts useLocalVault`) says the
 * workspace lives. "none" there means the seam has not been asked yet (it
 * moves to "opening" on attach), so it reads as still loading here.
 */
export function macLocationFromLocal(info: LocalVaultInfo): MacLocation {
  switch (info.state) {
    case "none":
      return { state: "loading" };
    case "opening":
      return { state: "opening", path: info.path };
    case "ready":
      return info.path ? { state: "ready", path: info.path } : { state: "opening", path: null };
    case "error":
      return { state: "error", path: info.path, error: info.error };
  }
}

