// Vault settings → General (picked option A: one page per item). Pure: every
// decision the page shows — the three access choices, what a change would
// clear, the sign-in rows and the delete confirmation — is made here, so it is
// unit-tested in Node.

import type { AuthMethods, GroupAccessOverride, ScimTokenInfo, TeamAccess, TeamAccessMode, TeamAccessOverride } from "../lib/api";
import { agoText } from "./membersModel";

export interface AccessChoice {
  mode: TeamAccessMode;
  label: string;
  body: string;
}

/** The three whole-vault modes, in the mockup's order (`open` is "Shared"). */
export const ACCESS_CHOICES: readonly AccessChoice[] = [
  {
    mode: "open",
    label: "Shared",
    body: "Everyone in the workspace can open and edit notes, unless a folder or note says otherwise.",
  },
  {
    mode: "readonly",
    label: "Read-only",
    body: "Everyone can open notes, but only people given edit access can change them.",
  },
  {
    mode: "private",
    label: "Private",
    body: "Nobody sees a note until it's shared with them, a team or a department.",
  },
];

export function accessLabel(mode: TeamAccessMode): string {
  return ACCESS_CHOICES.find((c) => c.mode === mode)?.label ?? mode;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "3 folders and 5 notes" (or one of the two), or null when there are none. */
function itemCount(rows: readonly { resourceType: string }[]): string | null {
  const folders = rows.filter((r) => r.resourceType === "folder").length;
  const notes = rows.filter((r) => r.resourceType === "file").length;
  const parts = [folders ? plural(folders, "folder", "folders") : null, notes ? plural(notes, "note", "notes") : null].filter(
    (p): p is string => p !== null,
  );
  return parts.length ? parts.join(" and ") : null;
}

/**
 * The line under the three cards: how many folders and notes carry a team
 * setting of their own, and how many group or department grants exist. The
 * units match the confirm's (`planModeChange`) exactly: items for the team
 * settings, grants for groups and departments, so the two never disagree.
 */
export function overrideLine(access: Pick<TeamAccess, "overrides" | "groupOverrides">): string | null {
  const own = itemCount(access.overrides);
  const grants = (access.groupOverrides ?? []).length;
  if (!own && grants === 0) return null;
  const parts: string[] = [];
  if (own) parts.push(`${own} ${countOf(access.overrides) === 1 ? "has" : "have"} their own access.`);
  if (grants) parts.push(`${plural(grants, "group or department grant", "group or department grants")} also ${grants === 1 ? "applies" : "apply"}.`);
  return parts.join(" ");
}

function countOf(rows: readonly TeamAccessOverride[]): number {
  return rows.filter((r) => r.resourceType === "folder" || r.resourceType === "file").length;
}

export type ModeChange =
  | { kind: "none" }
  | { kind: "apply"; mode: TeamAccessMode; clearGroupGrants: boolean }
  | {
      kind: "confirm";
      mode: TeamAccessMode;
      clearGroupGrants: boolean;
      title: string;
      body: string;
      action: string;
      /** Exactly what the confirm is about to clear, sorted: one key per team row and per group grant. */
      clears: readonly string[];
    };

/** The rows a change would clear, as sorted keys, so two plans compare by WHAT goes, not by their wording. */
function clearKeys(access: TeamAccess): string[] {
  const own = access.overrides
    .filter((r) => r.resourceType === "folder" || r.resourceType === "file")
    .map((r) => `team:${r.id}:${r.resourceType}:${r.resourceId}`);
  const groups = (access.groupOverrides ?? []).map((g) => `group:${g.id}:${g.groupId}:${g.resourceType}:${g.resourceId}`);
  return [...own, ...groups].sort();
}

const sameKeys = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);

/**
 * What picking a mode does. The server ENFORCES the mode: it clears every
 * team row on folders and notes (and, when told to, every group and
 * department grant), keeping only rows shared with people by name. So any
 * change that would clear something is confirmed first, with exact counts.
 */
export function planModeChange(access: TeamAccess, next: TeamAccessMode): ModeChange {
  const groups: readonly GroupAccessOverride[] = access.groupOverrides ?? [];
  const own = itemCount(access.overrides);
  const groupCount = groups.length;
  const clearGroupGrants = groupCount > 0;
  if (next === access.mode && !own && groupCount === 0) return { kind: "none" };
  if (!own && groupCount === 0) return { kind: "apply", mode: next, clearGroupGrants: false };
  const lines: string[] = [];
  if (own) lines.push(`${own} lose${countOf(access.overrides) === 1 ? "s" : ""} their own team setting and follow the workspace again.`);
  if (groupCount) lines.push(`${plural(groupCount, "group or department grant is", "group or department grants are")} removed.`);
  lines.push("People shared with by name keep their access.");
  return {
    kind: "confirm",
    mode: next,
    clearGroupGrants,
    title: next === access.mode ? `Apply ${accessLabel(next)} to the entire workspace again?` : `Make the entire workspace ${accessLabel(next)}?`,
    body: lines.join(" "),
    action: `Make it ${accessLabel(next)}`,
    clears: clearKeys(access),
  };
}

export type Recheck =
  | { kind: "none" }
  | { kind: "go"; change: Exclude<ModeChange, { kind: "none" }> }
  | { kind: "reconfirm"; change: Extract<ModeChange, { kind: "confirm" }> };

/**
 * Right before saving, the page re-reads `team-access` and plans the same
 * mode again. Saving goes ahead only when nothing would now be cleared that
 * the person did not see: the very same rows (not merely the same counts, or
 * the same sentence: one folder swapped for another reads identically), or
 * nothing to clear at all. Otherwise the fresh confirm is shown instead.
 */
export function recheckChange(previous: Exclude<ModeChange, { kind: "none" }>, fresh: TeamAccess): Recheck {
  const next = planModeChange(fresh, previous.mode);
  if (next.kind === "none") return { kind: "none" };
  if (next.kind === "apply") return { kind: "go", change: next };
  if (previous.kind === "confirm" && sameKeys(previous.clears, next.clears) && previous.clearGroupGrants === next.clearGroupGrants) {
    return { kind: "go", change: next };
  }
  const countsMoved = previous.kind !== "confirm" || previous.body !== next.body;
  return { kind: "reconfirm", change: { ...next, title: `${countsMoved ? "The counts changed." : "What would be cleared changed."} ${next.title}` } };
}

export function modeSavedText(mode: TeamAccessMode, cleared: number): string {
  return cleared > 0 ? `Saved · ${accessLabel(mode)}, ${plural(cleared, "item setting", "item settings")} cleared` : `Saved · ${accessLabel(mode)}`;
}

export type Tone = "green" | "gray";

export interface SignInRow {
  key: "password" | "sso" | "google" | "scim";
  label: string;
  state: string;
  tone: Tone;
  detail: string;
  /** Only the account-sync row links on, to Groups & departments. */
  linksToGroups: boolean;
}

/**
 * The read-only Sign-in methods table. Every value comes from the server:
 * `/api/auth-methods` (what it offers) and the org's SCIM tokens (whether an
 * identity provider syncs accounts, and when it last did).
 */
export function signInRows(methods: AuthMethods | null, tokens: readonly ScimTokenInfo[] | null, now: number): SignInRow[] {
  const m = methods ?? { emailPassword: true, google: false, passwordReset: false, invitationEmail: false, oidc: null };
  const lastUsed = (tokens ?? [])
    .map((t) => (t.lastUsedAt ? Date.parse(t.lastUsedAt) : NaN))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => b - a)[0];
  const syncOn = (tokens ?? []).length > 0;
  return [
    {
      key: "password",
      label: "Email and password",
      state: m.emailPassword ? "On" : "Off",
      tone: m.emailPassword ? "green" : "gray",
      detail: m.passwordReset
        ? "People can reset a forgotten password by email."
        : "Password reset emails are off: this server has no mail service.",
      linksToGroups: false,
    },
    {
      key: "sso",
      label: "Single sign-on with your identity provider",
      state: m.oidc ? "On" : "Not set up",
      tone: m.oidc ? "green" : "gray",
      detail: m.oidc ? `The sign-in button reads “${m.oidc.name}”.` : "—",
      linksToGroups: false,
    },
    { key: "google", label: "Google", state: m.google ? "On" : "Not set up", tone: m.google ? "green" : "gray", detail: "—", linksToGroups: false },
    {
      key: "scim",
      label: "Account sync from your identity provider",
      state: tokens === null ? "Unknown" : syncOn ? "Connected" : "Not set up",
      tone: syncOn ? "green" : "gray",
      detail: !syncOn ? "—" : lastUsed !== undefined ? `Last change ${agoText(lastUsed, now)}` : "No changes yet",
      linksToGroups: syncOn,
    },
  ];
}

/** The monogram the sidebar draws for a vault: its first letter or digit. */
export function vaultLetter(name: string): string {
  const ch = [...name.trim()].find((c) => /[\p{L}\p{N}]/u.test(c));
  return ch ? ch.toLocaleUpperCase() : "?";
}

/** Delete needs the vault's name typed exactly (surrounding spaces ignored). */
export function deleteAllowed(name: string, typed: string): boolean {
  return typed.trim() !== "" && typed.trim() === name.trim();
}

/** What the server's refusals mean on this page, in plain words. */
export function generalErrorText(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  const body = (error as { body?: unknown } | null)?.body as { error?: unknown; code?: unknown } | undefined;
  if (body?.error === "group_overrides_present") {
    return "Someone gave a group or department access just now, so nothing was changed. Check the new counts and confirm again.";
  }
  if (body?.error === "subscription_cancel_failed") {
    return "The subscription couldn't be cancelled, so nothing was deleted. Try again in a minute.";
  }
  if (status === 403) return "Only the workspace owner can do that.";
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}
