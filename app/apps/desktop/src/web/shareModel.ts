import type { NoteSharing, ResolvedMemberAccess, SharingGrant } from "../lib/api";
import type { SidebarPrefs } from "../lib/sidebarTypes";
import { noteLabel } from "../lib/notePath";
import { colorForUser } from "../lib/presence/color";
import { initials } from "./membersModel";

// Every decision the note's Share popover and star (picked option B) make,
// kept pure. Who can open a note, and who may change that, is the SERVER's
// answer (`GET /api/resolve-access` with its sharing detail); nothing here
// widens or narrows it. This file only words it and plans the writes.

// ---- Who can open it ------------------------------------------------------------

export function readers(s: NoteSharing): ResolvedMemberAccess[] {
  return s.members.filter((m) => m.permission !== "none");
}

function displayName(m: { name: string | null; email: string | null } | undefined, fallback = "Someone"): string {
  return m?.name?.trim() || m?.email?.trim() || fallback;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Group grants that actually let at least one reader in. */
function groupGrants(s: NoteSharing): SharingGrant[] {
  const can = new Set(readers(s).map((m) => m.userId));
  const seen = new Set<string>();
  return s.grants.filter((g) => {
    if (g.principalType !== "group" || seen.has(g.principalId)) return false;
    if (!g.memberIds.some((id) => can.has(id))) return false;
    seen.add(g.principalId);
    return true;
  });
}

/**
 * The share button's label. `null` sharing = the caller may not see who has
 * access (the server's manage gate said no), so the button just says Share.
 */
export function summaryLabel(s: NoteSharing | null, selfId: string): string {
  if (!s) return "Share";
  const can = readers(s);
  if (can.length === 0) return "No one yet";
  if (s.members.length > 1 && can.length === s.members.length) return "Everyone in the vault";
  if (can.length === 1 && can[0].userId === selfId) return "Only you";
  const groups = groupGrants(s);
  if (groups.length === 0) return plural(can.length, "person", "people");
  const inGroup = new Set(groups.flatMap((g) => g.memberIds));
  const others = can.filter((m) => !inGroup.has(m.userId)).length;
  let label = groups[0].principalName ?? "A group";
  if (groups.length > 1) label += ` + ${plural(groups.length - 1, "group", "groups")}`;
  if (others > 0) label += ` + ${plural(others, "person", "people")}`;
  return label;
}

export interface Face {
  userId: string;
  name: string;
  initials: string;
  color: string;
}

export function face(m: { userId: string; name: string | null; email: string | null }): Face {
  const name = displayName(m);
  return { userId: m.userId, name, initials: initials(name), color: colorForUser(m.userId) };
}

/**
 * The overlapping avatars: the note's owner first, then people shared by
 * name, then everyone else who can open it; at most `max`, plus "+N".
 */
export function avatarList(s: NoteSharing | null, max = 3): { faces: Face[]; more: number } {
  if (!s) return { faces: [], more: 0 };
  const can = readers(s);
  const byName = new Set(s.grants.filter((g) => g.principalType === "user").map((g) => g.principalId));
  const rank = (m: ResolvedMemberAccess) => (m.userId === s.createdBy ? 0 : byName.has(m.userId) ? 1 : 2);
  const sorted = can.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i);
  return { faces: sorted.slice(0, max).map(({ m }) => face(m)), more: Math.max(0, sorted.length - max) };
}

/** "8 people can open this" (drawn in capitals by the stylesheet). */
export function countHeading(s: NoteSharing): string {
  return `${plural(readers(s).length, "person", "people")} can open this`;
}

// ---- Rows --------------------------------------------------------------------------

export type Perm = "view" | "edit";
export const PERM_TEXT: Record<"view" | "edit" | "none", string> = { edit: "Can edit", view: "Can view", none: "No access" };

export interface ShareRow {
  key: string;
  kind: "group" | "everyone" | "person";
  title: string;
  /** "(you)" after the title. */
  you: boolean;
  sub: string;
  /** A user row's face; a group row draws its initial instead. */
  face: Face | null;
  initial: string;
  /** Set when the caller may change it: the grant to update or remove. */
  grant: SharingGrant | null;
  /** The text drawn when it cannot be changed (or the select's current value). */
  right: string;
  value: Perm | null;
}

function fromWhere(g: SharingGrant): string {
  if (!g.inherited) return "";
  if (g.resourceType === "vault") return " · vault setting";
  return g.folderName ? ` · from the folder ${g.folderName}` : " · from the folder";
}

/**
 * The People tab's rows, in the mockup's order: groups and departments, the
 * note's owner, vault owners and admins, people shared by name. A row gets a
 * permission control only when the server says this caller may change it.
 */
export function peopleRows(s: NoteSharing, selfId: string): ShareRow[] {
  const rows: ShareRow[] = [];
  const members = new Map(s.members.map((m) => [m.userId, m]));
  const can = new Set(readers(s).map((m) => m.userId));
  const shown = new Set<string>();
  const control = (g: SharingGrant): Pick<ShareRow, "grant" | "right" | "value"> => ({
    grant: g.canChange && g.resourceType !== "vault" ? g : null,
    right: PERM_TEXT[g.permission],
    value: g.permission,
  });

  for (const g of s.grants) {
    if (g.principalType === "group") {
      const kind = g.groupKind === "department" ? "Department" : "Group";
      const n = g.memberIds.length;
      rows.push({
        key: g.id,
        kind: "group",
        title: g.principalName ?? "Group",
        you: false,
        sub: `${kind} · ${plural(n, "person", "people")}${fromWhere(g)}`,
        face: null,
        initial: (g.principalName ?? "G").trim().charAt(0).toUpperCase() || "G",
        ...control(g),
      });
    } else if (g.principalType === "org") {
      rows.push({
        key: g.id,
        kind: "everyone",
        title: "Everyone in the vault",
        you: false,
        sub: `${plural(s.members.length, "member", "members")}${fromWhere(g) || " · on this note"}`,
        face: null,
        initial: "E",
        ...control(g),
      });
    }
  }

  const stewardOf = (userId: string) =>
    s.grants.filter((g) => g.principalType === "group" && g.stewardIds.includes(userId)).map((g) => g.principalName ?? "Group");

  const owner = s.createdBy ? members.get(s.createdBy) : undefined;
  if (owner) {
    const steward = [...new Set(stewardOf(owner.userId))];
    rows.push({
      key: `owner:${owner.userId}`,
      kind: "person",
      title: displayName(owner),
      you: owner.userId === selfId,
      sub: ["Owner of this note", ...steward.map((n) => `${n} steward`)].join(" · "),
      face: face(owner),
      initial: "",
      grant: null,
      right: "Owner",
      value: null,
    });
    shown.add(owner.userId);
  }

  const roleRank = (r: string) => (r === "owner" ? 0 : 1);
  const admins = s.members
    .filter((m) => (m.role === "owner" || m.role === "admin") && can.has(m.userId) && !shown.has(m.userId))
    .sort((a, b) => roleRank(a.role) - roleRank(b.role));
  for (const m of admins) {
    rows.push({
      key: `admin:${m.userId}`,
      kind: "person",
      title: displayName(m),
      you: m.userId === selfId,
      sub: m.role === "owner" ? "Vault owner" : "Vault admin",
      face: face(m),
      initial: "",
      grant: null,
      right: PERM_TEXT[m.permission],
      value: null,
    });
    shown.add(m.userId);
  }

  for (const g of s.grants) {
    if (g.principalType !== "user" || shown.has(g.principalId)) continue;
    const m = members.get(g.principalId);
    if (!m) continue; // a row for someone no longer in the vault grants nothing
    const by = g.createdByName?.trim() ? `Shared by ${g.createdByName.trim()}` : "Shared by name";
    const rank = { none: 0, view: 1, edit: 2 } as const;
    // The row's own grant and what the person actually gets can differ: say which way.
    const capped =
      rank[m.permission] > rank[g.permission]
        ? ` · ${m.permission} via another grant`
        : rank[m.permission] < rank[g.permission]
          ? ` · ${m.permission === "none" ? "blocked" : `capped at ${m.permission}`} here`
          : "";
    rows.push({
      key: g.id,
      kind: "person",
      title: displayName(m),
      you: m.userId === selfId,
      sub: `${by}${fromWhere(g)}${capped}`,
      face: face(m),
      initial: "",
      ...control(g),
    });
    shown.add(g.principalId);
  }
  return rows;
}

/** The choices a row's dropdown offers; `edit` only when a steward's cap allows it. */
export function permOptions(s: NoteSharing): Perm[] {
  return s.viewer.stewardCap === "view" ? ["view"] : ["edit", "view"];
}

// ---- Managed spaces ------------------------------------------------------------------

/** The amber notice's parts, or null outside a managed space. */
export function managedNotice(s: NoteSharing | null): { space: string; dept: string | null } | null {
  if (!s?.managed) return null;
  return { space: s.managed.name, dept: s.managed.ownerGroupName };
}

export function managedNoticeText(n: { space: string; dept: string | null }): string {
  return n.dept
    ? `In ${n.space}, a managed space. Only ${n.dept} can be added, and it can't be published.`
    : `In ${n.space}, a managed space. It can't be published.`;
}

export const MANAGED_PUBLISH_OFF = "Publish to web is off for managed spaces";

// ---- Add someone ------------------------------------------------------------------------

export interface Candidate {
  key: string;
  principalType: "user" | "group";
  principalId: string;
  label: string;
  sub: string;
}

export function addPlaceholder(s: NoteSharing): string {
  return s.managed?.ownerGroupName ? `Add someone from ${s.managed.ownerGroupName}…` : "Add someone…";
}

/**
 * People and groups the field offers. Inside a managed space with an owning
 * department, only that department and its members (the space's rule: its
 * content stays with its department). Anyone already shared on the note itself
 * is left out. The server still decides every add.
 */
export function addCandidates(s: NoteSharing, query: string, limit = 8): Candidate[] {
  const q = query.trim().toLowerCase();
  const direct = new Set(
    s.grants.filter((g) => !g.inherited && (g.principalType === "user" || g.principalType === "group")).map((g) => g.principalId),
  );
  const managedDept = s.managed?.ownerGroupId ?? null;
  const allowed = managedDept ? new Set(s.managed!.ownerMemberIds) : null;
  const groups = s.groups
    .filter((g) => (managedDept ? g.id === managedDept : true))
    .map<Candidate>((g) => ({
      key: `group:${g.id}`,
      principalType: "group",
      principalId: g.id,
      label: g.name,
      sub: `${g.kind === "department" ? "Department" : "Group"} · ${plural(g.memberCount, "person", "people")}`,
    }));
  const people = s.members
    .filter((m) => (allowed ? allowed.has(m.userId) : true))
    .map<Candidate>((m) => ({
      key: `user:${m.userId}`,
      principalType: "user",
      principalId: m.userId,
      label: displayName(m),
      sub: m.email ?? "",
    }));
  return [...groups, ...people]
    .filter((c) => !direct.has(c.principalId))
    .filter((c) => !q || c.label.toLowerCase().includes(q) || c.sub.toLowerCase().includes(q))
    .slice(0, limit);
}

// ---- Server refusals -----------------------------------------------------------------------

const EGRESS_TEXT: Record<string, string> = {
  managed_space_no_public_link: "This note is in a managed space, so it can't be published to the web.",
  share_outside_department: "This note is in a managed space. Only its department can be added here.",
};

/** A refusal in plain words; otherwise the server's own words. */
export function shareErrorText(error: unknown): string {
  const body = (error as { body?: unknown } | null)?.body as { error?: unknown; reason?: unknown } | undefined;
  if (body?.error === "egress_blocked" && typeof body.reason === "string" && EGRESS_TEXT[body.reason]) return EGRESS_TEXT[body.reason];
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}

// ---- Publish tab ----------------------------------------------------------------------------

export type PublishView =
  | { kind: "managed"; text: string }
  | { kind: "loading" }
  | { kind: "refused"; text: string }
  | { kind: "off" }
  | { kind: "on"; url: string; createdAt: string };

export function publishView(
  s: NoteSharing | null,
  link: { status: "loading" } | { status: "error"; error: unknown } | { status: "ready"; url: string | null; createdAt: string | null },
): PublishView {
  if (s?.managed) return { kind: "managed", text: `${MANAGED_PUBLISH_OFF}. This note is in ${s.managed.name}.` };
  if (link.status === "loading") return { kind: "loading" };
  if (link.status === "error") return { kind: "refused", text: shareErrorText(link.error) };
  return link.url ? { kind: "on", url: link.url, createdAt: link.createdAt ?? "" } : { kind: "off" };
}

/** A link's secret part, for screenshots and logs: `https://host/p/••••`. */
export function maskLink(url: string): string {
  const i = url.indexOf("/p/");
  return i < 0 ? url : `${url.slice(0, i + 3)}••••••••`;
}

// ---- Stars (sidebar pins) ---------------------------------------------------------------------

export const MAX_PINS = 200;

export function isStarred(prefs: SidebarPrefs | null, docId: string): boolean {
  return !!prefs?.pinned.some((p) => p.kind === "note" && p.id === docId);
}

/**
 * Apply ONE star or unstar to prefs read fresh from the server, so another
 * tab's change is kept. When the person never saved a layout, the order
 * they see (`drawnOrder`) is what gets saved, so a star does not reshuffle
 * the sidebar into the server's catalogue order. `null` = nothing to write.
 */
export function planStar(
  fresh: SidebarPrefs,
  docId: string,
  star: boolean,
  drawnOrder: readonly string[],
): { prefs: SidebarPrefs } | { error: string } | null {
  const has = isStarred(fresh, docId);
  if (has === star) return null;
  if (star && fresh.pinned.length >= MAX_PINS) return { error: `You can pin at most ${MAX_PINS} items. Unstar one first.` };
  const pinned = star
    ? [...fresh.pinned, { kind: "note", id: docId }]
    : fresh.pinned.filter((p) => !(p.kind === "note" && p.id === docId));
  const order = fresh.updatedAt ? fresh.order : [...drawnOrder, ...fresh.order.filter((o) => !drawnOrder.includes(o))];
  return { prefs: { order, hidden: fresh.hidden, pinned } };
}

/**
 * The Starred section's rows, in the order starred. A pin whose note is not
 * in this reader's tree (deleted, moved out of reach, another vault) is left
 * out rather than drawn as a dead row.
 */
export function starredRows(
  prefs: SidebarPrefs | null,
  notes: readonly { docId: string; path: string }[],
): { docId: string; label: string }[] {
  if (!prefs) return [];
  const byId = new Map(notes.map((n) => [n.docId, n]));
  const out: { docId: string; label: string }[] = [];
  for (const p of prefs.pinned) {
    if (p.kind !== "note") continue;
    const n = byId.get(p.id);
    if (n && !out.some((o) => o.docId === n.docId)) out.push({ docId: n.docId, label: noteLabel(n.path) });
  }
  return out;
}
