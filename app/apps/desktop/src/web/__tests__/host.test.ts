import { describe, expect, it, vi } from "vitest";
import { createBrowserHost, createHashHost, hashFor, isOpenableUrl, joinOrigin, parseHashLocation } from "../host";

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
    expect(win.open).toHaveBeenCalledWith("/v/acme/n/1", "_blank", "noopener");
    host.openExternal("https://example.org/x");
    expect(win.open).toHaveBeenLastCalledWith("https://example.org/x", "_blank", "noopener,noreferrer");
    host.openExternal("javascript:alert(1)");
    expect(win.open).toHaveBeenCalledTimes(2);
    host.leaveTo("https://pay.example.com/checkout");
    expect(win.location.assign).toHaveBeenCalledWith("https://pay.example.com/checkout");
    host.leaveTo("data:text/html,hi");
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
