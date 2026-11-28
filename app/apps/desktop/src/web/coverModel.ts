// Page covers on the web: a banner at the top of a page.
//
// A cover lives IN the page, in the same frontmatter the desktop app and the
// server's public page already read (`lib/presentation/types.ts`
// `PRESENTATION_KEYS`), so the `.md` file, MCP `read_note` and every client
// agree, and an agent can set one with an ordinary `edit_note`:
//
//   noam_cover: preset:sand               a built-in cover (`@noam/contracts/covers`)
//   noam_cover: attachments/cover-ab.jpg  an image in the vault's attachments
//   noam_cover_y: 40                      vertical position, 0–100 (absent = 50)
//
// Nothing else draws: a web URL is never loaded (the Link tab stores the
// server's own copy first), and an unknown preset or a path outside
// `attachments/` is a page without a cover.
//
// Every write is `planPresentationPatch`, the desktop's minimal span edit,
// applied to the live editor as ONE transaction, so it reaches the Y.Text, the
// `.md`, the index and Yjs undo exactly like typing.

import { Text } from "@codemirror/state";
import { COVER_PRESETS, coverPresetFromValue, type CoverPreset } from "@noam/contracts/covers";
import { findFrontmatter } from "../lib/editor/frontmatter";
import type { SpanChange } from "../lib/frontmatter/edit";
import { parseFrontmatter } from "../lib/frontmatter/parse";
import { planPresentationPatch, type PresentationPatch } from "../lib/presentation/edit";
import { PRESENTATION_KEYS, presentationFromEntries, safeAttachmentPath } from "../lib/presentation/types";

/** Presentation keys the web Properties row leaves out: the cover and icon have their own UI. */
export const PRESENTATION_PROPERTY_KEYS: readonly string[] = Object.values(PRESENTATION_KEYS);

export const DEFAULT_COVER_POSITION = 50;

export interface GalleryGroup {
  title: string;
  kind: CoverPreset["group"];
  items: readonly CoverPreset[];
}

const GROUP_TITLES: Record<CoverPreset["group"], string> = {
  colors: "Colors",
  gradients: "Gradients",
  patterns: "Patterns",
};

/** The built-in gallery, in catalog order (the desktop's original four are drawn but not offered). */
export const COVER_GALLERY: readonly GalleryGroup[] = (["colors", "gradients", "patterns"] as const).map((kind) => ({
  title: GROUP_TITLES[kind],
  kind,
  items: COVER_PRESETS.filter((p) => p.group === kind && !p.legacy),
}));

export type Cover =
  | { kind: "preset"; value: string; preset: CoverPreset; x: number; y: number; alt: string }
  | { kind: "image"; value: string; path: string; x: number; y: number; alt: string };

export function textOf(markdown: string): Text {
  return Text.of(markdown.split("\n"));
}

/**
 * The cover a page's text asks for, or null. A frontmatter Noam won't parse
 * (nested YAML) has no cover here; its YAML is still shown as source.
 */
export function readCover(doc: Text): Cover | null {
  const fm = findFrontmatter(doc);
  if (!fm) return null;
  const parsed = parseFrontmatter(doc, fm);
  if (!parsed.ok) return null;
  const p = presentationFromEntries(parsed.entries);
  if (!p.cover) return null;
  const base = { value: p.cover, x: p.coverX, y: p.coverY, alt: p.coverAlt };
  const preset = coverPresetFromValue(p.cover);
  if (preset) return { kind: "preset", preset, ...base };
  if (safeAttachmentPath(p.cover)) return { kind: "image", path: p.cover, ...base };
  return null;
}

/**
 * The rooted `src` the web asset resolver takes for a stored cover path. A
 * stored path is vault-root relative (`attachments/…`, raw, unencoded), never
 * relative to the note's folder, so it is always rooted here.
 */
export function coverImageSrc(path: string): string {
  return `/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * A path an upload or import returned (`/attachments/a%20b.png`), normalised
 * to what a page stores (`attachments/a b.png`), or null for anything else.
 */
export function storedCoverPath(src: string): string | null {
  const trimmed = src.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return null;
  let decoded: string;
  try {
    decoded = trimmed.replace(/^\/+/, "").split("/").map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
  return safeAttachmentPath(decoded) ? decoded : null;
}

export function clampPosition(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_COVER_POSITION;
  return Math.round(Math.min(100, Math.max(0, n)));
}

/** One editor op, relative to the text after the ops before it (`LiveEditHandle.apply`). */
export interface CoverOp {
  index: number;
  deleteLength: number;
  insert: string;
}

export type CoverPlan = { ok: true; ops: CoverOp[] } | { ok: false; reason: "unsupported_yaml" };

/** Non-overlapping spans against one doc → sequential ops (applied from the end). */
function toOps(changes: readonly SpanChange[]): CoverOp[] {
  return [...changes]
    .sort((a, b) => b.from - a.from)
    .map((c) => ({ index: c.from, deleteLength: c.to - c.from, insert: c.insert }));
}

/** One frontmatter patch as editor ops (the database page's settings are written the same way). */
export function planPatchOps(doc: Text, patch: PresentationPatch): CoverPlan {
  const result = planPresentationPatch(doc, patch);
  return result.ok ? { ok: true, ops: toOps(result.changes) } : { ok: false, reason: "unsupported_yaml" };
}
const plan = planPatchOps;

/**
 * Choose a cover (`preset:<id>` or a stored `attachments/…` path). A new
 * cover starts centred: the old position belonged to the old image. A
 * retained desktop crop source is dropped, as the desktop does on a preset.
 */
export function planSetCover(doc: Text, value: string): CoverPlan {
  // A description belongs to the picture it describes: a different cover drops it.
  const same = readCover(doc)?.value === value;
  return plan(doc, {
    [PRESENTATION_KEYS.cover]: { kind: "text", value },
    [PRESENTATION_KEYS.coverSource]: null,
    [PRESENTATION_KEYS.coverX]: null,
    [PRESENTATION_KEYS.coverY]: null,
    ...(same ? {} : { [PRESENTATION_KEYS.coverAlt]: null }),
  });
}

/** Save a reposition. The default (50) is written as no `noam_cover_y` at all. */
export function planSetCoverPosition(doc: Text, y: number): CoverPlan {
  const p = clampPosition(y);
  return plan(doc, {
    [PRESENTATION_KEYS.coverY]: p === DEFAULT_COVER_POSITION ? null : { kind: "number", value: p },
  });
}

/** Remove the cover and everything that only describes it. Icon and other properties stay. */
export function planRemoveCover(doc: Text): CoverPlan {
  const fm = findFrontmatter(doc);
  const parsed = fm ? parseFrontmatter(doc, fm) : null;
  if (parsed && !parsed.ok) return { ok: false, reason: "unsupported_yaml" };
  const coverKeys = new Set<string>([
    PRESENTATION_KEYS.cover,
    PRESENTATION_KEYS.coverSource,
    PRESENTATION_KEYS.coverX,
    PRESENTATION_KEYS.coverY,
    PRESENTATION_KEYS.coverHeight,
    PRESENTATION_KEYS.coverAlt,
  ]);
  // Nothing to remove: no edit at all (the patch would still stamp a version line).
  if (!parsed?.ok || !parsed.entries.some((e) => coverKeys.has(e.key))) return { ok: true, ops: [] };
  return plan(doc, {
    [PRESENTATION_KEYS.cover]: null,
    [PRESENTATION_KEYS.coverSource]: null,
    [PRESENTATION_KEYS.coverX]: null,
    [PRESENTATION_KEYS.coverY]: null,
    [PRESENTATION_KEYS.coverHeight]: null,
    [PRESENTATION_KEYS.coverAlt]: null,
  });
}

/** Covers uploaded on the web are named `attachments/cover-<hash>.<ext>`, so the gallery can find them again. */
export function isCoverUploadPath(path: string): boolean {
  return /^attachments\/cover-[^/]+\.(png|jpe?g|webp|gif)$/i.test(path);
}

/** `attachments/ab12.png` → `attachments/cover-ab12.png` (the upload's stored name). */
export function coverUploadPath(attachmentPath: string): string {
  const slash = attachmentPath.lastIndexOf("/");
  return `${attachmentPath.slice(0, slash + 1)}cover-${attachmentPath.slice(slash + 1)}`;
}

/**
 * The gallery's "Used in this vault" row: distinct uploaded cover images in
 * listing order, at most `limit`. The input is the caller's own blob list
 * (only blobs this person may read), so nothing here can reveal an image they
 * may not load.
 */
export function recentCoverImages(blobs: readonly { relPath: string | null }[], limit = 4): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of blobs) {
    const path = b.relPath ? storedCoverPath(b.relPath) : null;
    if (!path || !isCoverUploadPath(path) || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
    if (out.length >= limit) break;
  }
  return out;
}

export const COVER_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const UPLOAD_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export type UploadCheck = { ok: true; ext: string } | { ok: false; message: string };

/** Raster images only (the public page never draws SVG), up to 10 MB. */
export function checkCoverUpload(file: { type: string; size: number }): UploadCheck {
  const ext = UPLOAD_EXT[file.type];
  if (!ext) return { ok: false, message: "That file isn't a JPG, PNG, WebP or GIF image." };
  if (file.size === 0) return { ok: false, message: "That file is empty." };
  if (file.size > COVER_UPLOAD_MAX_BYTES) return { ok: false, message: "That image is over 10 MB. Try a smaller one." };
  return { ok: true, ext };
}

/** A link worth sending to the server's import route (which checks it properly). */
export function checkCoverLink(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const url = raw.trim();
  if (!url) return { ok: false, message: "Paste an image link first." };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: "That doesn't look like a link." };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, message: "Use a link that starts with https://." };
  }
  return { ok: true, url: parsed.toString() };
}

/** The CSS `object-position` for a stored position. */
export function objectPosition(cover: Pick<Cover, "x" | "y">): string {
  return `${cover.x}% ${cover.y}%`;
}

/**
 * Reposition by dragging: the new vertical position after moving the pointer
 * `dy` px over a cover `frameHeight` tall showing an image that overflows it
 * by `overflow` px. Dragging DOWN shows more of the top, so the position
 * falls. With nothing to crop the position cannot move.
 */
export function dragPosition(start: number, dy: number, overflow: number): number {
  if (!(overflow > 0)) return clampPosition(start);
  return clampPosition(start - (dy / overflow) * 100);
}
