import { createHash } from "node:crypto";
import { findAll, findElement, parseHtml, textContent, type HtmlElement } from "../html.js";
import { htmlToMarkdown, nodesToMarkdown, type ConvertContext, type PageRef } from "../markdown.js";
import { assertPublicHost, guardedGetJson, parseBaseUrl } from "../net.js";
import { MAX_ITEM_BYTES, SourceError, type LinkIndex, type PullPage, type SourceItem, type SourceProvider } from "../types.js";
import { readZip, ZipError } from "../zip.js";

/**
 * Confluence, two ways in:
 *
 *  - `confluence`        Confluence Cloud REST API v2. Config `{ baseUrl,
 *                        spaceKey, email }` + secret `apiToken` (basic auth).
 *                        Pulls every current page of the space with its
 *                        storage-format body; `parentId` gives the tree.
 *  - `confluence_export` An uploaded HTML space export (zip). No config, no
 *                        network: each run imports the uploaded archive. The
 *                        tree comes from the export's index page (nested
 *                        lists), else each page's breadcrumbs.
 *
 * Both convert through `markdown.ts`; links to pages of the same import become
 * `[[wikilinks]]`.
 */

const PAGE_LIMIT = 100;
const SPACE_KEY = /^[A-Za-z0-9_~-]{1,255}$/;

function pageIdFromHref(href: string): string | null {
  const m =
    /\/pages\/(\d+)(?:[/?#]|$)/.exec(href) ??
    /[?&]pageId=(\d+)/.exec(href);
  return m ? m[1] : null;
}

function convertCtx(links: LinkIndex, gaps: Map<string, number>, extraHref?: (href: string) => string | null): ConvertContext {
  return {
    gaps,
    resolvePage(ref: PageRef) {
      if (ref.pageId) {
        const hit = links.byId(ref.pageId);
        if (hit) return hit;
      }
      return ref.title ? links.byTitle(ref.title) : null;
    },
    resolveHref(href: string) {
      const viaExtra = extraHref?.(href);
      if (viaExtra) return viaExtra;
      const id = pageIdFromHref(href);
      return id ? links.byId(id) : null;
    },
  };
}

// ── Confluence Cloud (REST v2) ─────────────────────────────────────────────────

interface V2Page {
  id: string | number;
  title?: string;
  parentId?: string | number | null;
  parentType?: string | null;
  version?: { number?: number };
  body?: { storage?: { value?: string } };
  _links?: { webui?: string };
}

export const confluenceCloud: SourceProvider = {
  id: "confluence",
  label: "Confluence Cloud",
  upload: false,
  needsSecret: true,

  async validateConfig(raw, previous, env) {
    const merged = { ...(previous ?? {}), ...raw };
    const baseUrl = parseBaseUrl(merged.baseUrl, env.allowPrivateNetworks);
    await assertPublicHost(new URL(baseUrl).hostname, env.lookup, env.allowPrivateNetworks);
    const spaceKey = merged.spaceKey;
    if (typeof spaceKey !== "string" || !SPACE_KEY.test(spaceKey)) {
      throw new SourceError(400, "invalid_space_key", "spaceKey must be a Confluence space key");
    }
    const email = merged.email;
    if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new SourceError(400, "invalid_email", "email must be the Confluence account's email address");
    }
    // The stored token is only ever sent to the host (and as the account) it
    // was entered for. Pointing a source at another host or account without
    // re-entering the token would let any admin replay it somewhere else.
    if (
      previous &&
      raw.apiToken === undefined &&
      (previous.baseUrl !== baseUrl || previous.email !== email)
    ) {
      throw new SourceError(
        400,
        "secret_required",
        "Changing the URL or email needs the API token entered again in the same change",
      );
    }
    let secret: string | undefined;
    if (raw.apiToken !== undefined) {
      if (typeof raw.apiToken !== "string" || !raw.apiToken.trim() || raw.apiToken.length > 4096) {
        throw new SourceError(400, "invalid_api_token", "apiToken must be a non-empty string");
      }
      secret = raw.apiToken.trim();
    } else if (!previous) {
      throw new SourceError(400, "invalid_api_token", "apiToken is required");
    }
    return { config: { baseUrl, spaceKey, email }, secret };
  },

  async pull(config, secret, cursor, env): Promise<PullPage> {
    const origin = String(config.baseUrl);
    const headers = {
      authorization: `Basic ${Buffer.from(`${String(config.email)}:${secret ?? ""}`).toString("base64")}`,
    };
    let path: string;
    if (cursor === null) {
      const spaces = (await guardedGetJson(
        `${origin}/wiki/api/v2/spaces?keys=${encodeURIComponent(String(config.spaceKey))}&limit=1`,
        env,
        { origin, headers },
      )) as { results?: Array<{ id?: string | number }> };
      const spaceId = spaces?.results?.[0]?.id;
      if (spaceId === undefined || spaceId === null) {
        throw new SourceError(502, "space_not_found", "No space with that key is visible to this account");
      }
      path = `/wiki/api/v2/spaces/${encodeURIComponent(String(spaceId))}/pages?body-format=storage&status=current&limit=${PAGE_LIMIT}`;
    } else {
      // Only ever a path on the configured origin (the API's own `next` link).
      if (!cursor.startsWith("/wiki/api/v2/")) {
        throw new SourceError(502, "bad_cursor", "The source returned an unexpected pagination link");
      }
      path = cursor;
    }
    const page = (await guardedGetJson(`${origin}${path}`, env, { origin, headers })) as {
      results?: V2Page[];
      _links?: { next?: string };
    };
    const items: SourceItem[] = [];
    for (const p of page?.results ?? []) {
      if (p?.id === undefined || p.id === null) continue;
      const webui = p._links?.webui;
      items.push({
        externalId: String(p.id),
        title: typeof p.title === "string" && p.title.trim() ? p.title : `Untitled ${p.id}`,
        parentId:
          p.parentId !== undefined && p.parentId !== null && (p.parentType ?? "page") === "page"
            ? String(p.parentId)
            : null,
        version: String(p.version?.number ?? ""),
        url: typeof webui === "string" && webui.startsWith("/") ? `${origin}/wiki${webui}` : null,
        body: p.body?.storage?.value ?? "",
      });
    }
    const next = page?._links?.next;
    return { items, nextCursor: typeof next === "string" && next ? next : null };
  },

  toMarkdown(item, links, gaps) {
    return htmlToMarkdown(item.body, convertCtx(links, gaps));
  },
};

// ── HTML space export (zip upload) ─────────────────────────────────────────────

const SKIP_DIRS = /(^|\/)(attachments|images|styles|download)\//i;

function baseName(p: string): string {
  const clean = p.split(/[?#]/)[0];
  const parts = clean.split("/");
  let b = parts[parts.length - 1] ?? "";
  try {
    b = decodeURIComponent(b);
  } catch {
    // keep raw
  }
  return b.toLowerCase();
}

function exportPageId(fileName: string): string {
  const m = /_(\d+)\.html?$/i.exec(fileName) ?? /^(\d+)\.html?$/i.exec(fileName);
  return m ? m[1] : fileName.replace(/\.html?$/i, "");
}

function exportTitle(doc: HtmlElement): string {
  const raw =
    textContent(findElement(doc, (e) => e.attrs.id === "title-text") ?? findElement(doc, (e) => e.name === "title") ?? doc)
      .replace(/\s+/g, " ")
      .trim();
  // The export prefixes every page title with "<Space name> : ".
  return raw.replace(/^[^:]{1,200}? : /, "").trim();
}

/**
 * Parent links from the export's index page: every `<li>` whose first link is
 * a page, under the nearest enclosing `<li>`'s page.
 */
function treeFromIndex(index: HtmlElement, byFile: Map<string, string>): Map<string, string | null> {
  const parents = new Map<string, string | null>();
  const pageOf = (li: HtmlElement): string | null => {
    const a = findElement(li, (e) => e.name === "a" && !!e.attrs.href);
    return a ? byFile.get(baseName(a.attrs.href)) ?? null : null;
  };
  for (const li of findAll(index, (e) => e.name === "li")) {
    const id = pageOf(li);
    if (!id || parents.has(id)) continue;
    let parent: string | null = null;
    for (let p = li.parent; p; p = p.parent) {
      if (p.name === "li") {
        parent = pageOf(p);
        break;
      }
    }
    parents.set(id, parent && parent !== id ? parent : null);
  }
  return parents;
}

function breadcrumbParent(doc: HtmlElement, byFile: Map<string, string>, self: string): string | null {
  const crumbs = findElement(doc, (e) => e.attrs.id === "breadcrumbs");
  if (!crumbs) return null;
  const ids = findAll(crumbs, (e) => e.name === "a" && !!e.attrs.href)
    .map((a) => byFile.get(baseName(a.attrs.href)))
    .filter((x): x is string => !!x && x !== self);
  return ids.length ? ids[ids.length - 1] : null;
}

export interface ExportLimits {
  maxEntries: number;
  maxUnzippedBytes: number;
  /** Largest single page; also the cap on any HTML parsed. */
  maxPageBytes?: number;
}

export function exportLimits(): ExportLimits {
  return {
    maxEntries: Number(process.env.SOURCES_EXPORT_MAX_ENTRIES ?? 20000) || 20000,
    maxUnzippedBytes: (Number(process.env.SOURCES_EXPORT_MAX_UNZIPPED_MB ?? 100) || 100) * 1024 * 1024,
    maxPageBytes: MAX_ITEM_BYTES,
  };
}

/**
 * Parse an export zip into items (exported for tests). Async only to yield to
 * the event loop between pages: each page is parsed (for its title and
 * breadcrumbs) synchronously, and an export holds thousands of them.
 */
export async function parseExport(zip: Buffer, limits: ExportLimits = exportLimits()): Promise<SourceItem[]> {
  let entries;
  try {
    entries = readZip(zip, (n) => /\.html?$/i.test(n) && !SKIP_DIRS.test(n), {
      maxEntries: limits.maxEntries,
      maxTotalBytes: limits.maxUnzippedBytes,
      maxEntryBytes: limits.maxPageBytes ?? MAX_ITEM_BYTES,
    });
  } catch (err) {
    if (err instanceof ZipError) throw new SourceError(422, "invalid_export", err.message);
    throw err;
  }
  const pages = entries.filter((e) => baseName(e.name) !== "index.html");
  if (!pages.length) throw new SourceError(422, "invalid_export", "The archive contains no exported pages");
  const byFile = new Map<string, string>();
  for (const p of pages) byFile.set(baseName(p.name), exportPageId(baseName(p.name)));

  const indexEntry = entries.find((e) => baseName(e.name) === "index.html");
  const tree = indexEntry ? treeFromIndex(parseHtml(indexEntry.data.toString("utf8")), byFile) : new Map();

  const items: SourceItem[] = [];
  const seen = new Set<string>();
  for (const p of pages) {
    const id = byFile.get(baseName(p.name))!;
    if (seen.has(id)) continue;
    seen.add(id);
    await new Promise<void>((r) => setImmediate(r));
    const html = p.data.toString("utf8");
    const doc = parseHtml(html);
    const parent = tree.has(id) ? tree.get(id)! : breadcrumbParent(doc, byFile, id);
    items.push({
      externalId: id,
      title: exportTitle(doc) || id,
      parentId: parent,
      version: createHash("sha256").update(html).digest("hex").slice(0, 32),
      url: null,
      body: html,
    });
  }
  return items;
}

export const confluenceExport: SourceProvider = {
  id: "confluence_export",
  label: "Confluence space export (HTML zip)",
  upload: true,
  needsSecret: false,

  async validateConfig(raw, previous) {
    const merged = { ...(previous ?? {}), ...raw };
    const label = merged.spaceName;
    if (label !== undefined && (typeof label !== "string" || label.length > 200)) {
      throw new SourceError(400, "invalid_config", "spaceName must be a short string");
    }
    return { config: label ? { spaceName: label } : {} };
  },

  async pull(_config, _secret, _cursor, env) {
    if (!env.upload) throw new SourceError(400, "upload_required", "This source imports an uploaded export");
    return { items: await parseExport(env.upload), nextCursor: null };
  },

  toMarkdown(item, links, gaps) {
    const doc = parseHtml(item.body);
    const main =
      findElement(doc, (e) => e.attrs.id === "main-content") ??
      findElement(doc, (e) => e.name === "body") ??
      doc;
    const ctx = convertCtx(links, gaps, (href) => {
      if (/^[a-z]+:/i.test(href) || href.startsWith("#")) return null;
      const id = exportPageId(baseName(href));
      return links.byId(id);
    });
    return nodesToMarkdown(main.children, ctx);
  },
};
