import type { OrgGroup } from "../lib/featureTypes";
import type {
  AiStaleMode,
  FeedRecipient,
  GovernancePolicy,
  GovernanceReviewer,
  ManagedFolder,
  StoredGovernance,
} from "../lib/governanceTypes";

// Every decision Vault settings → Governance (picked option A, one full page)
// makes, kept pure. The server replaces the policy in full on every PUT, so
// each edit here returns a whole new policy.

export const MAX_DAYS = 3650;

export interface FolderLite {
  id: string;
  path: string;
}

/** "", "  " → null (off); a whole number in range → it; anything else → an error. */
export function parseDays(raw: string, min: number): { ok: true; value: number | null } | { ok: false; message: string } {
  const t = raw.trim();
  if (t === "") return { ok: true, value: null };
  if (!/^\d+$/.test(t)) return { ok: false, message: "Use a whole number of days." };
  const n = Number(t);
  if (n < min || n > MAX_DAYS) return { ok: false, message: `Use ${min} to ${MAX_DAYS} days.` };
  return { ok: true, value: n };
}

// ---- Reviewers --------------------------------------------------------------

export const reviewerKey = (r: GovernanceReviewer) => (r.kind === "group" ? `group:${r.groupId}` : r.kind);

export function reviewerFromKey(key: string): GovernanceReviewer {
  if (key.startsWith("group:")) return { kind: "group", groupId: key.slice(6) };
  return key === "admins" ? { kind: "admins" } : { kind: "owner" };
}

export function reviewerOptions(groups: readonly OrgGroup[], current?: GovernanceReviewer): { value: string; label: string }[] {
  const out = [
    { value: "owner", label: "Note owner" },
    { value: "admins", label: "Admins" },
    ...groups.map((g) => ({ value: `group:${g.id}`, label: g.name })),
  ];
  // A group deleted since the policy was saved still shows what is stored.
  if (current?.kind === "group" && !groups.some((g) => g.id === current.groupId)) {
    out.push({ value: reviewerKey(current), label: "A deleted group" });
  }
  return out;
}

// ---- Review interval rows ---------------------------------------------------

export interface IntervalRow {
  folderId: string;
  label: string;
  managed: boolean;
  days: number | null;
  reviewer: GovernanceReviewer;
}

export function intervalRows(policy: GovernancePolicy, folders: readonly FolderLite[], managed: readonly ManagedFolder[]): IntervalRow[] {
  const path = new Map(folders.map((f) => [f.id, f.path]));
  for (const m of managed) if (!path.has(m.folderId)) path.set(m.folderId, m.path);
  const isManaged = new Set(managed.map((m) => m.folderId));
  return policy.folders
    .map((f) => ({
      folderId: f.folderId,
      label: (path.get(f.folderId) ?? "A folder in another vault").split("/").join(" / "),
      managed: isManaged.has(f.folderId),
      days: f.reviewIntervalDays,
      reviewer: f.reviewer,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** Folders that can still get a rule, managed spaces first. */
export function addableFolders(policy: GovernancePolicy, folders: readonly FolderLite[], managed: readonly ManagedFolder[]) {
  const ruled = new Set(policy.folders.map((f) => f.folderId));
  const isManaged = new Set(managed.map((m) => m.folderId));
  return folders
    .filter((f) => !ruled.has(f.id))
    .map((f) => ({ id: f.id, label: f.path.split("/").join(" / "), managed: isManaged.has(f.id) }))
    .sort((a, b) => Number(b.managed) - Number(a.managed) || a.label.localeCompare(b.label));
}

const clone = (p: GovernancePolicy): GovernancePolicy => ({
  default: { ...p.default },
  folders: p.folders.map((f) => ({ ...f })),
  stale: { ...p.stale },
  feedRecipients: [...p.feedRecipients],
  aiStaleMode: p.aiStaleMode,
});

export function setDefault(p: GovernancePolicy, patch: Partial<GovernancePolicy["default"]>): GovernancePolicy {
  const next = clone(p);
  next.default = { ...next.default, ...patch };
  return next;
}

/** A new folder rule starts like the vault default (or 90 days when the default is off). */
export function addFolderRule(p: GovernancePolicy, folderId: string): GovernancePolicy {
  if (p.folders.some((f) => f.folderId === folderId)) return p;
  const next = clone(p);
  next.folders.push({ folderId, reviewIntervalDays: p.default.reviewIntervalDays ?? 90, reviewer: { ...p.default.reviewer } });
  return next;
}

export function setFolderRule(
  p: GovernancePolicy,
  folderId: string,
  patch: { reviewIntervalDays?: number | null; reviewer?: GovernanceReviewer },
): GovernancePolicy {
  const next = clone(p);
  next.folders = next.folders.map((f) => (f.folderId === folderId ? { ...f, ...patch } : f));
  return next;
}

export function removeFolderRule(p: GovernancePolicy, folderId: string): GovernancePolicy {
  const next = clone(p);
  next.folders = next.folders.filter((f) => f.folderId !== folderId);
  return next;
}

export function setStale(p: GovernancePolicy, patch: Partial<GovernancePolicy["stale"]>): GovernancePolicy {
  const next = clone(p);
  next.stale = { ...next.stale, ...patch };
  return next;
}

export const RECIPIENT_LABEL: Record<FeedRecipient, string> = { note_owner: "Note owner", admins: "Admins" };

export function toggleRecipient(p: GovernancePolicy, r: FeedRecipient, on: boolean): GovernancePolicy {
  const next = clone(p);
  next.feedRecipients = on ? [...new Set([...next.feedRecipients, r])] : next.feedRecipients.filter((x) => x !== r);
  return next;
}

export function setAiMode(p: GovernancePolicy, mode: AiStaleMode): GovernancePolicy {
  const next = clone(p);
  next.aiStaleMode = mode;
  return next;
}

export const AI_MODES: { value: AiStaleMode; label: string }[] = [
  { value: "normal", label: "Serve live text, no flag" },
  { value: "approved_text_flag", label: "Serve approved text, flag stale" },
  { value: "hidden", label: "Hide stale notes from AI" },
];

// ---- Status and errors -------------------------------------------------------

export function sweepLine(s: StoredGovernance["sweep"]): string {
  if (!s) return "Saved";
  const c = s.counts;
  const flagged = c.overdue + c.stale + c.unapproved + c.due;
  if (flagged === 0) return "Saved · no note needs review under these rules";
  const parts = [
    c.overdue ? `${c.overdue} overdue` : null,
    c.stale ? `${c.stale} stale` : null,
    c.unapproved ? `${c.unapproved} unapproved` : null,
    c.due ? `${c.due} due soon` : null,
  ].filter(Boolean);
  return `Saved · ${flagged === 1 ? "1 note needs" : `${flagged} notes need`} review (${parts.join(", ")})`;
}

export function governanceErrorText(e: unknown): string {
  const status = typeof e === "object" && e !== null && "status" in e ? (e as { status: unknown }).status : null;
  const body = typeof e === "object" && e !== null && "body" in e ? (e as { body: unknown }).body : null;
  const code = typeof body === "object" && body !== null && "code" in body ? String((body as { code: unknown }).code) : null;
  if (status === 403) return "Only vault owners and admins can change review rules.";
  switch (code) {
    case "unknown_folder":
      return "A folder in these rules was just deleted. Reload and try again.";
    case "unknown_group":
      return "A group named as reviewer was just deleted. Pick another reviewer.";
    case "unsupported_recipient":
      return "That feed recipient isn't supported yet.";
    case "invalid_policy":
      return "One of the numbers isn't accepted. Use whole days.";
  }
  return e instanceof Error && e.message ? e.message : "Couldn't save. Try again.";
}
