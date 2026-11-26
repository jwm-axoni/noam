import { describe, expect, it } from "vitest";
import type { FactoryRequest, FactoryTrace } from "../../lib/factoryTypes";
import {
  canDecide,
  defaultRequest,
  draftBody,
  folderLabel,
  groupRequests,
  inputPairs,
  rejectPlan,
  requestTitle,
  reviewError,
  rowMeta,
  skippedLine,
  sourceLine,
  sourceTitle,
  timeline,
} from "../factoryReviewModel";
import { factoryHref, parseRoute } from "../routes";

const NOW = new Date("2026-11-25T14:20:00Z");
const req = (over: Partial<FactoryRequest> = {}): FactoryRequest => ({
  id: "r1",
  factoryId: "f1",
  status: "draft_ready",
  submittedBy: "u1",
  submittedVia: "ui",
  inputs: { title: "Remote work policy", audience: "All staff" },
  inputsRedacted: false,
  recipeVersion: 3,
  attemptCount: 1,
  maxAttempts: 3,
  lastError: null,
  createdAt: "2026-11-25T13:58:00Z",
  updatedAt: "2026-11-25T14:02:00Z",
  completedAt: null,
  attempts: [],
  ...over,
});
const names = (id: string | null) => (id === "u1" ? "Sam Lee" : "Dana Reyes");

describe("the request list", () => {
  it("groups to review, in progress (failed included) and done", () => {
    const g = groupRequests([
      req({ id: "a", status: "approved" }),
      req({ id: "b", status: "draft_ready" }),
      req({ id: "c", status: "failed" }),
      req({ id: "d", status: "running" }),
      req({ id: "e", status: "rejected" }),
    ]);
    expect(g.map((x) => [x.group, x.rows.map((r) => r.id)])).toEqual([
      ["review", ["b"]],
      ["progress", ["c", "d"]],
      ["done", ["a", "e"]],
    ]);
  });
  it("names a request by its title input, else the factory and day", () => {
    expect(requestTitle(req(), "Policy draft")).toBe("Remote work policy");
    expect(requestTitle(req({ inputs: {} }), "Policy draft")).toBe("Policy draft 2026-11-25");
  });
  it("reads each row's second line", () => {
    expect(rowMeta(req(), names, NOW)).toEqual({ text: "Sam Lee · 18 min ago", tone: "plain", retry: false });
    expect(rowMeta(req({ submittedVia: "mcp" }), names, NOW).text).toBe("Sam Lee · MCP · 18 min ago");
    expect(rowMeta(req({ status: "failed", attemptCount: 3 }), names, NOW)).toMatchObject({ text: "Failed · 3 of 3 tries", retry: true });
    expect(rowMeta(req({ status: "running", attempts: [{ attemptNumber: 1, recipeVersion: 3, status: "running", step: "claimed", skippedSources: 0, error: null, startedAt: null, finishedAt: null }] }), names, NOW).text).toBe("Running · reading sources");
    expect(rowMeta(req({ status: "approved", completedAt: "2026-11-20T10:00:00Z" }), names, NOW).text).toBe("Approved · Nov 20");
  });
  it("opens the newest draft to review by default", () => {
    expect(defaultRequest([req({ id: "x", status: "approved" }), req({ id: "y" })])?.id).toBe("y");
    expect(defaultRequest([req({ id: "x", status: "approved" })])?.id).toBe("x");
    expect(defaultRequest([])).toBeNull();
  });
});

const trace = (over: Partial<FactoryTrace> = {}): FactoryTrace => ({
  request: req(),
  attempts: [
    { attemptNumber: 1, recipeVersion: 3, status: "abandoned", step: "sources_read", skippedSources: 0, error: "lease expired", startedAt: null, finishedAt: null, sources: [] },
    {
      attemptNumber: 2,
      recipeVersion: 3,
      status: "succeeded",
      step: "draft_written",
      skippedSources: 1,
      error: null,
      startedAt: null,
      finishedAt: null,
      sources: [{ docId: "d", revision: "r", approvalStatus: "approved", approvedRevision: "r", usedText: "approved", restricted: false }],
    },
  ],
  sources: [],
  draft: { id: "dr", attemptNumber: 2, recipeVersion: 3, revision: "rev", content: "# Remote work policy\n\n## Purpose\nText", restricted: false, createdAt: null },
  review: null,
  receipt: null,
  ...over,
});

describe("the page", () => {
  it("draws the trail: submitted, each attempt, then the review", () => {
    const steps = timeline(trace(), names, "me");
    expect(steps.map((s) => [s.label, s.state, s.detail.replace(/\d\d:\d\d/, "HH:MM")])).toEqual([
      ["Submitted", "done", "via UI, HH:MM"],
      ["Attempt 1", "failed", "abandoned: lease expired after sources read"],
      ["Attempt 2", "done", "read 1 source, wrote draft"],
      ["Your review", "todo", ""],
    ]);
    const done = timeline(trace({ review: { decision: "approve", reviewerId: "me", reason: null, createdAt: null } }), names, "me");
    expect(done[done.length - 1]).toMatchObject({ label: "Approved", detail: "by you" });
  });
  it("says what each source was and which text the draft used", () => {
    const base = { docId: "d", revision: "r", approvedRevision: null, restricted: false, relPath: "HR/Policies/Remote.md", title: "Remote" };
    expect(sourceLine({ ...base, approvalStatus: "approved", usedText: "approved" }).text).toBe("Approved · HR / Policies");
    expect(sourceLine({ ...base, approvalStatus: "draft", usedText: "approved" }).text).toBe("Edited since approval · used approved text");
    expect(sourceLine({ ...base, approvalStatus: "none", usedText: "live" }).text).toBe("Not approved · used live text");
    expect(sourceTitle({ ...base, approvalStatus: "none", usedText: "live", restricted: true })).toBe("A source you can't open");
    expect(folderLabel("Root.md")).toBe("Workspace root");
  });
  it("counts what the owner could not read", () => {
    expect(skippedLine(trace())).toBe("1 match skipped: the owner cannot read it.");
  });
  it("drops a leading heading that repeats the title", () => {
    expect(draftBody("# Remote work policy\n\n## Purpose\nText", "Remote work policy")).toBe("## Purpose\nText");
    expect(draftBody("# Other\nText", "Remote work policy")).toBe("# Other\nText");
  });
  it("lists inputs without the title", () => {
    expect(inputPairs(req())).toEqual(["audience: All staff"]);
    expect(inputPairs(req({ inputsRedacted: true, inputs: {} }))).toEqual(["some inputs hidden"]);
  });
  it("offers a decision only on a readable draft to a reviewer", () => {
    expect(canDecide(trace(), true)).toBe(true);
    expect(canDecide(trace(), false)).toBe(false);
    expect(canDecide(trace({ draft: { ...trace().draft!, restricted: true, content: null } }), true)).toBe(false);
    expect(canDecide(trace({ request: req({ status: "approved" }) }), true)).toBe(false);
  });
  it("needs a reason to keep an eval case", () => {
    expect(rejectPlan("  ", true)).toMatchObject({ ok: false });
    expect(rejectPlan("  ", false)).toEqual({ ok: true, reason: null, saveCase: false });
    expect(rejectPlan(" Name the limit ", true)).toEqual({ ok: true, reason: "Name the limit", saveCase: true });
  });
  it("says why a review was refused", () => {
    expect(reviewError({ status: 409, body: { code: "revision_conflict" } })).toMatch(/changed while you were reading/);
    expect(reviewError({ status: 409, body: { code: "already_reviewed" } })).toMatch(/already reviewed/);
  });
});

describe("routes", () => {
  it("parses a factory and a request", () => {
    expect(parseRoute("/v/acme/factories/f1")).toEqual({ kind: "factory", vault: "acme", factoryId: "f1", requestId: null });
    expect(parseRoute("/v/acme/factories/f1/r/r9")).toEqual({ kind: "factory", vault: "acme", factoryId: "f1", requestId: "r9" });
    expect(parseRoute("/v/acme/factories/f1/r")).toEqual({ kind: "unknown" });
    expect(factoryHref("acme", "f 1", "r9")).toBe("/v/acme/factories/f%201/r/r9");
  });
});
