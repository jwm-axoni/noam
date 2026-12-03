import { describe, expect, it } from "vitest";
import {
  answerSources,
  applyOps,
  applyRefusal,
  applyRefusalText,
  askErrorMessage,
  askPlaceholder,
  askWhoShown,
  withheldMessage,
  boldParts,
  historyFor,
  planAskEdits,
  quietAsk,
  statusMessage,
  suggestionDiff,
  type AskCitation,
  type AskSuggestion,
  type AskTurn,
} from "../askModel";

const note = "Claims over $1,000 need approval.\nPaid in the next payroll run.\n";

describe("planAskEdits", () => {
  it("applies edits in order, each against the text the previous left", () => {
    const ops = planAskEdits(note, [
      { type: "replace", find: "$1,000", replace: "$750" },
      { type: "insert_after", anchor: "approval.", text: " Contractors file through their agency." },
      { type: "delete", find: " next" },
    ]);
    expect(ops).not.toBeNull();
    expect(applyOps(note, ops!)).toBe(
      "Claims over $750 need approval. Contractors file through their agency.\nPaid in the payroll run.\n",
    );
  });

  it("inserts before an anchor", () => {
    const ops = planAskEdits("b", [{ type: "insert_before", anchor: "b", text: "a" }]);
    expect(applyOps("b", ops!)).toBe("ab");
  });

  it("refuses a missing, ambiguous or empty anchor, and an empty list", () => {
    expect(planAskEdits(note, [{ type: "replace", find: "$2,000", replace: "x" }])).toBeNull();
    expect(planAskEdits("a a", [{ type: "replace", find: "a", replace: "b" }])).toBeNull();
    expect(planAskEdits(note, [{ type: "delete", find: "" }])).toBeNull();
    expect(planAskEdits(note, [])).toBeNull();
  });

  it("replaces every match with all", () => {
    const ops = planAskEdits("a a", [{ type: "replace", find: "a", replace: "bb", all: true }]);
    expect(applyOps("a a", ops!)).toBe("bb bb");
  });

  it("refuses an edit whose anchor an earlier edit consumed", () => {
    expect(
      planAskEdits(note, [
        { type: "replace", find: "$1,000", replace: "$750" },
        { type: "delete", find: "$1,000" },
      ]),
    ).toBeNull();
  });
});

describe("suggestionDiff", () => {
  it("shows what goes and what comes", () => {
    expect(suggestionDiff({ type: "replace", find: "a", replace: "b" })).toEqual({ before: "a", after: "b" });
    expect(suggestionDiff({ type: "delete", find: "a" })).toEqual({ before: "a", after: "" });
    expect(suggestionDiff({ type: "insert_after", anchor: "a", text: "b" })).toEqual({ before: "", after: "b" });
  });
});

const sug = (revision: string, docId = "d1"): AskSuggestion => ({
  id: "s1",
  docId,
  revision,
  description: "",
  edit: { type: "delete", find: "x" },
});

describe("applyRefusal", () => {
  const base = { editable: true, sameNote: true, liveRevision: "r1", suggestions: [sug("r1")], planned: true };
  it("allows an apply against the same text", () => {
    expect(applyRefusal(base)).toBeNull();
  });
  it("refuses a page that changed, a read-only page and another page", () => {
    expect(applyRefusal({ ...base, liveRevision: "r2" })).toBe("changed");
    expect(applyRefusal({ ...base, planned: false })).toBe("changed");
    expect(applyRefusal({ ...base, editable: false })).toBe("read_only");
    expect(applyRefusal({ ...base, sameNote: false })).toBe("other_page");
    expect(applyRefusalText("changed", "Peekaboo")).toBe("This page changed after Peekaboo read it. Ask again to get changes for the current text.");
    expect(applyRefusalText("read_only", "Peekaboo")).toMatch(/not edit/);
    expect(applyRefusalText("other_page", "Peekaboo")).toMatch(/Open this page/);
  });
  it("puts the helper's name in as a word, whatever it is (#263 review D)", () => {
    for (const name of ["Ask again", "Claude", "Try again", "$1", "$&"]) {
      expect(applyRefusalText("changed", name, "Try again")).toBe(`This page changed after ${name} read it. Try again to get changes for the current text.`);
      expect(applyRefusalText("changed", name)).toBe(`This page changed after ${name} read it. Ask again to get changes for the current text.`);
    }
  });
});

describe("historyFor", () => {
  const turn = (id: number, state: AskTurn["state"]): AskTurn => ({
    id,
    question: `q${id}`,
    state,
    ...(state === "answered" ? { reply: { answer: `a${id}`, model: "m", citations: [] } } : {}),
  });
  it("sends answered turns only, newest last, capped at 12", () => {
    const turns = Array.from({ length: 8 }, (_, i) => turn(i + 1, i === 2 ? "failed" : "answered"));
    const h = historyFor(turns);
    expect(h).toHaveLength(12);
    expect(h[0]).toEqual({ role: "user", content: "q2" });
    expect(h[h.length - 1]).toEqual({ role: "assistant", content: "a8" });
    expect(h.some((t) => t.content === "q3")).toBe(false);
  });
  it("skips a blank answer, which the server would refuse as history", () => {
    const blank: AskTurn = { id: 1, question: "q", state: "answered", reply: { answer: "  ", model: "m", citations: [] } };
    expect(historyFor([blank])).toEqual([]);
  });
  it("cuts a long answer to the server's per-turn limit", () => {
    const long: AskTurn = { id: 1, question: "q", state: "answered", reply: { answer: "x".repeat(5000), model: "m", citations: [] } };
    expect(historyFor([long])[1].content).toHaveLength(4000);
  });
});

describe("messages", () => {
  it("names a refusal in plain words", () => {
    expect(askErrorMessage(429, "rate_limited", undefined, "Claude")).toMatch(/Wait a moment/);
    expect(askErrorMessage(403, "egress_blocked", "model_not_approved", "Claude")).toMatch(/AI rules/);
    expect(askErrorMessage(403, "egress_blocked", undefined, "Claude")).toMatch(/protected space/);
    expect(askErrorMessage(0, undefined, undefined, "Claude")).toMatch(/connection/);
    expect(askErrorMessage(500, "boom", undefined, "Claude")).toMatch(/Try again/);
  });
  it("says when Ask can't be used here", () => {
    expect(statusMessage({ configured: false, model: null, allowed: false })).toMatch(/isn't set up/);
    expect(statusMessage({ configured: true, model: "m", allowed: false })).toMatch(/AI rules/);
    expect(statusMessage({ configured: true, model: "m", allowed: true })).toBeNull();
  });
});

describe("the quiet drawer (Serenity)", () => {
  const cite = (docId: string, title: string): AskCitation => ({ docId, title, relPath: `HR/${title}.md`, revision: "r", approved: true });
  const open = cite("d-open", "Remote work");
  const a = cite("d-a", "Working from home");
  const b = cite("d-b", "Get a laptop");

  it("is Serenity's alone", () => {
    expect(quietAsk("serenity")).toBe(true);
    for (const p of ["graphite", "noam", "paper-ink", "minimal", "black", null]) expect(quietAsk(p)).toBe(false);
  });

  it("folds every page the answer read into one line, the open page first and once", () => {
    const view = answerSources([a, open, b, a], "d-open", true);
    expect(view).toEqual({
      layout: "folded",
      label: "3 sources",
      sources: [
        { citation: open, here: true },
        { citation: a, here: false },
        { citation: b, here: false },
      ],
    });
    expect(answerSources([open], "d-open", true)).toMatchObject({ label: "1 source", sources: [{ citation: open, here: true }] });
    expect(answerSources([a, b], null, true)).toMatchObject({ label: "2 sources", sources: [{ here: false }, { here: false }] });
    expect(answerSources([], "d-open", true)).toBeNull();
  });

  it("keeps every other theme's chips: the other pages only, as before", () => {
    expect(answerSources([open, a, b], "d-open", false)).toEqual({ layout: "chips", citations: [a, b] });
    expect(answerSources([open], "d-open", false)).toBeNull();
  });

  it("keeps the pill's placeholder to one line, and names a CLI on this Mac but not the company's Claude", () => {
    expect(askPlaceholder(true, true)).toBe("Ask about this page…");
    expect(askPlaceholder(true, false)).toBe("Ask about this page or ask for an edit…");
    expect(askPlaceholder(false, true)).toBe("Ask about this workspace…");
    expect(askPlaceholder(false, false)).toBe("Ask about this workspace…");
    expect(askWhoShown(undefined, true)).toBe(false);
    expect(askWhoShown("Claude Code", true)).toBe(true);
    expect(askWhoShown(undefined, false)).toBe(true);
  });
});

describe("boldParts", () => {
  it("draws **bold** and leaves the rest as text", () => {
    expect(boldParts("over **$750**, not *this*")).toEqual([
      { text: "over ", bold: false },
      { text: "$750", bold: true },
      { text: ", not *this*", bold: false },
    ]);
  });
});

describe("withheldMessage", () => {
  it("names the person's helper", () => {
    expect(withheldMessage("managed_taint", "Ziggy")).toBe("Ziggy read protected pages from another space for this answer, so it can't suggest edits here.");
    expect(withheldMessage("open_note_served_approved_text", "Ziggy")).toMatch(/^Ziggy answered from/);
    expect(withheldMessage(undefined, "Ziggy")).toBeNull();
  });
});
