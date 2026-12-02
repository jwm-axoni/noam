// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { THEME_PRESETS } from "../../lib/theme";
import { computedToken, installThemeCss, resetThemeAttributes, resolvedToken } from "./themeCssHarness";

// The world contract every palette implements (tokens.css, one block per world).
const WORLD_TOKENS = [
  "--bg-app", "--bg-surface", "--bg-subtle", "--bg-hover", "--bg-active",
  "--text-primary", "--text-secondary", "--text-tertiary", "--text-faint",
  "--text-on-accent", "--shadow-text-on-accent",
  "--accent", "--accent-hover", "--accent-soft", "--accent-soft-hover",
  "--accent-gradient", "--decor-gradient", "--link", "--focus-ring",
  "--border", "--border-strong", "--shadow-sm", "--shadow-md", "--shadow-lg",
  "--heading-1-color", "--heading-2-color", "--heading-3-color",
  "--heading-4-color", "--heading-5-color", "--heading-6-color",
  "--graph-void-core", "--graph-void-mid", "--graph-void-rim", "--graph-vignette",
  "--graph-state-text", "--graph-state-heading", "--graph-state-surface",
  "--graph-state-code", "--graph-state-code-bg", "--graph-state-code-border",
  "--graph-node", "--graph-node-strong", "--graph-node-glow", "--graph-node-dim",
  "--graph-link-rest", "--graph-link-dim",
];

// Section 2 of the Serenity handoff (docs/design/serenity-refresh/README.md).
const SERENITY = {
  light: {
    "--bg-app": "#f5f2ec",
    "--bg-surface": "#fcfbf8",
    "--bg-elevated": "#ffffff",
    "--bg-subtle": "#f4f1eb",
    "--bg-hover": "rgba(25, 23, 28, 0.045)",
    "--bg-active": "#ffffff",
    // The handoff's glass is rgba(248, 245, 240, 0.72): this tint at this alpha.
    "--glass-tint": "#f8f5f0",
    "--glass-alpha": "0.72",
    "--glass-border": "rgba(255, 255, 255, 0.86)",
    "--glass-blur": "24px",
    "--glass-saturate": "185%",
    "--text-primary": "#19171c",
    "--text-secondary": "#4e4954",
    // Darker than the handoff's #827b88, which was 3.8:1 on the paper.
    "--text-tertiary": "#6a6470",
    "--text-faint": "#b8b2be",
    "--accent": "#6542a2",
    "--accent-soft": "rgba(101, 66, 162, 0.10)",
    "--verified-ink": "#1f63d6",
    "--verified-soft": "rgba(31, 99, 214, 0.10)",
    "--border": "rgba(25, 23, 28, 0.075)",
    "--border-strong": "rgba(25, 23, 28, 0.13)",
    "--shadow-card": "0 8px 24px rgba(24, 20, 28, 0.045)",
    "--shadow-pill": "0 2px 10px rgba(24, 20, 28, 0.06), inset 0 1px 0 #fff",
  },
  dark: {
    "--bg-app": "#141317",
    "--bg-surface": "#1c1b20",
    "--bg-elevated": "#242229",
    "--bg-subtle": "#2a2830",
    "--bg-hover": "rgba(255, 255, 255, 0.055)",
    "--bg-active": "rgba(255, 255, 255, 0.10)",
    // rgba(20, 19, 24, 0.76).
    "--glass-tint": "#141318",
    "--glass-alpha": "0.76",
    "--glass-border": "rgba(255, 255, 255, 0.12)",
    "--glass-blur": "24px",
    "--glass-saturate": "185%",
    "--text-primary": "#f3f0ea",
    "--text-secondary": "#c0bac7",
    "--text-tertiary": "#8a8394",
    "--text-faint": "#55505e",
    "--accent": "#a78bfa",
    "--accent-soft": "rgba(167, 139, 250, 0.15)",
    "--verified-ink": "#7fa9f2",
    "--verified-soft": "rgba(127, 169, 242, 0.14)",
    "--border": "rgba(255, 255, 255, 0.08)",
    "--border-strong": "rgba(255, 255, 255, 0.15)",
    "--shadow-card": "0 14px 36px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.06)",
  },
} as const;

function blockDeclarations(css: string, selector: string): Set<string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const body = css.slice(start, css.indexOf("}", start));
  return new Set([...body.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));
}

const REQUIRED_TOKENS = [
  "--bg-app",
  "--bg-surface",
  "--bg-subtle",
  "--text-primary",
  "--text-faint",
  "--accent",
  "--link",
  "--heading-1-color",
  "--heading-6-color",
  "--graph-node",
  "--graph-link-rest",
];

function channel(value: string): number {
  const normalized = Number.parseInt(value, 16) / 255;
  return normalized <= 0.04045
    ? normalized / 12.92
    : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = hex.replace("#", "");
  return 0.2126 * channel(value.slice(0, 2))
    + 0.7152 * channel(value.slice(2, 4))
    + 0.0722 * channel(value.slice(4, 6));
}

function contrast(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe("theme preset stylesheet behavior", () => {
  let style: HTMLStyleElement;

  beforeAll(() => {
    style = installThemeCss();
  });

  afterEach(resetThemeAttributes);
  afterAll(() => style.remove());

  it("applies every preset in both display modes", () => {
    const root = document.documentElement;
    for (const preset of THEME_PRESETS) {
      for (const mode of ["light", "dark"] as const) {
        root.dataset.theme = mode;
        root.dataset.themePreset = preset.id;
        for (const token of REQUIRED_TOKENS) {
          expect(computedToken(token), `${preset.id} ${mode} ${token}`).not.toBe("");
        }
        const surface = resolvedToken("--bg-surface");
        const text = resolvedToken("--text-primary");
        expect(surface, `${preset.id} ${mode} surface`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(text, `${preset.id} ${mode} text`).toMatch(/^#[0-9a-f]{6}$/i);
        expect(
          contrast(text, surface),
          `${preset.label} ${mode} document contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps every independent accent readable in both display modes", () => {
    const root = document.documentElement;
    for (const accent of ["violet", "blue", "green", "rose", "amber"]) {
      for (const mode of ["light", "dark"] as const) {
        root.dataset.theme = mode;
        root.dataset.themePreset = "paper-ink";
        root.dataset.themeAccent = accent;
        const color = resolvedToken("--accent");
        const onColor = resolvedToken("--text-on-accent");
        expect(
          contrast(color, onColor),
          `${accent} ${mode} accent contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps brand colors independent from the selected preset", () => {
    const root = document.documentElement;
    root.dataset.theme = "dark";
    const brand = [resolvedToken("--brand-ink"), resolvedToken("--brand-pencil")];
    for (const preset of THEME_PRESETS) {
      root.dataset.themePreset = preset.id;
      expect([resolvedToken("--brand-ink"), resolvedToken("--brand-pencil")]).toEqual(brand);
    }
  });
});

describe("Serenity palette", () => {
  let style: HTMLStyleElement;

  beforeAll(() => {
    style = installThemeCss();
  });
  afterEach(resetThemeAttributes);
  afterAll(() => style.remove());

  it.each(["light", "dark"] as const)("uses the handoff's exact %s tokens", (mode) => {
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.dataset.themePreset = "serenity";
    for (const [token, value] of Object.entries(SERENITY[mode])) {
      // jsdom drops the spaces inside a custom property's value.
      expect(resolvedToken(token).replace(/\s+/g, ""), `${mode} ${token}`).toBe(value.replace(/\s+/g, ""));
    }
  });

  // Its header promises this: every colour comes from tokens.css or theme-presets.css.
  it("paints its chrome only with tokens", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "serenity-chrome.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css.match(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|lab)\(/gi) ?? []).toEqual([]);
  });

  it("declares every world token itself in both modes", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "theme-presets.css"),
      "utf8",
    );
    for (const selector of [
      ':root[data-theme-preset="serenity"]',
      ':root[data-theme="dark"][data-theme-preset="serenity"]',
    ]) {
      const declared = blockDeclarations(css, selector);
      const missing = WORLD_TOKENS.filter((token) => !declared.has(token));
      expect(missing, selector).toEqual([]);
    }
  });

  it.each(["light", "dark"] as const)("keeps headings, links and accent labels AA in %s", (mode) => {
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.dataset.themePreset = "serenity";
    const surface = resolvedToken("--bg-surface");
    for (const token of [
      "--text-primary",
      "--text-secondary",
      "--link",
      "--heading-1-color",
      "--heading-2-color",
      "--heading-3-color",
      "--heading-4-color",
      "--heading-5-color",
      "--heading-6-color",
    ]) {
      expect(contrast(resolvedToken(token), surface), `${mode} ${token}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(
      contrast(resolvedToken("--accent"), resolvedToken("--text-on-accent")),
      `${mode} accent label`,
    ).toBeGreaterThanOrEqual(4.5);
  });
});
