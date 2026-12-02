// "Your helper" (picked option A, the Personalize window, plus option B, the
// "Your helper" page in Your settings; mockups + parity list in
// `docs/design/ask-helper/`). Every decision the window and the page make is
// here, pure: the defaults, the colours and what they set on the mascot per
// theme preset and mode, the accessory list and how ‹ › flips it, the name
// rules, the tone labels, the greeting and bubble wording, draft vs saved,
// what Reset and closing do, and the page picker's list.
//
// The prefs are the person's own, saved per USER on the server
// (`GET/PUT /api/me/helper`), so they follow them to every workspace and
// device. They only change how the helper looks and talks: the server's Ask
// still answers only from pages the person can read.

import type { HelperPrefsResponse, HelperPrefsWire } from "../lib/askTypes";

export type HelperColor = "theme" | "violet" | "sea" | "terracotta" | "moss" | "sunny" | "graphite";
export type HelperAccessory = "none" | "beanie" | "headphones" | "glasses" | "party" | "sprout" | "crown" | "bow";
export type HelperTone = "friendly" | "brief" | "analyst" | "custom";

export interface HelperPrefs {
  name: string;
  color: HelperColor;
  accessory: HelperAccessory;
  tone: HelperTone;
  /** "Your own", typed. Kept while a preset is picked, so switching back finds it. */
  customInstructions: string | null;
  /** "Your own", from a page: wins over the typed text while set. */
  instructionsDocId: string | null;
}

export const HELPER_NAME_DEFAULT = "Peekaboo";
export const HELPER_NAME_MAX = 24;
export const HELPER_INSTRUCTIONS_MAX = 1000;

export const HELPER_DEFAULTS: Readonly<HelperPrefs> = Object.freeze({
  name: HELPER_NAME_DEFAULT,
  color: "theme",
  accessory: "none",
  tone: "friendly",
  customInstructions: null,
  instructionsDocId: null,
});

// ── colours ──────────────────────────────────────────────────────────────────

export interface HelperColorOption {
  id: HelperColor;
  label: string;
  /**
   * The front card on a light and on a dark surface. Each one clears 3:1
   * against every preset's surface in its mode (the non-text contrast bar,
   * WCAG 1.4.11; `__tests__/helperModel.test.ts` re-derives it), which is why
   * the dark ones are lighter tints, and Sunny's light one is a deeper ochre
   * than the mockup's #c98a12 (2.9:1 on white).
   */
  light: string | null;
  dark: string | null;
}

/** The swatches, in the mockup's order. "Match my theme" follows the theme preset. */
export const HELPER_COLORS: readonly HelperColorOption[] = [
  { id: "theme", label: "Match my theme", light: null, dark: null },
  { id: "violet", label: "Noam violet", light: "#6558f5", dark: "#958bff" },
  { id: "sea", label: "Sea", light: "#0d747e", dark: "#3fb0ba" },
  { id: "terracotta", label: "Terracotta", light: "#b3432a", dark: "#e3805f" },
  { id: "moss", label: "Moss", light: "#2e5b3c", dark: "#6fb684" },
  { id: "sunny", label: "Sunny", light: "#a87309", dark: "#e8ae3e" },
  { id: "graphite", label: "Graphite", light: "#3d5a80", dark: "#8fa7c9" },
];

/** What the mascot's colours depend on: the root's `data-theme-preset`, `data-theme` and `data-theme-accent`. */
export interface MascotTheme {
  /** null = no palette attribute (the base tokens, which are Paper & Ink's). */
  preset: string | null;
  mode: "light" | "dark";
  /** Whether the person picked an accent over the palette's own. */
  accent: boolean;
}

/** The palettes whose accent is a link blue: the mascot is drawn in their ink instead, like the logo. */
const GREY_PRESETS = new Set(["graphite", "minimal", "black"]);

export type MascotVars = Record<"--mascot-front" | "--mascot-back" | "--mascot-gap" | "--mascot-eye" | "--mascot-pupil" | "--mascot-ink", string>;

/**
 * The custom properties set ON the mascot (`AskMascot`) for a colour, on a
 * theme. The ONE authority: web.css only keeps a fallback for a mascot drawn
 * outside the signed-in app.
 *
 *   front  the front card (and the eyes' pupils);
 *   back   the card peeking over it: a softer tone of the front;
 *   gap    the surface behind the mascot, which outlines the front card and
 *          draws its face (and the eye whites);
 *   ink    the accessories' outlines: near-black on light, a light grey on
 *          dark, so a hat reads on either surface.
 */
export function mascotVars(color: HelperColor, theme: MascotTheme): MascotVars {
  const gap = "var(--bg-surface)";
  let front: string;
  let back: string | null = null;
  if (color === "theme") {
    front = GREY_PRESETS.has(theme.preset ?? "") && !theme.accent ? "var(--text-primary)" : "var(--accent)";
    // No palette attribute and Paper & Ink: the logo's ink and pencil.
    if (theme.preset === null || theme.preset === "paper-ink") back = "var(--brand-pencil)";
  } else {
    const opt = HELPER_COLORS.find((c) => c.id === color) ?? HELPER_COLORS[1];
    front = (theme.mode === "dark" ? opt.dark : opt.light) ?? "var(--accent)";
  }
  return {
    "--mascot-front": front,
    // Match my theme keeps PR 2's 45% in both modes; a picked colour's lighter
    // dark tint needs a little more of itself to stay apart from the surface.
    "--mascot-back": back ?? `color-mix(in srgb, ${front} ${color !== "theme" && theme.mode === "dark" ? 55 : 45}%, ${gap})`,
    "--mascot-gap": gap,
    "--mascot-eye": gap,
    "--mascot-pupil": front,
    "--mascot-ink": theme.mode === "dark" ? "#dcd9d2" : "#2b2724",
  };
}

// ── accessories ──────────────────────────────────────────────────────────────

/** None plus seven original drawings, in the mockup's order. */
export const HELPER_ACCESSORIES: readonly { id: HelperAccessory; label: string }[] = [
  { id: "none", label: "None" },
  { id: "beanie", label: "Beanie" },
  { id: "headphones", label: "Headphones" },
  { id: "glasses", label: "Glasses" },
  { id: "party", label: "Party hat" },
  { id: "sprout", label: "Sprout" },
  { id: "crown", label: "Crown" },
  { id: "bow", label: "Bow" },
];

/** ‹ (step -1) and › (step +1) on the preview: through the list, wrapping at both ends. */
export function cycleAccessory(current: HelperAccessory, step: 1 | -1): HelperAccessory {
  const i = Math.max(0, HELPER_ACCESSORIES.findIndex((a) => a.id === current));
  const n = HELPER_ACCESSORIES.length;
  return HELPER_ACCESSORIES[(i + step + n) % n].id;
}

export function accessoryLabel(id: HelperAccessory): string {
  return HELPER_ACCESSORIES.find((a) => a.id === id)?.label ?? "None";
}

// ── tones ────────────────────────────────────────────────────────────────────

export const HELPER_TONES: readonly { id: HelperTone; label: string; description: string }[] = [
  { id: "friendly", label: "Friendly", description: "Warm, a bit chatty" },
  { id: "brief", label: "To the point", description: "Short, plain answers" },
  { id: "analyst", label: "Analyst", description: "Structured, sources on everything" },
  { id: "custom", label: "Your own", description: "Write it, or use a page" },
];

/** The footer line under both the window and the page. */
export const HELPER_SAFETY_LINE = "Only changes how it looks and talks. It still answers only from pages you can read.";
/** The Your helper page's subtitle ("workspace" is the word people read for a vault). */
export const HELPER_PAGE_LEDE = "Only you see these. They follow you to every workspace.";
export const HELPER_WINDOW_TITLE = "Personalize your helper";
export const HELPER_PAGE_TITLE = "Your helper";

/** "Your own": the typed text, or a page (the page wins while one is picked). */
export function customSource(p: Pick<HelperPrefs, "instructionsDocId">): "text" | "page" {
  return p.instructionsDocId ? "page" : "text";
}

// ── the name, and where it shows ─────────────────────────────────────────────

/** C0 controls, DEL and the C1 controls (U+0080-U+009F). */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** The same, but tab and newline are fine in the "Your own" text. */
const CONTROL_MULTILINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
/**
 * Bidi controls (U+061C, U+200E/F, U+202A-E, U+2066-9), zero-width spaces and
 * joiners (U+200B-D), the word joiner (U+2060) and the BOM (U+FEFF). The server
 * (`helper/prefs.ts`) refuses the same.
 */
const INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** The name as it is saved: trimmed, 1–24 characters, nothing invisible. */
export function normalizeName(raw: string): { ok: true; name: string } | { ok: false; reason: string } {
  const name = raw.trim();
  if (!name) return { ok: false, reason: "Give your helper a name." };
  if ([...name].length > HELPER_NAME_MAX) return { ok: false, reason: `Keep the name to ${HELPER_NAME_MAX} characters.` };
  if (CONTROL.test(name) || INVISIBLE.test(name)) return { ok: false, reason: "The name has characters that can't be shown." };
  return { ok: true, name };
}

/** The name to show for a saved (or loading) value: the default when it is unusable. */
function shownName(name: string | null | undefined): string {
  const n = normalizeName(name ?? "");
  return n.ok ? n.name : HELPER_NAME_DEFAULT;
}

/** The helper's name as shown (Home's answer byline): the default when the saved one is unusable. */
export function helperDisplayName(name: string | null | undefined): string {
  return shownName(name);
}

/** The Ask card's greeting. */
export function helperGreeting(name: string | null | undefined): string {
  return `Hi, I'm ${shownName(name)}. What can I help with on this page?`;
}

/** The speech bubble beside the floating mascot. */
export function helperBubbleText(name: string | null | undefined): string {
  return `Ask ${shownName(name)} anything`;
}

/** The Ask card's box. */
export function helperPlaceholder(name: string | null | undefined): string {
  return `Ask ${shownName(name)} anything…`;
}

// ── draft vs saved ───────────────────────────────────────────────────────────

const pick = <T extends string>(v: unknown, allowed: readonly { id: T }[], fallback: T): T =>
  allowed.some((a) => a.id === v) ? (v as T) : fallback;

/** A server answer as prefs; anything unknown falls back to the default rather than breaking the mascot. */
export function fromWire(raw: Partial<HelperPrefsWire> | null | undefined): HelperPrefs {
  const r = raw ?? {};
  const name = typeof r.name === "string" && normalizeName(r.name).ok ? r.name.trim() : HELPER_NAME_DEFAULT;
  return {
    name,
    color: pick(r.color, HELPER_COLORS, "theme"),
    accessory: pick(r.accessory, HELPER_ACCESSORIES, "none"),
    tone: pick(r.tone, HELPER_TONES, "friendly"),
    customInstructions: typeof r.customInstructions === "string" && r.customInstructions.trim() ? r.customInstructions : null,
    instructionsDocId: typeof r.instructionsDocId === "string" && r.instructionsDocId ? r.instructionsDocId : null,
  };
}

/** What one PUT sends: the whole draft, the name trimmed, empty text as null. */
export function toWire(p: HelperPrefs): HelperPrefsWire {
  const text = p.customInstructions?.trim() ?? "";
  return {
    name: p.name.trim(),
    color: p.color,
    accessory: p.accessory,
    tone: p.tone,
    customInstructions: text ? text : null,
    instructionsDocId: p.instructionsDocId,
  };
}

/** Would saving `draft` change what is saved? */
export function isDirty(draft: HelperPrefs, saved: HelperPrefs): boolean {
  const a = toWire(draft);
  const b = toWire(saved);
  return (Object.keys(a) as (keyof HelperPrefsWire)[]).some((k) => a[k] !== b[k]);
}

/** Reset: the defaults, in the draft only (Done or Save keeps them). */
export function resetDraft(): HelperPrefs {
  return { ...HELPER_DEFAULTS };
}

/** Why the draft cannot be saved yet, or null. */
export function draftError(draft: HelperPrefs): string | null {
  const n = normalizeName(draft.name);
  if (!n.ok) return n.reason;
  const text = draft.customInstructions?.trim() ?? "";
  if (text.length > HELPER_INSTRUCTIONS_MAX) {
    return `Keep your instructions to ${HELPER_INSTRUCTIONS_MAX} characters.`;
  }
  if (CONTROL_MULTILINE.test(text) || BIDI.test(text)) return "Your instructions have characters that can't be shown.";
  return null;
}

// ── while the saved copy loads ───────────────────────────────────────────────

export type HelperLoadStatus = "loading" | "ready" | "failed";

/**
 * A save PUTs the whole row, so it is only safe once the saved row is known:
 * while it loads, or when the load failed, a save would replace what is saved
 * with a draft built on the defaults.
 */
export function canSaveHelper(status: HelperLoadStatus): boolean {
  return status === "ready";
}

/** The quiet line shown instead of saving, or null once the saved copy is here. */
export function helperLoadNotice(status: HelperLoadStatus): string | null {
  if (status === "loading") return "Loading your helper…";
  if (status === "failed") return "Couldn't load your helper's settings, so nothing can be saved yet.";
  return null;
}

/**
 * The draft after the saved copy changes from `base` (what the draft started
 * from) to `next` (the first load, a retry, a save made elsewhere). Each field
 * the person has not changed from `base` takes `next`'s value; each one they
 * changed keeps theirs. So an untouched draft becomes `next` exactly (it never
 * stays on the defaults and never reads as changed), and an edit made while
 * the load was out is applied ON the loaded copy, never with the defaults
 * standing in for every field the person did not touch.
 */
export function draftOnLoad(draft: HelperPrefs, base: HelperPrefs, next: HelperPrefs): HelperPrefs {
  const d = toWire(draft);
  const b = toWire(base);
  const out: HelperPrefs = { ...next };
  let edited = false;
  for (const k of Object.keys(d) as (keyof HelperPrefsWire)[]) {
    if (d[k] === b[k]) continue;
    edited = true;
    (out as unknown as Record<string, unknown>)[k] = draft[k];
  }
  return edited ? out : next;
}

/** Esc or a click outside the window: close at once, or ask first when there are unsaved changes. */
export function closeDecision(draft: HelperPrefs, saved: HelperPrefs): "close" | "confirm" {
  return isDirty(draft, saved) ? "confirm" : "close";
}

/** A failed save in the server's words when it gave some, else plain words. */
export function saveErrorText(status: number, body: unknown): string {
  const b = (body ?? {}) as { error?: unknown };
  if (status > 0 && typeof b.error === "string" && b.error.trim()) return b.error;
  if (status === 401) return "You're signed out. Sign in again to save.";
  return "Couldn't save your helper. Check your connection and try again.";
}

// ── the page picker ("Use a page instead…") ──────────────────────────────────

export interface HelperPageCandidate {
  docId: string;
  label: string;
  path: string;
}

/** The notes the picker lists: label or path containing the query, labels first, at most `limit`. */
export function pageCandidates(notes: readonly HelperPageCandidate[], query: string, limit = 8): HelperPageCandidate[] {
  const q = query.trim().toLowerCase();
  const hits = q ? notes.filter((n) => n.label.toLowerCase().includes(q) || n.path.toLowerCase().includes(q)) : notes.slice();
  const rank = (n: HelperPageCandidate) => (!q ? 0 : n.label.toLowerCase().startsWith(q) ? 0 : n.label.toLowerCase().includes(q) ? 1 : 2);
  return hits
    .map((n, i) => ({ n, i }))
    .sort((a, b) => rank(a.n) - rank(b.n) || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.n);
}

/**
 * The picked page as the window names it: from the open workspace's notes
 * when it is there, else what the server said (its name while the person can
 * read it), else that it can't be opened from here.
 */
export function instructionsPageLabel(
  docId: string | null,
  notes: readonly HelperPageCandidate[],
  server: HelperPrefsResponse["instructionsPage"] | null,
): { label: string; usable: boolean } | null {
  if (!docId) return null;
  const local = notes.find((n) => n.docId === docId);
  if (local) return { label: local.label, usable: true };
  if (server && server.docId === docId && !server.restricted) {
    const stem = server.relPath.split("/").pop()?.replace(/\.md$/i, "") || server.title;
    return { label: stem, usable: true };
  }
  return { label: "A page you can't open here", usable: false };
}

/** The line under a picked page: it is only read inside the workspace it lives in. */
export const HELPER_PAGE_NOTE = "Read each time you ask, as you. Used in the workspace it's in; elsewhere the helper is friendly.";
