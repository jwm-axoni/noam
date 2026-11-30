// The note's Verification window and badge (picked option A: a shield opens
// one setup window; the byline shows "Verified · <date>"). Every decision is
// here, pure: what the badge says, what the window starts with, what Verify
// sends, and how a refusal reads. The server (`GET/PUT /api/notes/:id/
// verification`, `POST …/review`, `POST …/approvals`, `POST …/lifecycle`)
// stays the authority; this only decides what to ask it.

import type { NoteApprovalStatus } from "../lib/approval/approvalCard";
import type {
  LifecycleAction,
  NamedVerifier,
  NoteVerification,
  RuleSource,
  VerificationMode,
  VerificationRule,
  Verifier,
} from "../lib/verificationTypes";
import { shortDate } from "./reviewModel";

export const MAX_DAYS = 3650;
export const MONTH_DAYS = 30;
const DAY = 86_400_000;

export const MODE_LABEL: Record<VerificationMode, string> = {
  recurring: "Recurring check",
  approval: "Approval steps",
  off: "Off",
};

export const MODE_HINT: Record<Exclude<VerificationMode, "off">, string> = {
  recurring: "Verifiers re-confirm on a schedule. Best for runbooks, FAQs, how-tos.",
  approval: "Draft → In review → Approved → Obsolete. Best for policies and SOPs.",
};

export const SOURCE_LABEL: Record<RuleSource, string> = {
  page: "Page rule",
  type: "Type rule",
  folder: "Folder rule",
  vault: "Workspace default",
};

// ---- Intervals ---------------------------------------------------------------

export type IntervalUnit = "days" | "months";

/** Whole months read as months from half a year up; 90 stays "90 days". */
export function unitFor(days: number | null): IntervalUnit {
  return days !== null && days >= 180 && days % MONTH_DAYS === 0 ? "months" : "days";
}

export function intervalText(days: number | null): { amount: string; unit: IntervalUnit } {
  if (days === null) return { amount: "", unit: "days" };
  const unit = unitFor(days);
  return { amount: String(unit === "months" ? days / MONTH_DAYS : days), unit };
}

/** "" → null; a whole number of the unit, 1 to 3650 days in all → days; else a plain message. */
export function parseInterval(
  amount: string,
  unit: IntervalUnit,
): { ok: true; days: number | null } | { ok: false; message: string } {
  const t = amount.trim();
  if (t === "") return { ok: true, days: null };
  if (!/^\d+$/.test(t)) return { ok: false, message: "Use a whole number." };
  const days = Number(t) * (unit === "months" ? MONTH_DAYS : 1);
  if (days < 1 || days > MAX_DAYS) {
    return { ok: false, message: unit === "months" ? "Use 1 to 121 months." : `Use 1 to ${MAX_DAYS} days.` };
  }
  return { ok: true, days };
}

/** "90 days", "12 months", "1 day", or "–" for no interval. */
export function everyLabel(days: number | null): string {
  if (days === null) return "–";
  const { amount, unit } = intervalText(days);
  const n = Number(amount);
  return unit === "months" ? `${n} ${n === 1 ? "month" : "months"}` : `${n} ${n === 1 ? "day" : "days"}`;
}

// ---- Names --------------------------------------------------------------------

/** "policies" shown as the vault writes it ("Policies"), else with a capital first letter. */
export function typeLabel(type: string, known: readonly string[] = []): string {
  const hit = known.find((k) => k.trim().toLowerCase() === type);
  if (hit) return hit.trim();
  return type.length > 0 ? type[0].toUpperCase() + type.slice(1) : type;
}

export const verifierKey = (v: Verifier) => `${v.kind}:${v.id}`;

export function verifierName(v: NamedVerifier): string {
  return v.name ?? (v.kind === "group" ? "A deleted group" : "A former member");
}

/** "LS" for "Legal stewards", "DR" for "Dana Ruiz". */
export function initials(name: string): string {
  const words = name.trim().split(/[\s@._-]+/).filter(Boolean);
  if (words.length === 0) return "?";
  return (words[0][0] + (words[1]?.[0] ?? "")).toUpperCase();
}

/** "Legal stewards, Dana Ruiz", "Note owner" for none, "Legal stewards and 2 more" past two. */
export function verifiersLine(verifiers: readonly NamedVerifier[], emptyLabel = "Note owner"): string {
  if (verifiers.length === 0) return emptyLabel;
  const names = verifiers.map(verifierName);
  if (names.length <= 2) return names.join(", ");
  return `${names[0]} and ${names.length - 1} more`;
}

// ---- The badge ------------------------------------------------------------------

export type BadgeTone = "verified" | "in_review" | "changed" | "overdue" | "stale" | "unapproved" | "due" | "obsolete";

export interface Badge {
  tone: BadgeTone;
  label: string;
}

const latest = (...isos: (string | null | undefined)[]) =>
  isos.filter((x): x is string => !!x && !Number.isNaN(Date.parse(x))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;

/**
 * What the byline says. Nothing for a vault without governance or a page no
 * rule covers; "Verified · Mar 8" when it is fresh and someone confirmed or
 * approved it; otherwise the state, plainly.
 */
export function badgeFor(view: NoteVerification | null, approval: NoteApprovalStatus | null, now: number): Badge | null {
  if (!view || !view.governed) return null;
  if (view.lifecycle?.state === "obsolete") return { tone: "obsolete", label: "Obsolete" };
  const e = view.effective;
  if (!e || e.mode === "off" || e.mode === null) return null;
  switch (e.state) {
    case "in_review":
      // Sent back because it was edited while verified (the verified lock).
      if (view.lifecycle?.origin === "edited_after_verified") {
        return { tone: "changed", label: `Changed since verified · waiting on ${view.reviewer || "a reviewer"}` };
      }
      return { tone: "in_review", label: "In review" };
    case "overdue": {
      const due = shortDate(e.reviewDueAt, now);
      return { tone: "overdue", label: due ? `Overdue since ${due}` : "Overdue" };
    }
    case "stale":
      return { tone: "stale", label: "Needs a check" };
    case "unapproved":
      return { tone: "unapproved", label: "Not approved" };
    case "due": {
      const due = shortDate(e.reviewDueAt, now);
      return { tone: "due", label: due ? `Check due ${due}` : "Check due soon" };
    }
  }
  const when = verifiedAt(view, approval);
  if (!when) return null;
  return { tone: "verified", label: `Verified · ${shortDate(when, now)}` };
}

/** When a verified page was last confirmed or approved (what its badge dates). */
function verifiedAt(view: NoteVerification, approval: NoteApprovalStatus | null): string | null {
  const approvedAt = approval && approval.status === "approved" ? approval.approvedAt : null;
  return latest(view.effective?.lastReviewedAt, approvedAt);
}

// ---- The byline and the verified lock (picked option A, docs/design/verified-lock/) ----

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 6, 2026": always with the year (the tooltip's first line). */
export function longDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** The author beside the badge: the page's owner as the server knows them, or nobody. */
export function bylineAuthor(view: NoteVerification | null): { id: string; name: string; initials: string } | null {
  const o = view?.owner;
  if (!o || !o.name.trim()) return null;
  return { id: o.userId, name: o.name, initials: initials(o.name) };
}

/**
 * The blue Verified's tooltip: "Verified Nov 6, 2026" / "by Priya Nair · next
 * check May 6" / "Click for details". A missing verifier or due date drops its
 * part; the middle line goes when both are missing.
 */
export function verifiedTooltip(
  view: NoteVerification,
  approval: NoteApprovalStatus | null,
  now: number,
): { title: string; detail: string | null; hint: string } | null {
  const when = longDate(verifiedAt(view, approval));
  if (!when) return null;
  const due = shortDate(view.effective?.reviewDueAt, now);
  const parts = [view.verifiedBy ? `by ${view.verifiedBy}` : null, due ? `next check ${due}` : null].filter(
    (x): x is string => !!x,
  );
  return { title: `Verified ${when}`, detail: parts.length > 0 ? parts.join(" · ") : null, hint: "Click for details" };
}

export interface LockUi {
  /** The editor opens read-only (the page is verified and this person has not chosen Edit). */
  readOnly: boolean;
  /** The top bar's button: Edit (asks first), Done (after Edit), or none. */
  button: "edit" | "done" | null;
}

/**
 * What the verified lock does on screen. The server decides `locked`; the
 * person's "Edit page" (`unlocked`) holds for this page until Done or another
 * page. Edit is offered only to someone who can edit the page. Once an edit
 * sends the page back to review the server stops calling it locked, so the
 * editor stays editable whatever Done does.
 */
export function verifiedLockUi(view: NoteVerification | null, unlocked: boolean): LockUi {
  if (unlocked) return { readOnly: false, button: "done" };
  if (!view?.locked) return { readOnly: false, button: null };
  return { readOnly: true, button: view.canEdit ? "edit" : null };
}

/**
 * Whether a write from the web to `docId` says it knows the page is verified
 * (`editVerified: true`): only for the page this person unlocked with Edit,
 * which the web forgets on Done or when another page opens.
 */
export function editVerifiedFor(docId: string, unlockedDocId: string | null | undefined): boolean {
  return !!unlockedDocId && unlockedDocId === docId;
}

/**
 * What a write refused with `verified_locked` tells the person. The open page
 * says where the Edit button is; any other page (a sidebar row, a database
 * row, the Inbox) has to be opened first. Never "press Edit" to someone who
 * already did: a page they unlocked sends `editVerified` and is not refused.
 */
export function verifiedLockedText(where: "open" | "elsewhere" = "elsewhere"): string {
  return where === "open"
    ? "This page is verified. Choose Edit at the top of the page to change it."
    : "This page is verified. Open it and choose Edit to change it.";
}

/**
 * When to read the verification again after Done: the server sends a changed
 * page back to review about a second after the edit lands, so a Done pressed
 * right after typing reads once now and once after that window.
 */
export function recheckAfterDone(textAtUnlock: string | null, textNow: string | null): number[] {
  if (textAtUnlock === null || textNow === null || textAtUnlock === textNow) return [0];
  return [0, 2500];
}

/** The Edit confirm's words. */
export function editConfirmText(view: NoteVerification | null): { title: string; body: string } {
  const who = view?.reviewer || "a reviewer";
  return {
    title: "Edit a verified page?",
    body: `Your changes go to ${who} for review. Until they're verified, the page shows "Changed since verified".`,
  };
}

// ---- The window's draft -----------------------------------------------------------

export interface Draft {
  mode: Exclude<VerificationMode, "off">;
  verifiers: NamedVerifier[];
  amount: string;
  unit: IntervalUnit;
  reviewed: boolean;
}

/** The rule in force without the page's own: its type rule, else what the sweep reports. */
export function inheritedRule(view: NoteVerification): { mode: VerificationMode | null; reviewIntervalDays: number | null; verifiers: NamedVerifier[] } {
  if (view.typeRule) return view.typeRule;
  const e = view.effective;
  if (!e || e.source === "page") return { mode: null, reviewIntervalDays: null, verifiers: [] };
  return { mode: e.mode, reviewIntervalDays: e.reviewIntervalDays, verifiers: e.verifiers };
}

/**
 * The line under an empty verifier list: who checks the note when the page
 * names nobody. The rule it follows names people → those; a type rule with none
 * → the note's owner; otherwise the sweep's reviewer for the folder or vault
 * rule — a group (by the server's name, else `groups`), the vault's owners and
 * admins, or the note's owner. A group the server reports gone (`name: null`)
 * falls to owners and admins, as the Needs review feed does.
 */
export function inheritedVerifiersText(
  view: NoteVerification,
  groups: readonly { id: string; name: string }[] = [],
): string {
  const inherited = inheritedRule(view).verifiers;
  if (inherited.length > 0) return `From the rule it follows: ${verifiersLine(inherited)}.`;
  const owner = "The note's owner checks it, plus workspace owners and admins.";
  const admins = "Workspace owners and admins check it.";
  if (view.typeRule) return owner;
  // A page rule with no named verifiers keeps the folder or vault reviewer underneath (the sweep
  // stores it); only a "verifiers" reviewer names nobody this line can use.
  const r = view.effective?.reviewer;
  if (r?.kind === "admins") return admins;
  if (r?.kind === "group") {
    if (r.name === null) return admins;
    const name = r.name ?? groups.find((g) => g.id === r.groupId)?.name;
    return `${name ?? "A group"} checks it, plus workspace owners and admins.`;
  }
  return owner;
}

/** The window opens on the page's own rule, else what it inherits, else a 90-day check. */
export function initialDraft(view: NoteVerification): Draft {
  const page = view.pageRule && view.pageRule.mode !== "off" ? view.pageRule : null;
  const from = page ?? inheritedRule(view);
  const mode = from.mode === "approval" ? "approval" : "recurring";
  const days = from.mode === "off" || from.mode === null ? 90 : (from.reviewIntervalDays ?? (mode === "recurring" ? 90 : null));
  const { amount, unit } = intervalText(days);
  return { mode, verifiers: page ? [...page.verifiers] : [], amount, unit, reviewed: false };
}

export function draftRule(d: Draft): { ok: true; rule: VerificationRule } | { ok: false; message: string } {
  const r = parseInterval(d.amount, d.unit);
  if (!r.ok) return r;
  if (d.mode === "recurring" && r.days === null) return { ok: false, message: "A recurring check needs an interval." };
  return {
    ok: true,
    rule: { mode: d.mode, reviewIntervalDays: r.days, verifiers: d.verifiers.map((v) => ({ kind: v.kind, id: v.id })) },
  };
}

function sameRule(a: VerificationRule, b: { mode: VerificationMode | null; reviewIntervalDays: number | null; verifiers: readonly Verifier[] }) {
  if (a.mode !== b.mode || a.reviewIntervalDays !== b.reviewIntervalDays) return false;
  const ka = a.verifiers.map(verifierKey).sort();
  const kb = b.verifiers.map(verifierKey).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

export type Confirm = "approve" | "still_accurate" | null;

export interface SavePlan {
  /** The page rule to PUT; undefined = leave the rule as it is. */
  rule: VerificationRule | undefined;
  confirm: Confirm;
}

/** How the "I've reviewed" box confirms: approval steps approve (when allowed), else "Still accurate". */
export function confirmKind(view: NoteVerification, mode: Draft["mode"]): Confirm {
  if (mode === "approval" && view.canApprove) return "approve";
  return view.canVerify ? "still_accurate" : null;
}

/**
 * What Verify sends. A rule goes up only when it differs from what applies
 * now (the page's own rule, or what the page inherits), so opening the window
 * and confirming never pins an inherited rule onto the page.
 */
function sameDraft(a: Draft, b: Draft): boolean {
  if (a.mode !== b.mode || a.amount.trim() !== b.amount.trim() || a.unit !== b.unit) return false;
  const ka = a.verifiers.map(verifierKey).sort();
  const kb = b.verifiers.map(verifierKey).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]);
}

export function planSave(view: NoteVerification, d: Draft): { ok: true; plan: SavePlan } | { ok: false; message: string } {
  const r = draftRule(d);
  if (!r.ok) return r;
  const naming = canNameVerifiers(view);
  const page = view.pageRule;
  // Someone who may not name verifiers sends none: the server keeps an admin's list on its own.
  const compareTo = page
    ? naming
      ? page
      : { ...page, verifiers: [] }
    : { ...inheritedRule(view), verifiers: [] };
  const mine = naming ? r.rule : { ...r.rule, verifiers: [] };
  // An exempt page (Off, or no rule at all) opens on a suggested recurring check. Ticking
  // "I've reviewed" alone does not adopt it, so a confirm never puts an exempt page on a schedule;
  // a mode, interval or verifier the person changed does, and so does Save with the box unticked
  // (choosing the suggestion is then the only thing the press can mean).
  const exempt = compareTo.mode === "off" || compareTo.mode === null;
  const changed = exempt ? !d.reviewed || !sameDraft(d, initialDraft(view)) : !sameRule(mine, compareTo);
  const rule = changed && view.canEditRule ? mine : undefined;
  const confirm = d.reviewed ? confirmKind(view, d.mode) : null;
  if (rule === undefined && confirm === null) {
    return { ok: false, message: changed ? "You can't change how this page is verified." : "Nothing to save." };
  }
  return { ok: true, plan: { rule, confirm } };
}

export function primaryLabel(d: Draft): string {
  return d.reviewed ? "Verify" : "Save";
}

/** The checkbox's words: approving when approval steps approve, confirming otherwise. */
export function reviewedLabel(view: NoteVerification, mode: Draft["mode"]): string {
  return confirmKind(view, mode) === "approve"
    ? "I've reviewed this page and approve this version"
    : "I've reviewed this page and it's accurate";
}

// ---- The banner, permissions, and the due line ---------------------------------------

export interface Banner {
  text: string;
  /** "Use type default" (or the folder's) clears the page rule. */
  action: string | null;
}

export function bannerFor(view: NoteVerification, knownTypes: readonly string[] = []): Banner {
  const t = view.typeRule;
  const inherited = t
    ? `The ${typeLabel(t.type, knownTypes)} default is ${t.mode === "off" ? "off" : MODE_LABEL[t.mode].toLowerCase()}${
        t.reviewIntervalDays !== null ? `, every ${everyLabel(t.reviewIntervalDays)}` : ""
      }.`
    : null;
  if (view.pageRule) {
    return {
      text: inherited ? `Custom for this page. ${inherited}` : "Custom for this page. Without it, the page follows its folder or the workspace default.",
      action: view.canEditRule && !(view.pageRule.adminSet && !view.canTurnOff) ? (t ? "Use type default" : "Use the default") : null,
    };
  }
  const e = view.effective;
  if (t) return { text: `This page follows its type. ${inherited}`, action: null };
  if (!e || e.mode === null) return { text: "No rule covers this page yet. Choose one below.", action: null };
  if (e.mode === "off") return { text: "This page's folder is exempt from checks.", action: null };
  const from = e.source === "folder" ? "its folder's rule" : "the workspace default";
  return {
    text: `This page follows ${from}: ${MODE_LABEL[e.mode].toLowerCase()}${e.reviewIntervalDays !== null ? `, every ${everyLabel(e.reviewIntervalDays)}` : ""}.`,
    action: null,
  };
}

/** Only owners and admins name a page's verifiers; the server refuses anyone else. */
export function canNameVerifiers(view: NoteVerification): boolean {
  return view.canEditRule && view.canTurnOff;
}

/** Why the rule controls are locked, in plain words, or null when they are not. */
export function ruleLockReason(view: NoteVerification): string | null {
  if (!view.governed) return "Verification isn't on for this workspace. An owner or admin can turn it on in Settings → Verification.";
  if (!view.canEditRule) return "Only a workspace owner or admin, or the page's author, can change how it is verified.";
  return null;
}

export function verifierLockReason(view: NoteVerification): string | null {
  if (canNameVerifiers(view)) return null;
  if (!view.canEditRule) return null;
  return "Only a workspace owner or admin can name verifiers. You can make the check stricter.";
}

/** "Next due Mar 8." from today when confirming now, else from the last check. */
export function nextDueText(view: NoteVerification, d: Draft, now: number): string | null {
  const r = parseInterval(d.amount, d.unit);
  if (!r.ok || r.days === null) return d.mode === "approval" ? "No scheduled re-check. Each edit waits for approval." : null;
  const base = d.reviewed ? now : view.effective?.lastReviewedAt ? Date.parse(view.effective.lastReviewedAt) : null;
  if (base === null || Number.isNaN(base)) return `Due ${everyLabel(r.days)} after its first check.`;
  return `Next due ${shortDate(new Date(base + r.days * DAY).toISOString(), now)}. It shows in the verifiers' Needs review inbox.`;
}

/** The lifecycle buttons this person can use now. */
export function lifecycleActions(view: NoteVerification, canEdit: boolean): { action: LifecycleAction; label: string }[] {
  if (!view.governed) return [];
  const out: { action: LifecycleAction; label: string }[] = [];
  const state = view.lifecycle?.state ?? null;
  if (state === "obsolete") {
    if (view.canRetire) out.push({ action: "restore", label: "Restore" });
    return out;
  }
  if (state === "in_review") out.push({ action: "withdraw", label: "Withdraw review request" });
  else if (canEdit && view.effective?.mode === "approval") out.push({ action: "request_review", label: "Ask for a review" });
  if (view.canRetire) out.push({ action: "obsolete", label: "Mark obsolete" });
  return out;
}

// ---- The picker ------------------------------------------------------------------------

export interface PickOption {
  verifier: NamedVerifier;
  label: string;
  detail: string;
}

/**
 * People and groups that can still be added, matching `query` (name or
 * email), groups first. A person's detail is their department when they are
 * in one, else their email.
 */
export function pickOptions(
  members: readonly { userId: string; name: string; email: string }[],
  groups: readonly { id: string; name: string; kind: "group" | "department"; members: string[] }[],
  chosen: readonly Verifier[],
  query: string,
): PickOption[] {
  const taken = new Set(chosen.map(verifierKey));
  const q = query.trim().toLowerCase();
  const hit = (...s: string[]) => q === "" || s.some((x) => x.toLowerCase().includes(q));
  const dept = new Map<string, string>();
  for (const g of groups) if (g.kind === "department") for (const m of g.members) dept.set(m, g.name);
  const out: PickOption[] = [];
  for (const g of [...groups].sort((a, b) => a.name.localeCompare(b.name))) {
    if (taken.has(`group:${g.id}`) || !hit(g.name)) continue;
    const detail = `${g.kind === "department" ? "Department" : "Group"} · ${g.members.length} ${g.members.length === 1 ? "person" : "people"}`;
    out.push({ verifier: { kind: "group", id: g.id, name: g.name, detail }, label: g.name, detail });
  }
  for (const m of [...members].sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email))) {
    if (taken.has(`user:${m.userId}`) || !hit(m.name, m.email)) continue;
    const detail = dept.get(m.userId) ?? m.email;
    out.push({ verifier: { kind: "user", id: m.userId, name: m.name || m.email, detail }, label: m.name || m.email, detail });
  }
  return out;
}

// ---- Errors ---------------------------------------------------------------------------

/** The server's own words for a refusal (they are written for people), else a plain fallback. */
/** Thrown before an approval when no loaded view of the note exists (nothing the person has seen). */
export const PAGE_NOT_LOADED = Object.freeze({ body: { code: "page_not_loaded" } });

export function verificationErrorText(e: unknown): string {
  const status = typeof e === "object" && e !== null && "status" in e ? (e as { status: unknown }).status : null;
  const body = typeof e === "object" && e !== null && "body" in e ? (e as { body: unknown }).body : null;
  const code = typeof body === "object" && body !== null && "code" in body ? String((body as { code: unknown }).code) : null;
  const said = typeof body === "object" && body !== null && "error" in body ? (body as { error: unknown }).error : null;
  switch (code) {
    case "revision_conflict":
      return "The page changed while you were reading it. Look over the new text, then approve again.";
    case "content_not_on_server":
      return "This page hasn't finished saving to the server yet. Try again in a moment.";
    case "governance_off":
      return "Verification isn't on for this workspace yet.";
    case "page_not_loaded":
      return "Wait for the page to finish loading, then approve again.";
    case "verified_locked":
      return verifiedLockedText("open");
  }
  if (typeof said === "string" && said.trim() !== "" && (status === 400 || status === 403 || status === 409)) {
    return said.endsWith(".") ? said : `${said}.`;
  }
  if (status === 404) return "This page is gone.";
  return "Couldn't save. Try again.";
}
