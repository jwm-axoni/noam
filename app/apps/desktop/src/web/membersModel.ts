// Vault settings → Members (picked option A). Pure: the table rows, who may
// change whose role, the filters, the invite field and the Invitations tab are
// all decided here and unit-tested in Node.

import type { Invitation, Member, SignedInMember } from "../lib/api";
import type { OrgGroup } from "../lib/featureTypes";

/** "just now", "4 min ago", "2h ago", "Yesterday", "3 days ago", then a date. */
export function agoText(at: number, now: number): string {
  const mins = Math.max(0, Math.floor((now - at) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function initials(name: string): string {
  const local = name.includes("@") ? name.slice(0, name.indexOf("@")) : name;
  const words = local.trim().split(/[\s._-]+/).filter(Boolean);
  if (words.length === 0) return "?";
  const first = [...words[0]][0] ?? "";
  const last = words.length > 1 ? ([...words[words.length - 1]][0] ?? "") : ([...words[0]][1] ?? "");
  return (first + last).toLocaleUpperCase();
}

export type Role = "owner" | "admin" | "member";

export function roleLabel(role: string): string {
  return role === "owner" ? "Owner" : role === "admin" ? "Admin" : "Member";
}

/**
 * Who may change whose role or remove them — the server's rules in
 * `routes/orgs.ts`: never yourself, never the owner, and only the owner
 * touches an admin.
 */
export function canManageMember(callerRole: string, targetRole: string, isSelf: boolean): boolean {
  if (isSelf || targetRole === "owner") return false;
  if (callerRole === "owner") return true;
  return callerRole === "admin" && targetRole !== "admin";
}

export interface MemberRow {
  userId: string;
  name: string;
  email: string;
  role: string;
  isSelf: boolean;
  manageable: boolean;
  department: { id: string; name: string } | null;
  /** From the member's newest unexpired session; null when they have none. */
  lastActive: string | null;
}

export function memberRows(input: {
  members: readonly Member[];
  groups: readonly OrgGroup[];
  sessions: readonly SignedInMember[] | null;
  selfId: string;
  callerRole: string;
  now: number;
}): MemberRow[] {
  const deptOf = new Map<string, { id: string; name: string }>();
  for (const g of input.groups) {
    if (g.kind !== "department") continue;
    for (const u of g.members) if (!deptOf.has(u)) deptOf.set(u, { id: g.id, name: g.name });
  }
  const seen = new Map<string, number>();
  for (const s of input.sessions ?? []) {
    const t = Date.parse(s.lastSeenAt);
    if (Number.isFinite(t)) seen.set(s.userId, Math.max(t, seen.get(s.userId) ?? 0));
  }
  const rank = (r: string) => (r === "owner" ? 0 : r === "admin" ? 1 : 2);
  const rows = dedupe(input.members).map((m): MemberRow => {
    const isSelf = m.userId === input.selfId;
    const at = seen.get(m.userId);
    return {
      userId: m.userId,
      name: m.user?.name?.trim() || m.user?.email || "Unnamed",
      email: m.user?.email ?? "",
      role: m.role,
      isSelf,
      manageable: canManageMember(input.callerRole, m.role, isSelf),
      department: deptOf.get(m.userId) ?? null,
      lastActive: at === undefined ? null : input.now - at < 5 * 60_000 ? "Active now" : agoText(at, input.now),
    };
  });
  return rows.sort((a, b) => rank(a.role) - rank(b.role) || a.name.localeCompare(b.name));
}

function dedupe(members: readonly Member[]): Member[] {
  const byUser = new Map<string, Member>();
  for (const m of members) if (!byUser.has(m.userId)) byUser.set(m.userId, m);
  return [...byUser.values()];
}

export type RoleFilter = "all" | Role;
/** `all`, `none` (no department), or a department id. */
export type DeptFilter = string;

export function filterRows(rows: readonly MemberRow[], query: string, role: RoleFilter, dept: DeptFilter): MemberRow[] {
  const q = query.trim().toLocaleLowerCase();
  return rows.filter(
    (r) =>
      (!q || r.name.toLocaleLowerCase().includes(q) || r.email.toLocaleLowerCase().includes(q)) &&
      (role === "all" || r.role === role) &&
      (dept === "all" || (dept === "none" ? r.department === null : r.department?.id === dept)),
  );
}

export function departmentOptions(groups: readonly OrgGroup[]): { value: string; label: string }[] {
  return [
    { value: "all", label: "All departments" },
    ...groups
      .filter((g) => g.kind === "department")
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((g) => ({ value: g.id, label: g.name })),
    { value: "none", label: "No department" },
  ];
}

/** The roles an inviter may hand out: an admin invites members and admins, never an owner. */
export const INVITE_ROLES: readonly { value: "member" | "admin"; label: string }[] = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
];

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** The invite field: addresses split on commas, semicolons or spaces; duplicates dropped. */
export function parseInviteEmails(text: string): { emails: string[]; invalid: string[] } {
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const e = raw.trim();
    if (!e) continue;
    if (!EMAIL_RE.test(e)) invalid.push(e);
    else if (!emails.some((x) => x.toLowerCase() === e.toLowerCase())) emails.push(e);
  }
  return { emails, invalid };
}

export function inviteFieldError(text: string, memberEmails: readonly string[]): string | null {
  const { emails, invalid } = parseInviteEmails(text);
  if (invalid.length) return `${invalid[0]} isn't an email address.`;
  if (emails.length === 0) return "Type at least one email address.";
  const already = emails.find((e) => memberEmails.some((m) => m.toLowerCase() === e.toLowerCase()));
  if (already) return `${already} is already a member.`;
  return null;
}

export interface InviteOutcome {
  email: string;
  ok: boolean;
  /** Emailed by the server; otherwise the link is for the admin to share. */
  emailed: boolean;
  link: string | null;
  error?: string;
}

export function inviteSummary(outcomes: readonly InviteOutcome[]): string {
  const ok = outcomes.filter((o) => o.ok);
  const failed = outcomes.filter((o) => !o.ok);
  const parts: string[] = [];
  if (ok.length) {
    const emailed = ok.filter((o) => o.emailed).length;
    parts.push(
      emailed === ok.length
        ? `Invitation${ok.length === 1 ? "" : "s"} emailed to ${ok.map((o) => o.email).join(", ")}.`
        : `Invited ${ok.map((o) => o.email).join(", ")}. Share the link${ok.length === 1 ? "" : "s"} below.`,
    );
  }
  if (failed.length) parts.push(`${failed.map((o) => `${o.email}: ${o.error ?? "not sent"}`).join("; ")}.`);
  return parts.join(" ");
}

/** What an invite refusal means: the seat cap's `error` is a machine code. */
export function inviteErrorText(error: unknown): string {
  const body = (error as { body?: { error?: unknown; message?: unknown; code?: unknown } } | null)?.body;
  if (body?.error === "member_limit_reached" || body?.message === "member_limit_reached") {
    return "no free seat left";
  }
  if (body && typeof body.message === "string") return body.message;
  return error instanceof Error ? error.message : String(error);
}

export interface InvitationRow {
  id: string;
  email: string;
  role: string;
  expires: string;
}

/** Pending, unexpired invitations, newest expiry last. */
export function invitationRows(invitations: readonly Invitation[], now: number): InvitationRow[] {
  return invitations
    .filter((i) => i.status === "pending" && (!i.expiresAt || Date.parse(i.expiresAt) > now))
    .sort((a, b) => Date.parse(a.expiresAt ?? "") - Date.parse(b.expiresAt ?? ""))
    .map((i) => {
      const left = i.expiresAt ? Date.parse(i.expiresAt) - now : NaN;
      const hours = Math.floor(left / 3_600_000);
      return {
        id: i.id,
        email: i.email,
        role: roleLabel(i.role),
        expires: !Number.isFinite(left) ? "" : hours < 1 ? "Expires within the hour" : `Expires in ${hours}h`,
      };
    });
}

export function memberErrorText(error: unknown): string {
  const body = (error as { body?: { error?: unknown } } | null)?.body;
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}
