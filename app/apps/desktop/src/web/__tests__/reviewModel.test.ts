import { describe, expect, it } from "vitest";
import type { NeedsReviewItem } from "../../lib/reviewTypes";
import {
  chipCount,
  filterItems,
  folderCrumb,
  itemTeam,
  nextSelection,
  previewMeta,
  reasonLines,
  reviewErrorText,
  shortDate,
  statePill,
  withoutItem,
} from "../reviewModel";

const NOW = Date.parse("2026-11-25T18:00:00Z");

const item = (over: Partial<NeedsReviewItem> = {}): NeedsReviewItem => ({
  docId: "d1",
  vaultId: "v1",
  title: "On-call rota",
  relPath: "Engineering/Runbooks/On-call rota.md",
  state: "stale",
  reasons: ["approval_drift"],
  since: "2026-11-02T10:00:00Z",
  lastReviewedAt: null,
  reviewDueAt: "2026-12-21T00:00:00Z",
  ...over,
});

const counts = { in_review: 0, overdue: 2, stale: 2, unapproved: 1, due: 2, total: 7 };

describe("dates and pills", () => {
  it("short dates add the year only outside this one", () => {
    expect(shortDate("2026-11-02T10:00:00Z", NOW)).toBe("Nov 2");
    expect(shortDate("2025-08-12T10:00:00Z", NOW)).toBe("Aug 12, 2025");
    expect(shortDate(null, NOW)).toBeNull();
    expect(shortDate("bad", NOW)).toBeNull();
  });
  it("each state gets its pill; due names its date", () => {
    expect(statePill(item({ state: "overdue" }), NOW)).toEqual({ label: "Overdue", tone: "overdue" });
    expect(statePill(item({ state: "stale" }), NOW)).toEqual({ label: "Stale", tone: "stale" });
    expect(statePill(item({ state: "unapproved" }), NOW)).toEqual({ label: "Not approved", tone: "unapproved" });
    expect(statePill(item({ state: "due", reviewDueAt: "2026-12-05T00:00:00Z" }), NOW)).toEqual({ label: "Due Dec 5", tone: "due" });
    expect(statePill(item({ state: "due", reviewDueAt: null }), NOW)).toEqual({ label: "Due soon", tone: "due" });
  });
});

describe("filters", () => {
  const items = [item({ docId: "a", state: "overdue" }), item({ docId: "b", state: "stale" }), item({ docId: "c", state: "due" })];
  it("All shows everything, a chip shows its state", () => {
    expect(filterItems(items, "all").map((i) => i.docId)).toEqual(["a", "b", "c"]);
    expect(filterItems(items, "stale").map((i) => i.docId)).toEqual(["b"]);
    expect(filterItems(items, "unapproved")).toEqual([]);
  });
  it("chip counts come from the server's counts", () => {
    expect(chipCount(counts, "all")).toBe(7);
    expect(chipCount(counts, "unapproved")).toBe(1);
  });
});

describe("where it lives", () => {
  it("breadcrumb is the folders, team the top folder unless the server says", () => {
    expect(folderCrumb("Engineering/Runbooks/On-call rota.md")).toEqual(["Engineering", "Runbooks"]);
    expect(folderCrumb("Top.md")).toEqual([]);
    expect(itemTeam(item())).toBe("Engineering");
    expect(itemTeam(item({ relPath: "Top.md" }))).toBeNull();
    expect(itemTeam(item({ team: "Platform" }))).toBe("Platform");
    expect(itemTeam(item({ team: null }))).toBeNull();
  });
});

describe("why it's here", () => {
  it("one plain sentence per reason, unknown ones skipped", () => {
    const lines = reasonLines(item({ reasons: ["approval_drift", "review_due", "mystery"] }), NOW);
    expect(lines.map((l) => l.text)).toEqual([
      "The page changed after it was approved, and nobody has re-approved it.",
      "Its review is due Dec 21.",
    ]);
  });
  it("names the last edit and the due date when known", () => {
    expect(reasonLines(item({ reasons: ["no_edit"], lastEditedAt: "2026-05-19T00:00:00Z" }), NOW)[0].text).toBe(
      "Nobody has edited it since May 19.",
    );
    expect(reasonLines(item({ reasons: ["no_edit"] }), NOW)[0].text).toBe("Nobody has edited it in a long time.");
    expect(reasonLines(item({ reasons: ["review_overdue"], reviewDueAt: "2026-11-12T00:00:00Z" }), NOW)[0].text).toBe(
      "Its review was due Nov 12.",
    );
    expect(reasonLines(item({ reasons: ["unapproved"] }), NOW)[0]).toEqual({
      icon: "shield",
      text: "It's in a managed space and hasn't been approved yet.",
    });
  });
  it("never shows an empty card", () => {
    expect(reasonLines(item({ reasons: [] }), NOW)).toHaveLength(1);
  });
});

describe("preview line", () => {
  it("since · approved by · last checked, each only when known", () => {
    expect(
      previewMeta(item({ lastReviewedAt: "2026-08-12T00:00:00Z" }), { approvedAt: "2026-09-22T00:00:00Z", approvedBy: "Maya Chen" }, NOW),
    ).toBe("since Nov 2 · approved Sep 22 by Maya Chen · last checked Aug 12");
    expect(previewMeta(item(), { approvedAt: "2026-09-22T00:00:00Z", approvedBy: null }, NOW)).toBe("since Nov 2 · approved Sep 22");
    expect(previewMeta(item({ since: null }), null, NOW)).toBe("");
  });
});

describe("after an action", () => {
  const list = [item({ docId: "a" }), item({ docId: "b" }), item({ docId: "c" })];
  it("selects the page that took its place, else the one before", () => {
    expect(nextSelection(list, "a")).toBe("b");
    expect(nextSelection(list, "c")).toBe("b");
    expect(nextSelection([list[0]], "a")).toBeNull();
    expect(nextSelection(list, "zzz")).toBe("a");
  });
  it("drops the page and its count", () => {
    const after = withoutItem({ items: [item({ docId: "a", state: "overdue" }), item({ docId: "b" })], counts }, "a");
    expect(after.items.map((i) => i.docId)).toEqual(["b"]);
    expect(after.counts).toEqual({ ...counts, overdue: 1, total: 6 });
    const same = { items: [item()], counts };
    expect(withoutItem(same, "nope")).toBe(same);
  });
  it("explains a refusal in plain words", () => {
    expect(reviewErrorText({ status: 403, body: { code: "no_write_access" } })).toMatch(/can't confirm it/);
    expect(reviewErrorText({ status: 404 })).toBe("This page is gone.");
    expect(reviewErrorText(new Error("boom"))).toBe("boom");
  });
});

describe("itemLabel", () => {
  it("is the filename stem, like the rest of the UI", async () => {
    const { itemLabel } = await import("../reviewModel");
    expect(itemLabel(item({ title: "Engineering/Runbooks/On-call rota.md" }))).toBe("On-call rota");
    expect(itemLabel(item({ relPath: "", title: "Fallback" }))).toBe("Fallback");
  });
});

describe("verification states", () => {
  it("draws an in-review pill and reason", async () => {
    const { REVIEW_CHIPS } = await import("../reviewModel");
    expect(statePill(item({ state: "in_review" }), NOW)).toEqual({ label: "In review", tone: "in_review" });
    expect(reasonLines(item({ reasons: ["in_review"] }), NOW)[0].text).toBe("Someone asked for this version to be approved.");
    expect(REVIEW_CHIPS.map((c) => c.filter)).toContain("in_review");
    expect(chipCount({ in_review: 3, overdue: 0, stale: 0, unapproved: 0, due: 0, total: 3 }, "in_review")).toBe(3);
    const { visibleChips } = await import("../reviewModel");
    expect(visibleChips(counts, "all").map((c) => c.filter)).not.toContain("in_review");
    expect(visibleChips({ ...counts, in_review: 1 }, "all").map((c) => c.filter)).toContain("in_review");
    expect(visibleChips(counts, "in_review").map((c) => c.filter)).toContain("in_review");
  });
  it("names the rule: team then mode, else mode then where it comes from", async () => {
    const { ruleLine } = await import("../reviewModel");
    expect(ruleLine(item({ mode: "approval", ruleSource: "type" }))).toBe("Engineering · Approval steps");
    expect(ruleLine(item({ relPath: "Welcome.md", mode: "recurring", ruleSource: "page" }))).toBe("Recurring check · its own rule");
    expect(ruleLine(item({ relPath: "Welcome.md", mode: "recurring" }))).toBe("Recurring check");
    expect(ruleLine(item({ mode: "off" }))).toBeNull();
    expect(ruleLine(item())).toBeNull();
  });
});
