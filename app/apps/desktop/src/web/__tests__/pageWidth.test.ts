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
  return import("../pageWidth");
}

describe("page width", () => {
  beforeEach(() => installStorage());
  afterEach(() => vi.unstubAllGlobals());

  it("maps a width to the editor measure: 660px normal, the pane when full", async () => {
    const m = await freshModule();
    expect(m.pageWidthMeasure("normal")).toBe("660px");
    expect(m.pageWidthMeasure("full")).toBe("100%");
  });

  it("reads anything but 'full' as normal", async () => {
    const m = await freshModule();
    expect(m.parsePageWidth("full")).toBe("full");
    expect(m.parsePageWidth("normal")).toBe("normal");
    expect(m.parsePageWidth(null)).toBe("normal");
    expect(m.parsePageWidth("FULL")).toBe("normal");
    expect(m.parsePageWidth("wide")).toBe("normal");
  });

  it("toggles and labels the button by what a click does", async () => {
    const m = await freshModule();
    expect(m.togglePageWidth("normal")).toBe("full");
    expect(m.togglePageWidth("full")).toBe("normal");
    expect(m.pageWidthButtonLabel("normal")).toBe("Use full width");
    expect(m.pageWidthButtonLabel("full")).toBe("Use normal width");
  });

  it("offers Normal then Full width in Your settings", async () => {
    const m = await freshModule();
    expect(m.PAGE_WIDTH_CHOICES.map((c) => c.width)).toEqual(["normal", "full"]);
  });

  it("defaults to normal and remembers a choice on this device", async () => {
    const data = installStorage();
    const m = await freshModule();
    expect(m.getPageWidth()).toBe("normal");
    m.setPageWidth("full");
    expect(m.getPageWidth()).toBe("full");
    expect(data.get(m.PAGE_WIDTH_KEY)).toBe("full");
    const again = await freshModule();
    expect(again.getPageWidth()).toBe("full");
  });

  it("keeps the choice for this tab when storage refuses it", async () => {
    installStorage({}, { throwOnSet: true, throwOnGet: true });
    const m = await freshModule();
    expect(m.getPageWidth()).toBe("normal");
    m.setPageWidth("full");
    expect(m.getPageWidth()).toBe("full");
  });
});
