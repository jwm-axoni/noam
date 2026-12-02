import { describe, expect, it } from "vitest";
import type { AskTurn } from "../askModel";
import {
  HOME_ASK_SUGGESTIONS,
  APPROVAL_LOOKUP_CAP,
  answerByline,
  answerParts,
  approvalLookups,
  bannerChrome,
  canSend,
  homeAskAvailability,
  homeAskPlaceholder,
  latestAnswerId,
  latestCitations,
  showSuggestions,
  sourceCards,
} from "../homeAskModel";

const notes = [
  { docId: "d-remote", path: "HR/Policies/Remote work.md" },
  { docId: "d-exp", path: "Finance/Expenses.md" },
  { docId: "d-laptop", path: "IT/Get a laptop.md" },
  { docId: "d-root", path: "Welcome.md" },
];
const ready = { kind: "ready" } as const;
const reply = (citations: { docId: string; title: string; approved: boolean; relPath?: string }[], answer = "ok") => ({
  answer,
  model: "m",
  citations: citations.map((c) => ({ ...c, revision: "r" })),
});

describe("availability", () => {
  it("is loading until the status answers", () => {
    expect(homeAskAvailability(null)).toEqual({ kind: "loading" });
  });
  it("blocks with a plain notice when Ask is not set up", () => {
    const a = homeAskAvailability({ configured: false, model: null, allowed: false });
    expect(a.kind).toBe("blocked");
    expect(a.kind === "blocked" && a.notice).toMatch(/isn't set up on this server/);
  });
  it("blocks when the model is not allowed", () => {
    const a = homeAskAvailability({ configured: true, model: "m", allowed: false });
    expect(a.kind === "blocked" && a.notice).toMatch(/AI rules don't allow/);
  });
  it("blocks when the status could not be read", () => {
    const a = homeAskAvailability(null, true);
    expect(a.kind === "blocked" && a.notice).toMatch(/Couldn't check/);
  });
  it("is ready when configured and allowed", () => {
    expect(homeAskAvailability({ configured: true, model: "m", allowed: true })).toEqual(ready);
  });
});

describe("sending", () => {
  const asking: AskTurn = { id: 1, question: "q", state: "asking" };
  it("needs a ready box, a question and nothing in flight", () => {
    expect(canSend(ready, "What changed?", [])).toBe(true);
    expect(canSend(ready, "   ", [])).toBe(false);
    expect(canSend({ kind: "loading" }, "q", [])).toBe(false);
    expect(canSend({ kind: "blocked", notice: "x" }, "q", [])).toBe(false);
    expect(canSend(ready, "q", [asking])).toBe(false);
  });
  it("shows suggestions only on an empty, usable box", () => {
    expect(showSuggestions(ready, [])).toBe(true);
    expect(showSuggestions(ready, [asking])).toBe(false);
    expect(showSuggestions({ kind: "blocked", notice: "x" }, [])).toBe(false);
    expect(showSuggestions({ kind: "loading" }, [])).toBe(false);
  });
  it("suggests a few generic questions that name nothing vault-specific", () => {
    expect(HOME_ASK_SUGGESTIONS.length).toBeGreaterThan(0);
    expect(HOME_ASK_SUGGESTIONS.length).toBeLessThanOrEqual(4);
    for (const s of HOME_ASK_SUGGESTIONS) expect(s.endsWith("?")).toBe(true);
  });
  it("names the vault in the placeholder", () => {
    expect(homeAskPlaceholder("Demo Vault")).toBe("Ask a question about Demo Vault…");
    expect(homeAskPlaceholder("  ")).toBe("Ask a question…");
  });
});

describe("banner chrome", () => {
  it("keeps the message and Edit home while a conversation is open; only the footnote steps aside", () => {
    expect(bannerChrome(false)).toEqual({ body: true, foot: true, edit: true });
    expect(bannerChrome(true)).toEqual({ body: true, foot: false, edit: true });
  });
});

describe("source cards", () => {
  it("numbers cards in order, shows the filename stem and its folders", () => {
    const cards = sourceCards(
      reply([
        { docId: "d-remote", title: "Remote work policy", approved: true },
        { docId: "d-exp", title: "Expenses", approved: true },
        { docId: "d-root", title: "Welcome", approved: false },
      ]).citations,
      notes,
    );
    expect(cards.map((c) => [c.n, c.title, c.place, c.badge.label])).toEqual([
      [1, "Remote work", "HR · Policies", "Approved"],
      [2, "Expenses", "Finance", "Approved"],
      [3, "Welcome", null, "Not approved"],
    ]);
    expect(cards[0].badge.tone).toBe("approved");
    expect(cards[2].badge.tone).toBe("live");
  });
  it("names a note not in the tree by its path's filename stem, never the server's title, and drops duplicates", () => {
    const cards = sourceCards(
      reply([
        { docId: "d-x", title: "Server title", relPath: "Ops/On call.md", approved: true },
        { docId: "d-x", title: "Server title", relPath: "Ops/On call.md", approved: true },
        { docId: "d-y", title: "Server title", approved: false },
      ]).citations,
      notes,
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ n: 1, title: "On call", place: "Ops" });
    // An older server sends no path: a neutral name, still not its title.
    expect(cards[1]).toMatchObject({ n: 2, title: "A note", place: null });
    // In the tree, the tree's path wins over the citation's.
    const inTree = sourceCards(reply([{ docId: "d-exp", title: "Server title", relPath: "Old/Name.md", approved: true }]).citations, notes);
    expect(inTree[0]).toMatchObject({ title: "Expenses", place: "Finance" });
  });
  it("says Approved text used once an approved note's live text has moved on", () => {
    const cites = reply([
      { docId: "d-remote", title: "R", approved: true },
      { docId: "d-exp", title: "E", approved: true },
      { docId: "d-root", title: "W", approved: false },
    ]).citations;
    const cards = sourceCards(cites, notes, { "d-remote": "draft", "d-exp": "approved", "d-root": "draft" });
    expect(cards.map((c) => [c.badge.label, c.badge.tone])).toEqual([
      ["Approved text used", "approved-text"],
      ["Approved", "approved"],
      ["Not approved", "live"],
    ]);
  });
  it("looks up only approved cards not yet asked about for this answer, capped per answer", () => {
    const many = reply(
      Array.from({ length: 12 }, (_, i) => ({ docId: `d${i}`, title: `T${i}`, approved: i !== 1 })),
    ).citations;
    const cards = sourceCards(many, []);
    const first = approvalLookups(cards, new Set());
    expect(first).not.toContain("d1");
    expect(first).toHaveLength(APPROVAL_LOOKUP_CAP);
    expect(first[0]).toBe("d0");
    // A second pass over the same answer finds no room left: the cap is per answer, not per batch.
    expect(approvalLookups(cards, new Set(first))).toEqual([]);
    // With some already asked, only the remaining room is used.
    const some = approvalLookups(cards, new Set(["d0", "d2"]));
    expect(some).toHaveLength(APPROVAL_LOOKUP_CAP - 2);
    expect(some).not.toContain("d0");
    expect(some[0]).toBe("d3");
  });
  it("the answer's byline names the helper and how many approved pages it read", () => {
    const cites = (approved: boolean[]) =>
      sourceCards(reply(approved.map((a, i) => ({ docId: `d${i}`, title: `T${i}`, approved: a }))).citations, []);
    expect(answerByline("Peekaboo", cites([true]))).toBe("Peekaboo · from 1 approved page");
    expect(answerByline("Peekaboo", cites([true, true]))).toBe("Peekaboo · from 2 approved pages");
    expect(answerByline("Pip", cites([false]))).toBe("Pip · from 1 page");
    expect(answerByline("Pip", cites([true, false, false]))).toBe("Pip · from 3 pages, 1 approved");
    // "Approved text used" is still approved text.
    expect(answerByline("Pip", sourceCards(reply([{ docId: "d-exp", title: "E", approved: true }]).citations, notes, { "d-exp": "draft" }))).toBe(
      "Pip · from 1 approved page",
    );
    expect(answerByline("Pip", [])).toBeNull();
  });
});

describe("answer parts", () => {
  it("draws bold and opens wikilinks, with no source numbers in the text (the owner's pick)", () => {
    const parts = answerParts("The stipend is **$600 a year**. See [[Expenses]] and [[Get a laptop|the laptop page]].", notes);
    expect(parts).toEqual([
      { kind: "text", text: "The stipend is ", bold: false },
      { kind: "text", text: "$600 a year", bold: true },
      { kind: "text", text: ". See ", bold: false },
      { kind: "link", label: "Expenses", docId: "d-exp" },
      { kind: "text", text: " and ", bold: false },
      { kind: "link", label: "the laptop page", docId: "d-laptop" },
      { kind: "text", text: ".", bold: false },
    ]);
  });
  it("leaves a link to no known note as plain text", () => {
    expect(answerParts("[[Nowhere]]", notes)).toEqual([{ kind: "link", label: "Nowhere", docId: null }]);
  });
  it("treats any other markup as text", () => {
    expect(answerParts("<b>x</b> [y](javascript:z)", notes)).toEqual([
      { kind: "text", text: "<b>x</b> [y](javascript:z)", bold: false },
    ]);
  });
});

describe("latest citations", () => {
  it("are the newest answered turn's, past a failed or pending one", () => {
    const turns: AskTurn[] = [
      { id: 1, question: "a", state: "answered", reply: reply([{ docId: "d-exp", title: "E", approved: true }]) },
      { id: 2, question: "b", state: "answered", reply: reply([{ docId: "d-remote", title: "R", approved: true }]) },
      { id: 3, question: "c", state: "failed", error: "x" },
      { id: 4, question: "d", state: "asking" },
    ];
    expect(latestCitations(turns).map((c) => c.docId)).toEqual(["d-remote"]);
    expect(latestCitations([])).toEqual([]);
    // The answer whose sources show, which is what approval look-ups are scoped to.
    expect(latestAnswerId(turns)).toBe(2);
    expect(latestAnswerId([])).toBeNull();
  });
});
