// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  GLASS_DEFAULT,
  GLASS_KEY,
  clampGlass,
  getGlass,
  glassAvailability,
  glassReadout,
  glassStop,
  glassVars,
  initGlass,
  parseGlass,
  reducedTransparencyPath,
  resetGlass,
  setGlass,
} from "./glass";
import { installThemeCss, resetThemeAttributes, resolvedToken } from "../styles/__tests__/themeCssHarness";

/** The frost's opacity for a level, as serenity-chrome.css works it out. */
const opacity = (level: number, paletteAlpha: number) => {
  const v = glassVars(level);
  return Number(v["--glass-alpha-fixed"]) + Number(v["--glass-alpha-share"]) * paletteAlpha;
};

describe("glass levels", () => {
  it("draws the palette's own Medium at the default, in both modes", () => {
    const style = installThemeCss();
    try {
      const root = document.documentElement;
      root.dataset.themePreset = "serenity";
      for (const mode of ["light", "dark"] as const) {
        root.dataset.theme = mode;
        expect(glassVars(GLASS_DEFAULT)).toEqual({
          "--glass-filter": `blur(${resolvedToken("--glass-blur")}) saturate(${resolvedToken("--glass-saturate")})`,
          "--glass-backdrop": "blur(6px)",
          "--glass-alpha-fixed": "0",
          "--glass-alpha-share": "1",
        });
        const alpha = Number(resolvedToken("--glass-alpha"));
        expect(opacity(GLASS_DEFAULT, alpha), mode).toBe(alpha);
      }
    } finally {
      style.remove();
      resetThemeAttributes();
    }
  });

  it("is fully opaque with no backdrop filter at Solid", () => {
    expect(glassVars(0)["--glass-filter"]).toBe("none");
    // The dim behind Search drops its blur too.
    expect(glassVars(0)["--glass-backdrop"]).toBe("none");
    expect(opacity(0, 0.72)).toBe(1);
    expect(opacity(0, 0.76)).toBe(1);
  });

  it("hits the drawn stops: Subtle and Clear", () => {
    expect(glassVars(30)).toEqual({ "--glass-filter": "blur(8px) saturate(140%)", "--glass-backdrop": "blur(6px)", "--glass-alpha-fixed": "0.93", "--glass-alpha-share": "0" });
    expect(glassVars(100)).toEqual({ "--glass-filter": "blur(40px) saturate(210%)", "--glass-backdrop": "blur(6px)", "--glass-alpha-fixed": "0.52", "--glass-alpha-share": "0" });
  });

  it("interpolates between stops", () => {
    expect(glassVars(15)).toEqual({ "--glass-filter": "blur(4px) saturate(120%)", "--glass-backdrop": "blur(6px)", "--glass-alpha-fixed": "0.965", "--glass-alpha-share": "0" });
    // 15 of the 35 steps from Medium to Clear.
    expect(glassVars(80)).toEqual({ "--glass-filter": "blur(30.9px) saturate(196%)", "--glass-backdrop": "blur(6px)", "--glass-alpha-fixed": "0.223", "--glass-alpha-share": "0.571" });
  });

  it("only ever gets clearer as the level rises", () => {
    for (const paletteAlpha of [0.72, 0.76]) {
      for (let level = 1; level <= 100; level++) {
        expect(opacity(level, paletteAlpha), `opacity at ${level}`).toBeLessThanOrEqual(opacity(level - 1, paletteAlpha) + 1e-9);
      }
    }
    const blur = (level: number) => Number(/blur\(([\d.]+)px\)/.exec(glassVars(level)["--glass-filter"])?.[1] ?? 0);
    for (let level = 1; level <= 100; level++) expect(blur(level), `blur at ${level}`).toBeGreaterThanOrEqual(blur(level - 1));
  });

  it("clamps a slider value to a whole level from 0 to 100", () => {
    expect(clampGlass(-5)).toBe(0);
    expect(clampGlass(140)).toBe(100);
    expect(clampGlass(64.6)).toBe(65);
    expect(clampGlass(Number.NaN)).toBe(GLASS_DEFAULT);
    expect(glassVars(150)).toEqual(glassVars(100));
    expect(glassVars(-1)).toEqual(glassVars(0));
  });

  it("reads a stored whole number from 0 to 100, and anything else as the default", () => {
    expect(parseGlass("0")).toBe(0);
    expect(parseGlass("30")).toBe(30);
    expect(parseGlass("100")).toBe(100);
    for (const bad of [null, undefined, "", "abc", "101", "-1", "50.5", " 50", "050", "1e2", "65px"]) {
      expect(parseGlass(bad), String(bad)).toBe(GLASS_DEFAULT);
    }
  });

  it("names a level after its nearest stop, and Solid only at 0", () => {
    const name = (level: number) => glassStop(level).name;
    expect([0, 1, 30, 47, 48, 65, 82, 83, 100].map(name)).toEqual([
      "Solid", "Subtle", "Subtle", "Subtle", "Medium", "Medium", "Medium", "Clear", "Clear",
    ]);
  });
});

describe("the Glass row's readout", () => {
  it("names the level, marks the default, and gives a screen reader the level", () => {
    expect(glassReadout(65, "on")).toEqual({
      level: 65,
      name: "Medium",
      detail: "Soft frost · the default",
      caption: "Preview · Medium (default)",
      valueText: "Medium, the default",
    });
    expect(glassReadout(30, "on")).toMatchObject({ name: "Subtle", detail: "A faint tint", caption: "Preview · Subtle", valueText: "Subtle" });
    expect(glassReadout(0, "on")).toMatchObject({ name: "Solid", detail: "Solid bars", valueText: "Solid" });
    expect(glassReadout(100, "on")).toMatchObject({ name: "Clear", detail: "Most see-through", valueText: "Clear" });
    expect(glassReadout(50, "on")).toMatchObject({ name: "Medium", detail: "Soft frost", valueText: "Medium, 50 of 100" });
  });

  it("shows Solid, what the chrome really is, when glass is off", () => {
    expect(glassReadout(90, "reduced-transparency")).toMatchObject({ level: 0, name: "Solid", detail: "Reduce transparency is on", caption: "Preview · Solid" });
    expect(glassReadout(90, "other-theme")).toMatchObject({ level: 0, name: "Solid", detail: "Your colour theme has no glass" });
  });

  it("is on only under Serenity, and Reduce transparency turns it off there", () => {
    expect(glassAvailability("serenity", false)).toBe("on");
    expect(glassAvailability("serenity", true)).toBe("reduced-transparency");
    expect(glassAvailability("graphite", false)).toBe("other-theme");
    expect(glassAvailability("graphite", true)).toBe("other-theme");
  });

  it("names where to turn Reduce transparency off on Apple systems only", () => {
    expect(reducedTransparencyPath("MacIntel")).toBe("System Settings › Accessibility › Display");
    expect(reducedTransparencyPath("iPhone")).toBe("System Settings › Accessibility › Display");
    expect(reducedTransparencyPath("Win32")).toBeNull();
  });
});

describe("the live setting", () => {
  const root = document.documentElement;
  const written = () => ({
    filter: root.style.getPropertyValue("--glass-filter"),
    fixed: root.style.getPropertyValue("--glass-alpha-fixed"),
    share: root.style.getPropertyValue("--glass-alpha-share"),
  });
  afterEach(() => {
    resetGlass();
    localStorage.clear();
  });

  it("stores a level, writes its properties on <html> and reads it back", () => {
    setGlass(30);
    expect(localStorage.getItem(GLASS_KEY)).toBe("30");
    expect(written()).toEqual({ filter: "blur(8px) saturate(140%)", fixed: "0.93", share: "0" });
    expect(getGlass()).toBe(30);
    setGlass(-3);
    expect(localStorage.getItem(GLASS_KEY)).toBe("0");
    expect(written().filter).toBe("none");
  });

  it("picks up a change another tab made while this one was loading", () => {
    // The pre-paint script ran at Medium; Solid was stored before the app started.
    localStorage.setItem(GLASS_KEY, "0");
    initGlass();
    expect(written().filter).toBe("none");
    expect(getGlass()).toBe(0);
  });

  it("forgets the choice on reset, leaving the stylesheet's Medium", () => {
    setGlass(100);
    resetGlass();
    expect(localStorage.getItem(GLASS_KEY)).toBeNull();
    expect(written()).toEqual({ filter: "", fixed: "", share: "" });
    expect(getGlass()).toBe(GLASS_DEFAULT);
  });
});
