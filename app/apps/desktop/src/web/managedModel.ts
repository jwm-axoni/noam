// Vault settings → Managed spaces (picked option A: one page per item). Pure:
// the rules summary, the folder table, the edit drawer's draft and what Save
// sends, and which folders can be marked, are decided here.
//
// A managed space is an EGRESS marker (server `egress/policy.ts`): it never
// changes who can read a folder, only where its content may go. Its model and
// tool lists only NARROW the vault's egress allowlist; `null` means "every
// name on the allowlist". A space inside another managed space is narrowed by
// that one too: the server asks every managed folder on a note's chain, so
// what a nested space shows as allowed is the intersection of the whole chain.

import type { EgressAllowlist, EgressAuditEntry, ServiceIdentity, ServiceToken } from "../lib/egressTypes";
import type { ManagedFolder } from "../lib/governanceTypes";
import type { OrgGroup } from "../lib/featureTypes";
import type { AskStatus } from "../lib/askTypes";

/** The four rules the server applies to every managed space, as the mockup words them. */
export const MANAGED_RULES: readonly { key: string; title: string; body: string }[] = [
  { key: "link", title: "No public links", body: "Existing links stop working." },
  { key: "share", title: "Shared only with its department", body: "Owners and admins excepted." },
  { key: "export", title: "Export by owners/admins", body: "Each export is logged." },
  { key: "ai", title: "AI only through approved models", body: "From the egress allowlist." },
];

/** "Legal/Contracts" → "Legal / Contracts", the way the mockup names a nested folder. */
export function displayPath(path: string): string {
  return path.split("/").filter(Boolean).join(" / ");
}

/** One vault's unfiltered access tree, as `GET /vaults/:id/access-tree` gives it to an admin. */
export interface VaultTree {
  vaultId: string;
  folders: readonly { id: string; path: string }[];
  notes: readonly { id: string; relPath: string }[];
}

/** Notes at or under a folder path in one vault (case-insensitive, like the server's paths). */
export function notesUnder(path: string, vaultId: string, trees: readonly VaultTree[]): number {
  const tree = trees.find((t) => t.vaultId === vaultId);
  if (!tree) return 0;
  const prefix = `${path.toLowerCase()}/`;
  return tree.notes.filter((n) => n.relPath.toLowerCase().startsWith(prefix)).length;
}

/** What a list allows once the allowlist narrows it. */
export type Allowed = { kind: "names"; names: string[]; followsAllowlist: boolean } | { kind: "none"; followsAllowlist: boolean };

/**
 * The names a space actually allows: its own list (or the whole allowlist when
 * it has none) intersected with the allowlist, because a space never widens it.
 */
export function effectiveAllowed(list: readonly string[] | null | undefined, allowlist: readonly string[]): Allowed {
  const followsAllowlist = list === null || list === undefined;
  const on = new Set(allowlist);
  const names = (followsAllowlist ? [...allowlist] : list.filter((n) => on.has(n))).sort((a, b) => a.localeCompare(b));
  return names.length ? { kind: "names", names, followsAllowlist } : { kind: "none", followsAllowlist };
}

/** The managed folders a space sits inside (nearest first), in the same vault. */
export function managedAncestors(m: ManagedFolder, managed: readonly ManagedFolder[]): ManagedFolder[] {
  const own = m.path.toLowerCase();
  return managed
    .filter((a) => a.folderId !== m.folderId && a.vaultId === m.vaultId && own.startsWith(`${a.path.toLowerCase()}/`))
    .sort((a, b) => b.path.length - a.path.length);
}

const ownList = (m: ManagedFolder, kind: "models" | "tools") => (kind === "models" ? m.allowedModels : m.allowedTools);

/**
 * What a space really lets through: its own list AND every managed ancestor's,
 * each narrowing the allowlist (server `egress/policy.ts` needs them all).
 */
export function chainAllowed(m: ManagedFolder, managed: readonly ManagedFolder[], kind: "models" | "tools", allowlist: EgressAllowlist): Allowed {
  const all = kind === "models" ? allowlist.models : allowlist.tools;
  const chain = [m, ...managedAncestors(m, managed)];
  let names = [...all];
  for (const c of chain) {
    const a = effectiveAllowed(ownList(c, kind), all);
    const keep = new Set(a.kind === "names" ? a.names : []);
    names = names.filter((n) => keep.has(n));
  }
  names.sort((a, b) => a.localeCompare(b));
  const followsAllowlist = chain.every((c) => ownList(c, kind) === null || ownList(c, kind) === undefined);
  return names.length ? { kind: "names", names, followsAllowlist } : { kind: "none", followsAllowlist };
}

/** Allowlist names a managed ancestor refuses, each with the nearest ancestor that does (the drawer greys them out). */
export function blockedByAncestors(
  m: ManagedFolder,
  managed: readonly ManagedFolder[],
  kind: "models" | "tools",
  allowlist: EgressAllowlist,
): Map<string, string> {
  const all = kind === "models" ? allowlist.models : allowlist.tools;
  const out = new Map<string, string>();
  for (const a of managedAncestors(m, managed)) {
    const ok = effectiveAllowed(ownList(a, kind), all);
    const keep = new Set(ok.kind === "names" ? ok.names : []);
    for (const n of all) if (!keep.has(n) && !out.has(n)) out.set(n, displayPath(a.path));
  }
  return out;
}

export interface ManagedRow {
  folderId: string;
  vaultId: string;
  path: string;
  label: string;
  owner: { id: string; name: string } | null;
  /** The nearest managed space this one sits inside, which narrows it too. */
  within: string | null;
  notes: number;
  models: Allowed;
  tools: Allowed;
}

export function managedRows(
  managed: readonly ManagedFolder[],
  groups: readonly OrgGroup[],
  allowlist: EgressAllowlist,
  trees: readonly VaultTree[],
): ManagedRow[] {
  const groupById = new Map(groups.map((g) => [g.id, g]));
  return managed
    .map((m) => {
      const g = m.ownerGroupId ? groupById.get(m.ownerGroupId) : undefined;
      return {
        folderId: m.folderId,
        vaultId: m.vaultId,
        path: m.path,
        label: displayPath(m.path),
        owner: g ? { id: g.id, name: g.name } : null,
        within: (() => {
          const up = managedAncestors(m, managed)[0];
          return up ? displayPath(up.path) : null;
        })(),
        notes: notesUnder(m.path, m.vaultId, trees),
        models: chainAllowed(m, managed, "models", allowlist),
        tools: chainAllowed(m, managed, "tools", allowlist),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The table cell's words when a space allows nothing. */
export function noneText(kind: "models" | "tools"): string {
  return kind === "models" ? "None — AI can't read this folder" : "None";
}

/** The drawer's owner choices: departments first, then groups, by name. */
export function ownerOptions(groups: readonly OrgGroup[], current = ""): { value: string; label: string }[] {
  const byName = (a: OrgGroup, b: OrgGroup) => a.name.localeCompare(b.name);
  // Departments only: the picker is "Owning department". A plain group that
  // already owns this space (set before, or over the API) stays listed so the
  // select shows the truth and saving does not silently drop it.
  const kept = groups.find((g) => g.id === current && g.kind !== "department");
  return [
    { value: "", label: "No owning department" },
    ...groups.filter((g) => g.kind === "department").sort(byName).map((g) => ({ value: g.id, label: g.name })),
    ...(kept ? [{ value: kept.id, label: `${kept.name} (group)` }] : []),
  ];
}

/** The line under the owner picker. */
export function ownerNote(ownerName: string | null): string {
  return ownerName
    ? `Teams other than ${ownerName} can't be given access to this folder, except by an owner or admin.`
    : "With no owning department, only owners and admins can give a team access to this folder.";
}

export interface ManagedDraft {
  folderId: string;
  ownerGroupId: string;
  models: string[];
  tools: string[];
}

/** The drawer opens on what the space allows now (only allowlist names can be switched). */
export function draftFor(m: ManagedFolder, allowlist: EgressAllowlist): ManagedDraft {
  const pick = (list: readonly string[] | null | undefined, all: readonly string[]) => {
    const a = effectiveAllowed(list, all);
    return a.kind === "names" ? a.names : [];
  };
  return {
    folderId: m.folderId,
    ownerGroupId: m.ownerGroupId ?? "",
    models: pick(m.allowedModels, allowlist.models),
    tools: pick(m.allowedTools, allowlist.tools),
  };
}

export function toggle(list: readonly string[], name: string, on: boolean): string[] {
  const rest = list.filter((n) => n !== name);
  return on ? [...rest, name].sort((a, b) => a.localeCompare(b)) : rest;
}

/**
 * The PUT body. Every allowlist name switched on means "follow the allowlist"
 * (`null`), so a model added there later reaches this space too; anything
 * less is the explicit narrower list. An empty allowlist has nothing to
 * narrow, so it stays `null` too (saving the department must not quietly turn
 * "follow the allowlist" into "allow nothing, ever").
 */
export function draftBody(
  draft: ManagedDraft,
  allowlist: EgressAllowlist,
): { ownerGroupId: string | null; allowedModels: string[] | null; allowedTools: string[] | null } {
  const narrowed = (on: readonly string[], all: readonly string[]) =>
    all.every((n) => on.includes(n)) ? null : all.filter((n) => on.includes(n));
  return {
    ownerGroupId: draft.ownerGroupId || null,
    allowedModels: narrowed(draft.models, allowlist.models),
    allowedTools: narrowed(draft.tools, allowlist.tools),
  };
}

/** Folders that can still be marked: every folder of the vault not already managed, by path. */
export function markableFolders(trees: readonly VaultTree[], managed: readonly ManagedFolder[]): { id: string; vaultId: string; label: string }[] {
  const taken = new Set(managed.map((m) => m.folderId));
  return trees
    .flatMap((t) => t.folders.filter((f) => !taken.has(f.id)).map((f) => ({ id: f.id, vaultId: t.vaultId, label: displayPath(f.path) })))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Who declares each name: the web Ask (its configured model) and every live
 * service identity with a live token declaring it. Used by the drawer's
 * toggles and the allowlist's "Used by" column.
 */
export interface UsedBy {
  models: Map<string, UsedByLabel[]>;
  tools: Map<string, UsedByLabel[]>;
}
export interface UsedByLabel {
  kind: "ask" | "service";
  label: string;
}

export function usedBy(
  identities: readonly ServiceIdentity[],
  tokens: ReadonlyMap<string, readonly ServiceToken[]>,
  ask: AskStatus | null,
): UsedBy {
  const models = new Map<string, UsedByLabel[]>();
  const tools = new Map<string, UsedByLabel[]>();
  const add = (map: Map<string, UsedByLabel[]>, name: string, label: UsedByLabel) => {
    const list = map.get(name) ?? [];
    if (!list.some((l) => l.kind === label.kind && l.label === label.label)) list.push(label);
    map.set(name, list);
  };
  if (ask?.configured && ask.model) add(models, ask.model, { kind: "ask", label: "Ask" });
  for (const id of [...identities].sort((a, b) => a.name.localeCompare(b.name))) {
    if (id.revokedAt) continue;
    for (const t of tokens.get(id.id) ?? []) {
      if (t.revokedAt) continue;
      add(models, t.model, { kind: "service", label: id.name });
      if (t.tool) add(tools, t.tool, { kind: "service", label: id.name });
    }
  }
  return { models, tools };
}

export function usedByText(labels: readonly UsedByLabel[] | undefined): string {
  return (labels ?? []).map((l) => l.label).join(", ");
}

/** "3 refusals this week" (or null for none), from the newest audit rows. */
export function refusalsThisWeek(entries: readonly EgressAuditEntry[], now: number): string | null {
  const since = now - 7 * 24 * 3600_000;
  const n = entries.filter((e) => e.outcome === "refused" && Date.parse(e.at) >= since).length;
  return n ? `${n} ${n === 1 ? "refusal" : "refusals"} this week` : null;
}

/** What the server's refusals mean here, in plain words. */
export function managedErrorText(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  const body = (error as { body?: unknown } | null)?.body as { error?: unknown } | undefined;
  if (body?.error === "invalid_allowlist") return "That list can't be saved: a name is empty or too long.";
  if (body?.error === "Unknown group") return "That department no longer exists. Pick another.";
  if (body?.error === "Unknown folder") return "That folder no longer exists.";
  if (body?.error === "Not managed") return "That folder isn't managed any more.";
  if (body?.error === "personal_space_folder") return "A My notes folder can't be a managed space.";
  if (status === 403) return "Only workspace owners and admins can change managed spaces.";
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}
