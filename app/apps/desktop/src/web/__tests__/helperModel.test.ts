import { describe, expect, it } from "vitest";
import {
  HELPER_ACCESSORIES,
  HELPER_COLORS,
  HELPER_DEFAULTS,
  HELPER_NAME_MAX,
  HELPER_TONES,
  canSaveHelper,
  closeDecision,
  customSource,
  cycleAccessory,
  draftError,
  draftOnLoad,
  fromWire,
  helperLoadNotice,
  helperBubbleText,
  helperDisplayName,
  helperGreeting,
  helperPlaceholder,
  instructionsPageLabel,
  isDirty,
  mascotVars,
  normalizeName,
  pageCandidates,
  resetDraft,
  saveErrorText,
  toWire,
  type HelperPrefs,
  type MascotTheme,
} from "../helperModel";

const light = (preset: string | null, accent = false): MascotTheme => ({ preset, mode: "light", accent });
const dark = (preset: string | null, accent = false): MascotTheme => ({ preset, mode: "dark", accent });

/** Every preset's `--bg-surface` per mode (styles/tokens.css, styles/theme-presets.css, and web.css's calm Graphite). */
const SURFACES = {
  light: ["#fbf8f2", "#ffffff", "#ffffff", "#fbf5ec", "#f8faf3", "#ffffff", "#fafaf9", "#ffffff", "#f7f8f8"],
  dark: ["#242221", "#1d1d24", "#172023", "#241b16", "#1a221b", "#262626", "#1b1b1a", "#1e1d1b", "#0a0a0a"],
};

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe("helperModel", () => {
  it("defaults: Peekaboo, Match my theme, no accessory, friendly", () => {
    expect(HELPER_DEFAULTS).toEqual({ name: "Peekaboo", color: "theme", accessory: "none", tone: "friendly", customInstructions: null, instructionsDocId: null });
    expect(resetDraft()).toEqual(HELPER_DEFAULTS);
    expect(resetDraft()).not.toBe(HELPER_DEFAULTS);
  });

  it("the colour list, in the mockup's order", () => {
    expect(HELPER_COLORS.map((c) => c.label)).toEqual(["Match my theme", "Noam violet", "Sea", "Terracotta", "Moss", "Sunny", "Graphite"]);
  });

  it("every fixed colour reads on every preset's surface, light AND dark (3:1)", () => {
    for (const c of HELPER_COLORS.filter((x) => x.id !== "theme")) {
      for (const s of SURFACES.light) expect(contrast(c.light!, s), `${c.id} light on ${s}`).toBeGreaterThanOrEqual(3);
      for (const s of SURFACES.dark) expect(contrast(c.dark!, s), `${c.id} dark on ${s}`).toBeGreaterThanOrEqual(3);
    }
    // The accessories' outline ink too.
    for (const s of SURFACES.light) expect(contrast(mascotVars("sea", light("sea"))["--mascot-ink"], s)).toBeGreaterThanOrEqual(3);
    for (const s of SURFACES.dark) expect(contrast(mascotVars("sea", dark("sea"))["--mascot-ink"], s)).toBeGreaterThanOrEqual(3);
  });

  it("a fixed colour sets the front per mode; the rest follows the surface", () => {
    expect(mascotVars("sea", light("noam"))).toEqual({
      "--mascot-front": "#0d747e",
      "--mascot-back": "color-mix(in srgb, #0d747e 45%, var(--bg-surface))",
      "--mascot-gap": "var(--bg-surface)",
      "--mascot-eye": "var(--bg-surface)",
      "--mascot-pupil": "#0d747e",
      "--mascot-ink": "#2b2724",
    });
    const d = mascotVars("sea", dark("noam"));
    expect(d["--mascot-front"]).toBe("#3fb0ba");
    expect(d["--mascot-back"]).toBe("color-mix(in srgb, #3fb0ba 55%, var(--bg-surface))");
    expect(d["--mascot-ink"]).toBe("#dcd9d2");
    // The same on every preset: a picked colour overrides the theme just for the helper.
    expect(mascotVars("moss", light("graphite"))["--mascot-front"]).toBe(mascotVars("moss", light("sea"))["--mascot-front"]);
  });

  it("Match my theme: the accent, ink on the grey palettes without a chosen accent, pencil on Paper & Ink", () => {
    for (const p of ["noam", "sea", "terracotta", "moss"]) {
      expect(mascotVars("theme", light(p))["--mascot-front"]).toBe("var(--accent)");
      expect(mascotVars("theme", dark(p))["--mascot-front"]).toBe("var(--accent)");
      expect(mascotVars("theme", light(p))["--mascot-back"]).toBe("color-mix(in srgb, var(--accent) 45%, var(--bg-surface))");
      // Unchanged from before personalizing: the same mix in dark.
      expect(mascotVars("theme", dark(p))["--mascot-back"]).toBe("color-mix(in srgb, var(--accent) 45%, var(--bg-surface))");
    }
    for (const p of ["graphite", "minimal", "black"]) {
      expect(mascotVars("theme", light(p))["--mascot-front"]).toBe("var(--text-primary)");
      expect(mascotVars("theme", dark(p))["--mascot-front"]).toBe("var(--text-primary)");
      // A chosen accent wins over the grey palette's ink.
      expect(mascotVars("theme", light(p, true))["--mascot-front"]).toBe("var(--accent)");
    }
    for (const p of [null, "paper-ink"]) {
      expect(mascotVars("theme", light(p))["--mascot-front"]).toBe("var(--accent)");
      expect(mascotVars("theme", light(p))["--mascot-back"]).toBe("var(--brand-pencil)");
      expect(mascotVars("theme", dark(p))["--mascot-back"]).toBe("var(--brand-pencil)");
    }
    expect(mascotVars("theme", light("graphite"))["--mascot-pupil"]).toBe("var(--text-primary)");
  });

  it("accessories: None + seven, and ‹ › wrap through them", () => {
    expect(HELPER_ACCESSORIES.map((a) => a.label)).toEqual(["None", "Beanie", "Headphones", "Glasses", "Party hat", "Sprout", "Crown", "Bow"]);
    expect(cycleAccessory("none", 1)).toBe("beanie");
    expect(cycleAccessory("bow", 1)).toBe("none");
    expect(cycleAccessory("none", -1)).toBe("bow");
    expect(cycleAccessory("glasses", -1)).toBe("headphones");
    let a = HELPER_DEFAULTS.accessory;
    for (let i = 0; i < HELPER_ACCESSORIES.length; i++) a = cycleAccessory(a, 1);
    expect(a).toBe("none");
  });

  it("tone labels, in the mockup's order", () => {
    expect(HELPER_TONES.map((t) => [t.label, t.description])).toEqual([
      ["Friendly", "Warm, a bit chatty"],
      ["To the point", "Short, plain answers"],
      ["Analyst", "Structured, sources on everything"],
      ["Your own", "Write it, or use a page"],
    ]);
    expect(customSource({ instructionsDocId: null })).toBe("text");
    expect(customSource({ instructionsDocId: "d1" })).toBe("page");
  });

  it("name rules: trimmed, 1 to 24 characters, nothing invisible", () => {
    expect(normalizeName("  Biscuit  ")).toEqual({ ok: true, name: "Biscuit" });
    expect(normalizeName("   ").ok).toBe(false);
    expect(normalizeName("x".repeat(HELPER_NAME_MAX)).ok).toBe(true);
    expect(normalizeName("x".repeat(HELPER_NAME_MAX + 1))).toEqual({ ok: false, reason: "Keep the name to 24 characters." });
    // Counted in characters, not UTF-16 units.
    expect(normalizeName("🦊".repeat(24)).ok).toBe(true);
    expect(normalizeName("Pi\np").ok).toBe(false);
    // Bidi, zero-width and C1 controls, each one the server refuses too.
    for (const c of ["\u202e", "\u200b", "\u200e", "\u2060", "\u2066", "\ufeff", "\u061c", "\u0080", "\u0085", "\u009f"]) {
      expect(normalizeName(`Pi${c}p`).ok, c.codePointAt(0)!.toString(16)).toBe(false);
    }
    // Ordinary letters next to those ranges are fine.
    expect(normalizeName("Zoë").ok).toBe(true);
    expect(normalizeName("سارا").ok).toBe(true);
  });

  it("greeting, bubble and placeholder name the helper; an unusable name reads as Peekaboo", () => {
    expect(helperGreeting("Peekaboo")).toBe("Hi, I'm Peekaboo. What can I help with on this page?");
    expect(helperGreeting(" Biscuit ")).toBe("Hi, I'm Biscuit. What can I help with on this page?");
    expect(helperBubbleText("Biscuit")).toBe("Ask Biscuit anything");
    expect(helperPlaceholder("Biscuit")).toBe("Ask Biscuit anything…");
    expect(helperGreeting("")).toBe("Hi, I'm Peekaboo. What can I help with on this page?");
    expect(helperBubbleText(null)).toBe("Ask Peekaboo anything");
    expect(helperDisplayName(" Biscuit ")).toBe("Biscuit");
    expect(helperDisplayName("")).toBe("Peekaboo");
  });

  it("wire: unknown values fall back, PUT sends the whole draft trimmed", () => {
    expect(fromWire(null)).toEqual(HELPER_DEFAULTS);
    expect(fromWire({ name: "Biscuit", color: "neon", accessory: "cape", tone: "pirate" })).toEqual({ ...HELPER_DEFAULTS, name: "Biscuit" });
    expect(fromWire({ name: "x".repeat(40), color: "sea" })).toEqual({ ...HELPER_DEFAULTS, color: "sea" });
    const draft: HelperPrefs = { ...HELPER_DEFAULTS, name: " Biscuit ", tone: "custom", customInstructions: "  " };
    expect(toWire(draft)).toEqual({ name: "Biscuit", color: "theme", accessory: "none", tone: "custom", customInstructions: null, instructionsDocId: null });
  });

  it("draft vs saved: only a change that would save counts; closing asks first then", () => {
    const saved: HelperPrefs = { ...HELPER_DEFAULTS };
    expect(isDirty({ ...saved }, saved)).toBe(false);
    expect(isDirty({ ...saved, name: " Peekaboo " }, saved)).toBe(false);
    expect(isDirty({ ...saved, customInstructions: "" }, saved)).toBe(false);
    expect(isDirty({ ...saved, accessory: "crown" }, saved)).toBe(true);
    expect(isDirty({ ...saved, instructionsDocId: "d1" }, saved)).toBe(true);
    expect(closeDecision({ ...saved }, saved)).toBe("close");
    expect(closeDecision({ ...saved, color: "sea" }, saved)).toBe("confirm");
    // Reset is a draft change like any other: it asks too, until Done saves it.
    const custom: HelperPrefs = { ...saved, name: "Biscuit", color: "sea", accessory: "crown", tone: "brief" };
    expect(isDirty(resetDraft(), custom)).toBe(true);
    expect(closeDecision(resetDraft(), custom)).toBe("confirm");
  });

  it("what blocks a save", () => {
    expect(draftError({ ...HELPER_DEFAULTS })).toBeNull();
    expect(draftError({ ...HELPER_DEFAULTS, name: " " })).toBe("Give your helper a name.");
    expect(draftError({ ...HELPER_DEFAULTS, customInstructions: "x".repeat(1001) })).toBe("Keep your instructions to 1000 characters.");
    expect(draftError({ ...HELPER_DEFAULTS, customInstructions: "Line one\n\tLine two" })).toBeNull();
    for (const c of ["\u0000", "\u0085", "\u009b", "\u061c", "\u202e", "\u2067"]) {
      expect(draftError({ ...HELPER_DEFAULTS, customInstructions: `ok${c}no` }), c.codePointAt(0)!.toString(16)).toBe(
        "Your instructions have characters that can't be shown.",
      );
    }
  });

  it("nothing saves until the saved copy has loaded", () => {
    expect(canSaveHelper("ready")).toBe(true);
    expect(canSaveHelper("loading")).toBe(false);
    expect(canSaveHelper("failed")).toBe(false);
    expect(helperLoadNotice("ready")).toBeNull();
    expect(helperLoadNotice("loading")).toBe("Loading your helper…");
    expect(helperLoadNotice("failed")).toBe("Couldn't load your helper's settings, so nothing can be saved yet.");
  });

  it("an untouched draft takes the loaded copy; an edit lands on top of it", () => {
    const loaded: HelperPrefs = { ...HELPER_DEFAULTS, name: "Biscuit", color: "sea", accessory: "crown", tone: "custom", customInstructions: "Short." };
    // Opened while loading: the draft is the defaults, untouched, so the load replaces it and it is not dirty.
    const next = draftOnLoad({ ...HELPER_DEFAULTS }, HELPER_DEFAULTS, loaded);
    expect(next).toEqual(loaded);
    expect(isDirty(next, loaded)).toBe(false);
    // A whitespace-only difference is not an edit.
    expect(draftOnLoad({ ...HELPER_DEFAULTS, name: " Peekaboo " }, HELPER_DEFAULTS, loaded)).toEqual(loaded);
    // Edited while loading: the edit is kept, applied on the loaded copy (never the defaults for the rest).
    const edited: HelperPrefs = { ...HELPER_DEFAULTS, color: "moss" };
    const merged = draftOnLoad(edited, HELPER_DEFAULTS, loaded);
    expect(merged).toEqual({ ...loaded, color: "moss" });
    expect(isDirty(merged, loaded)).toBe(true);
    expect(toWire(merged)).toEqual({ ...toWire(loaded), color: "moss" });
    // A name being typed keeps its spaces until it is saved.
    expect(draftOnLoad({ ...HELPER_DEFAULTS, name: " Wren" }, HELPER_DEFAULTS, loaded).name).toBe(" Wren");
    // A save made elsewhere reaches an untouched draft too.
    expect(draftOnLoad({ ...loaded }, loaded, { ...loaded, name: "Wren" }).name).toBe("Wren");
  });

  it("a failed save shows the server's words", () => {
    expect(saveErrorText(400, { error: "name must be at most 24 characters", code: "too_long" })).toBe("name must be at most 24 characters");
    expect(saveErrorText(401, {})).toBe("You're signed out. Sign in again to save.");
    expect(saveErrorText(0, undefined)).toBe("Couldn't save your helper. Check your connection and try again.");
  });

  it("the page picker lists matching notes, names first, capped", () => {
    const notes = [
      { docId: "1", label: "Remote work", path: "HR/Policies/Remote work.md" },
      { docId: "2", label: "Style guide", path: "Docs/Style guide.md" },
      { docId: "3", label: "Writing", path: "Docs/Style/Writing.md" },
      { docId: "4", label: "My style", path: "Me/My style.md" },
    ];
    expect(pageCandidates(notes, "style").map((n) => n.docId)).toEqual(["2", "4", "3"]);
    expect(pageCandidates(notes, "").map((n) => n.docId)).toEqual(["1", "2", "3", "4"]);
    expect(pageCandidates(notes, "", 2)).toHaveLength(2);
    expect(pageCandidates(notes, "zzz")).toEqual([]);
  });

  it("names the picked page from here, from the server, or says it can't be opened", () => {
    const notes = [{ docId: "1", label: "Style guide", path: "Docs/Style guide.md" }];
    expect(instructionsPageLabel(null, notes, null)).toBeNull();
    expect(instructionsPageLabel("1", notes, null)).toEqual({ label: "Style guide", usable: true });
    expect(
      instructionsPageLabel("9", notes, { docId: "9", restricted: false, title: "T", relPath: "Other/How I write.md", vaultId: "v2" }),
    ).toEqual({ label: "How I write", usable: true });
    expect(instructionsPageLabel("9", notes, { docId: "9", restricted: true })).toEqual({ label: "A page you can't open here", usable: false });
  });
});
