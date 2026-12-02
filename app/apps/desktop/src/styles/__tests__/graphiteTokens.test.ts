// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_THEME_PRESET, THEME_PRESETS } from "../../lib/theme";
import { installThemeCss, resetThemeAttributes, resolvedToken } from "./themeCssHarness";

// The redesign's Graphite contract: one flat surface, plain headings, no card
// shadow, a blue accent that stays readable under its own label colour.
describe("Graphite palette", () => {
  let style: HTMLStyleElement;

  beforeAll(() => {
    style = installThemeCss();
  });
  afterEach(resetThemeAttributes);
  afterAll(() => style.remove());

  it("is still offered now that Serenity is the default", () => {
    expect(DEFAULT_THEME_PRESET).toBe("serenity");
    expect(THEME_PRESETS.some((preset) => preset.id === "graphite")).toBe(true);
  });

  it.each([
    ["light", "#fafaf9", "#2a6fc4"],
    ["dark", "#1b1b1a", "#5b9be6"],
  ] as const)("is flat and plain in %s mode", (mode, surface, accent) => {
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.dataset.themePreset = "graphite";

    expect(resolvedToken("--bg-app")).toBe(surface);
    expect(resolvedToken("--bg-surface")).toBe(surface);
    expect(resolvedToken("--accent")).toBe(accent);
    expect(resolvedToken("--shadow-sm")).toBe("none");
    for (const level of [1, 2, 3, 4, 5, 6]) {
      expect(resolvedToken(`--heading-${level}-color`)).toBe(resolvedToken("--text-primary"));
    }
    for (const token of [
      "--workspace-chrome-surface",
      "--workspace-panel-surface",
      "--workspace-document-surface",
    ]) {
      expect(resolvedToken(token), token).toBe(resolvedToken("--bg-surface"));
    }
  });

  it("keeps the black palette's light variant on its own values", () => {
    const root = document.documentElement;
    root.dataset.theme = "light";
    root.dataset.themePreset = "black";
    expect(resolvedToken("--bg-app")).toBe("#d9dcdf");
  });
});
