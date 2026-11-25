import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { canReadAttachment } from "../permissions/http-gates.js";
import { imagePaths, parsePage } from "./model.js";
import { renderDocx } from "./docx.js";
import { renderPdf } from "./pdf.js";
import { relinkImages, stampMarkdown } from "./markdown.js";
import { stampFor, type ExportStamp } from "./stamp.js";
import { writeZip, type ZipFile } from "./zip.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * Page and folder export: Markdown, Word (.docx) and PDF.
 *
 * This module decides nothing about WHO may export: the route has already
 * resolved the caller's read access for every page it hands in, and the
 * egress gate for managed content. What it does own is the one thing a file
 * on someone's laptop needs that a page in the app does not: images are
 * included only when the caller may read that attachment (`canReadAttachment`,
 * the blob route's own gate), and every file is stamped with its review
 * status at the moment of export.
 */

export type ExportFormat = "md" | "docx" | "pdf";
export const EXPORT_FORMATS: readonly ExportFormat[] = ["md", "docx", "pdf"];

export const EXPORT_MAX_PAGES = 500;
/** Sum of embedded image bytes per export (one page or a whole folder). */
export const EXPORT_MAX_IMAGE_BYTES = 200 * 1024 * 1024;
/** Images a single page may embed. */
export const EXPORT_MAX_IMAGES_PER_PAGE = 200;

export interface ExportOptions {
  format: ExportFormat;
  images: boolean;
  stamp: boolean;
  timeZone: string;
  exporter: { userId: string; name: string | null };
  now?: Date;
}

export interface ExportPage {
  docId: string;
  vaultId: string;
  relPath: string;
  text: string;
}

export interface ExportFile {
  filename: string;
  contentType: string;
  data: Buffer;
}

const MIME: Record<ExportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};
const ZIP_MIME = "application/zip";

/** Filename stem of a vault path, which is what the app shows as the title. */
export function pageTitle(relPath: string): string {
  const stem = relPath.split("/").pop() ?? relPath;
  return stem.replace(/\.md$/i, "") || "Untitled";
}

/** A path segment safe on Windows, macOS and Linux. */
export function safeSegment(s: string): string {
  const cleaned = s
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim();
  const out = cleaned.slice(0, 120) || "Untitled";
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(out) ? `_${out}` : out;
}

function withExt(relPath: string, ext: string): string {
  const parts = relPath.split("/").map(safeSegment);
  const last = parts.pop()!.replace(/\.md$/i, "");
  parts.push(`${last}.${ext}`);
  return parts.join("/");
}

/** Image budget shared by every page of one export. */
class ImageBudget {
  used = 0;
  take(n: number): boolean {
    if (this.used + n > EXPORT_MAX_IMAGE_BYTES) return false;
    this.used += n;
    return true;
  }
}

async function loadImages(
  userId: string,
  vaultId: string,
  relPaths: string[],
  budget: ImageBudget,
  db: Queryable,
): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const rel of relPaths.slice(0, EXPORT_MAX_IMAGES_PER_PAGE)) {
    if (!(await canReadAttachment(userId, vaultId, rel, db))) continue;
    const { rows } = await db.query<{ data: Buffer | null; size: string | null }>(
      `SELECT data, size FROM blobs
        WHERE vault_id = $1 AND rel_path = $2 AND data IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
      [vaultId, rel],
    );
    const data = rows[0]?.data;
    if (!data || !budget.take(data.length)) continue;
    out.set(rel, data);
  }
  return out;
}

/** Render one page; `zipped` says whether its attachments travel beside it. */
async function renderPage(
  page: ExportPage,
  opts: ExportOptions,
  budget: ImageBudget,
  db: Queryable,
): Promise<{ data: Buffer; images: Map<string, Buffer> }> {
  const blocks = parsePage(page.text);
  const images = opts.images
    ? await loadImages(opts.exporter.userId, page.vaultId, imagePaths(blocks), budget, db)
    : new Map<string, Buffer>();
  const stamp: ExportStamp | null = opts.stamp
    ? await stampFor(page.docId, page.text, opts.exporter, { timeZone: opts.timeZone, now: opts.now, db })
    : null;
  const title = pageTitle(page.relPath);
  switch (opts.format) {
    case "md": {
      const relinked = relinkImages(page.text, page.relPath, new Set(images.keys()));
      return { data: Buffer.from(stampMarkdown(relinked, stamp), "utf8"), images };
    }
    case "docx":
      return { data: await renderDocx({ title, blocks, stamp, images }), images };
    case "pdf":
      return { data: await renderPdf({ title, blocks, stamp, images }), images };
  }
}

/**
 * One page. Markdown with readable images comes back as a .zip (the page plus
 * its images at their vault paths, links rewritten to match); every other
 * case is the single file.
 */
export async function exportPage(page: ExportPage, opts: ExportOptions, db: Queryable = defaultPool): Promise<ExportFile> {
  const budget = new ImageBudget();
  const { data, images } = await renderPage(page, opts, budget, db);
  const title = safeSegment(pageTitle(page.relPath));
  if (opts.format === "md" && images.size > 0) {
    // Inside the archive the page sits at its own vault path, so the image
    // links `relinkImages` wrote resolve against the copies next to it.
    const files: ZipFile[] = [{ name: withExt(page.relPath, "md"), data }];
    for (const [rel, bytes] of images) files.push({ name: rel.split("/").map(safeSegment).join("/"), data: bytes });
    return { filename: `${title}.zip`, contentType: ZIP_MIME, data: writeZip(files, opts.now) };
  }
  return { filename: `${title}.${opts.format}`, contentType: MIME[opts.format], data };
}

/**
 * Several pages (a folder or a whole vault) as one .zip that keeps the
 * pages' vault paths. Markdown
 * images are copied once each, at their vault paths.
 */
export async function exportFolder(
  pages: ExportPage[],
  archiveName: string,
  opts: ExportOptions,
  db: Queryable = defaultPool,
): Promise<ExportFile> {
  const budget = new ImageBudget();
  // Every file keeps its full vault path inside the archive, images
  // included, so the relative image links written per page still resolve
  // (an image under a root `attachments/` folder sits outside the exported
  // folder, and stripping a prefix from one side only would break them).
  const files: ZipFile[] = [];
  const copied = new Set<string>();
  const taken = new Set<string>();
  for (const page of [...pages].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    const { data, images } = await renderPage(page, opts, budget, db);
    let name = withExt(page.relPath, opts.format);
    // Two notes can differ only by case or by characters safeSegment folds.
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = name.replace(/(\.[a-z]+)$/i, ` (${n})$1`);
    taken.add(name.toLowerCase());
    files.push({ name, data });
    if (opts.format === "md") {
      for (const [rel, bytes] of images) {
        if (copied.has(rel)) continue;
        copied.add(rel);
        files.push({ name: rel.split("/").map(safeSegment).join("/"), data: bytes });
      }
    }
  }
  return {
    filename: `${safeSegment(archiveName)}.zip`,
    contentType: ZIP_MIME,
    data: writeZip(files, opts.now),
  };
}
