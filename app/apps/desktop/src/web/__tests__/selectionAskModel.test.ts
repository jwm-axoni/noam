import { describe, expect, it } from "vitest";
import { applyOps, planAskEdits, type AskSuggestion, type AskTurn } from "../askModel";
import {
  READ_ONLY_MESSAGE,
  RESELECT_MESSAGE,
  SELECTION_TOO_LONG_MESSAGE,
  SELECTION_MAX_CHARS,
  staleMessage,
  quoteLabel,
  retrySelectionRequest,
  selectionAskOffered,
  selectionBoxEffect,
  selectionChipPrompt,
  selectionChipRequest,
  selectionChips,
  selectionExcerpt,
  selectionOutcome,
  stoppedMessage,
  selectionBusyMessage,
  selectionPending,
  selectionTooLong,
  selectionTypedRequest,
  trackedRanges,
} from "../selectionAskModel";

const on = { configured: true, model: "m", allowed: true };
const page =
  "## Home-office stipend\n\nEvery full-time employee gets a one-time stipend of $500 for a desk, chair or monitor. Submit receipts within 30 days through the expense tool.\n";
const sel = "Submit receipts within 30 days through the expense tool.";

function suggestion(edit: AskSuggestion["edit"], revision = "rev", docId = "d1"): AskSuggestion {
  return { id: "s1", docId, revision, description: "", edit };
}
function answered(suggestions: AskSuggestion[] = [], extra: Partial<AskTurn> = {}): AskTurn {
  return { id: 7, question: "q", state: "answered", reply: { answer: "Here.", model: "m", citations: [], suggestions }, ...extra };
}

describe("when Ask is offered", () => {
  it("only while the page's Ask is on and allowed, for one non-blank selection", () => {
    expect(selectionAskOffered({ status: on, text: sel, ranges: 1 })).toBe(true);
    expect(selectionAskOffered({ status: null, text: sel, ranges: 1 })).toBe(false);
    expect(selectionAskOffered({ status: { ...on, configured: false }, text: sel, ranges: 1 })).toBe(false);
    expect(selectionAskOffered({ status: { ...on, allowed: false }, text: sel, ranges: 1 })).toBe(false);
    expect(selectionAskOffered({ status: on, text: "  \n ", ranges: 1 })).toBe(false);
    expect(selectionAskOffered({ status: on, text: sel, ranges: 2 })).toBe(false);
  });

  it("a selection past the server's cap is said to be too long rather than sent", () => {
    expect(selectionTooLong("a".repeat(SELECTION_MAX_CHARS))).toBe(false);
    expect(selectionTooLong("a".repeat(SELECTION_MAX_CHARS + 1))).toBe(true);
  });
});

describe("the chips and their prompts", () => {
  it("a note you can edit gets the four quick edits and Explain", () => {
    expect(selectionChips(true).map((c) => c.label)).toEqual([
      "Rewrite clearer",
      "Make shorter",
      "Fix spelling and grammar",
      "Turn into a list",
      "Explain this",
    ]);
  });

  it("a view-only note gets answers only, never an edit", () => {
    const chips = selectionChips(false);
    expect(chips.map((c) => c.label)).toEqual(["Explain this", "Summarize this"]);
    expect(chips.every((c) => c.kind === "answer")).toBe(true);
  });

  it("every edit asks for ONE edit replacing exactly the selection, naming the page and quoting it", () => {
    for (const id of ["clearer", "shorter", "grammar", "list"] as const) {
      const p = selectionChipPrompt(id, "Remote work", sel);
      expect(p).toContain('the page "Remote work"');
      expect(p).toContain(`"${sel}"`);
      expect(p).toContain("one edit that replaces exactly the selected text");
      expect(p).toContain("change nothing else on the page");
    }
    expect(selectionChipPrompt("clearer", "Remote work", sel)).toMatch(/^Rewrite the selected text .* so it reads clearer/);
    expect(selectionChipPrompt("shorter", "Remote work", sel)).toMatch(/^Make the selected text .* shorter/);
    expect(selectionChipPrompt("grammar", "Remote work", sel)).toMatch(/^Fix the spelling and grammar/);
    expect(selectionChipPrompt("list", "Remote work", sel)).toContain('Markdown bulleted list ("- …")');
  });

  it("the answer chips ask for no edits", () => {
    expect(selectionChipPrompt("explain", "Remote work", sel)).toMatch(/^Explain the selected text .*Don't suggest edits\.$/);
    expect(selectionChipPrompt("summarize", "", sel)).toMatch(/^Summarize the selected text from this page/);
  });

  it("a chip's request carries its label and the exact selected text", () => {
    const r = selectionChipRequest("clearer", "Remote work", `  ${sel}\n`);
    expect(r.label).toBe("Rewrite clearer");
    expect(r.selection).toBe(`  ${sel}\n`);
  });

  it("a typed question is sent as typed", () => {
    expect(selectionTypedRequest("  Who pays for it? ", sel)).toEqual({
      question: "Who pays for it?",
      label: "Who pays for it?",
      selection: sel,
      source: { kind: "typed" },
    });
  });

  it("long selections are quoted as one cut line", () => {
    const long = `${"word ".repeat(80)}\n\nend`;
    expect(selectionExcerpt(long).length).toBeLessThanOrEqual(160);
    expect(selectionExcerpt(long).endsWith("…")).toBe(true);
    expect(selectionExcerpt("a\n  b")).toBe("a b");
    expect(quoteLabel(long).length).toBeLessThanOrEqual(280);
  });

  it("the quote reads as plain text, not Markdown", () => {
    expect(quoteLabel("## Equipment\n\n**IT** ships a [laptop](https://x.example/a) to [[Remote work]]")).toBe(
      "Equipment IT ships a laptop to Remote work",
    );
    expect(quoteLabel("- [ ] call `**x**`")).toBe("call **x**");
  });
});

describe("mapping the plan to decoration ranges", () => {
  it("one replace is one range over the selection, with the new text", () => {
    const ops = planAskEdits(page, [{ type: "replace", find: sel, replace: "Upload your receipts within 30 days." }])!;
    const r = trackedRanges(page.length, ops);
    expect(r).toEqual([{ from: page.indexOf(sel), to: page.indexOf(sel) + sel.length, insert: "Upload your receipts within 30 days." }]);
  });

  it("sequential edits become ranges of the ORIGINAL text, in order, and replay to the same result", () => {
    const edits = [
      { type: "replace" as const, find: "$500", replace: "$600" },
      { type: "insert_after" as const, anchor: "monitor.", text: " Keep the receipt." },
      { type: "delete" as const, find: " through the expense tool" },
    ];
    const ops = planAskEdits(page, edits)!;
    const ranges = trackedRanges(page.length, ops);
    expect(ranges.map((x) => page.slice(x.from, x.to))).toEqual(["$500", "", " through the expense tool"]);
    expect(ranges.map((x) => x.insert)).toEqual(["$600", " Keep the receipt.", ""]);
    // Applying the ranges (from the end) gives exactly what the ops give.
    let out = page;
    for (const x of [...ranges].reverse()) out = out.slice(0, x.from) + x.insert + out.slice(x.to);
    expect(out).toBe(applyOps(page, ops));
  });

  it("an edit that rewrites text an earlier edit inserted still maps onto the original", () => {
    const ops = planAskEdits("abc", [
      { type: "replace", find: "b", replace: "XY" },
      { type: "replace", find: "Y", replace: "Z" },
    ])!;
    expect(trackedRanges(3, ops)).toEqual([{ from: 1, to: 2, insert: "XZ" }]);
  });

  it("multi-line inserts keep their line breaks (a list)", () => {
    const ops = planAskEdits(page, [{ type: "replace", find: sel, replace: "- Submit receipts\n- Within 30 days" }])!;
    expect(trackedRanges(page.length, ops)[0].insert).toBe("- Submit receipts\n- Within 30 days");
  });
});

describe("what an answer becomes in the box", () => {
  const base = { editable: true, sameNote: true, liveRevision: "rev", docLength: page.length, name: "Peekaboo" };
  const edit = suggestion({ type: "replace", find: sel, replace: "New." });
  const ops = planAskEdits(page, [edit.edit]);

  it("asking, then failed with its message", () => {
    expect(selectionOutcome({ ...base, turn: undefined, ops: null }).kind).toBe("asking");
    expect(selectionOutcome({ ...base, turn: { id: 1, question: "q", state: "asking" }, ops: null }).kind).toBe("asking");
    expect(selectionOutcome({ ...base, turn: { id: 1, question: "q", state: "failed", error: "No." }, ops: null })).toEqual({ kind: "failed", message: "No." });
  });

  it("stopped (Stop pressed in the rail or the card while it was written): nothing to keep, said plainly", () => {
    expect(selectionOutcome({ ...base, turn: { id: 1, question: "q", state: "stopped", stream: { pages: [], readsOpen: true, text: "Half" } }, ops: null })).toEqual({
      kind: "failed",
      message: "Stopped before Peekaboo finished. Nothing was changed.",
    });
  });

  it("a stale change names the helper as a word, whatever the name is (#263 review D)", () => {
    const edit2 = suggestion({ type: "replace", find: sel, replace: "New." });
    for (const name of ["Ask again", "Claude", "Try again", "$1"]) {
      // A moved revision: the refusal is built with the name, never patched afterwards.
      expect(selectionOutcome({ ...base, name, liveRevision: "other", turn: answered([edit2]), ops: planAskEdits(page, [edit2.edit]) })).toEqual({
        kind: "stale",
        message: `This page changed after ${name} read it. Try again to get changes for the current text.`,
      });
      // A Keep the editor refused, named with the name the person has now.
      expect(selectionOutcome({ ...base, name, turn: { ...answered([edit2]), changes: "stale", refusal: "changed" }, ops: null })).toEqual({
        kind: "stale",
        message: `This page changed after ${name} read it. Try again to get changes for the current text.`,
      });
    }
    // A failed ask, named at render.
    expect(selectionOutcome({ ...base, name: "Ziggy", turn: { id: 1, question: "q", state: "failed", failure: { status: 502, code: "ask_provider_error" } }, ops: null })).toEqual({
      kind: "failed",
      message: "Ziggy couldn't be reached. Try again in a moment.",
    });
  });

  it("names the person's helper in its own lines", () => {
    expect(stoppedMessage("Ziggy")).toBe("Stopped before Ziggy finished. Nothing was changed.");
    expect(staleMessage("Ziggy")).toBe("This page changed after Ziggy read it. Try again to get changes for the current text.");
    expect(selectionBusyMessage("Ziggy")).toBe("Ziggy is still answering another question on this page. Try again in a moment.");
  });

  it("no edits: the answer, as text in the box", () => {
    expect(selectionOutcome({ ...base, turn: answered([]), ops: null })).toEqual({ kind: "answer", note: null });
  });

  it("edits on a note you can edit, at the live revision, that still plan: tracked changes", () => {
    const o = selectionOutcome({ ...base, turn: answered([edit]), ops });
    expect(o.kind).toBe("tracked");
    if (o.kind === "tracked") expect(o.ranges).toHaveLength(1);
  });

  it("read-only: never tracked and never Keep, an answer with a plain note", () => {
    expect(selectionOutcome({ ...base, editable: false, turn: answered([edit]), ops })).toEqual({ kind: "answer", note: READ_ONLY_MESSAGE });
  });

  it("a moved revision or a plan that no longer fits is refused, not drawn", () => {
    const moved = selectionOutcome({ ...base, liveRevision: "other", turn: answered([edit]), ops });
    expect(moved).toEqual({ kind: "stale", message: staleMessage("Peekaboo") });
    expect(selectionOutcome({ ...base, turn: answered([edit]), ops: null })).toEqual({ kind: "stale", message: staleMessage("Peekaboo") });
    expect(selectionOutcome({ ...base, sameNote: false, turn: answered([edit]), ops }).kind).toBe("stale");
  });

  it("a Keep that was refused stays refused, in the refusal's words", () => {
    const t = answered([edit], { changes: "stale", error: "Page moved." });
    expect(selectionOutcome({ ...base, turn: t, ops })).toEqual({ kind: "stale", message: "Page moved." });
  });

  it("kept or discarded (here, the rail or the card) settles the box", () => {
    expect(selectionOutcome({ ...base, turn: answered([edit], { changes: "applied" }), ops })).toEqual({ kind: "settled", changes: "applied" });
    expect(selectionOutcome({ ...base, turn: answered([edit], { changes: "rejected" }), ops })).toEqual({ kind: "settled", changes: "rejected" });
  });

  it("pending means tracked or refused-but-not-discarded", () => {
    expect(selectionPending({ kind: "tracked", ranges: [] })).toBe(true);
    expect(selectionPending({ kind: "stale", message: "x" })).toBe(true);
    expect(selectionPending({ kind: "answer", note: null })).toBe(false);
    expect(selectionPending({ kind: "asking" })).toBe(false);
  });
});

describe("Keep, Discard, Try again and closing", () => {
  it("Keep applies (the rail's Apply), and leaves closing to the apply's result", () => {
    expect(selectionBoxEffect("keep", true)).toEqual({ patch: null, apply: true, resend: false, untrack: false, close: false });
    expect(selectionBoxEffect("keep", false).apply).toBe(false);
  });

  it("Discard rejects the turn, removes the decoration and closes, writing nothing", () => {
    expect(selectionBoxEffect("discard", true)).toEqual({
      patch: { changes: "rejected", error: undefined },
      apply: false,
      resend: false,
      untrack: true,
      close: true,
    });
  });

  it("Try again drops the pending change and re-asks the same request", () => {
    const e = selectionBoxEffect("retry", true);
    expect(e.resend).toBe(true);
    expect(e.untrack).toBe(true);
    expect(e.close).toBe(false);
    expect(e.patch).toEqual({ changes: "rejected", error: undefined });
    expect(selectionBoxEffect("retry", false).patch).toBeNull();
  });

  it("closing with a change pending is a Discard; without one it only closes", () => {
    expect(selectionBoxEffect("close", true)).toEqual(selectionBoxEffect("discard", true));
    expect(selectionBoxEffect("close", false)).toEqual({ patch: null, apply: false, resend: false, untrack: true, close: true });
  });

  describe("Try again asks about the selected range as it is now", () => {
    const edited = "Submit receipts within 45 days through the expense tool.";

    it("an untouched selection re-sends the same request", () => {
      const r = selectionChipRequest("clearer", "Remote work", sel);
      expect(retrySelectionRequest(r, sel)).toEqual({ kind: "send", request: r });
    });

    it("a chip is rebuilt around the edited text, so its prompt and selection match the note", () => {
      const r = selectionChipRequest("shorter", "Remote work", sel);
      const next = retrySelectionRequest(r, edited);
      expect(next).toEqual({ kind: "send", request: selectionChipRequest("shorter", "Remote work", edited) });
      if (next.kind === "send") {
        expect(next.request.selection).toBe(edited);
        expect(next.request.question).toContain("45 days");
        expect(next.request.question).not.toContain("30 days");
      }
    });

    it("a typed question keeps its words and sends the edited text", () => {
      const r = selectionTypedRequest("Who pays for it?", sel);
      expect(retrySelectionRequest(r, edited)).toEqual({ kind: "send", request: { ...r, selection: edited } });
    });

    it("a range a teammate deleted, or a closed box, asks for a new selection", () => {
      const r = selectionTypedRequest("Who pays?", sel);
      expect(retrySelectionRequest(r, "")).toEqual({ kind: "reselect", message: RESELECT_MESSAGE });
      expect(retrySelectionRequest(r, "  \n ")).toEqual({ kind: "reselect", message: RESELECT_MESSAGE });
      expect(retrySelectionRequest(r, null)).toEqual({ kind: "reselect", message: RESELECT_MESSAGE });
      expect(RESELECT_MESSAGE).toMatch(/Select the text again/);
    });

    it("a range that grew past the limit says so instead of sending", () => {
      const r = selectionTypedRequest("Who pays?", sel);
      expect(retrySelectionRequest(r, "x".repeat(SELECTION_MAX_CHARS + 1))).toEqual({ kind: "reselect", message: SELECTION_TOO_LONG_MESSAGE });
    });
  });
});
