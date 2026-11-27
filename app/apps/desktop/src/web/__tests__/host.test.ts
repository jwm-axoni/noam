import { describe, expect, it, vi } from "vitest";
import {
  createBrowserHost,
  createHashHost,
  hashFor,
  interceptLinks,
  isOpenableUrl,
  joinOrigin,
  linkClickAction,
  parseHashLocation,
  type WebHost,
} from "../host";

/** Just enough of `window` for a host: a location, a history that writes it, and events. */
function fakeWindow(start: { pathname?: string; search?: string; hash?: string; origin?: string } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const loc = {
    origin: start.origin ?? "https://notes.example.com",
    pathname: start.pathname ?? "/",
    search: start.search ?? "",
    hash: start.hash ?? "",
    assign: vi.fn(),
    replace: vi.fn(),
    reload: vi.fn(),
  };
  const write = (url: string) => {
    if (url.startsWith("#")) {
      loc.hash = url;
      return;
    }
    const q = url.indexOf("?");
    loc.pathname = q === -1 ? url : url.slice(0, q);
    loc.search = q === -1 ? "" : url.slice(q);
  };
  const win = {
    location: loc,
    history: {
      pushState: vi.fn((_s: unknown, _t: string, url: string) => write(url)),
      replaceState: vi.fn((_s: unknown, _t: string, url: string) => write(url)),
    },
    open: vi.fn(),
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => listeners.get(type)?.delete(fn),
    fire: (type: string) => listeners.get(type)?.forEach((fn) => fn()),
    count: (type: string) => listeners.get(type)?.size ?? 0,
  };
  return win;
}

describe("hash routes for the Mac app", () => {
  it("reads the app path and query out of the hash", () => {
    expect(parseHashLocation("#/v/acme/n/1")).toEqual({ pathname: "/v/acme/n/1", search: "" });
    expect(parseHashLocation("#/v/acme/settings/egress?tab=log")).toEqual({
      pathname: "/v/acme/settings/egress",
      search: "?tab=log",
    });
    expect(parseHashLocation("/sign-in?next=%2Fv%2Fa")).toEqual({ pathname: "/sign-in", search: "?next=%2Fv%2Fa" });
  });

  it("an empty or foreign hash is the root, so the shell lands as on /", () => {
    expect(parseHashLocation("")).toEqual({ pathname: "/", search: "" });
    expect(parseHashLocation("#")).toEqual({ pathname: "/", search: "" });
    expect(parseHashLocation("#section-2")).toEqual({ pathname: "/", search: "" });
  });

  it("writes an app path as a hash, and anything not absolute as the root", () => {
    expect(hashFor("/v/acme?x=1")).toBe("#/v/acme?x=1");
    expect(hashFor("v/acme")).toBe("#/");
    expect(hashFor("https://evil.example")).toBe("#/");
  });
});

describe("links and outside URLs", () => {
  it("joins an origin and a path with exactly one slash", () => {
    expect(joinOrigin("https://notes.example.com/", "/v/a")).toBe("https://notes.example.com/v/a");
    expect(joinOrigin("https://intranet.example.com/noam", "v/a")).toBe("https://intranet.example.com/noam/v/a");
  });

  it("only http(s) leaves the app", () => {
    expect(isOpenableUrl("https://pay.example.com/c/1")).toBe(true);
    expect(isOpenableUrl("http://localhost:3010/x")).toBe(true);
    expect(isOpenableUrl("javascript:alert(1)")).toBe(false);
    expect(isOpenableUrl("file:///etc/passwd")).toBe(false);
    // A note's `[mail](mailto:…)` still opens the mail app, as before the host.
    expect(isOpenableUrl("mailto:someone@example.com")).toBe(true);
  });
});

describe("the browser tab's host keeps today's behaviour", () => {
  it("the URL path is the location and links name the page's origin", () => {
    const win = fakeWindow({ pathname: "/v/acme", search: "?q=1" });
    const host = createBrowserHost(win as unknown as Window);
    expect(host.kind).toBe("browser");
    expect(host.publicOrigin()).toBe("https://notes.example.com");
    expect(host.readLocation()).toEqual({ pathname: "/v/acme", search: "?q=1" });
    host.go("/v/acme/n/2", false);
    expect(win.history.pushState).toHaveBeenCalledWith(null, "", "/v/acme/n/2");
    host.go("/v/acme/review", true);
    expect(win.history.replaceState).toHaveBeenCalledWith(null, "", "/v/acme/review");
    expect(host.readLocation().pathname).toBe("/v/acme/review");
  });

  it("listens to popstate only, and stops when unsubscribed", () => {
    const win = fakeWindow();
    const host = createBrowserHost(win as unknown as Window);
    const onChange = vi.fn();
    const off = host.subscribe(onChange);
    win.fire("popstate");
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
    win.fire("popstate");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("opens new tabs, hands the page over, and leaves for /sign-in", () => {
    const win = fakeWindow();
    const host = createBrowserHost(win as unknown as Window);
    host.openPathInNew("/v/acme/n/1");
    expect(win.open).toHaveBeenCalledWith("/v/acme/n/1", "_blank", "noopener,noreferrer");
    host.openExternal("https://example.org/x");
    expect(win.open).toHaveBeenLastCalledWith("https://example.org/x", "_blank", "noopener,noreferrer");
    host.openExternal("javascript:alert(1)");
    expect(win.open).toHaveBeenCalledTimes(2);
    host.openExternal("mailto:someone@example.com");
    expect(win.open).toHaveBeenLastCalledWith("mailto:someone@example.com", "_blank", "noopener,noreferrer");
    host.leaveTo("https://pay.example.com/checkout");
    expect(win.location.assign).toHaveBeenCalledWith("https://pay.example.com/checkout");
    host.leaveTo("data:text/html,hi");
    host.leaveTo("mailto:someone@example.com");
    expect(win.location.assign).toHaveBeenCalledTimes(1);
    host.leaveAfterSignOut();
    expect(win.location.replace).toHaveBeenCalledWith("/sign-in");
  });
});

describe("the Mac app's host", () => {
  const make = (hash = "") => {
    const win = fakeWindow({ hash, origin: "tauri://localhost" });
    const openUrl = vi.fn();
    const host = createHashHost({
      win: win as unknown as Window,
      serverUrl: () => "https://notes.example.com",
      openUrl,
    });
    return { win, host, openUrl };
  };

  it("routes through the hash, never the page path", () => {
    const { win, host } = make("#/v/acme/n/1");
    expect(host.kind).toBe("desktop");
    expect(host.readLocation()).toEqual({ pathname: "/v/acme/n/1", search: "" });
    host.go("/v/acme/settings/egress?tab=log", false);
    expect(win.history.pushState).toHaveBeenCalledWith(null, "", "#/v/acme/settings/egress?tab=log");
    expect(host.readLocation()).toEqual({ pathname: "/v/acme/settings/egress", search: "?tab=log" });
    host.go("/v/acme", true);
    expect(win.history.replaceState).toHaveBeenLastCalledWith(null, "", "#/v/acme");
    expect(win.location.pathname).toBe("/");
  });

  it("links name the server, never tauri://localhost", () => {
    const { host } = make();
    expect(host.publicOrigin()).toBe("https://notes.example.com");
  });

  it("follows back/forward and a changed hash, and stops when unsubscribed", () => {
    const { win, host } = make();
    const onChange = vi.fn();
    const off = host.subscribe(onChange);
    win.fire("popstate");
    win.fire("hashchange");
    expect(onChange).toHaveBeenCalledTimes(2);
    off();
    expect(win.count("popstate")).toBe(0);
    expect(win.count("hashchange")).toBe(0);
  });

  it("sends outside URLs and new tabs to the default browser, http(s) only", () => {
    const { host, win, openUrl } = make();
    host.openExternal("https://example.org/a");
    host.openPathInNew("/v/acme/n/1");
    host.leaveTo("https://pay.example.com/checkout");
    host.openExternal("javascript:alert(1)");
    host.leaveTo("file:///etc/passwd");
    expect(openUrl.mock.calls).toEqual([
      ["https://example.org/a"],
      ["https://notes.example.com/v/acme/n/1"],
      ["https://pay.example.com/checkout"],
    ]);
    expect(win.open).not.toHaveBeenCalled();
    expect(win.location.assign).not.toHaveBeenCalled();
  });

  it("opens nothing new while no server is chosen", () => {
    const win = fakeWindow();
    const openUrl = vi.fn();
    const host = createHashHost({ win: win as unknown as Window, serverUrl: () => "", openUrl });
    host.openPathInNew("/v/acme/n/1");
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("leaves for sign-in with a full reload", () => {
    const { host, win } = make("#/v/acme/n/1");
    host.leaveAfterSignOut();
    expect(win.history.replaceState).toHaveBeenLastCalledWith(null, "", "#/sign-in");
    expect(win.location.reload).toHaveBeenCalledTimes(1);
  });
});

describe("links the Mac shell's own handlers leave alone", () => {
  it("decides by the link alone", () => {
    expect(linkClickAction({ href: "https://example.org", target: "_blank", modified: false })).toEqual({
      kind: "external",
      url: "https://example.org",
    });
    expect(linkClickAction({ href: "mailto:a@example.com", target: "", modified: false })?.kind).toBe("external");
    expect(linkClickAction({ href: "/v/acme/n/1", target: "", modified: true })).toEqual({
      kind: "app",
      path: "/v/acme/n/1",
      inNew: true,
    });
    expect(linkClickAction({ href: "/v/acme", target: "_blank", modified: false })).toMatchObject({ inNew: true });
    expect(linkClickAction({ href: "/v/acme", target: "", modified: false })).toMatchObject({ inNew: false });
    for (const href of ["#", "#section", "//evil.example/x", "javascript:alert(1)", "blob:tauri://x/1", ""]) {
      expect(linkClickAction({ href, target: "", modified: false })).toBeNull();
    }
  });

  function fakeDoc() {
    const handlers = new Map<string, (e: MouseEvent) => void>();
    const view = { location: { hash: "" } };
    const doc = {
      defaultView: view,
      addEventListener: (t: string, h: (e: MouseEvent) => void) => handlers.set(t, h),
      removeEventListener: (t: string) => handlers.delete(t),
    };
    const click = (attrs: Record<string, string>, init: Partial<MouseEvent> = {}, type = "click") => {
      const link = { getAttribute: (n: string) => attrs[n] ?? null };
      const e = {
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        target: { closest: () => link },
        preventDefault: vi.fn(),
        ...init,
      };
      handlers.get(type)?.(e as unknown as MouseEvent);
      return e;
    };
    return { doc: doc as unknown as Document, view, click, handlers };
  }

  function fakeHost() {
    return { openExternal: vi.fn(), openPathInNew: vi.fn() } as unknown as WebHost & {
      openExternal: ReturnType<typeof vi.fn>;
      openPathInNew: ReturnType<typeof vi.fn>;
    };
  }

  it("sends outside URLs to the browser and app paths through the hash or the server", () => {
    const { doc, view, click, handlers } = fakeDoc();
    const host = fakeHost();
    const off = interceptLinks(host, doc);
    const ext = click({ href: "https://example.org/x", target: "_blank" });
    expect(ext.preventDefault).toHaveBeenCalled();
    expect(host.openExternal).toHaveBeenCalledWith("https://example.org/x");
    click({ href: "/v/acme/n/1" }, { metaKey: true });
    expect(host.openPathInNew).toHaveBeenCalledWith("/v/acme/n/1");
    click({ href: "/v/acme/n/2" }, { button: 1 }, "auxclick");
    expect(host.openPathInNew).toHaveBeenLastCalledWith("/v/acme/n/2");
    click({ href: "/v/acme/recent" });
    expect(view.location.hash).toBe("#/v/acme/recent");
    off();
    expect(handlers.size).toBe(0);
  });

  it("leaves a click a handler already took, and other buttons, alone", () => {
    const { doc, click } = fakeDoc();
    const host = fakeHost();
    interceptLinks(host, doc);
    const taken = click({ href: "https://example.org" }, { defaultPrevented: true });
    expect(taken.preventDefault).not.toHaveBeenCalled();
    click({ href: "https://example.org" }, { button: 2 });
    click({ href: "#" });
    expect(host.openExternal).not.toHaveBeenCalled();
  });
});
