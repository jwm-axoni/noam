import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { getSession } from "./session.js";

/**
 * The browser app, served by this server on its own origin.
 *
 * Two parts, both mounted LAST in `createApp` so no existing route can be
 * shadowed by them (Hono answers with the first route that returns):
 *
 *  - `GET /app/after-sign-in` — the ONE landing step for "a session now exists,
 *    send the browser into the app". The web password form ends here, the web
 *    Google flow uses it as its `callbackURL`, and a future OIDC/SAML callback
 *    (IdP-initiated included) only has to establish the Better Auth session
 *    and redirect here. It never redirects off this origin: `next` must be a
 *    same-origin app path (see {@link safeAppPath}), anything else lands on `/`,
 *    and the client then opens the person's last vault.
 *
 *  - Static files from `dir` (the `dist-web` build) plus an SPA fallback to
 *    `index.html` for the app's own routes. Off when `dir` is unset.
 */

/** The client-side routes that get `index.html`. Everything else 404s. */
export function isAppRoute(pathname: string): boolean {
  return pathname === "/" || pathname === "/sign-in" || pathname.startsWith("/v/");
}

/**
 * Paths the static handler never answers, even for a file that happens to
 * exist in the build: they belong to the API, the sync sockets and the
 * server-rendered pages. (Registered routes win anyway; this keeps an unmatched
 * `/api/...` a JSON-ish 404 instead of a stray asset.)
 */
const RESERVED_PREFIXES = ["/api/", "/sync", "/vault-sync", "/p/", "/health", "/app/"];

function isReserved(pathname: string): boolean {
  return RESERVED_PREFIXES.some(
    (p) => pathname === p.replace(/\/$/, "") || pathname.startsWith(p),
  );
}

/**
 * Where `/app/after-sign-in` may send the browser: an app route on THIS
 * origin, or `/`. Never an absolute URL, a protocol-relative `//host`, a
 * backslash trick (`/\host`, which browsers read as `//host`) or a non-app
 * path — so the landing step can never become an open redirect.
 */
export function safeAppPath(raw: string | null | undefined): string {
  if (typeof raw !== "string" || raw === "") return "/";
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/";
  // Backslashes and control characters have no business in an app path and
  // are what browser URL-normalisation tricks are built from.
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return "/";
  let url: URL;
  try {
    url = new URL(raw, "http://same-origin.invalid");
  } catch {
    return "/";
  }
  if (url.origin !== "http://same-origin.invalid") return "/";
  if (!isAppRoute(url.pathname) || url.pathname === "/sign-in") return "/";
  return url.pathname + url.search + url.hash;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

export interface WebAppOptions {
  /** Absolute or relative path of the built web app; unset ⇒ no static serving. */
  dir?: string | null;
}

export function createWebAppRoutes(opts: WebAppOptions = {}): Hono {
  const app = new Hono();

  app.get("/app/after-sign-in", async (c) => {
    const next = safeAppPath(c.req.query("next"));
    c.header("Cache-Control", "no-store");
    const session = await getSession(c);
    if (!session) {
      const back = next === "/" ? "" : `?next=${encodeURIComponent(next)}`;
      return c.redirect(`/sign-in${back}`, 302);
    }
    return c.redirect(next, 302);
  });

  const dir = opts.dir ? resolve(opts.dir) : null;
  if (!dir) return app;

  // The lexical checks below keep `..` out of the URL, but `stat`/`readFile`
  // follow symlinks: a link inside the build pointing elsewhere would be
  // served. So a file is served only if its REAL path is still inside the
  // directory's real path (resolved once, lazily, since the build may land
  // after the server starts).
  let realDir: string | null = null;
  const insideRealDir = async (file: string): Promise<boolean> => {
    try {
      realDir ??= await realpath(dir);
      const real = await realpath(file);
      return real.startsWith(realDir + sep);
    } catch {
      return false;
    }
  };

  const serveFile = async (c: Context, file: string, isIndex: boolean) => {
    const body = await readFile(file);
    c.header("Content-Type", CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
    c.header("X-Content-Type-Options", "nosniff");
    // Vite fingerprints everything under assets/, so those never change; the
    // HTML that names them must always be re-fetched.
    c.header(
      "Cache-Control",
      isIndex ? "no-cache" : file.startsWith(join(dir, "assets") + sep) ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    );
    return c.body(body);
  };

  app.on(["GET", "HEAD"], "*", compress(), async (c, next) => {
    const pathname = c.req.path;
    if (isReserved(pathname)) return next();

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return next();
    }
    const segments = decoded.split("/");
    if (!segments.includes("..") && !decoded.includes("\0") && !decoded.includes("\\")) {
      const file = join(dir, decoded);
      if (file.startsWith(dir + sep)) {
        const info = await stat(file).catch(() => null);
        if (info?.isFile() && (await insideRealDir(file))) {
          return serveFile(c, file, file === join(dir, "index.html"));
        }
      }
    }
    if (isAppRoute(pathname)) {
      const index = join(dir, "index.html");
      const info = await stat(index).catch(() => null);
      if (info?.isFile() && (await insideRealDir(index))) return serveFile(c, index, true);
    }
    return next();
  });

  return app;
}
