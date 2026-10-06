import { useEffect, useState } from "react";

/**
 * Which app shell to draw: the desktop dock layout, or the phone shell in one
 * of its two widths.
 *
 * - `phone-compact`: an iPhone, a folded iPhone Duo (cover screen), or either
 *   half of the Duo's fixed 50/50 Split View. Tab bar + sheets.
 * - `phone-regular`: the unfolded Duo (and an iPad). Sidebar + note, with
 *   Ask and the note's panels in a right-hand column.
 *
 * Folding or unfolding the Duo is only a resize, so the mode is re-derived on
 * every resize and the open note (a live CRDT doc) carries straight across.
 * A desktop OS stays on the desktop shell however narrow its window gets,
 * unless the dev override asks for the phone shell (that is how the phone
 * layouts get built and tested in a desktop window or a plain Vite tab).
 */
export type ShellMode = "desktop" | "phone-compact" | "phone-regular";

/** At and above this width (CSS px) the phone shell goes two-column. */
export const REGULAR_MIN_WIDTH = 700;

/** localStorage key for the dev override: `"phone"` or `"desktop"`. */
export const SHELL_OVERRIDE_KEY = "noam.dev.shell";

export type ShellOverride = "phone" | "desktop" | null;

/**
 * iPhone/iPod/iPad by user agent. iPadOS reports a desktop "Macintosh" UA, so
 * a Mac UA with a multi-touch screen counts too (no Mac has one).
 */
export function isMobileOS(userAgent: string, maxTouchPoints: number): boolean {
  if (/iPhone|iPod|iPad/.test(userAgent)) return true;
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}

/**
 * This device is an iPhone or iPad, whatever shell is drawn. For capabilities
 * the OS takes away (a shell to run local agents in), not for layout: the dev
 * override shows the phone shell on a Mac that can still run them.
 */
export function onMobileDevice(): boolean {
  return isMobileOS(navigator.userAgent, navigator.maxTouchPoints ?? 0);
}

export function parseShellOverride(raw: string | null | undefined): ShellOverride {
  return raw === "phone" || raw === "desktop" ? raw : null;
}

export function resolveShellMode(input: {
  mobileOS: boolean;
  override: ShellOverride;
  width: number;
}): ShellMode {
  const phone = input.override ? input.override === "phone" : input.mobileOS;
  if (!phone) return "desktop";
  return input.width >= REGULAR_MIN_WIDTH ? "phone-regular" : "phone-compact";
}

function readOverride(): ShellOverride {
  try {
    return parseShellOverride(localStorage.getItem(SHELL_OVERRIDE_KEY));
  } catch {
    return null;
  }
}

export function currentShellMode(): ShellMode {
  return resolveShellMode({
    mobileOS: onMobileDevice(),
    override: readOverride(),
    width: window.innerWidth,
  });
}

/** The shell mode, kept current across resizes (fold/unfold, Split View). */
export function useShellMode(): ShellMode {
  const [mode, setMode] = useState<ShellMode>(currentShellMode);
  useEffect(() => {
    const update = () => setMode(currentShellMode());
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return mode;
}

/**
 * On a phone, bring a focused text field into view once the keyboard has
 * opened: iOS shrinks the visual viewport but leaves a field near the bottom
 * under the keyboard. CodeMirror keeps its own caret in view, so the editor
 * is left alone.
 */
export function useKeepFocusedFieldVisible(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
      window.clearTimeout(timer);
      // After the keyboard animation, which is what moves the viewport.
      timer = window.setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 320);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      window.clearTimeout(timer);
    };
  }, [enabled]);
}
