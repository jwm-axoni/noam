// The sidebar's icon colour (the owner's pick, 2026-12-02): "Sidebar icons"
// under Your settings › Appearance. Plain, the default, draws every sidebar
// icon in its row's own text colour, as the picked mockup does; Colour gives each type's
// icon the colour that type (or the page) carries. One personal, device-local
// setting, like the page width. Lists, cards and a page's own heading always
// keep the colour.

import { useSyncExternalStore } from "react";

export type SidebarIcons = "plain" | "color";

export const SIDEBAR_ICONS_KEY = "noam.web.sidebarIcons";

/** A stored value read back: anything but "color" is the default, plain. */
export function parseSidebarIcons(raw: string | null | undefined): SidebarIcons {
  return raw === "color" ? "color" : "plain";
}

/** The class the sidebar carries for a choice (`web.css` greys the icons). */
export function sidebarIconsClass(icons: SidebarIcons): string {
  return icons === "color" ? "" : "is-icons-plain";
}

export const SIDEBAR_ICONS_CHOICES: readonly { icons: SidebarIcons; label: string; hint: string }[] = [
  { icons: "plain", label: "Plain", hint: "One quiet grey for every icon" },
  { icons: "color", label: "Colour", hint: "Each type's icon in its own colour" },
];

// ---- The live setting --------------------------------------------------------

const listeners = new Set<() => void>();
let current: SidebarIcons | null = null;

function read(): SidebarIcons {
  try {
    return parseSidebarIcons(localStorage.getItem(SIDEBAR_ICONS_KEY));
  } catch {
    // Storage can be denied (a private window, blocked site data).
    return "plain";
  }
}

export function getSidebarIcons(): SidebarIcons {
  if (current === null) current = read();
  return current;
}

/** Set the choice for this device. It holds for this tab even when storage
 *  refuses it. */
export function setSidebarIcons(icons: SidebarIcons): void {
  current = icons;
  try {
    localStorage.setItem(SIDEBAR_ICONS_KEY, icons);
  } catch {
    // Kept in memory for this tab only.
  }
  for (const l of listeners) l();
}

/** Another tab's change follows here too. */
function onStorage(e: StorageEvent): void {
  if (e.key !== null && e.key !== SIDEBAR_ICONS_KEY) return;
  const next = read();
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useSidebarIcons(): SidebarIcons {
  return useSyncExternalStore(subscribe, getSidebarIcons, getSidebarIcons);
}
