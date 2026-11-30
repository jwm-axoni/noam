// Vault settings → Egress allowlist (picked option A: one page per item). Pure:
// the Models / Tools tables, adding and removing a name, and the audit log in
// plain words are decided here.
//
// The allowlist is DEFAULT DENY for managed content (server `egress/policy.ts`):
// a model or tool not on it may not receive anything from a managed space, and
// a space's own list can only narrow it further.

import type { EgressAllowlist, EgressAuditEntry } from "../lib/egressTypes";
import type { ManagedFolder } from "../lib/governanceTypes";
import { chainAllowed, displayPath, type UsedBy, type UsedByLabel } from "./managedModel";

export type EgressTab = "models" | "tools" | "log";

/** The tab "Add model or tool" opens its form on: the Log has none, so it goes to Models. */
export function addFormTab(tab: EgressTab): EgressTab {
  return tab === "log" ? "models" : tab;
}

export function parseEgressTab(search: string): EgressTab {
  const t = new URLSearchParams(search).get("tab");
  return t === "tools" || t === "log" ? t : "models";
}

export const NAME_MAX = 200;
export const LIST_MAX = 100;

export interface AllowRow {
  name: string;
  usedBy: UsedByLabel[];
  /** Managed spaces that let this name through: their own list AND every managed ancestor's. */
  spaces: string[];
}

export function allowRows(kind: "model" | "tool", list: EgressAllowlist, managed: readonly ManagedFolder[], used: UsedBy): AllowRow[] {
  const names = kind === "model" ? list.models : list.tools;
  const usedMap = kind === "model" ? used.models : used.tools;
  return [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      usedBy: usedMap.get(name) ?? [],
      spaces: managed
        .filter((m) => {
          const a = chainAllowed(m, managed, kind === "model" ? "models" : "tools", list);
          return a.kind === "names" && a.names.includes(name);
        })
        .map((m) => displayPath(m.path))
        .sort((a, b) => a.localeCompare(b)),
    }));
}

export type AddResult = { ok: true; next: EgressAllowlist; name: string } | { ok: false; error: string };

/** Add one name; the same rules as the server's `nameList` (trimmed, non-empty, ≤200 chars, ≤100 per list). */
export function addName(list: EgressAllowlist, kind: "model" | "tool", raw: string): AddResult {
  const name = raw.trim();
  const word = kind === "model" ? "model" : "tool";
  if (!name) return { ok: false, error: `Type the ${word}'s name.` };
  if (name.length > NAME_MAX) return { ok: false, error: `A name can be at most ${NAME_MAX} characters.` };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, error: "A name can't contain control characters." };
  const current = kind === "model" ? list.models : list.tools;
  if (current.includes(name)) return { ok: false, error: `${name} is already on the list.` };
  if (current.length >= LIST_MAX) return { ok: false, error: `The list holds at most ${LIST_MAX} ${word}s.` };
  const added = [...current, name].sort((a, b) => a.localeCompare(b));
  return { ok: true, name, next: kind === "model" ? { ...list, models: added } : { ...list, tools: added } };
}

/** One change the page makes to the allowlist. */
export type AllowDelta = { op: "add" | "remove"; kind: "model" | "tool"; name: string };

/**
 * Apply ONE change to the list as the server holds it NOW. The PUT replaces
 * the whole list, so the page re-reads it right before saving and sends this,
 * never its own (possibly stale) copy: a name another admin or tab added or
 * removed meanwhile is kept as they left it. Adding a name that is already
 * there, or removing one that is gone, is a no-op (`changed: false`).
 */
export function applyDelta(fresh: EgressAllowlist, delta: AllowDelta): AddResult & { changed?: boolean } {
  const current = delta.kind === "model" ? fresh.models : fresh.tools;
  if (delta.op === "remove") {
    return { ok: true, name: delta.name, next: removeName(fresh, delta.kind, delta.name), changed: current.includes(delta.name) };
  }
  if (current.includes(delta.name.trim())) return { ok: true, name: delta.name.trim(), next: fresh, changed: false };
  const r = addName(fresh, delta.kind, delta.name);
  return r.ok ? { ...r, changed: true } : r;
}

export function removeName(list: EgressAllowlist, kind: "model" | "tool", name: string): EgressAllowlist {
  return kind === "model" ? { ...list, models: list.models.filter((n) => n !== name) } : { ...list, tools: list.tools.filter((n) => n !== name) };
}

/** Removing a name that something declares is confirmed first, in plain words; else null (remove at once). */
export function removeWarning(row: AllowRow): string | null {
  if (row.usedBy.length === 0) return null;
  const who = row.usedBy.map((u) => u.label);
  const list = who.length === 1 ? who[0] : `${who.slice(0, -1).join(", ")} and ${who[who.length - 1]}`;
  return `${list} ${who.length === 1 ? "uses" : "use"} ${row.name}. Once it's off the list, managed spaces refuse it.`;
}

/** What Remove asks before it removes: the warning when something uses it, else the plain question. */
export function removeConfirmText(row: AllowRow): string {
  return removeWarning(row) ?? `Remove ${row.name}? Once it's off the list, managed spaces refuse it.`;
}

// ── the audit log ──────────────────────────────────────────────────────────

/** Names the log can resolve: people, agents, service identities, folders and notes. */
export interface AuditNames {
  users: ReadonlyMap<string, string>;
  participants: ReadonlyMap<string, string>;
  identities: ReadonlyMap<string, string>;
  folders: ReadonlyMap<string, string>;
  notes: ReadonlyMap<string, string>;
  groups: ReadonlyMap<string, string>;
}

export interface AuditRow {
  id: string;
  when: string;
  outcome: "Refused" | "Allowed";
  /** The sentence, split so the subject can be bold and a name can be code. */
  lead: string;
  code: string | null;
  middle: string;
  subject: string;
  who: string;
  why: string;
}

const REASONS: Record<string, string> = {
  managed_space_no_public_link: "managed space",
  managed_space_no_export: "owners and admins only",
  share_outside_department: "outside its department",
  model_not_approved: "not on the list",
  tool_not_approved: "not on the list",
  managed_taint: "read managed content first",
  leaves_managed_space: "leaves a managed space",
};

/** "Today 10:42", "Yesterday", then "Nov 22". */
export function whenText(at: string, now: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const startOf = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
  const days = Math.round((startOf(new Date(now)) - startOf(d)) / 86_400_000);
  if (days <= 0) return `Today ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function subjectOf(e: EgressAuditEntry, names: AuditNames): string {
  if (e.docIds.length === 1) {
    const n = names.notes.get(e.docIds[0]);
    if (n) return n;
  }
  const spaces = [...new Set(e.managedFolderIds.map((id) => names.folders.get(id)).filter((x): x is string => !!x))];
  if (spaces.length) return spaces.join(", ");
  if (e.docIds.length > 1) return `${e.docIds.length} notes`;
  return "managed content";
}

function whoOf(e: EgressAuditEntry, names: AuditNames): string {
  if (e.actorKind === "service") return names.identities.get(e.actorId) ?? (e.participantId && names.participants.get(e.participantId)) ?? "A service identity";
  if (e.actorKind === "agent_token") return (e.participantId && names.participants.get(e.participantId)) || "An agent";
  return names.users.get(e.actorId) ?? "Someone no longer in the workspace";
}

export function auditRow(e: EgressAuditEntry, names: AuditNames, now: number): AuditRow {
  const subject = subjectOf(e, names);
  const base = { id: e.id, when: whenText(e.at, now), outcome: e.outcome === "refused" ? ("Refused" as const) : ("Allowed" as const), subject, who: whoOf(e, names) };
  const why = e.outcome === "refused" ? (e.reason ? (REASONS[e.reason] ?? e.reason) : "refused") : "allowed";
  const named = /^(model|tool):(.+)$/.exec(e.destination);
  switch (e.action) {
    case "public_link":
      return { ...base, lead: "Public link on ", code: null, middle: "", why };
    case "export":
      return { ...base, lead: "Export of ", code: null, middle: "", why };
    case "share": {
      const [, type, id] = /^share:([^:]+):(.+)$/.exec(e.destination) ?? [];
      const to = type === "group" ? (names.groups.get(id) ?? "a group") : type === "org" ? "the whole team" : type === "agent" ? (names.participants.get(id) ?? "an agent") : "someone";
      return { ...base, lead: "Sharing ", code: null, middle: "", subject: `${subject} with ${to}`, why };
    }
    case "move":
      return { ...base, lead: "Moving ", code: null, middle: "", subject: `${subject} out of its space`, why };
    case "read":
    case "write":
      if (named) {
        const verb = e.action === "read" ? " reading " : " writing to ";
        return { ...base, lead: named[1] === "model" ? "Model " : "Tool ", code: named[2], middle: verb, why };
      }
      return { ...base, lead: e.action === "read" ? "Reading " : "Writing to ", code: null, middle: "", why };
  }
  return { ...base, lead: "", code: null, middle: "", why };
}

/** Newest first by time (the route orders by row id, which a backdated row does not follow). */
export function auditRows(entries: readonly EgressAuditEntry[], names: AuditNames, now: number): AuditRow[] {
  return [...entries].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((e) => auditRow(e, names, now));
}

/** The newest refusals for the page's "Recent refusals" card. */
export function recentRefusals(entries: readonly EgressAuditEntry[], max = 5): EgressAuditEntry[] {
  return entries
    .filter((e) => e.outcome === "refused")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, max);
}

export function egressErrorText(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  const body = (error as { body?: unknown } | null)?.body as { error?: unknown } | undefined;
  if (body?.error === "invalid_allowlist") return "That list can't be saved: a name is empty or too long, or there are more than 100.";
  if (status === 403) return "Only workspace owners and admins can change the allowlist.";
  if (body && typeof body.error === "string") return body.error;
  return error instanceof Error ? error.message : String(error);
}
