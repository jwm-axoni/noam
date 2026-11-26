import type { OrgGroup } from "../lib/featureTypes";
import type { TypeRule, VerificationMode } from "../lib/verificationTypes";
import { everyLabel, MODE_LABEL, typeLabel } from "./verificationModel";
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
      label: (path.get(f.folderId) ?? "A folder in another workspace").split("/").join(" / "),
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
  ...(p.types ? { types: p.types.map((t) => ({ ...t, verifiers: t.verifiers.map((v) => ({ ...v })) })) } : {}),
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

// ---- By note type (verification rules) ----------------------------------------

export const MAX_TYPE_CHARS = 100;

export interface TypeRow {
  type: string;
  label: string;
  mode: VerificationMode;
  modeLabel: string;
  days: number | null;
  every: string;
  /** "owner", "group:<id>", or "custom" when the stored list is not one group. */
  verifiedBy: string;
  verifiedByLabel: string;
}

function typeVerifiedBy(t: TypeRule): string {
  if (t.verifiers.length === 0) return "owner";
  if (t.verifiers.length === 1 && t.verifiers[0].kind === "group") return `group:${t.verifiers[0].id}`;
  return "custom";
}

/** The type table's rows, by name; `known` is the vault's own spelling of each type. */
export function typeRows(p: GovernancePolicy, groups: readonly OrgGroup[], known: readonly string[] = []): TypeRow[] {
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  return (p.types ?? [])
    .map((t) => {
      const by = typeVerifiedBy(t);
      const byLabel =
        by === "owner"
          ? "Note owner"
          : by.startsWith("group:")
            ? (groupName.get(by.slice(6)) ?? "A deleted group")
            : `${t.verifiers.length} verifiers`;
      return {
        type: t.type,
        label: typeLabel(t.type, known),
        mode: t.mode,
        modeLabel: MODE_LABEL[t.mode],
        days: t.reviewIntervalDays,
        every: t.mode === "off" ? "–" : everyLabel(t.reviewIntervalDays),
        verifiedBy: by,
        verifiedByLabel: t.mode === "off" ? "–" : byLabel,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** The "Verified by" choices: the note owner, each group, and a stored list kept as it is. */
export function typeVerifierOptions(groups: readonly OrgGroup[], row?: TypeRow): { value: string; label: string }[] {
  const out = [{ value: "owner", label: "Note owner" }, ...groups.map((g) => ({ value: `group:${g.id}`, label: g.name }))];
  if (row && !out.some((o) => o.value === row.verifiedBy)) out.push({ value: row.verifiedBy, label: row.verifiedByLabel });
  return out;
}

/** Types used in the vault that have no rule yet, in the vault's own spelling. */
export function addableTypes(p: GovernancePolicy, known: readonly string[]): string[] {
  const ruled = new Set((p.types ?? []).map((t) => t.type));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const k of known) {
    const key = k.trim().toLowerCase();
    if (key === "" || ruled.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(k.trim());
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** A typed name → its stored key (trimmed, lowercased, as the server keeps it), or why it can't be one. */
export function parseTypeName(raw: string, p: GovernancePolicy): { ok: true; type: string } | { ok: false; message: string } {
  const type = raw.trim().toLowerCase();
  if (type === "") return { ok: false, message: "Type a note type." };
  // eslint-disable-next-line no-control-regex
  if (type.length > MAX_TYPE_CHARS || /[\u0000-\u001f\u007f]/.test(type)) {
    return { ok: false, message: `Use up to ${MAX_TYPE_CHARS} ordinary characters.` };
  }
  if ((p.types ?? []).some((t) => t.type === type)) return { ok: false, message: "That type already has a rule." };
  return { ok: true, type };
}

/** A new type rule starts as a 90-day recurring check by the note owner. */
export function addTypeRule(p: GovernancePolicy, type: string): GovernancePolicy {
  if ((p.types ?? []).some((t) => t.type === type)) return p;
  const next = clone(p);
  next.types = [...(next.types ?? []), { type, mode: "recurring", reviewIntervalDays: 90, verifiers: [] }];
  return next;
}

/**
 * Change one type rule. Off drops the interval and verifiers (the server
 * refuses them there); a recurring check needs an interval, so it gets 90 days
 * when it had none; approval steps keep whatever was set.
 */
export function setTypeRule(
  p: GovernancePolicy,
  type: string,
  patch: { mode?: VerificationMode; reviewIntervalDays?: number | null; verifiedBy?: string },
): GovernancePolicy {
  const next = clone(p);
  next.types = (next.types ?? []).map((t) => {
    if (t.type !== type) return t;
    const r: TypeRule = { ...t };
    if (patch.mode !== undefined) r.mode = patch.mode;
    if (patch.reviewIntervalDays !== undefined) r.reviewIntervalDays = patch.reviewIntervalDays;
    if (patch.verifiedBy !== undefined && patch.verifiedBy !== "custom") {
      r.verifiers = patch.verifiedBy.startsWith("group:") ? [{ kind: "group", id: patch.verifiedBy.slice(6) }] : [];
    }
    if (r.mode === "off") {
      r.reviewIntervalDays = null;
      r.verifiers = [];
    } else if (r.mode === "recurring" && r.reviewIntervalDays === null) {
      r.reviewIntervalDays = 90;
    }
    return r;
  });
  return next;
}

export function removeTypeRule(p: GovernancePolicy, type: string): GovernancePolicy {
  const next = clone(p);
  next.types = (next.types ?? []).filter((t) => t.type !== type);
  return next;
}

export const TYPE_MODES: { value: VerificationMode; label: string }[] = [
  { value: "approval", label: MODE_LABEL.approval },
  { value: "recurring", label: MODE_LABEL.recurring },
  { value: "off", label: MODE_LABEL.off },
];

// ---- Status and errors -------------------------------------------------------

export function sweepLine(s: StoredGovernance["sweep"]): string {
  if (!s) return "Saved";
  const c = s.counts;
  const flagged = (c.in_review ?? 0) + c.overdue + c.stale + c.unapproved + c.due;
  if (flagged === 0) return "Saved · no note needs review under these rules";
  const parts = [
    c.in_review ? `${c.in_review} in review` : null,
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
  if (status === 403) return "Only workspace owners and admins can change review rules.";
  switch (code) {
    case "unknown_folder":
      return "A folder in these rules was just deleted. Reload and try again.";
    case "unknown_group":
      return "A group named as reviewer was just deleted. Pick another reviewer.";
    case "unsupported_recipient":
      return "That feed recipient isn't supported yet.";
    case "unknown_verifier":
      return "A verifier in these rules has left the workspace. Pick someone else.";
    case "interval_required":
      return "A recurring check needs a number of days.";
    case "invalid_policy":
      return "One of the numbers isn't accepted. Use whole days.";
  }
  return e instanceof Error && e.message ? e.message : "Couldn't save. Try again.";
}
