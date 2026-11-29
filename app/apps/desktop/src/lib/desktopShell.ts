// Which screens the Mac app draws: the classic desktop app (`App`), or the
// browser shell's screens hosted by the Mac app (`web/DesktopWebApp`).
//
// The web screens are the default since 0.1.71 (the owner's call, 2026-11-29),
// now that they have folders on this Mac, saving to the `.md` files, offline
// open and the updater. The classic app is still one switch away, per Mac:
//
//   localStorage["noam.desktop.shell"] = "classic"  (or "web")
//
// or for a whole build, `VITE_NOAM_DESKTOP_SHELL=classic`. A saved choice beats
// the build's. iPhone and iPad always keep the classic app's phone shell.

import { isMobileOS } from "./shellMode";

export const DESKTOP_SHELL_KEY = "noam.desktop.shell";

export type DesktopShell = "classic" | "web";

function asShell(value: string | null | undefined): DesktopShell | null {
  return value === "web" || value === "classic" ? value : null;
}

/** Pure: the saved choice, else the build's, else the web screens; always classic on a phone or tablet. */
export function decideDesktopShell(input: {
  stored: string | null | undefined;
  build: string | null | undefined;
  mobile: boolean;
}): DesktopShell {
  if (input.mobile) return "classic";
  return asShell(input.stored) ?? asShell(input.build) ?? "web";
}

/** This Mac's shell, read once at boot. */
export function desktopShell(): DesktopShell {
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(DESKTOP_SHELL_KEY);
  } catch {
    /* storage unavailable: no saved choice */
  }
  return decideDesktopShell({
    stored,
    build: import.meta.env.VITE_NOAM_DESKTOP_SHELL as string | undefined,
    mobile: isMobileOS(navigator.userAgent, navigator.maxTouchPoints ?? 0),
  });
}
