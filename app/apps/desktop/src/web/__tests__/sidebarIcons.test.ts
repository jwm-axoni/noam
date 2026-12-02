import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A plain in-memory localStorage for the node test env.
function installStorage(initial: Record<string, string> = {}, opts: { throwOnSet?: boolean; throwOnGet?: boolean } = {}) {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => {
      if (opts.throwOnGet) throw new Error("denied");
      return data.has(k) ? data.get(k)! : null;
    },
    setItem: (k: string, v: string) => {
      if (opts.throwOnSet) throw new Error("denied");
      data.set(k, v);
    },
    removeItem: (k: string) => data.delete(k),
  });
  return data;
}

async function freshModule() {
  vi.resetModules();
  return import("../sidebarIcons");
}

describe("sidebar icons", () => {
  beforeEach(() => installStorage());
  afterEach(() => vi.unstubAllGlobals());

  it("reads anything but 'color' as plain, the default", async () => {
    const m = await freshModule();
    expect(m.parseSidebarIcons("color")).toBe("color");
    expect(m.parseSidebarIcons("plain")).toBe("plain");
    expect(m.parseSidebarIcons(null)).toBe("plain");
    expect(m.parseSidebarIcons("COLOR")).toBe("plain");
  });

  it("greys the sidebar only while the choice is plain", async () => {
    const m = await freshModule();
    expect(m.sidebarIconsClass("plain")).toBe("is-icons-plain");
    expect(m.sidebarIconsClass("color")).toBe("");
  });

  it("offers Plain then Colour in Your settings", async () => {
    const m = await freshModule();
    expect(m.SIDEBAR_ICONS_CHOICES.map((c) => c.icons)).toEqual(["plain", "color"]);
  });

  it("defaults to plain and remembers a choice on this device", async () => {
    const data = installStorage();
    const m = await freshModule();
    expect(m.getSidebarIcons()).toBe("plain");
    m.setSidebarIcons("color");
    expect(m.getSidebarIcons()).toBe("color");
    expect(data.get(m.SIDEBAR_ICONS_KEY)).toBe("color");
    expect((await freshModule()).getSidebarIcons()).toBe("color");
  });

  it("keeps the choice for this tab when storage refuses it", async () => {
    installStorage({}, { throwOnSet: true, throwOnGet: true });
    const m = await freshModule();
    expect(m.getSidebarIcons()).toBe("plain");
    m.setSidebarIcons("color");
    expect(m.getSidebarIcons()).toBe("color");
  });
});
