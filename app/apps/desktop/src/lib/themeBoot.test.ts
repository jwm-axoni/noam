// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { GLASS_KEY, glassVars } from "./glass";

const html = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "index.html"),
  "utf8",
);
function readBootScript(): string {
  const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1];
  if (!script) throw new Error("missing inline theme boot script");
  return script;
}

const bootScript = readBootScript();

function boot(): void {
  Function(bootScript)();
}

describe("pre-render theme boot", () => {
  beforeEach(() => {
    localStorage.clear();
    for (const name of [
      "data-theme",
      "data-theme-preset",
      "data-theme-accent",
      "data-heading-color",
      "data-accent",
    ]) {
      document.documentElement.removeAttribute(name);
    }
    document.documentElement.removeAttribute("style");
  });

  it("paints migrated palette, mode and independent accent before React mounts", () => {
    localStorage.setItem("cbk-theme", "dark");
    localStorage.setItem("context.accentTheme", "moss");
    localStorage.setItem("context.headingColor", "plain");
    localStorage.setItem("noam-theme-accent", "blue");
    document.documentElement.dataset.accent = "moss";

    boot();

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themePreset).toBe("moss");
    expect(document.documentElement.dataset.themeAccent).toBe("blue");
    expect(document.documentElement.dataset.headingColor).toBe("plain");
    expect(document.documentElement.hasAttribute("data-accent")).toBe(false);
  });

  it("prefers an explicit new palette over the compatibility preference", () => {
    localStorage.setItem("cbk-theme", "light");
    localStorage.setItem("context.accentTheme", "sea");
    localStorage.setItem("noam-theme-preset", "black");

    boot();

    expect(document.documentElement.dataset.themePreset).toBe("black");
  });

  // A stored mode keeps the script off matchMedia, which jsdom does not have.
  it("paints Serenity when no palette has been chosen", () => {
    localStorage.setItem("cbk-theme", "light");
    boot();
    expect(document.documentElement.dataset.themePreset).toBe("serenity");
  });

  it("falls back to Serenity for an unknown stored palette", () => {
    localStorage.setItem("cbk-theme", "dark");
    localStorage.setItem("noam-theme-preset", "downloaded-script-theme");
    boot();
    expect(document.documentElement.dataset.themePreset).toBe("serenity");
  });

  // A legacy palette is present so the fallback cannot pass this by accident.
  it("keeps a stored Serenity over a legacy palette", () => {
    localStorage.setItem("cbk-theme", "light");
    localStorage.setItem("context.accentTheme", "moss");
    localStorage.setItem("noam-theme-preset", "serenity");
    boot();
    expect(document.documentElement.dataset.themePreset).toBe("serenity");
  });

  it.each(["serenity", "graphite"])("keeps a chosen %s palette", (preset) => {
    localStorage.setItem("cbk-theme", "light");
    localStorage.setItem("noam-theme-preset", preset);
    boot();
    expect(document.documentElement.dataset.themePreset).toBe(preset);
  });

  describe("glass", () => {
    const written = () => {
      const style = document.documentElement.style;
      return {
        "--glass-filter": style.getPropertyValue("--glass-filter"),
        "--glass-backdrop": style.getPropertyValue("--glass-backdrop"),
        "--glass-alpha-fixed": style.getPropertyValue("--glass-alpha-fixed"),
        "--glass-alpha-share": style.getPropertyValue("--glass-alpha-share"),
      };
    };

    it("writes a stored level's properties before React mounts", () => {
      localStorage.setItem("cbk-theme", "light");
      localStorage.setItem(GLASS_KEY, "30");
      boot();
      expect(written()).toEqual(glassVars(30));
      expect(written()["--glass-filter"]).toBe("blur(8px) saturate(140%)");
    });

    // The script repeats the stops and the rounding of src/lib/glass.ts.
    it("agrees with the setting at every level", () => {
      localStorage.setItem("cbk-theme", "dark");
      for (let level = 0; level <= 100; level++) {
        document.documentElement.removeAttribute("style");
        localStorage.setItem(GLASS_KEY, String(level));
        boot();
        expect(written(), `level ${level}`).toEqual(glassVars(level));
      }
    });

    it("writes nothing for no stored level or a garbage one, leaving Medium", () => {
      localStorage.setItem("cbk-theme", "light");
      for (const bad of [null, "", "abc", "101", "-1", "50.5", " 50", "1e2"]) {
        document.documentElement.removeAttribute("style");
        if (bad === null) localStorage.removeItem(GLASS_KEY);
        else localStorage.setItem(GLASS_KEY, bad);
        boot();
        expect(written(), String(bad)).toEqual({ "--glass-filter": "", "--glass-backdrop": "", "--glass-alpha-fixed": "", "--glass-alpha-share": "" });
        expect(document.documentElement.dataset.themePreset, String(bad)).toBe("serenity");
      }
    });
  });
});
