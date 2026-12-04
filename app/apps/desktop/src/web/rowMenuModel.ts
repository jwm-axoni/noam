import { planInlineTitleRename, TITLE_REFUSAL_MESSAGE } from "../lib/editor/titlePlan";
import type { WebTreeNode } from "./tree";

// The right-click menu on a row of the middle list (from the picked list
// header mockup, docs/design/row-menu/): what it offers, where it opens, and
// what each refusal says. Every action is an ordinary route a person's session
// already has; the menu adds no permission of its own, so a server refusal is
// shown in plain words and nothing changes.

export type RowAction = "open-tab" | "related" | "star" | "rename" | "icon" | "duplicate" | "move" | "copy-link" | "export" | "delete";

export interface RowMenuEntry {
  action: RowAction;
  label: string;
  danger?: boolean;
}

/** The menu's rows in the mockup's order; "separator" draws a rule. */
export function rowMenuEntries(starred: boolean): (RowMenuEntry | "separator")[] {
  return [
    { action: "open-tab", label: "Open in new tab" },
    { action: "related", label: "Show related pages" },
    { action: "star", label: starred ? "Remove from Starred" : "Add to Starred" },
    { action: "rename", label: "Rename" },
    { action: "icon", label: "Change icon" },
    { action: "duplicate", label: "Duplicate" },
    { action: "move", label: "Move to…" },
    "separator",
    { action: "copy-link", label: "Copy link" },
    { action: "export", label: "Export…" },
    "separator",
    { action: "delete", label: "Delete", danger: true },
  ];
}

/**
 * Where the menu's top-left corner goes for a click at (x, y): at the pointer,
 * pulled back inside the window with an 8 px margin when it would run off the
 * right or the bottom.
 */
export function menuPosition(
  x: number,
  y: number,
  menu: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number } {
  const margin = 8;
  const left = Math.max(margin, Math.min(x, view.width - menu.width - margin));
  const top = Math.max(margin, Math.min(y, view.height - menu.height - margin));
  return { left, top };
}

/** A typed name for a rename: the path it would give, or what to say instead. */
export function planRename(
  currentPath: string,
  typed: string,
): { ok: true; nextPath: string } | { ok: false; message: string; unchanged: boolean } {
  const plan = planInlineTitleRename(currentPath, typed);
  if (plan.ok) return { ok: true, nextPath: plan.nextPath };
  return {
    ok: false,
    message: TITLE_REFUSAL_MESSAGE[plan.reason].replace("A note needs", "A page needs"),
    unchanged: plan.reason === "unchanged",
  };
}

export interface MoveTarget {
  id: string;
  path: string;
  label: string;
  /** The folders above it ("HR › Policies" for HR/Policies/Leave). */
  trail: string;
}

/**
 * Every folder a page can move to: the folders this person sees, minus the one
 * the page is already in. Narrowed by what is typed (every word, in the path).
 */
export function moveTargets(tree: readonly WebTreeNode[], notePath: string, filter = ""): MoveTarget[] {
  const slash = notePath.lastIndexOf("/");
  const here = (slash < 0 ? "" : notePath.slice(0, slash)).toLowerCase();
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const out: MoveTarget[] = [];
  const walk = (nodes: readonly WebTreeNode[]) => {
    for (const n of nodes) {
      if (n.kind !== "folder") continue;
      const path = n.path.toLowerCase();
      if (n.id && path !== here && words.every((w) => path.includes(w))) {
        const parts = n.path.split("/");
        out.push({ id: n.id, path: n.path, label: n.label, trail: parts.slice(0, -1).join(" › ") });
      }
      walk(n.children);
    }
  };
  walk(tree);
  return out;
}

type Refusal = { status?: number; body?: { code?: string; error?: string }; message?: string } | null;

// By the server's `code`, never its wording (the note PATCH names a taken path `path_taken`).
function taken(e: Refusal): boolean {
  return e?.status === 409 || e?.body?.code === "path_taken";
}

/** Why a rename did not happen, in plain words. */
export function renameError(error: unknown): string {
  const e = error as Refusal;
  if (taken(e)) return "A page with that name is already in this folder.";
  if (e?.status === 403) return "You can read this page but not rename it.";
  if (e?.status === 404) return "This page is no longer there.";
  return "Couldn't rename the page. Try again.";
}

/** Why a move did not happen: which of the page, the folder or a rule said no. */
export function moveError(error: unknown): string {
  const e = error as Refusal;
  const code = e?.body?.code;
  if (taken(e)) return "A page with that name is already in that folder. Rename this one first.";
  if (code === "egress_blocked") return "This page is in a managed space and can't be moved out of it.";
  if (code === "cannot_move_there" || code === "no_write_access") return "You can't add pages to that folder.";
  if (code === "root_frozen") return "Pages can't be moved to the top level. Pick a folder.";
  if (e?.status === 403) return "You can read this page but not move it.";
  if (e?.status === 404) return "This page is no longer there.";
  return "Couldn't move the page. Try again.";
}

/** Why a copy was not made. */
export function duplicateError(error: unknown): string {
  const e = error as Refusal;
  const code = e?.body?.code;
  if (code === "no_write_access") return "You can read this page but not add pages beside it.";
  if (code === "root_frozen") return "New pages can't be added at the top level. Move this page into a folder first.";
  if (code === "content_not_on_server") return "This page's text hasn't reached the server yet. Try again in a moment.";
  if (code === "too_many_copies") return "There are already too many copies of this page here.";
  if (e?.status === 404) return "This page is no longer there.";
  return "Couldn't duplicate the page. Try again.";
}

/** Why a delete did not happen. */
export function deleteError(error: unknown): string {
  const e = error as Refusal;
  if (e?.status === 403) return "You can read this page but not delete it.";
  if (e?.status === 404) return "This page is already gone.";
  return "Couldn't delete the page. Try again.";
}

/** The link "Copy link" puts on the clipboard. */
export function pageLink(origin: string, href: string): string {
  return `${origin.replace(/\/+$/, "")}${href}`;
}

/** How long a touch must hold still on a row before the menu opens. */
export const LONG_PRESS_MS = 500;
/** A finger that moves further than this is scrolling, not pressing. */
export const LONG_PRESS_SLOP_PX = 10;
/**
 * Some phones fire their own long-press `contextmenu` after ours has opened
 * the sheet. One that lands on the backdrop this soon is that echo, not a
 * person asking to close.
 */
export const BACKDROP_GRACE_MS = 800;

/**
 * A button's menu shown as a sheet (the Inbox's on a phone) takes no tap on an item this soon after it comes
 * up: the sheet slides an item under the finger, so the second tap of a double tap on the button, or a quick tap
 * on another button, would choose it (review round 5: a double tap on Choose type filed a page).
 */
export const SHEET_TAP_GRACE_MS = 350;

/**
 * Does a click on an item of such a sheet act? The keyboard's always does. A pointer's does only once the
 * grace has passed, and only when its press was on the item: a phone moves a tap on a rule, the title or the
 * padding to the nearest item, target and `pointerdown` included, but the press keeps the finger's point.
 */
export function sheetItemTapActs(input: {
  keyboard: boolean;
  sinceOpenMs: number;
  press: { x: number; y: number } | null;
  item: { left: number; right: number; top: number; bottom: number };
}): boolean {
  if (input.keyboard) return true;
  if (input.sinceOpenMs < SHEET_TAP_GRACE_MS || !input.press) return false;
  const { x, y } = input.press;
  return x >= input.item.left && x <= input.item.right && y >= input.item.top && y <= input.item.bottom;
}
