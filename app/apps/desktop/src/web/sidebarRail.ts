// The collapsed sidebar (picked option B "Top rows only, the rest in one menu",
// mockups + parity list in docs/design/sidebar-rail/): a button at the top of the
// sidebar, or Ctrl/⌘ + \, folds it to a slim bar of Search and the top rows as
// icons (name and count on hover), plus ONE icon whose menu holds Types, Starred
// and the other groups. One personal, device-local choice, like the page width.
// Below 700 px nothing changes: the sidebar is already a slide-out.

import { useEffect, useState, useSyncExternalStore } from "react";

export const SIDEBAR_RAIL_KEY = "noam.web.sidebar.rail";

/** The sidebar is a slide-out sheet at this width, so the slim bar never applies. */
export const RAIL_PHONE_QUERY = "(max-width: 700px)";

/** A stored value read back: only "1" is collapsed. */
export function parseRail(raw: string | null | undefined): boolean {
  return raw === "1";
}

/**
 * Is the slim bar what the sidebar draws now? Never at phone width, and never on an
 * Automation's review page, whose sidebar is that Automation's list of requests.
 */
export function railApplies(at: { collapsed: boolean; phone: boolean; factory: boolean }): boolean {
  return at.collapsed && !at.phone && !at.factory;
}

/** Ctrl/⌘ + \ with no other modifier. `code` covers layouts whose \ sits behind another key. */
export function isRailShortcut(e: {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return (e.key === "\\" || e.code === "Backslash") && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

/** The hint beside the button's name: ⌘\ on Apple platforms, Ctrl \ elsewhere. */
export function railShortcutLabel(platform: string): string {
  return /mac|iphone|ipad/i.test(platform) ? "⌘\\" : "Ctrl \\";
}

/** The button's name: what a click will do. */
export function railButtonLabel(collapsed: boolean): string {
  return collapsed ? "Expand sidebar" : "Collapse sidebar";
}

/** What hovering an icon says: the row's name, then its count when it has one ("Meetings · 41"). */
export function railTip(label: string, count?: string | number | null): string {
  return count == null || count === "" ? label : `${label} · ${count}`;
}

/** The one menu's name: its first group, "and more" when it holds others ("Types and more"). */
export function railMenuLabel(groups: readonly string[]): string {
  if (groups.length === 0) return "";
  return groups.length === 1 ? groups[0] : `${groups[0]} and more`;
}

/**
 * Where a tip goes (viewport px): to the right of an icon, centred on it, or under a button.
 * Kept inside the window, so a tip on the last icon is not cut off.
 */
export function railTipPosition(
  anchor: { left: number; right: number; top: number; bottom: number },
  side: "right" | "below",
  tip: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  const margin = 8;
  const want =
    side === "right"
      ? { left: anchor.right + 8, top: (anchor.top + anchor.bottom) / 2 - tip.height / 2 }
      : { left: anchor.left, top: anchor.bottom + 6 };
  return {
    left: Math.round(Math.max(margin, Math.min(want.left, view.width - tip.width - margin))),
    top: Math.round(Math.max(margin, Math.min(want.top, view.height - tip.height - margin))),
  };
}

// ---- The live setting --------------------------------------------------------

const listeners = new Set<() => void>();
let current: boolean | null = null;

function read(): boolean {
  try {
    return parseRail(localStorage.getItem(SIDEBAR_RAIL_KEY));
  } catch {
    // Storage can be denied (a private window, blocked site data).
    return false;
  }
}

export function getSidebarRail(): boolean {
  if (current === null) current = read();
  return current;
}

/** Collapse or open the sidebar on this device. The choice holds for this tab even when storage refuses it. */
export function setSidebarRail(collapsed: boolean): void {
  current = collapsed;
  try {
    if (collapsed) localStorage.setItem(SIDEBAR_RAIL_KEY, "1");
    else localStorage.removeItem(SIDEBAR_RAIL_KEY);
  } catch {
    // Kept in memory for this tab only.
  }
  for (const l of listeners) l();
}

/** Another tab's change follows here too. */
function onStorage(e: StorageEvent): void {
  if (e.key !== null && e.key !== SIDEBAR_RAIL_KEY) return;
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

export function useSidebarRail(): boolean {
  return useSyncExternalStore(subscribe, getSidebarRail, getSidebarRail);
}

/** Is the window at phone width (the sidebar is a sheet there)? Follows a resize. */
export function useRailPhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(RAIL_PHONE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(RAIL_PHONE_QUERY);
    if (!mq) return;
    const on = () => setPhone(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}
