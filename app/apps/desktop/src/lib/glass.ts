// How much the Serenity chrome lets through (picked option 2, a slider from
// Solid to Clear; mockups and the parity list in docs/design/serenity-refresh/).
// One personal, device-local setting like the theme: a level from 0 (Solid) to
// 100 (Clear), stored as "noam.glass". It becomes four custom properties on
// <html> that serenity-chrome.css reads. The pre-paint script in index.html
// writes them from the same stops before first paint; themeBoot.test.ts checks
// the two agree on every level.
//
// The frost's opacity is a blend: `--glass-alpha-fixed` plus
// `--glass-alpha-share` times the palette's own `--glass-alpha` (its Medium,
// theme-presets.css). At Medium the share is 1, so the default is each mode's
// own value (0.72 light, 0.76 dark) and nothing else; the other stops are fixed.

import { useSyncExternalStore } from "react";

export const GLASS_KEY = "noam.glass";
export const GLASS_DEFAULT = 65;

export interface GlassStop {
  level: number;
  name: "Solid" | "Subtle" | "Medium" | "Clear";
  hint: string;
  /** Backdrop blur in px and saturation in %. */
  blur: number;
  saturate: number;
  /** Opacity = alphaFixed + alphaShare × the palette's --glass-alpha. */
  alphaFixed: number;
  alphaShare: number;
}

/** In level order. Keep in step with the pre-paint script in index.html. */
export const GLASS_STOPS: readonly GlassStop[] = [
  { level: 0, name: "Solid", hint: "Solid bars", blur: 0, saturate: 100, alphaFixed: 1, alphaShare: 0 },
  { level: 30, name: "Subtle", hint: "A faint tint", blur: 8, saturate: 140, alphaFixed: 0.93, alphaShare: 0 },
  { level: GLASS_DEFAULT, name: "Medium", hint: "Soft frost", blur: 24, saturate: 185, alphaFixed: 0, alphaShare: 1 },
  { level: 100, name: "Clear", hint: "Most see-through", blur: 40, saturate: 210, alphaFixed: 0.52, alphaShare: 0 },
];

export type GlassVars = Readonly<Record<"--glass-filter" | "--glass-backdrop" | "--glass-alpha-fixed" | "--glass-alpha-share", string>>;
const GLASS_PROPS = ["--glass-filter", "--glass-backdrop", "--glass-alpha-fixed", "--glass-alpha-share"] as const;

/** A slider value as a level: a whole number from 0 to 100. */
export function clampGlass(value: number): number {
  if (!Number.isFinite(value)) return GLASS_DEFAULT;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Only a whole number from 0 to 100 counts as stored: that is all setGlass
 *  writes. The pre-paint script uses the same pattern. */
const isStoredLevel = (raw: string | null | undefined): raw is string => raw != null && /^(100|[1-9]?[0-9])$/.test(raw);

/** A stored value read back; anything else is the default. */
export function parseGlass(raw: string | null | undefined): number {
  return isStoredLevel(raw) ? Number(raw) : GLASS_DEFAULT;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** The properties for a level, interpolated between the stops on either
 *  side. Solid (0) has no backdrop filter at all. */
export function glassVars(level: number): GlassVars {
  const v = clampGlass(level);
  let i = 1;
  while (v > GLASS_STOPS[i]!.level) i++;
  const a = GLASS_STOPS[i - 1]!;
  const b = GLASS_STOPS[i]!;
  const t = (v - a.level) / (b.level - a.level);
  const at = (k: "blur" | "saturate" | "alphaFixed" | "alphaShare") => a[k] + (b[k] - a[k]) * t;
  return {
    "--glass-filter": v === 0 ? "none" : `blur(${round(at("blur"), 1)}px) saturate(${Math.round(at("saturate"))}%)`,
    // The dim behind Search: no blur at Solid either.
    "--glass-backdrop": v === 0 ? "none" : "blur(6px)",
    "--glass-alpha-fixed": String(round(at("alphaFixed"), 3)),
    "--glass-alpha-share": String(round(at("alphaShare"), 3)),
  };
}

/** The stop a level is named after: Solid only at 0 (the one level with no
 *  blur), otherwise the nearest of Subtle, Medium and Clear. */
export function glassStop(level: number): GlassStop {
  const v = clampGlass(level);
  if (v === 0) return GLASS_STOPS[0]!;
  return GLASS_STOPS.slice(1).reduce((best, s) => (Math.abs(s.level - v) < Math.abs(best.level - v) ? s : best));
}

/** Glass belongs to the Serenity palette, and a system that asks for less
 *  transparency gets solid chrome whatever the level (serenity-chrome.css). */
export type GlassAvailability = "on" | "other-theme" | "reduced-transparency";

export function glassAvailability(preset: string, reducedTransparency: boolean): GlassAvailability {
  if (preset !== "serenity") return "other-theme";
  return reducedTransparency ? "reduced-transparency" : "on";
}

export interface GlassReadout {
  /** The level the slider and the preview show: what the chrome looks like now. */
  level: number;
  name: string;
  detail: string;
  caption: string;
  valueText: string;
}

export function glassReadout(level: number, availability: GlassAvailability): GlassReadout {
  if (availability === "other-theme") {
    return { level: 0, name: "Solid", detail: "Your colour theme has no glass", caption: "Preview · Solid", valueText: "Solid, your colour theme has no glass" };
  }
  if (availability === "reduced-transparency") {
    return { level: 0, name: "Solid", detail: "Reduce transparency is on", caption: "Preview · Solid", valueText: "Solid, Reduce transparency is on" };
  }
  const v = clampGlass(level);
  const stop = glassStop(v);
  const isDefault = v === GLASS_DEFAULT;
  const exact = stop.level === v;
  return {
    level: v,
    name: stop.name,
    detail: isDefault ? `${stop.hint} · the default` : stop.hint,
    caption: `Preview · ${stop.name}${isDefault ? " (default)" : ""}`,
    valueText: isDefault ? `${stop.name}, the default` : exact ? stop.name : `${stop.name}, ${v} of 100`,
  };
}

/** Where the person turns Reduce transparency off: named on Apple systems,
 *  where the setting has that name; elsewhere null. */
export function reducedTransparencyPath(platform: string): string | null {
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "System Settings › Accessibility › Display" : null;
}

// ---- The live setting --------------------------------------------------------

/** Write a level's properties on <html>, or remove them (null): with none
 *  written, serenity-chrome.css draws Medium. */
export function applyGlass(level: number | null, root: HTMLElement = document.documentElement): void {
  if (level === null) {
    for (const p of GLASS_PROPS) root.style.removeProperty(p);
    return;
  }
  const vars = glassVars(level);
  for (const p of GLASS_PROPS) root.style.setProperty(p, vars[p]);
}

const listeners = new Set<() => void>();
let current: number | null = null;

function readStored(): string | null {
  try {
    return localStorage.getItem(GLASS_KEY);
  } catch {
    // Storage can be denied (a private window, blocked site data).
    return null;
  }
}

export function getGlass(): number {
  if (current === null) current = parseGlass(readStored());
  return current;
}

function notify(): void {
  for (const l of listeners) l();
}

/** Set the level for this device and show it at once. The choice holds for
 *  this tab even when storage refuses it. */
export function setGlass(level: number): void {
  current = clampGlass(level);
  try {
    localStorage.setItem(GLASS_KEY, String(current));
  } catch {
    // Kept in memory for this tab only.
  }
  applyGlass(current);
  notify();
}

/** Back to the default: nothing stored, nothing written on <html>. */
export function resetGlass(): void {
  current = GLASS_DEFAULT;
  try {
    localStorage.removeItem(GLASS_KEY);
  } catch {
    // Nothing stored to remove.
  }
  applyGlass(null);
  notify();
}

/** Another tab's change follows here too. */
function onStorage(e: StorageEvent): void {
  if (e.key !== null && e.key !== GLASS_KEY) return;
  const raw = readStored();
  const next = parseGlass(raw);
  applyGlass(isStoredLevel(raw) ? next : null);
  if (next === current) return;
  current = next;
  notify();
}

/** Follow another tab's change for as long as the app runs (main.tsx), not
 *  only while the settings row is on screen: a tab left on a note would keep
 *  drawing the old level while its slider showed the new one. */
export function initGlass(): void {
  window.addEventListener("storage", onStorage);
  // A change made while this tab was still loading fired no event here: the
  // pre-paint script read the old value, so read it once more.
  const raw = readStored();
  current = parseGlass(raw);
  applyGlass(isStoredLevel(raw) ? current : null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useGlass(): number {
  return useSyncExternalStore(subscribe, getGlass, getGlass);
}

// ---- Reduce transparency -----------------------------------------------------

const REDUCED_TRANSPARENCY = "(prefers-reduced-transparency: reduce)";
const reducedQuery = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(REDUCED_TRANSPARENCY) : null;

function subscribeReduced(listener: () => void): () => void {
  const q = reducedQuery();
  q?.addEventListener?.("change", listener);
  return () => q?.removeEventListener?.("change", listener);
}

const reducedNow = () => reducedQuery()?.matches ?? false;

/** Whether the system asks for less transparency (a browser that does not know
 *  the query says no, and so does serenity-chrome.css). */
export function useReducedTransparency(): boolean {
  return useSyncExternalStore(subscribeReduced, reducedNow, () => false);
}
