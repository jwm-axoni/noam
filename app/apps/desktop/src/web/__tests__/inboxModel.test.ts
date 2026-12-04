import { describe, expect, it } from "vitest";
import type { NeedsReviewItem, ToSortItem, ToSortList } from "../../lib/reviewTypes";
import {
  approveErrorText,
  daysAgo,
  emptyText,
  inboxOpensAsSheet,
  inboxTabStep,
  phoneMenuPlace,
  quietReason,
  quietRowTitle,
  fileErrorText,
  inboxBadge,
  inboxCounts,
  inboxRows,
  loadErrorText,
  reviewByLine,
  reviewStrip,
  reviewSummary,
  rowTitle,
  rowWhen,
  suggestionWords,
  typeChoices,
  withoutSort,
  withType,
} from "../inboxModel";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const sortItem = (docId: string, minutes: number, extra: Partial<ToSortItem> = {}): ToSortItem => ({
  docId,
  vaultId: "v",
  relPath: `Notes/${docId}.md`,
  excerpt: "Start of the page.",
  createdAt: ago(minutes),
  by: { kind: "you" },
  suggestion: null,
  ...extra,
});

const reviewItem = (docId: string, state: string, extra: Partial<NeedsReviewItem> = {}): NeedsReviewItem => ({
  docId,
  vaultId: "v",
  title: docId,
  relPath: `HR/${docId}.md`,
  state,
  reasons: [],
  since: null,
  lastReviewedAt: null,
  reviewDueAt: null,
  ...extra,
});

const list = (items: ToSortItem[], types: string[] = []): ToSortList => ({ items, total: items.length, truncated: false, types });

describe("the Inbox's rows", () => {
  const sort = [sortItem("call", 10), sortItem("idea", 60 * 30)];
  const review = [
    reviewItem("expense", "in_review", { canApprove: true, request: { by: "Priya Nair", at: ago(120), message: null } }),
    reviewItem("old", "overdue", { since: ago(60 * 24 * 40) }),
    reviewItem("drifted", "stale", { since: ago(5) }),
  ];

  it("shows each chip its own list, in the server's order", () => {
    expect(inboxRows(sort, review, "sort").map((r) => r.item.docId)).toEqual(["call", "idea"]);
    expect(inboxRows(sort, review, "approve").map((r) => r.item.docId)).toEqual(["expense", "old", "drifted"]);
  });

  it("shows All as what is new, newest first, then what is only due a check", () => {
    expect(inboxRows(sort, review, "all").map((r) => `${r.kind}:${r.item.docId}`)).toEqual([
      "sort:call",
      "review:expense",
      "sort:idea",
      "review:old",
      "review:drifted",
    ]);
  });

  it("draws a page that is in both lists once, as its approval", () => {
    const both = [...sort, sortItem("expense", 200)];
    const rows = inboxRows(both, review, "all");
    expect(rows.filter((r) => r.item.docId === "expense").map((r) => r.kind)).toEqual(["review"]);
    expect(inboxCounts(list(both), { items: review, total: 3 })).toEqual({ all: 5, sort: 3, approve: 3 });
  });

  it("counts the chips", () => {
    expect(inboxCounts(list(sort), { items: review, total: 3 })).toEqual({ all: 5, sort: 2, approve: 3 });
    expect(inboxCounts(null, null)).toEqual({ all: 0, sort: 0, approve: 0 });
  });

  it("puts the To approve count on the sidebar, never the pages to sort", () => {
    expect(inboxBadge(null)).toBeNull();
    expect(inboxBadge(3)).toBe(inboxCounts(list(sort), { items: review, total: 3 }).approve);
    expect(inboxBadge(0)).toBe(0);
  });

  it("names a row by its file and says how long ago", () => {
    const rows = inboxRows(sort, review, "all");
    expect(rowTitle(rows[0])).toBe("call");
    expect(rowWhen(rows[0], NOW)).toBe("10m ago");
    expect(rowWhen(rows[1], NOW)).toBe("2h ago");
  });
});

describe("a page to sort", () => {
  it("says what it looks like, with the right article", () => {
    expect(suggestionWords({ type: "Meeting", why: "properties" })).toEqual({ lead: "Looks like a", type: "Meeting" });
    expect(suggestionWords({ type: "Invoice", why: "name" })).toEqual({ lead: "Looks like an", type: "Invoice" });
    expect(suggestionWords({ type: "doc", why: "tag" })).toEqual({ lead: "Looks like a", type: "Doc" });
    expect(suggestionWords(null)).toBeNull();
  });

  it("offers the suggested type first and each type once", () => {
    expect(typeChoices(["Doc", "Meeting", "meeting", " "], "Meeting")).toEqual(["Meeting", "Doc"]);
    expect(typeChoices(["Doc", "Policy"], null)).toEqual(["Doc", "Policy"]);
  });

  it("leaves the list once filed, and its new type joins the menu", () => {
    const l = list([sortItem("a", 1), sortItem("b", 2)], ["Doc"]);
    expect(withoutSort(l, "a")).toMatchObject({ total: 1, items: [{ docId: "b" }] });
    expect(withoutSort(l, "zz")).toBe(l);
    expect(withType(l, "doc")).toBe(l);
    expect(withType(l, "Recipe").types).toEqual(["Doc", "Recipe"]);
  });

  it("puts a refusal in plain words", () => {
    expect(fileErrorText({ status: 409, body: { code: "content_not_on_server" } })).toMatch(/hasn't reached the server/);
    expect(fileErrorText({ status: 409, body: { code: "unsupported_frontmatter" } })).toMatch(/set its type there/);
    expect(fileErrorText({ status: 403 })).toMatch(/can't change it/);
    expect(fileErrorText({ status: 404 })).toBe("This page is gone.");
  });
});

describe("a page to approve", () => {
  it("waits on someone who may approve it, and is only in review for everyone else", () => {
    expect(reviewStrip(reviewItem("a", "in_review", { canApprove: true }), NOW)).toEqual({ kind: "waiting" });
    expect(reviewStrip(reviewItem("a", "in_review", { canApprove: false }), NOW)).toEqual({ kind: "in_review" });
    expect(reviewStrip(reviewItem("a", "in_review"), NOW)).toEqual({ kind: "in_review" });
    expect(reviewStrip(reviewItem("a", "overdue"), NOW)).toEqual({ kind: "check", pill: { label: "Overdue", tone: "overdue" } });
  });

  it("waits on you while its request stands, whatever else is wrong with it", () => {
    const drifted = reviewItem("a", "stale", { canApprove: true, reasons: ["approval_drift", "in_review"], request: { by: "Priya Nair", at: ago(5), message: null } });
    expect(reviewStrip(drifted, NOW)).toEqual({ kind: "waiting" });
    expect(reviewSummary(drifted, NOW)).toBe("Priya Nair sent this for approval.");
    const rows = inboxRows([], [reviewItem("old", "overdue"), drifted], "approve");
    expect(rows.map((r) => r.item.docId)).toEqual(["a", "old"]);
  });

  it("says who renamed it and from what, for a page a rename sent back", () => {
    const renamed = reviewItem("a", "in_review", {
      request: { by: "Mark Kim", at: ago(5), message: "Renamed after it was verified", renamedFrom: "HR/Your first week.md" },
    });
    expect(reviewSummary(renamed, NOW)).toBe("Mark Kim renamed it from Your first week.");
    expect(reviewByLine(renamed)).toBeNull();
    // The owner the rule routes to confirms it, though they may not approve versions.
    expect(reviewStrip({ ...renamed, canApprove: false, canConfirm: true, mode: "recurring" }, NOW)).toEqual({ kind: "waiting", stillAccurate: true });
    expect(reviewStrip({ ...renamed, canApprove: true, canConfirm: false, mode: "recurring" }, NOW)).toEqual({ kind: "in_review" });
    expect(reviewStrip({ ...renamed, canApprove: true, mode: "approval" }, NOW)).toEqual({ kind: "waiting" });
    // An older server says nothing about confirming: the approvals gate as before.
    expect(reviewStrip({ ...renamed, canApprove: false, mode: "recurring" }, NOW)).toEqual({ kind: "in_review" });
  });

  it("says who sent it, and what they said", () => {
    const sent = reviewItem("a", "in_review", { request: { by: "Priya Nair", at: ago(5), message: null } });
    expect(reviewSummary(sent, NOW)).toBe("Priya Nair sent this for approval.");
    expect(reviewByLine(sent)).toBe("Priya Nair");
    const said = reviewItem("a", "in_review", { request: { by: "Priya Nair", at: ago(5), message: " New limits " } });
    expect(reviewSummary(said, NOW)).toBe("Priya Nair sent this for approval: “New limits”");
    expect(reviewSummary(reviewItem("a", "in_review"), NOW)).toBe("Someone sent this for approval.");
  });

  it("says why any other page is here", () => {
    const stale = reviewItem("a", "stale", { reasons: ["approval_drift"], team: "HR", mode: "approval" });
    expect(reviewSummary(stale, NOW)).toBe("The page changed after it was approved, and nobody has re-approved it.");
    expect(reviewByLine(stale)).toBe("HR · Approval steps");
  });

  it("puts a refused approval in plain words", () => {
    expect(approveErrorText({ status: 409, body: { code: "revision_conflict" } })).toMatch(/changed just now/);
    expect(approveErrorText({ status: 403 })).toBe("You can't approve this page.");
  });
});

describe("the quiet column (Serenity)", () => {
  const line = (row: Parameters<typeof quietReason>[0]) =>
    quietReason(row, NOW)
      .map((p) => (p.strong ? `**${p.text}**` : p.struck ? `~~${p.text}~~` : p.text))
      .join("");
  const sortRow = (item: ToSortItem) => ({ kind: "sort" as const, key: `s:${item.docId}`, item });
  const reviewRow = (item: NeedsReviewItem) => ({ kind: "review" as const, key: `r:${item.docId}`, item });

  it("says in one line what a page to sort looks like and who made it", () => {
    expect(line(sortRow(sortItem("a", 5, { suggestion: { type: "meeting", why: "properties" } })))).toBe("Looks like a **Meeting** · You");
    expect(line(sortRow(sortItem("a", 5, { by: { kind: "agent", name: "Docs steward", color: "#000" } })))).toBe("No type yet · Docs steward via MCP");
  });

  it("names who sent a page, and says In review when it waits on someone else", () => {
    const sent = reviewItem("a", "in_review", { canApprove: true, request: { by: "Priya Nair", at: ago(5), message: null } });
    expect(line(reviewRow(sent))).toBe("**Priya Nair** sent this for approval");
    expect(line(reviewRow({ ...sent, request: { by: "Priya Nair", at: ago(5), message: " New limits " } }))).toBe("**Priya Nair** sent this for approval: “New limits”");
    expect(line(reviewRow({ ...sent, canApprove: false }))).toBe("**In review** · Priya Nair sent this for approval");
    const renamed = reviewItem("a", "in_review", { request: { by: "Mark Kim", at: ago(5), message: "x", renamedFrom: "HR/Your first week.md" } });
    expect(line(reviewRow(renamed))).toBe("**Mark Kim** renamed it from ~~Your first week~~");
  });

  it("says a page's state and when it was last checked", () => {
    const overdue = reviewItem("a", "overdue", { lastReviewedAt: new Date(NOW - 200 * 86_400_000).toISOString() });
    expect(line(reviewRow(overdue))).toBe("**Overdue** · last checked 200 days ago");
    // Never checked: its first reason says why it is here.
    expect(line(reviewRow(reviewItem("a", "unapproved", { reasons: ["unapproved"] })))).toBe("**Not approved** · it's in a managed space and hasn't been approved yet");
    expect(line(reviewRow(reviewItem("a", "stale", { reasons: ["approval_drift", "review_due"] })))).toBe(
      "**Stale** · the page changed after it was approved, and nobody has re-approved it",
    );
    expect(line(reviewRow(reviewItem("a", "due")))).toBe("**Due soon** · it's due for a check");
    expect(daysAgo(ago(30), NOW)).toBe("today");
    expect(daysAgo(new Date(NOW - 86_400_000).toISOString(), NOW)).toBe("yesterday");
    expect(daysAgo(null, NOW)).toBeNull();
  });

  it("keeps what the old row said in the row's tooltip", () => {
    expect(quietRowTitle(sortRow(sortItem("a", 5)), NOW)).toBe("Start of the page. · You");
    const stale = reviewItem("a", "stale", { reasons: ["approval_drift"], team: "HR", mode: "approval" });
    expect(quietRowTitle(reviewRow(stale), NOW)).toBe("The page changed after it was approved, and nobody has re-approved it. · HR · Approval steps");
  });

  it("walks its tabs with the arrow keys, round the ends", () => {
    expect(inboxTabStep("all", "ArrowRight")).toBe("sort");
    expect(inboxTabStep("approve", "ArrowRight")).toBe("all");
    expect(inboxTabStep("all", "ArrowLeft")).toBe("approve");
    expect(inboxTabStep("sort", "Home")).toBe("all");
    expect(inboxTabStep("sort", "End")).toBe("approve");
    expect(inboxTabStep("sort", "Enter")).toBeNull();
  });

  it("opens as a sheet over the open page on a phone, and only there", () => {
    expect(inboxOpensAsSheet({ quiet: true, phone: true, onNote: true })).toBe(true);
    expect(inboxOpensAsSheet({ quiet: true, phone: true, onNote: false })).toBe(false);
    expect(inboxOpensAsSheet({ quiet: true, phone: false, onNote: true })).toBe(false);
    expect(inboxOpensAsSheet({ quiet: false, phone: true, onNote: true })).toBe(false);
  });
});

describe("an empty chip", () => {
  it("says so", () => {
    expect(emptyText("all", { all: 0, sort: 0, approve: 0 })).toBe("You're all caught up.");
    expect(emptyText("sort", { all: 2, sort: 0, approve: 2 })).toBe("Nothing to sort.");
    expect(emptyText("approve", { all: 2, sort: 2, approve: 0 })).toBe("Nothing waiting on you.");
  });
});

describe("a list that could not be read", () => {
  it("is never shown as an empty Inbox", () => {
    const ok = { sort: false, approve: false };
    expect(loadErrorText("all", ok)).toBeNull();
    expect(loadErrorText("approve", { sort: false, approve: true })).toMatch(/pages to approve/);
    expect(loadErrorText("sort", { sort: false, approve: true })).toBeNull();
    expect(loadErrorText("sort", { sort: true, approve: false })).toMatch(/pages to sort/);
    expect(loadErrorText("all", { sort: false, approve: true })).toMatch(/pages to approve/);
    expect(loadErrorText("all", { sort: true, approve: true })).toMatch(/your Inbox/);
  });
});

describe("phoneMenuPlace", () => {
  const view = { width: 390, height: 844 };
  const button = (top: number, left: number) => ({ top, bottom: top + 40, left, right: left + 60 });
  it("opens below a button in the upper half and above one in the lower half, never over it", () => {
    expect(phoneMenuPlace(button(180, 18), view).up).toBe(false);
    expect(phoneMenuPlace(button(780, 18), view).up).toBe(true);
    // In the middle, the side with more room: 424 px below against 380 above, then 374 below against 430 above.
    expect(phoneMenuPlace(button(380, 18), view).up).toBe(false);
    expect(phoneMenuPlace(button(430, 18), view).up).toBe(true);
  });
  it("lines up with the button's edge nearer the middle, so it stays inside the window sideways", () => {
    expect(phoneMenuPlace(button(300, 18), view).align).toBe("start");
    expect(phoneMenuPlace(button(300, 310), view).align).toBe("end");
  });
});
