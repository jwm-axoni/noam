import { describe, expect, it } from "vitest";
import type { AskTurn } from "../askModel";
import { ASK_MASCOT_DESIGN } from "../AskMascot";
import { helperBubbleText } from "../helperModel";
import {
  MASCOT_HAPPY_MS,
  PAGE_ACTIONS,
  PAGE_ASK_PILL_LABEL,
  pageAskShortcutHint,
  editsMeta,
  isAskShortcut,
  justAnswered,
  mascotState,
  pageActionPrompt,
  pageActionRequest,
  pageAskVisible,
} from "../pageAskModel";

const key = (k: string, m: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...m,
});

describe("page actions", () => {
  it("are the mockup's five, in its order", () => {
    expect(PAGE_ACTIONS.map((a) => a.label)).toEqual([
      "Summarize this page",
      "What changed since I last read it",
      "Find related pages",
      "Turn it into a checklist",
      "Check it against approved pages",
    ]);
  });

  it("each names the page, so retrieval searches with its words", () => {
    for (const a of PAGE_ACTIONS) expect(pageActionPrompt(a.id, "Remote work")).toContain('"Remote work"');
  });

  it("word each request the way the server needs it", () => {
    expect(pageActionPrompt("summarize", "Remote work")).toBe(
      'Summarize the page "Remote work" in a few short bullet points: what it is for and the facts someone needs from it. Use only this page.',
    );
    expect(pageActionPrompt("changes", "Remote work")).toBe(
      'What changed on the page "Remote work" since I last read it? List the changes in plain words, most important first. If nothing changed, say so.',
    );
    // Related pages and conflicts must come back as links the card can open.
    expect(pageActionPrompt("related", "Remote work")).toMatch(/\[\[wikilink\]\]/);
    expect(pageActionPrompt("check", "Remote work")).toMatch(/approved pages[\s\S]*\[\[wikilink\]\]/);
    // The server only suggests edits when asked to change the page.
    expect(pageActionPrompt("checklist", "Remote work")).toMatch(/^Turn the page "Remote work" into a checklist: suggest edits to this page/);
    expect(pageActionPrompt("checklist", "Remote work")).toContain("- [ ]");
  });

  it("only the changes action asks for the change context; each shows its label as the bubble", () => {
    expect(pageActionRequest("changes", "X")).toEqual({
      question: pageActionPrompt("changes", "X"),
      label: "What changed since I last read it",
      since: "last_read",
    });
    for (const id of ["summarize", "related", "checklist", "check"] as const) {
      const r = pageActionRequest(id, "X");
      expect(r.since).toBeUndefined();
      expect(r.label).toBe(PAGE_ACTIONS.find((a) => a.id === id)!.label);
    }
  });

  it("quotes a page name as one short line, and falls back to 'this page'", () => {
    expect(pageActionPrompt("summarize", "  Two\nlines  ")).toContain('"Two lines"');
    expect(pageActionPrompt("summarize", "x".repeat(300))).toContain(`"${"x".repeat(120)}"`);
    expect(pageActionPrompt("summarize", "   ")).toMatch(/^Summarize the page this page/);
  });
});

describe("the N edits meta", () => {
  it("is drawn only for a known, positive count", () => {
    expect(editsMeta(3)).toBe("3 edits");
    expect(editsMeta(1)).toBe("1 edit");
    expect(editsMeta(0)).toBeNull();
    expect(editsMeta(null)).toBeNull();
    expect(editsMeta(undefined)).toBeNull();
    expect(editsMeta(Number.NaN)).toBeNull();
    expect(editsMeta(-2)).toBeNull();
  });
});

describe("visibility and the shortcut", () => {
  it("shows the pill on a note only, and never beside the rail's Ask", () => {
    expect(pageAskVisible({ hasNote: true, isPage: false, drawer: null })).toBe(true);
    expect(pageAskVisible({ hasNote: true, isPage: false, drawer: "comments" })).toBe(true);
    expect(pageAskVisible({ hasNote: true, isPage: false, drawer: "ask" })).toBe(false);
    expect(pageAskVisible({ hasNote: false, isPage: false, drawer: null })).toBe(false);
    expect(pageAskVisible({ hasNote: true, isPage: true, drawer: null })).toBe(false);
  });

  it("is Ctrl/⌘ J alone, named in the button's tooltip", () => {
    expect(isAskShortcut(key("j", { ctrlKey: true }))).toBe(true);
    expect(isAskShortcut(key("J", { metaKey: true }))).toBe(true);
    expect(isAskShortcut(key("j"))).toBe(false);
    expect(isAskShortcut(key("j", { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isAskShortcut(key("j", { ctrlKey: true, altKey: true }))).toBe(false);
    expect(isAskShortcut(key("k", { ctrlKey: true }))).toBe(false);
    // The button shows only the mascot: its name carries the words, the bubble the invitation and the shortcut.
    expect(PAGE_ASK_PILL_LABEL).toBe("Ask about this page");
    expect(helperBubbleText("Peekaboo")).toBe("Ask Peekaboo anything");
  });

  it("the bubble names the shortcut for the platform", () => {
    expect(pageAskShortcutHint("MacIntel")).toBe("⌘J");
    expect(pageAskShortcutHint("iPhone")).toBe("⌘J");
    expect(pageAskShortcutHint("iPad")).toBe("⌘J");
    expect(pageAskShortcutHint("Win32")).toBe("Ctrl J");
    expect(pageAskShortcutHint("Linux x86_64")).toBe("Ctrl J");
    expect(pageAskShortcutHint("")).toBe("Ctrl J");
  });
});

describe("the mascot", () => {
  const asking: AskTurn = { id: 1, question: "q", state: "asking" };
  const answered: AskTurn = { id: 1, question: "q", state: "answered", reply: { answer: "a", model: "m", citations: [] } };
  it("thinks while answering, cheers briefly after, else idles", () => {
    expect(mascotState([asking], 0, 1000)).toBe("think");
    expect(mascotState([answered], 1000 + MASCOT_HAPPY_MS, 1000)).toBe("happy");
    expect(mascotState([answered], 1000, 1000 + 1)).toBe("idle");
    expect(mascotState([], 0, 0)).toBe("idle");
  });
  it("cheers only on the turn that just landed", () => {
    expect(justAnswered([asking], [answered])).toBe(true);
    expect(justAnswered([answered], [answered])).toBe(false);
    expect(justAnswered([], [answered])).toBe(false);
    expect(justAnswered([asking], [{ ...asking, state: "failed", error: "x" }])).toBe(false);
  });
  it("draws the picked Peekaboo", () => {
    expect(ASK_MASCOT_DESIGN).toBe("2");
  });
});
