// Vault settings → Groups & departments (picked option A: a list beside the
// open group). Pure: the two lists, what the open group reaches, its stewards
// and members, and the identity-provider banner are decided here.

import type { GroupAccessOverride, Member, ScimTokenInfo } from "../lib/api";
import type { GroupPlacement, OrgGroup, PlacementChangeBody } from "../lib/featureTypes";
import { agoText } from "./membersModel";

export interface GroupListRow {
  id: string;
  name: string;
  count: string;
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

export function groupLists(groups: readonly OrgGroup[]): { departments: GroupListRow[]; groups: GroupListRow[] } {
  const row = (g: OrgGroup): GroupListRow => ({ id: g.id, name: g.name, count: people(new Set(g.members).size) });
  const byName = (a: OrgGroup, b: OrgGroup) => a.name.localeCompare(b.name);
  return {
    departments: groups.filter((g) => g.kind === "department").sort(byName).map(row),
    groups: groups.filter((g) => g.kind === "group").sort(byName).map(row),
  };
}

/**
 * The group to open: the one asked for if it still exists; else the first
 * department (by name) that has something to show — an access row or a
 * steward — else the first department, else the first group.
 */
export function pickGroup(
  groups: readonly OrgGroup[],
  wanted: string | null,
  overrides: readonly GroupAccessOverride[] = [],
): string | null {
  if (wanted && groups.some((g) => g.id === wanted)) return wanted;
  const lists = groupLists(groups);
  const byId = new Map(groups.map((g) => [g.id, g]));
  const withAccess = new Set(overrides.map((o) => o.groupId));
  const busy = lists.departments.find((d) => withAccess.has(d.id) || (byId.get(d.id)?.stewards ?? []).length > 0);
  return busy?.id ?? lists.departments[0]?.id ?? lists.groups[0]?.id ?? null;
}

/** Names for share targets: the admin's unfiltered access tree, one per vault. */
export interface NameIndex {
  folders: ReadonlyMap<string, string>;
  notes: ReadonlyMap<string, string>;
}

export function nameIndex(trees: readonly { folders: { id: string; path: string }[]; notes: { id: string; relPath: string }[] }[]): NameIndex {
  const folders = new Map<string, string>();
  const notes = new Map<string, string>();
  const last = (p: string) => p.split("/").filter(Boolean).pop() ?? p;
  for (const t of trees) {
    for (const f of t.folders) folders.set(f.id, last(f.path));
    for (const n of t.notes) notes.set(n.id, last(n.relPath).replace(/\.md$/i, ""));
  }
  return { folders, notes };
}

export interface AccessChip {
  key: string;
  kind: "folder" | "note" | "vault";
  label: string;
  permission: "edit" | "view";
}

/** What a group's grants reach, folders first; a target this admin's tree doesn't name is left out. */
export function accessChips(groupId: string, overrides: readonly GroupAccessOverride[], names: NameIndex): AccessChip[] {
  const out: AccessChip[] = [];
  for (const o of overrides) {
    if (o.groupId !== groupId) continue;
    if (o.resourceType === "vault") out.push({ key: o.id, kind: "vault", label: "Entire workspace", permission: o.permission });
    else if (o.resourceType === "folder") {
      const label = names.folders.get(o.resourceId);
      if (label) out.push({ key: o.id, kind: "folder", label, permission: o.permission });
    } else {
      const label = names.notes.get(o.resourceId);
      if (label) out.push({ key: o.id, kind: "note", label, permission: o.permission });
    }
  }
  const order = { vault: 0, folder: 1, note: 2 } as const;
  return out.sort((a, b) => order[a.kind] - order[b.kind] || a.label.localeCompare(b.label));
}

/** The first three chips, and how many more there are ("+1"). */
export function chipsShown(chips: readonly AccessChip[], max = 3): { shown: AccessChip[]; more: number } {
  return { shown: chips.slice(0, max), more: Math.max(0, chips.length - max) };
}

export interface Person {
  userId: string;
  name: string;
  email: string;
}

export function peopleById(members: readonly Member[]): Map<string, Person> {
  const map = new Map<string, Person>();
  for (const m of members) {
    if (map.has(m.userId)) continue;
    map.set(m.userId, { userId: m.userId, name: m.user?.name?.trim() || m.user?.email || "Unnamed", email: m.user?.email ?? "" });
  }
  return map;
}

export interface GroupDetail {
  id: string;
  name: string;
  kind: "group" | "department";
  kindLabel: string;
  /** Has an `externalId`: it came from the identity provider over SCIM. */
  provisioned: boolean;
  stewards: Person[];
  members: (Person & { steward: boolean })[];
  /** Department members who are not stewards yet. */
  stewardCandidates: Person[];
  membersNote: string;
}

export function groupDetail(group: OrgGroup, people: ReadonlyMap<string, Person>): GroupDetail {
  const provisioned = typeof group.externalId === "string" && group.externalId !== "";
  const stewardIds = group.kind === "department" ? (group.stewards ?? []) : [];
  const person = (id: string): Person => people.get(id) ?? { userId: id, name: "Former member", email: "" };
  const memberIds = [...new Set(group.members)];
  const members = memberIds
    .map((id) => ({ ...person(id), steward: stewardIds.includes(id) }))
    .sort((a, b) => Number(b.steward) - Number(a.steward) || a.name.localeCompare(b.name));
  return {
    id: group.id,
    name: group.name,
    kind: group.kind,
    kindLabel: group.kind === "department" ? "Department" : "Group",
    provisioned,
    stewards: stewardIds.map(person).sort((a, b) => a.name.localeCompare(b.name)),
    members,
    stewardCandidates: members.filter((m) => !m.steward && people.has(m.userId)).map(({ steward: _s, ...p }) => p),
    membersNote: provisioned ? "Add or remove people in your identity provider" : "Membership comes from your identity provider",
  };
}

/** "HR's", but "Operations'" — for the stewards line. */
export function possessive(name: string): string {
  return /s$/i.test(name.trim()) ? `${name}'` : `${name}'s`;
}

export function addSteward(current: readonly string[], userId: string): string[] {
  return current.includes(userId) ? [...current] : [...current, userId];
}

export function removeSteward(current: readonly string[], userId: string): string[] {
  return current.filter((u) => u !== userId);
}

/** The identity-provider banner, or null when nothing is synced. */
export function syncBanner(groups: readonly OrgGroup[], tokens: readonly ScimTokenInfo[] | null, now: number): string | null {
  const synced = (tokens ?? []).length > 0 || groups.some((g) => typeof g.externalId === "string" && g.externalId !== "");
  if (!synced) return null;
  const last = (tokens ?? [])
    .map((t) => (t.lastUsedAt ? Date.parse(t.lastUsedAt) : NaN))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => b - a)[0];
  return last !== undefined ? `last change ${agoText(last, now)}` : "no changes yet";
}

export function stewardErrorText(error: unknown): string {
  const body = (error as { body?: { code?: unknown; error?: unknown } } | null)?.body;
  if (body?.code === "not_in_department") return "A steward has to be in the department.";
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}

export interface ScimTokenRow {
  id: string;
  name: string;
  label: string;
  created: string;
  lastUsed: string;
}

/** The sync tokens card: newest first, prefix only (the server keeps no plaintext). */
export function scimTokenRows(tokens: readonly ScimTokenInfo[], now: number): ScimTokenRow[] {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return [...tokens]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((t) => ({
      id: t.id,
      name: t.name,
      label: t.tokenPrefix.endsWith("…") ? t.tokenPrefix : `${t.tokenPrefix}…`,
      created: cap(agoText(Date.parse(t.createdAt), now)),
      lastUsed: t.lastUsedAt ? cap(agoText(Date.parse(t.lastUsedAt), now)) : "Never",
    }));
}

/** A new sync token's name: what was typed, else the server's default. */
export function scimTokenName(typed: string): string {
  return typed.trim().slice(0, 100) || "Identity provider";
}

// ── Part of + Lead (picked option A: two pickers in place on the open team) ──
// The tree comes from the directory (each person's manager over SCIM); an
// owner/admin fixes one team here through `PUT …/groups/:id/placement`. A fix
// says "Fixed by an admin" with a link back to what the directory says.

export interface PickerOption {
  /** "" = top level (Part of) / no lead (Lead). */
  value: string;
  label: string;
}

export interface PlacementField {
  /** The picker's current value ("" = none). */
  value: string;
  options: PickerOption[];
  /** An admin's fix is in force. */
  fixed: boolean;
  /** "Use directory (Marcus Reed)": what handing it back would give. Only when `fixed`. */
  resetLabel: string | null;
}

export interface PlacementRows {
  parent: PlacementField;
  lead: PlacementField & { leadName: string | null };
}

export const TOP_LEVEL_LABEL = "Top level";
export const NO_LEAD_LABEL = "No lead";

const byLabel = (a: PickerOption, b: PickerOption) => a.label.localeCompare(b.label);

/**
 * The two pickers for a team. Part of offers every other team of the workspace
 * (the server refuses one inside this team, `team_loop`); Lead offers the
 * team's members. A current answer the lists no longer hold (a deleted team, a
 * lead who left) is still offered, so the picker never shows something else.
 */
export function placementRows(
  view: GroupPlacement,
  groups: readonly OrgGroup[],
  members: readonly Person[],
): PlacementRows {
  const parentOptions: PickerOption[] = groups
    .filter((g) => g.id !== view.groupId)
    .map((g) => ({ value: g.id, label: g.name }))
    .sort(byLabel);
  const cur = view.parent.current;
  if (cur && !parentOptions.some((o) => o.value === cur.groupId)) {
    parentOptions.push({ value: cur.groupId, label: cur.name ?? "Removed team" });
  }
  const leadOptions: PickerOption[] = [...new Map(members.map((m) => [m.userId, m.name])).entries()]
    .map(([value, label]) => ({ value, label }))
    .sort(byLabel);
  const lead = view.lead.current;
  if (lead && !leadOptions.some((o) => o.value === lead.userId)) {
    leadOptions.push({ value: lead.userId, label: lead.name ?? "Former member" });
  }
  const parentFixed = view.parent.source === "admin";
  const leadFixed = view.lead.source === "admin";
  const leadName = lead ? (leadOptions.find((o) => o.value === lead.userId)?.label ?? null) : null;
  return {
    parent: {
      value: cur?.groupId ?? "",
      options: [{ value: "", label: TOP_LEVEL_LABEL }, ...parentOptions],
      fixed: parentFixed,
      resetLabel: parentFixed ? `Use directory (${view.parent.directory ? (view.parent.directory.name ?? "Removed team") : "top level"})` : null,
    },
    lead: {
      value: lead?.userId ?? "",
      options: [{ value: "", label: NO_LEAD_LABEL }, ...leadOptions],
      fixed: leadFixed,
      resetLabel: leadFixed ? `Use directory (${view.lead.directory ? (view.lead.directory.name ?? "Former member") : "no lead"})` : null,
      leadName,
    },
  };
}

/** The PUT body for picking `value` in one picker; null when it is already the value. */
export function placementPick(field: "parent" | "lead", value: string, rows: PlacementRows): PlacementChangeBody | null {
  if (rows[field].value === value) return null;
  const id = value === "" ? null : value;
  return field === "parent" ? { parent: { groupId: id } } : { lead: { userId: id } };
}

/** The PUT body for "Use directory (…)". */
export function placementReset(field: "parent" | "lead"): PlacementChangeBody {
  return field === "parent" ? { parent: "directory" } : { lead: "directory" };
}

/** A refused fix in plain words. */
export function placementErrorText(error: unknown, teamName: string, pickedName: string | null): string {
  const body = (error as { body?: { code?: unknown; error?: unknown } } | null)?.body;
  if (body?.code === "team_loop") {
    return pickedName ? `${pickedName} is already inside ${teamName}, so it can't be the team ${teamName} is part of.` : "That team is already inside this one.";
  }
  if (body?.code === "not_a_member") return "The lead has to be a member of this workspace.";
  if (body?.code === "unknown_parent") return "That team no longer exists. Pick another one.";
  if (body?.code === "unknown_team") return "This team no longer exists.";
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}
