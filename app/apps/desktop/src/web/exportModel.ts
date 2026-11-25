// The Export window's decisions (picked option B: one small window with a
// format picker, page or whole folder, and what comes along). Pure, so the
// rules are tested without a browser; `ExportDialog.tsx` only draws them.

import { ApiError } from "../lib/api";
import type { WebTreeFolder, WebTreeNode } from "./tree";

export type ExportFormat = "md" | "docx" | "pdf";
export type ExportScope = "page" | "folder";

export interface ExportChoice {
  format: ExportFormat;
  scope: ExportScope;
  images: boolean;
  stamp: boolean;
}

export const DEFAULT_CHOICE: ExportChoice = { format: "docx", scope: "page", images: true, stamp: true };

export const FORMATS: readonly { id: ExportFormat; name: string; blurb: string }[] = [
  { id: "md", name: "Markdown", blurb: "The raw .md file. Best for other tools and AI." },
  { id: "docx", name: "Word", blurb: ".docx that opens cleanly in Word and Google Docs." },
  { id: "pdf", name: "PDF", blurb: "Fixed layout for sharing and printing." },
];

/** The folder a note sits in, when the registry named it (an implied parent has no id). */
export function parentFolder(tree: readonly WebTreeNode[], notePath: string): WebTreeFolder | null {
  const slash = notePath.lastIndexOf("/");
  if (slash < 0) return null;
  const want = notePath.slice(0, slash).toLowerCase();
  const walk = (nodes: readonly WebTreeNode[]): WebTreeFolder | null => {
    for (const n of nodes) {
      if (n.kind !== "folder") continue;
      if (n.path.toLowerCase() === want) return n.id ? n : null;
      if (want.startsWith(`${n.path.toLowerCase()}/`)) return walk(n.children);
    }
    return null;
  };
  return walk(tree);
}

/** "Whole HR folder (zip, 5 pages)"; the count waits for the server. */
export function folderLabel(name: string, pages: number | null): string {
  if (pages === null) return `Whole ${name} folder (zip)`;
  return `Whole ${name} folder (zip, ${pages} ${pages === 1 ? "page" : "pages"})`;
}

export function imagesHint(format: ExportFormat): string {
  return format === "md" ? "If the page has any, they come in a .zip with it." : "Embedded in the file.";
}

/**
 * What the download button says: the file type the person will get. Markdown
 * with images is a .zip only when the page has images the reader may see,
 * which the server decides, so that one case names no extension.
 */
export function downloadLabel(choice: ExportChoice): string {
  if (choice.scope === "folder") return "Download .zip";
  if (choice.format === "md" && choice.images) return "Download";
  return `Download .${choice.format}`;
}

function flag(v: boolean): string {
  return v ? "1" : "0";
}

/** The server path + query for this choice. `tz` dates the stamp in the reader's zone. */
export function exportPath(
  choice: ExportChoice,
  target: { docId: string; vaultId: string; folderId: string | null },
  tz: string,
): string {
  const q = new URLSearchParams({ format: choice.format, images: flag(choice.images), stamp: flag(choice.stamp), tz });
  if (choice.scope === "folder" && target.folderId) {
    q.set("folderId", target.folderId);
    return `/api/vaults/${encodeURIComponent(target.vaultId)}/export?${q}`;
  }
  return `/api/notes/${encodeURIComponent(target.docId)}/export?${q}`;
}

/** The name from `Content-Disposition` (RFC 6266, `filename*` first). */
export function filenameFrom(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"([^"]*)"/i.exec(header);
  return plain?.[1] || fallback;
}

/** A refusal in plain words, shown in the window. */
export function exportError(error: unknown): string {
  if (error instanceof ApiError) {
    let body: { error?: string; code?: string; reason?: string } = {};
    try {
      body = JSON.parse(error.message) as typeof body;
    } catch {
      /* not JSON */
    }
    if (body.error === "egress_blocked") return "This is in a managed space. Only an owner or admin can export it.";
    if (body.code === "export_too_large") return "That folder is too big to export in one go (500 pages at most).";
    if (body.code === "nothing_to_export") return "There's nothing in that folder you can export.";
    if (body.code === "export_too_complex") return "This is too large or complex to export in one go. Try Markdown, or export fewer pages.";
    if (body.code === "export_failed") return "This couldn't be built as that format. Try Markdown instead.";
    if (body.code === "content_not_on_server") return "This page hasn't finished syncing yet. Try again in a moment.";
    if (error.status === 403) return "You don't have access to export this.";
    if (error.status === 404) return "This page or folder no longer exists.";
  }
  return "Export failed. Try again.";
}
