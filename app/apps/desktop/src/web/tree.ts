// The sidebar tree and vault list for the browser build, built from the
// server registry (`GET /api/vaults`, `/api/folders`, `/api/notes`) instead of
// a disk walk. The builders are pure; `loadVaults`/`loadTree` are the thin
// adapters over the shared `ApiClient`.

import type { ApiClient, Organization, RegisteredFolder, RegisteredNote, Vault } from "../lib/api";
import type { AccessEntry } from "../lib/accessTree";
import { noteLabel } from "../lib/notePath";
import type { WebVault } from "./routes";

export interface WebTreeNote {
  kind: "note";
  docId: string;
  path: string;
  label: string;
  /** A generated index page or folder companion: kept so links and URLs
   *  still resolve to it, but the folder tree and quick open leave it out. */
  hidden?: boolean;
}

export interface WebTreeFolder {
  kind: "folder";
  id: string | null;
  path: string;
  label: string;
  children: WebTreeNode[];
}

export type WebTreeNode = WebTreeNote | WebTreeFolder;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function noteDocId(note: RegisteredNote): string {
  return note.docId ?? note.doc_id ?? note.id;
}

function notePath(note: RegisteredNote): string {
  return note.relPath ?? note.rel_path ?? note.title ?? noteDocId(note);
}

/**
 * Nest folders and notes by path (the registry stores the path on every row,
 * and `rel_path`/`folder_id` are kept in agreement server-side). Folders sort
 * before notes, each alphabetically, as in the desktop sidebar's default order.
 * Only `.md` notes are listed: the web view opens markdown only.
 */
export function buildTree(
  folders: readonly RegisteredFolder[],
  notes: readonly RegisteredNote[],
): WebTreeNode[] {
  const root: WebTreeFolder = { kind: "folder", id: null, path: "", label: "", children: [] };
  const byPath = new Map<string, WebTreeFolder>([["", root]]);

  const folderAt = (path: string): WebTreeFolder => {
    const key = path.toLowerCase();
    const found = byPath.get(key);
    if (found) return found;
    const slash = path.lastIndexOf("/");
    const parent = folderAt(slash < 0 ? "" : path.slice(0, slash));
    const created: WebTreeFolder = {
      kind: "folder",
      id: null,
      path,
      label: path.slice(slash + 1),
      children: [],
    };
    parent.children.push(created);
    byPath.set(key, created);
    return created;
  };

  for (const f of [...folders].sort((a, b) => a.path.length - b.path.length)) {
    if (!f.path) continue;
    const node = folderAt(f.path);
    node.id = f.id;
  }
  for (const n of notes) {
    const path = notePath(n);
    if (!path.toLowerCase().endsWith(".md")) continue;
    const slash = path.lastIndexOf("/");
    folderAt(slash < 0 ? "" : path.slice(0, slash)).children.push({
      kind: "note",
      docId: noteDocId(n),
      path,
      label: noteLabel(path),
      ...(n.hidden === true ? { hidden: true } : {}),
    });
  }

  const sort = (folder: WebTreeFolder) => {
    folder.children.sort((a, b) =>
      a.kind !== b.kind ? (a.kind === "folder" ? -1 : 1) : collator.compare(a.label, b.label),
    );
    for (const child of folder.children) if (child.kind === "folder") sort(child);
  };
  sort(root);
  return root.children;
}

/** Depth-first, in display order. */
export function flattenNotes(nodes: readonly WebTreeNode[]): WebTreeNote[] {
  const out: WebTreeNote[] = [];
  const walk = (list: readonly WebTreeNode[]) => {
    for (const node of list) {
      if (node.kind === "note") out.push(node);
      else walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/** The note a vault opens on when the URL names none: the first one shown. */
/** Every folder the registry has a row for (ids only: a folder inferred from a note's path has none). */
export function flattenFolders(nodes: readonly WebTreeNode[]): { id: string; path: string }[] {
  const out: { id: string; path: string }[] = [];
  const walk = (list: readonly WebTreeNode[]) => {
    for (const n of list) {
      if (n.kind !== "folder") continue;
      if (n.id) out.push({ id: n.id, path: n.path });
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

export function firstNote(nodes: readonly WebTreeNode[]): WebTreeNote | null {
  return flattenNotes(nodes)[0] ?? null;
}

export function findNote(nodes: readonly WebTreeNode[], docId: string): WebTreeNote | null {
  return flattenNotes(nodes).find((n) => n.docId === docId) ?? null;
}

/** The folder paths that contain `path` (to expand them when it is opened). */
export function ancestorPaths(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * The Access panel's item list for someone who can't manage the vault (the
 * server's full structure is only fetched for owners/admins): exactly the
 * tree this person can read, keyed by doc_id and folder id. A folder the
 * registry did not name (an implied parent) has no id to set access on, so it
 * is left out; its notes still list under their paths.
 */
export function webTreeAccessEntries(nodes: readonly WebTreeNode[]): AccessEntry[] {
  const out: AccessEntry[] = [];
  const walk = (list: readonly WebTreeNode[]) => {
    for (const node of list) {
      if (node.kind === "note") {
        out.push({ kind: "file", id: node.docId, path: node.path });
        continue;
      }
      if (node.id) out.push({ kind: "folder", id: node.id, path: node.path, hasChildren: node.children.length > 0 });
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/** Join the registry's collections with their organizations' slugs. */
export function toWebVaults(vaults: readonly Vault[], orgs: readonly Organization[]): WebVault[] {
  const slugs = new Map(orgs.map((o) => [o.id, o.slug]));
  const out: WebVault[] = [];
  for (const v of vaults) {
    const organizationId = v.organizationId ?? v.organization_id ?? "";
    out.push({ id: v.id, organizationId, name: v.name, slug: slugs.get(organizationId) ?? null });
  }
  // A slug names the org, and one org can own several collections: a slug that
  // two vaults share can't identify either, so both fall back to their ids.
  const seen = new Map<string, number>();
  for (const v of out) if (v.slug) seen.set(v.slug, (seen.get(v.slug) ?? 0) + 1);
  return out.map((v) => (v.slug && (seen.get(v.slug) ?? 0) > 1 ? { ...v, slug: null } : v));
}

export async function loadVaults(api: ApiClient): Promise<WebVault[]> {
  const [vaults, orgs] = await Promise.all([
    api.listVaults(),
    api.listOrganizations().catch(() => [] as Organization[]),
  ]);
  return toWebVaults(vaults, orgs);
}

export async function loadTree(api: ApiClient, vaultId: string): Promise<WebTreeNode[]> {
  // Index pages and folder companions are flagged by the server (never guessed
  // from a filename). They stay in the tree data so links resolve to them; the
  // folder tree and quick open skip them.
  const [folders, notes] = await Promise.all([api.listFolders(vaultId), api.listNotes(vaultId, { flagHidden: true })]);
  return buildTree(folders, notes);
}
