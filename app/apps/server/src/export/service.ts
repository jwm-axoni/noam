import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { canReadAttachment } from "../permissions/http-gates.js";
import { RenderHost, withRenderSlot } from "./renderHost.js";
import { stampFor, type ExportStamp } from "./stamp.js";
import type { ZipFile } from "./zip.js";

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
/** Attachment lookups (each a permission check) one export may make. */
export const EXPORT_MAX_IMAGE_LOOKUPS = 2000;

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

function safePath(relPath: string): string {
  return relPath.split("/").map(safeSegment).join("/");
}

/**
 * Every entry name in one archive, case-insensitively unique. Pages claim
 * theirs first, so an attachment can never take a page's name (an uploaded
 * blob whose path is `Policies/Travel.md` must not replace the real page).
 */
class ArchiveNames {
  private files = new Set<string>();
  private dirs = new Set<string>();
  /** Taken as a file or a folder, or a folder of it is already a file. */
  private clashes(name: string): boolean {
    const key = name.toLowerCase();
    if (this.files.has(key) || this.dirs.has(key)) return true;
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) if (this.files.has(parts.slice(0, i).join("/"))) return true;
    return false;
  }
  /** The first folder of `name` (as a prefix length) that is already a file, else 0. */
  private fileAncestor(name: string): number {
    const parts = name.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) if (this.files.has(parts.slice(0, i).join("/"))) return i;
    return 0;
  }
  claim(name: string): string {
    // A folder of the path already taken as a file: rename THAT folder
    // segment, since no suffix on the last segment can clear it.
    let base = name;
    for (let at = this.fileAncestor(base), n = 2; at > 0; at = this.fileAncestor(base), n++) {
      if (n > 100_000) throw new Error("archive name space exhausted");
      const parts = name.split("/");
      parts[at - 1] = `${parts[at - 1]} (${n})`;
      base = parts.join("/");
    }
    let out = base;
    for (let n = 2; this.clashes(out); n++) {
      if (n > 100_000) throw new Error("archive name space exhausted");
      const slash = base.lastIndexOf("/");
      const dot = base.lastIndexOf(".");
      out = dot > slash + 1 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
    }
    const parts = out.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) this.dirs.add(parts.slice(0, i).join("/"));
    this.files.add(out.toLowerCase());
    return out;
  }
}

/** Image budget shared by every page of one export. */
class ImageBudget {
  used = 0;
  lookups = 0;
  /** What each attachment path resolved to earlier in this export (null: missing or not readable). */
  seen = new Map<string, Buffer | null>();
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
  /** True when one copy serves every page (a Markdown archive). */
  shared: boolean,
): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const rel of relPaths.slice(0, EXPORT_MAX_IMAGES_PER_PAGE)) {
    const known = budget.seen.get(rel);
    if (known !== undefined) {
      // A Markdown zip holds one copy however many pages embed it, so only
      // Word/PDF (which embed it in each file) pay its bytes again.
      if (known && (shared || budget.take(known.length))) out.set(rel, known);
      continue;
    }
    if (budget.lookups >= EXPORT_MAX_IMAGE_LOOKUPS) break;
    budget.lookups++;
    // The cheap question first: a reference to nothing costs one indexed
    // lookup, not a resolve of the caller's whole readable set.
    const { rows } = await db.query<{ data: Buffer | null }>(
      `SELECT data FROM blobs
        WHERE vault_id = $1 AND rel_path = $2 AND data IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
      [vaultId, rel],
    );
    const data = rows[0]?.data ?? null;
    const readable = data !== null && (await canReadAttachment(userId, vaultId, rel, db));
    if (!readable || !budget.take(data.length)) {
      // Over budget is not remembered: a later, smaller need may still fit.
      if (!readable) budget.seen.set(rel, null);
      continue;
    }
    budget.seen.set(rel, data);
    out.set(rel, data);
  }
  return out;
}

interface Job {
  opts: ExportOptions;
  budget: ImageBudget;
  host: RenderHost;
  names: ArchiveNames;
  /** Vault path of an attachment -> its entry name in the archive (Markdown). */
  imageNames: Map<string, string>;
  db: Queryable;
}

/**
 * Render one page. For Markdown, `archivePath` is where the page sits in the
 * archive; image links are rewritten to the entry names the attachments get.
 */
async function renderPage(
  page: ExportPage,
  archivePath: string,
  job: Job,
): Promise<{ data: Buffer; images: Map<string, Buffer> }> {
  const { opts } = job;
  const parsed = await job.host.parse(page.text, page.relPath);
  const images = opts.images
    ? await loadImages(opts.exporter.userId, page.vaultId, parsed.images, job.budget, job.db, opts.format === "md")
    : new Map<string, Buffer>();
  const stamp: ExportStamp | null = opts.stamp
    ? await stampFor(page.docId, page.text, opts.exporter, { timeZone: opts.timeZone, now: opts.now, db: job.db })
    : null;
  const links: [string, string][] = [];
  if (opts.format === "md") {
    for (const rel of images.keys()) {
      let name = job.imageNames.get(rel);
      if (!name) {
        name = job.names.claim(safePath(rel));
        job.imageNames.set(rel, name);
      }
      links.push([rel, name]);
    }
  }
  const data = await job.host.render({
    format: opts.format,
    title: pageTitle(page.relPath),
    text: page.text,
    relPath: page.relPath,
    blocks: parsed.blocks,
    stamp,
    images: opts.format === "md" ? [] : [...images],
    archivePath,
    links,
  });
  return { data, images };
}

async function withJob<T>(opts: ExportOptions, db: Queryable, run: (job: Job) => Promise<T>): Promise<T> {
  return withRenderSlot(async () => {
    const host = new RenderHost();
    try {
      return await run({ opts, budget: new ImageBudget(), host, names: new ArchiveNames(), imageNames: new Map(), db });
    } finally {
      host.close();
    }
  });
}

/**
 * One page. Markdown with readable images comes back as a .zip (the page plus
 * its images at their vault paths, links rewritten to match); every other
 * case is the single file.
 */
export async function exportPage(page: ExportPage, opts: ExportOptions, db: Queryable = defaultPool): Promise<ExportFile> {
  return withJob(opts, db, async (job) => {
    const pagePath = job.names.claim(withExt(page.relPath, "md"));
    const { data, images } = await renderPage(page, pagePath, job);
    const title = safeSegment(pageTitle(page.relPath));
    if (opts.format === "md" && images.size > 0) {
      // Inside the archive the page sits at its own vault path, so the image
      // links written for it resolve against the copies next to it.
      const files: ZipFile[] = [{ name: pagePath, data }];
      for (const [rel, bytes] of images) files.push({ name: job.imageNames.get(rel)!, data: bytes });
      return { filename: `${title}.zip`, contentType: ZIP_MIME, data: await job.host.zip(files, opts.now ?? new Date()) };
    }
    return { filename: `${title}.${opts.format}`, contentType: MIME[opts.format], data };
  });
}

/**
 * Several pages (a folder or a whole vault) as one .zip that keeps the
 * pages' vault paths. Markdown images are copied once each, at their vault
 * paths, under names no page holds.
 */
export async function exportFolder(
  pages: ExportPage[],
  archiveName: string,
  opts: ExportOptions,
  db: Queryable = defaultPool,
): Promise<ExportFile> {
  return withJob(opts, db, async (job) => {
    // Every file keeps its full vault path inside the archive, images
    // included, so the relative image links written per page still resolve
    // (an image under a root `attachments/` folder sits outside the exported
    // folder, and stripping a prefix from one side only would break them).
    const sorted = [...pages].sort((a, b) => a.relPath.localeCompare(b.relPath));
    // Two notes can differ only by case or by characters safeSegment folds.
    const pageNames = sorted.map((p) => job.names.claim(withExt(p.relPath, opts.format)));
    const files: ZipFile[] = [];
    const copied = new Set<string>();
    for (let i = 0; i < sorted.length; i++) {
      const { data, images } = await renderPage(sorted[i], pageNames[i], job);
      files.push({ name: pageNames[i], data });
      if (opts.format === "md") {
        for (const [rel, bytes] of images) {
          if (copied.has(rel)) continue;
          copied.add(rel);
          files.push({ name: job.imageNames.get(rel)!, data: bytes });
        }
      }
    }
    return {
      filename: `${safeSegment(archiveName)}.zip`,
      contentType: ZIP_MIME,
      data: await job.host.zip(files, opts.now ?? new Date()),
    };
  });
}
