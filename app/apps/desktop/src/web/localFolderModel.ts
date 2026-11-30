// Folders on this Mac in the new screens (picked options A + C, the owner's call
// 2026-11-30, mockups + parity list in docs/design/open-folder/): "Open a folder
// on this Mac…" in the Folders "+" and in the menu by the person's name opens
// any folder on the Mac in Noam, with no server. Markdown pages edit straight
// into their `.md` file; PDFs and images preview read only; Office files and
// Google Docs/Sheets shortcuts open in their own app; anything else is counted,
// never shown. Noam never changes, moves or deletes a file that is not a page.
//
// Every decision is here, pure, so it runs under vitest.

import { fileType, previewKind } from "../lib/preview";
import type { TreeNode } from "../lib/ipc";

/** Where the opened folder is remembered across a reload (this Mac only). */
export const LOCAL_FOLDER_KEY = "noam.mac.localFolder";

/** How a file in an opened folder behaves when it is clicked. */
export type LocalFileKind =
  /** Opens in the editor and saves to its own file. */
  | "page"
  /** Shown inside Noam, read only (PDF, image, audio, video, text, JSON, CSV). */
  | "preview"
  /** Listed, opened in the app the Mac uses for it (Word, Excel, Google shortcut…). */
  | "external";

export function localFileKind(path: string): LocalFileKind | null {
  const type = fileType(path);
  if (!type) return null;
  // Markdown and HTML open in the classic editor and save to their file. A .txt / .mdx /
  // .markdown is a text PREVIEW there (`Editor.tsx` hands any `previewKind` to FilePreview),
  // so it is read only here too rather than promising an editor that never mounts.
  if (type.preview === "note" || type.preview === "html") return "page";
  const kind = previewKind(path);
  if (kind && kind !== "external") return "preview";
  return "external";
}

const GOOGLE: Record<string, string> = {
  gdoc: "Google Docs",
  gsheet: "Google Sheets",
  gslides: "Google Slides",
  gform: "Google Forms",
  gdraw: "Google Drawings",
  gsite: "Google Sites",
  gmap: "Google My Maps",
  gjam: "Google Jamboard",
};
const OFFICE: Record<string, string> = {
  doc: "Word",
  docx: "Word",
  odt: "Word",
  xls: "Excel",
  xlsx: "Excel",
  ods: "Excel",
  ppt: "PowerPoint",
  pptx: "PowerPoint",
  odp: "PowerPoint",
};

function ext(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The short tag a row carries on the right ("PDF", "GOOGLE SHEET"); none for a page. */
export function extLabel(name: string): string {
  const e = ext(name);
  if (!e || e === "md") return "";
  const g = GOOGLE[e];
  return g ? g.replace(/s$/, "").toUpperCase() : e.toUpperCase();
}

/** What a row shows: the file name without its extension (the tag on the right names the type). */
export function rowLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The button that hands an external file to its app: "Open in Word", "Open in Google Sheets". */
export function openInLabel(name: string): string {
  const e = ext(name);
  const app = GOOGLE[e] ?? OFFICE[e];
  return app ? `Open in ${app}` : "Open with its app";
}

/** The plain sentence on an external file's card. */
export function externalText(name: string): string {
  const e = ext(name);
  if (GOOGLE[e]) return `A shortcut to a file in ${GOOGLE[e]}. It opens in your browser, and Noam never changes or deletes it.`;
  const what = OFFICE[e] ? `${OFFICE[e]} document` : "This file";
  const lead = OFFICE[e] ? `${what}. Noam can't show this file here.` : "Noam can't show this file here.";
  return `${lead} It opens in the app your Mac uses for it, and Noam never changes or deletes it.`;
}

/** "2 files Noam can't show here (archive.zip, data.sqlite). They stay untouched in Finder." */
export function hiddenLine(hidden: { count: number; sample: readonly string[] } | null | undefined): string | null {
  if (!hidden || hidden.count <= 0) return null;
  const n = hidden.count;
  const names = hidden.sample.length ? ` (${hidden.sample.join(", ")}${n > hidden.sample.length ? ", …" : ""})` : "";
  return `${n} ${n === 1 ? "file" : "files"} Noam can't show here${names}. ${n === 1 ? "It stays" : "They stay"} untouched in Finder.`;
}

/** The last path segment, for a folder's name. */
export function folderName(absPath: string): string {
  return absPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || absPath;
}

/** `~/Documents/Client notes` for a path under the home folder. */
export function tildePath(absPath: string): string {
  const m = /^\/Users\/[^/]+(\/.*)?$/.exec(absPath);
  return m ? `~${m[1] ?? ""}` : absPath;
}

/** Folders a workspace already owns on this Mac (they are opened from the workspace, not here). */
export function workspaceFolders(orgVaults: Record<string, string>): Set<string> {
  return new Set(Object.values(orgVaults).map((p) => p.replace(/\/+$/, "")));
}

/**
 * Opening a folder from the menu: refuse a workspace's own folder (it is already
 * in Folders, and opening it here would edit it with sync off).
 */
export function planOpenFolder(
  path: string | null,
  orgVaults: Record<string, string>,
  workspaceNames: Record<string, string> = {},
): { kind: "cancelled" } | { kind: "open"; path: string } | { kind: "workspace"; message: string } {
  if (!path) return { kind: "cancelled" };
  const clean = path.replace(/\/+$/, "");
  for (const [orgId, p] of Object.entries(orgVaults)) {
    const overlap = folderOverlap(clean, p);
    if (!overlap) continue;
    const name = workspaceNames[orgId];
    const which = name ? `the ${name} workspace` : "a workspace";
    const message =
      overlap === "same"
        ? `That's the folder for ${which}. Its pages are already under Folders.`
        : overlap === "inside"
          ? `That folder is inside the folder for ${which}. Its pages are already under Folders.`
          : `That folder holds the folder for ${which}. Pick a folder outside it.`;
    return { kind: "workspace", message };
  }
  return { kind: "open", path: clean };
}

/**
 * How a picked folder sits against a workspace's folder. Opening one inside or above it would
 * edit that workspace's pages with sync off and put a second index beside its own, so all three
 * are refused. macOS folders compare without case.
 */
export function folderOverlap(picked: string, workspace: string): "same" | "inside" | "holds" | null {
  const a = picked.replace(/\/+$/, "").toLowerCase();
  const b = workspace.replace(/\/+$/, "").toLowerCase();
  if (!a || !b) return null;
  if (a === b) return "same";
  if (a.startsWith(`${b}/`)) return "inside";
  if (b.startsWith(`${a}/`)) return "holds";
  return null;
}

/** The recent local folders the menus list: newest first, never a workspace's folder, at most `max`. */
export function recentLocalFolders(
  recents: readonly { path: string; name: string; openedAt: number }[],
  orgVaults: Record<string, string>,
  max = 5,
): { path: string; name: string; where: string }[] {
  const owned = [...workspaceFolders(orgVaults)];
  return [...recents]
    .filter((r) => !owned.some((w) => folderOverlap(r.path, w)))
    .sort((a, b) => b.openedAt - a.openedAt)
    .slice(0, max)
    .map((r) => ({ path: r.path, name: r.name || folderName(r.path), where: tildePath(r.path) }));
}

export interface LocalRow {
  path: string;
  name: string;
  label: string;
  depth: number;
  isDir: boolean;
  open: boolean;
  kind: LocalFileKind | null;
  ext: string;
}

/** The tree as the sidebar draws it: open folders' children in place, a name filter keeping matches and their folders. */
export function localRows(tree: TreeNode | null, open: ReadonlySet<string>, filter = ""): LocalRow[] {
  const out: LocalRow[] = [];
  const q = filter.trim().toLowerCase();
  const matches = (n: TreeNode): boolean =>
    n.isDir ? (n.children ?? []).some(matches) : n.name.toLowerCase().includes(q);
  const walk = (nodes: readonly TreeNode[], depth: number) => {
    for (const n of nodes) {
      if (!n.isDir && localFileKind(n.path) === null) continue;
      if (q && !matches(n)) continue;
      const isOpen = n.isDir && (open.has(n.path) || Boolean(q));
      out.push({
        path: n.path,
        name: n.name,
        label: n.isDir ? n.name : rowLabel(n.name),
        depth,
        isDir: n.isDir,
        open: isOpen,
        kind: n.isDir ? null : localFileKind(n.path),
        ext: n.isDir ? "" : extLabel(n.name),
      });
      if (isOpen) walk(n.children ?? [], depth + 1);
    }
  };
  walk(tree?.children ?? [], 0);
  return out;
}

/** The folders whose listing is on screen (the root and every open folder), for the hidden-file counts. */
export function shownDirs(tree: TreeNode | null, open: ReadonlySet<string>): string[] {
  const out = [""];
  const walk = (nodes: readonly TreeNode[]) => {
    for (const n of nodes) {
      if (!n.isDir || !open.has(n.path)) continue;
      out.push(n.path);
      walk(n.children ?? []);
    }
  };
  walk(tree?.children ?? []);
  return out;
}

/** Several folders' hidden counts as the one line under the tree: the counts added, the first three names. */
export function mergeHidden(
  parts: readonly ({ count: number; sample: readonly string[] } | null | undefined)[],
  max = 3,
): { count: number; sample: string[] } {
  let count = 0;
  const sample: string[] = [];
  for (const p of parts) {
    if (!p) continue;
    count += p.count;
    for (const n of p.sample) if (sample.length < max && !sample.includes(n)) sample.push(n);
  }
  return { count, sample };
}

/** The button that shows a previewed file in its Mac app: PDFs and images open in Preview. */
export function previewOpenLabel(name: string): string {
  const e = ext(name);
  if (e === "pdf" || ["png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp"].includes(e)) return "Open in Preview";
  return "Open with its app";
}
