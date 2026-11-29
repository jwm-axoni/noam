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
//
// With no choice either way, a Mac that has never saved a server opens the
// classic app: the web screens always need a server, and the classic app is
// the one that runs on this Mac alone (the owner's call, 2026-11-29: "a user
// should be able to run locally if they want").

import { getServerUrl } from "./ipc";
import { isMobileOS } from "./shellMode";

export const DESKTOP_SHELL_KEY = "noam.desktop.shell";

export type DesktopShell = "classic" | "web";

function asShell(value: string | null | undefined): DesktopShell | null {
  return value === "web" || value === "classic" ? value : null;
}

/**
 * Pure: the saved choice, else the build's, else the web screens when this Mac
 * has a server saved and the classic app when it does not; always classic on a
 * phone or tablet.
 */
export function decideDesktopShell(input: {
  stored: string | null | undefined;
  build: string | null | undefined;
  mobile: boolean;
  hasServer: boolean;
}): DesktopShell {
  if (input.mobile) return "classic";
  return asShell(input.stored) ?? asShell(input.build) ?? (input.hasServer ? "web" : "classic");
}

/** Only a non-blank saved address counts as a server. */
export function isSavedServer(url: string | null | undefined): boolean {
  return Boolean(url && url.trim());
}

let bootShell: DesktopShell | null = null;

/**
 * This Mac's shell, decided once at boot. The saved server is read only when
 * nothing else decides, and a failed read counts as none (the local app).
 */
export async function resolveDesktopShell(): Promise<DesktopShell> {
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(DESKTOP_SHELL_KEY);
  } catch {
    /* storage unavailable: no saved choice */
  }
  const build = import.meta.env.VITE_NOAM_DESKTOP_SHELL as string | undefined;
  const mobile = isMobileOS(navigator.userAgent, navigator.maxTouchPoints ?? 0);
  let hasServer = false;
  if (!mobile && !asShell(stored) && !asShell(build)) {
    try {
      hasServer = isSavedServer(await getServerUrl());
    } catch {
      hasServer = false;
    }
  }
  bootShell = decideDesktopShell({ stored, build, mobile, hasServer });
  return bootShell;
}

/** The shell this run booted into (classic before boot has decided). */
export function desktopShell(): DesktopShell {
  return bootShell ?? "classic";
}
