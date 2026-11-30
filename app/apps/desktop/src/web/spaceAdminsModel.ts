// Space settings › Admins (picked option A's shared Admins tab, mockup + parity
// list in `docs/design/space-admins/`). Every decision the tab makes lives here,
// pure, so it is tested without a browser.

import { ApiError } from "../lib/api";
import type { SpaceAdminsView } from "../lib/spaceAdminsTypes";

export interface AdminRow {
  userId: string;
  name: string;
  email: string;
  initials: string;
  /** The tag before the reason ("Team lead"), or null. */
  tag: string | null;
  /** Why they're an admin, in plain words. */
  why: string;
  /** Built-in admins are removed elsewhere (the directory, Settings › Groups). */
  removable: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0][0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1][0] ?? "" : "";
  return (first + last).toUpperCase();
}

/** "Nov 30", or "Nov 30, 2025" outside the current year. */
export function shortDate(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const base = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? base : `${base}, ${d.getFullYear()}`;
}

export function adminRows(view: SpaceAdminsView, now: Date = new Date()): AdminRow[] {
  const builtIn: AdminRow[] = view.builtIn.map((b) => {
    const lead = b.why.includes("lead");
    const steward = b.why.includes("steward");
    return {
      userId: b.userId,
      name: b.name,
      email: b.email,
      initials: initials(b.name),
      tag: lead ? "Team lead" : "Steward",
      why: lead && steward ? "from the company directory, and a steward" : lead ? "from the company directory" : "set in Settings › Groups",
      removable: false,
    };
  });
  const added: AdminRow[] = view.added.map((a) => ({
    userId: a.userId,
    name: a.name,
    email: a.email,
    initials: initials(a.name),
    tag: null,
    why: [a.addedBy ? `Added by ${a.addedBy.name}` : "Added", shortDate(a.addedAt, now)].filter(Boolean).join(" · "),
    removable: true,
  }));
  return [...builtIn, ...added];
}

/** People who could be added: workspace members who don't run the space yet, matching the query. */
export function addOptions(view: SpaceAdminsView, query: string): { userId: string; name: string; email: string }[] {
  const taken = new Set([...view.builtIn.map((b) => b.userId), ...view.added.map((a) => a.userId)]);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return (view.directory ?? []).filter(
    (p) => !taken.has(p.userId) && words.every((w) => p.name.toLowerCase().includes(w) || p.email.toLowerCase().includes(w)),
  );
}

/** "Sam Okafor and 2 others. They can always change any space." */
export function workspaceAdminsText(view: SpaceAdminsView): string {
  const names = view.workspaceAdmins.map((w) => w.name);
  if (names.length === 0) return "Workspace owners and admins can always change any space.";
  const who =
    names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]} and ${names.length - 1} others`;
  return `${who}. They can always change any space.`;
}

/** The server's refusal in plain words. */
export function adminErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    const code = (e.body as { code?: string } | undefined)?.code;
    if (code === "built_in_admin") return "The team's lead and stewards are admins through the directory, so they can't be removed here.";
    if (code === "not_a_member") return "That person isn't in this workspace any more.";
    if (code === "too_many_admins") return "This space already has as many admins as it can.";
    if (e.status === 403) return "Only this space's admins, or a workspace admin, can change who runs it.";
    if (e.status === 404) return "This space isn't there any more.";
  }
  return "Couldn't save that. Try again.";
}

/** Why the tab could not be read, in plain words. */
export function adminLoadErrorText(e: unknown): string {
  if (e instanceof ApiError && e.status === 403) return "Only this space's admins, or a workspace admin, can see who runs it.";
  if (e instanceof ApiError && e.status === 404) return "This space isn't there any more.";
  return "Couldn't load this space's admins. Reload to try again.";
}
