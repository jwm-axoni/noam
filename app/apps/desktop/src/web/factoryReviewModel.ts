// Factory review (picked option B, "Draft as a document"): every decision the
// page makes, pure. The sidebar lists a factory's requests in three groups,
// the page shows one request's draft as a document with its trail and its
// sources, and the footer approves (publish) or rejects (optionally keeping
// the draft as an eval case). Nothing here decides what anyone can read: the
// server already withholds a draft or a source the viewer can't open.

import type { FactoryAttempt, FactoryRequest, FactorySource, FactoryTrace } from "../lib/factoryTypes";

export type RequestGroup = "review" | "progress" | "done";

export function requestGroup(r: Pick<FactoryRequest, "status">): RequestGroup {
  if (r.status === "draft_ready") return "review";
  if (r.status === "queued" || r.status === "running" || r.status === "failed") return "progress";
  return "done";
}

export const GROUP_LABEL: Record<RequestGroup, string> = { review: "To review", progress: "In progress", done: "Done" };

/** Groups in page order, each newest first (the server already sends newest first). */
export function groupRequests<T extends Pick<FactoryRequest, "status">>(rows: readonly T[]): { group: RequestGroup; rows: T[] }[] {
  const out: Record<RequestGroup, T[]> = { review: [], progress: [], done: [] };
  for (const r of rows) out[requestGroup(r)].push(r);
  return (["review", "progress", "done"] as const).map((group) => ({ group, rows: out[group] }));
}

function dateOf(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A request's name: its `title` input, else the factory and the day it was asked for. */
export function requestTitle(r: Pick<FactoryRequest, "inputs" | "createdAt">, factoryName: string): string {
  const t = r.inputs?.title?.trim();
  if (t) return t;
  const d = dateOf(r.createdAt);
  return d ? `${factoryName} ${d.toISOString().slice(0, 10)}` : factoryName;
}

const VIA: Record<string, string | null> = { ui: null, mcp: "MCP", api: "API", trigger: "Scheduled" };

export function viaLabel(via: string): string | null {
  return VIA[via] ?? null;
}

export function ago(iso: string | null | undefined, now: Date): string {
  const d = dateOf(iso);
  if (!d) return "";
  const min = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  if (h < 48) return "yesterday";
  return shortDay(d);
}

export function shortDay(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function clock(iso: string | null | undefined): string {
  const d = dateOf(iso);
  return d ? d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "";
}

function lastAttempt(r: Pick<FactoryRequest, "attempts">): FactoryAttempt | undefined {
  return r.attempts?.[r.attempts.length - 1];
}

/** The sidebar row's second line and whether it offers Retry. */
export function rowMeta(
  r: FactoryRequest,
  name: (userId: string | null) => string,
  now: Date,
): { text: string; tone: "plain" | "running" | "failed"; retry: boolean } {
  const who = r.submittedVia === "trigger" ? "Scheduled" : name(r.submittedBy);
  switch (r.status) {
    case "draft_ready": {
      const via = r.submittedVia === "trigger" ? null : viaLabel(r.submittedVia);
      return { text: [who, via, ago(r.updatedAt ?? r.createdAt, now)].filter(Boolean).join(" · "), tone: "plain", retry: false };
    }
    case "queued":
      return { text: "Queued", tone: "running", retry: false };
    case "running": {
      const step = lastAttempt(r)?.step;
      return { text: `Running · ${step === "sources_read" ? "writing the draft" : "reading sources"}`, tone: "running", retry: false };
    }
    case "failed":
      return { text: `Failed · ${r.attemptCount} of ${r.maxAttempts} tries`, tone: "failed", retry: true };
    case "approved":
    case "rejected":
    case "cancelled": {
      const d = dateOf(r.completedAt ?? r.updatedAt);
      const word = r.status === "approved" ? "Approved" : r.status === "rejected" ? "Rejected" : "Cancelled";
      return { text: d ? `${word} · ${shortDay(d)}` : word, tone: "plain", retry: false };
    }
  }
}

export const STATUS_PILL: Record<string, { text: string; tone: "review" | "approved" | "stale" | "draft" }> = {
  draft_ready: { text: "Draft ready", tone: "review" },
  queued: { text: "Queued", tone: "draft" },
  running: { text: "Running", tone: "draft" },
  failed: { text: "Failed", tone: "stale" },
  approved: { text: "Approved", tone: "approved" },
  rejected: { text: "Rejected", tone: "stale" },
  cancelled: { text: "Cancelled", tone: "draft" },
};

export type TimelineStep = { key: string; state: "done" | "failed" | "current" | "todo"; label: string; detail: string; number?: number };

function attemptStep(a: FactoryAttempt & { sources?: FactorySource[] }, isLast: boolean): TimelineStep {
  const n = a.attemptNumber;
  const label = `Attempt ${n}`;
  if (a.status === "succeeded") {
    const count = a.sources?.length ?? 0;
    return { key: `a${n}`, state: "done", number: n, label, detail: `read ${count} ${count === 1 ? "source" : "sources"}, wrote draft` };
  }
  if (a.status === "running") {
    return { key: `a${n}`, state: "current", number: n, label, detail: a.step === "sources_read" ? "writing the draft" : "reading sources" };
  }
  if (a.status === "paused") return { key: `a${n}`, state: isLast ? "current" : "failed", number: n, label, detail: "paused with the automation" };
  const where = a.step === "sources_read" ? " after sources read" : "";
  const why = a.error === "lease expired" || !a.error ? `lease expired${where}` : a.error;
  return { key: `a${n}`, state: "failed", number: n, label, detail: `${a.status === "abandoned" ? "abandoned" : "failed"}: ${why}` };
}

/** Submitted → each attempt → the review, as the trail above the draft shows it. */
export function timeline(t: FactoryTrace, name: (userId: string | null) => string, viewerId: string): TimelineStep[] {
  const r = t.request;
  const via = viaLabel(r.submittedVia) ?? "UI";
  const steps: TimelineStep[] = [
    { key: "submitted", state: "done", label: "Submitted", detail: [`via ${via}`, clock(r.createdAt)].filter(Boolean).join(", ") },
  ];
  t.attempts.forEach((a, i) => steps.push(attemptStep(a, i === t.attempts.length - 1)));
  if (t.review) {
    const by = t.review.reviewerId === viewerId ? "you" : name(t.review.reviewerId);
    steps.push({
      key: "review",
      state: t.review.decision === "approve" ? "done" : "failed",
      label: t.review.decision === "approve" ? "Approved" : "Rejected",
      detail: `by ${by}${t.review.createdAt ? `, ${clock(t.review.createdAt)}` : ""}`,
    });
  } else if (r.status === "draft_ready") {
    steps.push({ key: "review", state: "todo", label: "Your review", detail: "" });
  } else if (r.status === "failed") {
    steps.push({ key: "review", state: "failed", label: "Stopped", detail: r.lastError ?? "no attempts left" });
  }
  return steps;
}

/** `HR/Policies/Remote work.md` → `HR / Policies`; a root note → `Vault root`. */
export function folderLabel(relPath: string | undefined): string {
  if (!relPath) return "";
  const parts = relPath.split("/").slice(0, -1);
  return parts.length ? parts.join(" / ") : "Workspace root";
}

export function sourceTitle(s: FactorySource): string {
  if (s.restricted) return "A source you can't open";
  return s.title?.trim() || (s.relPath?.split("/").pop() ?? "").replace(/\.md$/i, "") || "Untitled";
}

/** The source's status line: what it was, and which text the draft used. */
export function sourceLine(s: FactorySource): { text: string; tone: "approved" | "drift" | "plain" } {
  if (s.restricted) return { text: "Hidden from you · the automation owner can read it", tone: "plain" };
  if (s.approvalStatus === "approved") return { text: `Approved · ${folderLabel(s.relPath)}`, tone: "approved" };
  if (s.approvalStatus === "draft") {
    return { text: `Edited since approval · used ${s.usedText === "approved" ? "approved" : "live"} text`, tone: "drift" };
  }
  return { text: `Not approved · used ${s.usedText === "approved" ? "approved" : "live"} text`, tone: "plain" };
}

/** "1 match skipped: the owner cannot read it." for the draft's attempt, else null. */
export function skippedLine(t: FactoryTrace): string | null {
  const a = t.draft ? t.attempts.find((x) => x.attemptNumber === t.draft!.attemptNumber) : t.attempts[t.attempts.length - 1];
  const n = a?.skippedSources ?? 0;
  if (n <= 0) return null;
  return n === 1 ? "1 match skipped: the owner cannot read it." : `${n} matches skipped: the owner cannot read them.`;
}

/** The draft as shown under the page title: a leading `# Title` that repeats it is dropped. */
export function draftBody(content: string, title: string): string {
  const m = /^\s*#\s+([^\n]*)\n?/.exec(content);
  if (m && m[1].trim().toLowerCase() === title.trim().toLowerCase()) return content.slice(m[0].length).replace(/^\s*\n/, "");
  return content;
}

/** Inputs as "key: value" pairs, title left out (it is the page title). */
export function inputPairs(r: Pick<FactoryRequest, "inputs" | "inputsRedacted">): string[] {
  const pairs = Object.entries(r.inputs ?? {})
    .filter(([k]) => k !== "title")
    .map(([k, v]) => `${k}: ${v}`);
  if (r.inputsRedacted) pairs.push("some inputs hidden");
  return pairs;
}

/** Whether the footer's Approve / Reject applies to this trace for this viewer. */
export function canDecide(t: FactoryTrace, canReview: boolean): boolean {
  return canReview && t.request.status === "draft_ready" && !!t.draft && !t.draft.restricted && t.draft.content !== null;
}

/** A reject that keeps an eval case needs a reason: the case checks the next draft against it. */
export function rejectPlan(reason: string, saveCase: boolean): { ok: true; reason: string | null; saveCase: boolean } | { ok: false; message: string } {
  const r = reason.trim();
  if (saveCase && !r) return { ok: false, message: "Say what should change, so the eval case can check the next draft." };
  return { ok: true, reason: r || null, saveCase };
}

/** The server's refusal of a review, in plain words. */
export function reviewError(e: unknown): string {
  const err = e as { status?: number; body?: { code?: string } } | null;
  const code = err?.body?.code;
  if (code === "revision_conflict") return "The draft changed while you were reading it. It has been reloaded; look again before deciding.";
  if (code === "already_reviewed") return "Someone already reviewed this draft.";
  if (code === "sources_restricted") return "You can't open every source behind this draft, so you can't review it.";
  if (code === "no_write_access" || err?.status === 403) return "You can't publish into this automation's output folder.";
  return "Couldn't save your review. Try again.";
}

/** The request to open when a factory is opened with none named: the newest to review, else the newest. */
export function defaultRequest(rows: readonly FactoryRequest[]): FactoryRequest | null {
  return rows.find((r) => r.status === "draft_ready") ?? rows[0] ?? null;
}
