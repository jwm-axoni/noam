// Vault settings → Service identities (picked option A: one page per item).
// Pure: the agents table, the open identity's tokens, the once-only token
// notice and the two forms' checks are decided here.
//
// A service identity is an org-level agent with its own `svc_` tokens. It
// reaches its group's grants, the folders it is given, and anything given to
// its agent participant in Access (a folder, one note, or the whole vault,
// migration 041), at most `maxPermission`, never anyone's My notes; each
// token declares the model (and tool) it sends content to, which the egress
// allowlist then judges. "Can reach" lists all three, so it never under-reports.

import type { AgentGrantInfo, MintedServiceToken, ServiceIdentity, ServiceToken } from "../lib/egressTypes";
import type { OrgGroup } from "../lib/featureTypes";
import { agoText, initials } from "./membersModel";
import { displayPath } from "./managedModel";

export interface ReachChip {
  key: string;
  kind: "group" | "folder" | "note" | "vault";
  label: string;
  /** Set for an Access grant on the agent: what it says, for the chip's tooltip. */
  access?: string;
}

/** One Access grant as a chip: a folder by path, a note by its name, the vault as "Whole vault". */
export function grantChip(g: AgentGrantInfo): ReachChip {
  const access = `Given in Access · ${g.permission === "edit" ? "Edit" : "View"}`;
  const key = `a:${g.resourceType}:${g.resourceId}`;
  if (g.resourceType === "vault") return { key, kind: "vault", label: "Whole workspace", access };
  if (g.private) return { key, kind: g.resourceType === "folder" ? "folder" : "note", label: g.resourceType === "folder" ? "A private folder" : "A private note", access };
  if (g.resourceType === "folder") return { key, kind: "folder", label: g.name ? displayPath(g.name) : "A removed folder", access };
  const stem = g.name ? (g.name.split("/").pop() ?? g.name).replace(/\.md$/i, "") : "A removed note";
  return { key, kind: "note", label: stem, access };
}

export interface IdentityRow {
  id: string;
  participantId: string;
  name: string;
  initials: string;
  models: string[];
  tools: string[];
  reach: ReachChip[];
  /** The Access grants could not be loaded, so `reach` holds only its group and folders. */
  reachIncomplete: boolean;
  atMost: "View" | "Edit";
  tokens: number;
  lastUsed: string;
}

const live = <T extends { revokedAt: string | null }>(xs: readonly T[]) => xs.filter((x) => !x.revokedAt);

/** The agents table: live identities by name, with what their live tokens declare. */
export function identityRows(
  identities: readonly ServiceIdentity[],
  tokens: ReadonlyMap<string, readonly ServiceToken[]>,
  groups: readonly OrgGroup[],
  folderPaths: ReadonlyMap<string, string>,
  now: number,
  /** Per identity; `null` when its grants failed to load (the row says so instead of under-reporting). */
  grants: ReadonlyMap<string, readonly AgentGrantInfo[] | null> = new Map(),
): IdentityRow[] {
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  return live(identities)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((id) => {
      const ts = live(tokens.get(id.id) ?? []);
      const used = ts.map((t) => (t.lastUsedAt ? Date.parse(t.lastUsedAt) : NaN)).filter(Number.isFinite).sort((a, b) => b - a)[0];
      const reach: ReachChip[] = [];
      if (id.groupId) reach.push({ key: `g:${id.groupId}`, kind: "group", label: groupName.get(id.groupId) ?? "A removed group" });
      for (const f of id.folderIds) {
        const p = folderPaths.get(f);
        if (p) reach.push({ key: `f:${f}`, kind: "folder", label: displayPath(p) });
      }
      const given = grants.get(id.id);
      for (const g of given ?? []) reach.push(grantChip(g));
      return {
        id: id.id,
        participantId: id.participantId,
        name: id.name,
        initials: initials(id.name),
        models: [...new Set(ts.map((t) => t.model))].sort(),
        tools: [...new Set(ts.map((t) => t.tool).filter((t): t is string => !!t))].sort(),
        reach,
        reachIncomplete: given === null,
        atMost: id.maxPermission === "edit" ? "Edit" : "View",
        tokens: ts.length,
        lastUsed: used === undefined ? "Never" : capital(agoText(used, now)),
      };
    });
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The identity to open: the one asked for while it is live, else the first row. */
export function pickIdentity(rows: readonly IdentityRow[], wanted: string | null): string | null {
  if (wanted && rows.some((r) => r.id === wanted)) return wanted;
  return rows[0]?.id ?? null;
}

export interface TokenRow {
  id: string;
  label: string;
  model: string;
  tool: string;
  created: string;
  lastUsed: string;
}

/** Live tokens, newest first. Only the prefix is ever shown: the server keeps no plaintext. */
export function tokenRows(tokens: readonly ServiceToken[], now: number): TokenRow[] {
  return live(tokens)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((t) => ({
      id: t.id,
      label: t.tokenPrefix.endsWith("…") ? t.tokenPrefix : `${t.tokenPrefix}…`,
      model: t.model,
      tool: t.tool ?? "—",
      created: capital(agoText(Date.parse(t.createdAt), now)),
      lastUsed: t.lastUsedAt ? capital(agoText(Date.parse(t.lastUsedAt), now)) : "Never",
    }));
}

/** The green notice right after minting. Held in page state only, so it is gone on reload or navigation. */
export function mintedNotice(minted: Pick<MintedServiceToken, "token" | "model" | "tool">): { token: string; declared: string } {
  return { token: minted.token, declared: minted.tool ? `${minted.model} and ${minted.tool}` : minted.model };
}

export interface NewIdentityDraft {
  name: string;
  maxPermission: "view" | "edit";
  groupId: string;
  folderIds: string[];
}

export function newIdentityError(draft: NewIdentityDraft, takenNames: readonly string[]): string | null {
  const name = draft.name.trim();
  if (!name) return "Give the agent a name.";
  if (name.length > 200) return "A name can be at most 200 characters.";
  if (takenNames.some((n) => n.toLocaleLowerCase() === name.toLocaleLowerCase())) return "Another agent already has that name.";
  return null;
}

/** A reminder (not a refusal) when the new identity would reach nothing yet. */
export function reachHint(draft: NewIdentityDraft): string | null {
  return !draft.groupId && draft.folderIds.length === 0 ? "With no group or folder it can't reach anything until you give it one." : null;
}

export function mintError(model: string, tool: string): string | null {
  if (!model.trim()) return "Name the model this agent sends content to.";
  if (model.trim().length > 200 || tool.trim().length > 200) return "A name can be at most 200 characters.";
  return null;
}

/** Whether the declared model is on the allowlist; a token whose model isn't can't touch managed spaces. */
export function modelHint(model: string, allowlist: readonly string[]): string | null {
  const m = model.trim();
  if (!m || allowlist.includes(m)) return null;
  return `${m} isn't on the egress allowlist, so this token can't read or write managed spaces.`;
}

export function serviceErrorText(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  const body = (error as { body?: unknown } | null)?.body as { error?: unknown } | undefined;
  const code = typeof body?.error === "string" ? body.error : null;
  const words: Record<string, string> = {
    duplicate_agent_name: "Another agent already has that name.",
    invalid_name: "Give the agent a name of at most 200 characters.",
    invalid_max_permission: "Pick View or Edit.",
    invalid_group: "That group no longer exists.",
    invalid_folders: "One of those folders no longer exists.",
    folder_outside_org: "One of those folders isn't in this workspace.",
    unknown_group: "That group no longer exists.",
    personal_space_folder: "An agent can't be given anyone's My notes.",
    model_required: "Name the model this agent sends content to.",
    invalid_tool: "That tool name isn't valid.",
    not_found: "That agent no longer exists.",
  };
  if (code && words[code]) return words[code];
  if (status === 403) return "Only workspace owners and admins can manage service identities.";
  if (code) return code;
  return error instanceof Error ? error.message : String(error);
}
