// What the browser shell needs from whatever hosts it: a browser tab served by
// the server, or the Mac app's webview.
//
// The shell was written for a tab: it reads `window.location`, pushes history
// entries, builds links from its own origin and leaves with a full load of
// `/sign-in`. The Mac app runs the SAME screens, but its page lives at
// `tauri://localhost`, which is neither the server nor a place a reload can
// land on an app path. So everything that depends on where the page is served
// from goes through one `WebHost`:
//
// - the location is the URL path in a tab, and the hash (`#/v/…`) in the Mac
//   app, so a reload or a back/forward step never asks the asset server for a
//   path it does not have;
// - shareable links name the SERVER's address, never `tauri://localhost`;
// - a page opened "somewhere new" goes to a browser tab, or to the default
//   browser from the Mac app;
// - leaving after sign-out is a full load either way, so nothing of the person
//   who signed out survives in memory.
//
// Pure except for the two concrete hosts at the bottom, which only wrap
// `window`.

import { createContext, useContext } from "react";

export interface ShellLocation {
  pathname: string;
  search: string;
}

export interface WebHost {
  readonly kind: "browser" | "desktop";
  /** Where shareable links point: the page's origin in a tab, the server's address in the Mac app. */
  publicOrigin(): string;
  readLocation(): ShellLocation;
  /** Go to an app path (`/v/…`, maybe with `?…`). */
  go(to: string, replace: boolean): void;
  /** Call `onChange` whenever the location moves by itself (back, forward, a typed hash). */
  subscribe(onChange: () => void): () => void;
  /** Open an http(s) URL outside the app: a new tab, or the default browser. */
  openExternal(url: string): void;
  /** Hand this page over to an http(s) URL (a payment provider's checkout): the tab goes there, the Mac app opens the browser. */
  leaveTo(url: string): void;
  /** Open an app path somewhere new (a row's "Open in new tab"). */
  openPathInNew(path: string): void;
  /** Leave for the sign-in page after a sign-out, with a full load. */
  leaveAfterSignOut(): void;
}

/**
 * The app path a hash names. `#/v/acme/n/1?tab=log` is `/v/acme/n/1` with
 * `?tab=log`; an empty or foreign hash (`#section`) is the root, so the shell
 * lands as it would on `/`.
 */
export function parseHashLocation(hash: string): ShellLocation {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw.startsWith("/")) return { pathname: "/", search: "" };
  const q = raw.indexOf("?");
  return q === -1
    ? { pathname: raw, search: "" }
    : { pathname: raw.slice(0, q), search: raw.slice(q) };
}

/** The hash for an app path: `/v/acme?x=1` → `#/v/acme?x=1`. A path that is not absolute is the root. */
export function hashFor(to: string): string {
  return to.startsWith("/") ? `#${to}` : "#/";
}

/** `origin + path`, with exactly one slash between them. */
export function joinOrigin(origin: string, path: string): string {
  return `${origin.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/** Only http(s) and `mailto:` leave the app; anything else (`javascript:`, `file:`) is dropped. */
export function isOpenableUrl(url: string): boolean {
  return /^(https?:\/\/|mailto:)/i.test(url);
}

/** A page this one may be handed over to (a checkout): http(s) only. */
export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * What the Mac app does with a click on an `<a>` that no handler of the shell
 * took (`defaultPrevented` false): the webview itself can neither open a new
 * tab nor leave for the web, so an outside URL goes to the default browser,
 * and an app path opens on the server's address (a modified or `_blank`
 * click) or in place on the hash. For the Mac app only: a tab does all this itself. `null` leaves the click alone (`#…`
 * anchors, `blob:` downloads).
 */
export type LinkClick =
  | { kind: "external"; url: string }
  | { kind: "app"; path: string; inNew: boolean };

export function linkClickAction(link: {
  href: string;
  target: string;
  modified: boolean;
}): LinkClick | null {
  const href = link.href.trim();
  if (isOpenableUrl(href)) return { kind: "external", url: href };
  if (href.startsWith("/") && !href.startsWith("//")) {
    return { kind: "app", path: href, inNew: link.modified || link.target === "_blank" };
  }
  return null;
}

/** Routes the clicks `linkClickAction` names through `host`; returns the remover. */
export function interceptLinks(host: WebHost, doc: Document = document): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || (e.button !== 0 && e.button !== 1)) return;
    const t = e.target as Element | null;
    const el = t && typeof t.closest === "function" ? t.closest("a[href]") : null;
    if (!el) return;
    const action = linkClickAction({
      href: el.getAttribute("href") ?? "",
      target: el.getAttribute("target") ?? "",
      modified: e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1,
    });
    if (!action) return;
    e.preventDefault();
    if (action.kind === "external") host.openExternal(action.url);
    else if (action.inNew) host.openPathInNew(action.path);
    // In place: through the hash, whose `hashchange` the shell follows
    // (`host.go` alone would move the address without telling the shell).
    else if (doc.defaultView) doc.defaultView.location.hash = hashFor(action.path);
  };
  doc.addEventListener("click", onClick);
  doc.addEventListener("auxclick", onClick);
  return () => {
    doc.removeEventListener("click", onClick);
    doc.removeEventListener("auxclick", onClick);
  };
}

/** A tab served by the Noam server: the URL path is the location, the page's origin is the server. */
export function createBrowserHost(win: Window = window): WebHost {
  return {
    kind: "browser",
    publicOrigin: () => win.location.origin,
    readLocation: () => ({
      pathname: win.location.pathname,
      search: win.location.search,
    }),
    go(to, replace) {
      if (replace) win.history.replaceState(null, "", to);
      else win.history.pushState(null, "", to);
    },
    subscribe(onChange) {
      win.addEventListener("popstate", onChange);
      return () => win.removeEventListener("popstate", onChange);
    },
    openExternal(url) {
      if (isOpenableUrl(url)) win.open(url, "_blank", "noopener,noreferrer");
    },
    leaveTo(url) {
      if (isWebUrl(url)) win.location.assign(url);
    },
    openPathInNew(path) {
      win.open(path, "_blank", "noopener,noreferrer");
    },
    leaveAfterSignOut() {
      win.location.replace("/sign-in");
    },
  };
}

/**
 * The Mac app's webview: the hash is the location, links name `serverUrl()`,
 * and outside URLs go to the default browser through `openUrl`.
 */
export function createHashHost(deps: {
  win?: Window;
  serverUrl: () => string;
  openUrl: (url: string) => void;
}): WebHost {
  const win = deps.win ?? window;
  // Like the tab's: `go` never fires an event (the shell sets its own state
  // after it), and back/forward or a changed hash come from the browser.
  return {
    kind: "desktop",
    publicOrigin: () => deps.serverUrl(),
    readLocation: () => parseHashLocation(win.location.hash),
    go(to, replace) {
      const hash = hashFor(to);
      if (replace) win.history.replaceState(null, "", hash);
      else win.history.pushState(null, "", hash);
    },
    subscribe(onChange) {
      win.addEventListener("popstate", onChange);
      win.addEventListener("hashchange", onChange);
      return () => {
        win.removeEventListener("popstate", onChange);
        win.removeEventListener("hashchange", onChange);
      };
    },
    openExternal(url) {
      if (isOpenableUrl(url)) deps.openUrl(url);
    },
    leaveTo(url) {
      if (isWebUrl(url)) deps.openUrl(url);
    },
    openPathInNew(path) {
      const base = deps.serverUrl();
      if (base) deps.openUrl(joinOrigin(base, path));
    },
    leaveAfterSignOut() {
      win.history.replaceState(null, "", "#/sign-in");
      win.location.reload();
    },
  };
}

let browserHost: WebHost | null = null;

/** The tab's host, made once (the shell's default when nothing else is given). */
export function defaultBrowserHost(): WebHost {
  browserHost ??= createBrowserHost();
  return browserHost;
}

export const WebHostContext = createContext<WebHost | null>(null);

/** The shell's host: what `WebApp` was given, else the browser tab's. */
export function useWebHost(): WebHost {
  return useContext(WebHostContext) ?? defaultBrowserHost();
}
