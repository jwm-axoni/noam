import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { CommentThread } from "../../lib/api";
import { relFor, resolveRel } from "../commentAnchors";
import {
  anchorAt,
  authorTag,
  bodySegments,
  findQuote,
  initials,
  insertMention,
  mentionMatches,
  mentionQuery,
  mentionsInBody,
  placeAnchor,
  relativeTime,
  replySummary,
  selectionProblem,
  textOnColor,
  threadCounts,
  threadMeta,
  visibleThreads,
  type Placement,
  quoteDisplayText,
} from "../commentsModel";

const author = (name: string, kind: "human" | "agent" = "human") => ({
  kind,
  userId: kind === "human" ? `u-${name}` : null,
  participantId: `p-${name}`,
  name,
  color: "#2e8bd8",
});

function thread(id: string, over: Partial<CommentThread> & { names?: string[]; times?: string[] } = {}): CommentThread {
  const names = over.names ?? ["Marcus Reed"];
  const times = over.times ?? names.map((_, i) => `2026-11-2${i}T10:00:00Z`);
  return {
    id,
    docId: "d1",
    anchor: { quote: "core hours", prefix: "", suffix: "", rel: null },
    createdAt: times[0],
    createdBy: "u1",
    createdParticipant: null,
    resolved: null,
    canResolve: true,
    comments: names.map((n, i) => ({
      id: `${id}-c${i}`,
      author: author(n),
      via: "web" as const,
      body: "hi",
      mentions: [],
      createdAt: times[i],
      editedAt: null,
      canEdit: false,
      canDelete: false,
    })),
    ...over,
  };
}

describe("anchors", () => {
  const text = "Core hours are 11 to 3. Core hours matter.";
  it("anchorAt keeps 32 characters of context either side", () => {
    const long = "x".repeat(50) + "QUOTE" + "y".repeat(50);
    const a = anchorAt(long, 50, 55);
    expect(a).toEqual({ quote: "QUOTE", prefix: "x".repeat(32), suffix: "y".repeat(32) });
  });
  it("selectionProblem refuses blank and over-long selections", () => {
    expect(selectionProblem("   ")).toMatch(/Select some text/);
    expect(selectionProblem("a".repeat(1001))).toMatch(/at most 1000/);
    expect(selectionProblem("fine")).toBeNull();
  });
  it("findQuote: one hit wins, context breaks a tie, a true tie is ambiguous", () => {
    expect(findQuote(text, "11 to 3")).toBe(15);
    expect(findQuote(text, "Core hours")).toBeNull();
    expect(findQuote(text, "Core hours", "3. ")).toBe(24);
    expect(findQuote(text, "Core hours", "", " are")).toBe(0);
    expect(findQuote(text, "missing")).toBeNull();
    expect(findQuote(text, "")).toBeNull();
  });
  it("placeAnchor prefers live relative positions, then the quote, else orphaned", () => {
    const a = { quote: "11 to 3", prefix: "", suffix: "", rel: "r" };
    expect(placeAnchor(text, a, () => ({ from: 0, to: 4 }))).toEqual({ from: 0, to: 4 });
    // A collapsed or whitespace-only rel span falls back to the quote.
    expect(placeAnchor(text, a, () => ({ from: 3, to: 3 }))).toEqual({ from: 15, to: 22 });
    expect(placeAnchor(text, a, () => null)).toEqual({ from: 15, to: 22 });
    expect(placeAnchor("nothing here", a)).toBeNull();
    expect(placeAnchor(text, { ...a, quote: null })).toBeNull();
  });
});

describe("relative positions follow the text", () => {
  it("survive inserts before and inside the quote, and a teammate's edit", () => {
    const doc = new Y.Doc();
    const t = doc.getText("content");
    t.insert(0, "Core hours are 11 to 3 here.");
    const rel = relFor(t, 15, 22);
    t.insert(0, "Intro. ");
    expect(resolveRel(t, rel)).toEqual({ from: 22, to: 29 });
    t.insert(25, "X"); // inside the quote
    const r = resolveRel(t, rel)!;
    expect(t.toString().slice(r.from, r.to)).toBe("11 Xto 3");
    // Typing right after the end does not grow it.
    t.insert(r.to, "!");
    expect(resolveRel(t, rel)!.to).toBe(r.to);
    // A second replica applying the same updates resolves the same span.
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    expect(resolveRel(other.getText("content"), rel)).toEqual(resolveRel(t, rel));
  });
  it("garbage or another doc's positions read as nothing", () => {
    const doc = new Y.Doc();
    const t = doc.getText("content");
    t.insert(0, "abc");
    expect(resolveRel(t, "not json")).toBeNull();
    expect(resolveRel(t, JSON.stringify({ v: 2 }))).toBeNull();
    const other = new Y.Doc();
    other.getText("content").insert(0, "abcdef");
    const foreign = relFor(other.getText("content"), 1, 3);
    expect(resolveRel(t, foreign)).toBeNull();
  });
  it("a deleted quote collapses, so placement falls back to the quote search", () => {
    const doc = new Y.Doc();
    const t = doc.getText("content");
    t.insert(0, "keep DROP keep");
    const rel = relFor(t, 5, 9);
    t.delete(5, 4);
    const r = resolveRel(t, rel)!;
    expect(r.from).toBe(r.to);
    expect(placeAnchor(t.toString(), { quote: "DROP", prefix: "", suffix: "", rel }, (x) => resolveRel(t, x))).toBeNull();
  });
});

describe("thread lists", () => {
  const a = thread("a", { times: ["2026-11-20T10:00:00Z"] });
  const b = thread("b", { names: ["Priya Nair", "Amara Okafor"], times: ["2026-11-19T10:00:00Z", "2026-11-22T10:00:00Z"] });
  const page = thread("p", { anchor: { quote: null, prefix: "", suffix: "", rel: null }, times: ["2026-11-18T10:00:00Z"] });
  const done = thread("r", { resolved: { at: "2026-11-24T10:00:00Z", by: { name: "Priya Nair", kind: "human" } } });
  const all = [a, b, page, done];
  it("counts open and resolved", () => {
    expect(threadCounts(all)).toEqual({ open: 3, resolved: 1 });
  });
  it("newest sorts by the latest comment", () => {
    expect(visibleThreads(all, "open", "newest", new Map()).map((t) => t.id)).toEqual(["b", "a", "p"]);
    expect(visibleThreads(all, "resolved", "newest", new Map()).map((t) => t.id)).toEqual(["r"]);
  });
  it("page order: whole-page first, then by position, orphans last", () => {
    const placements = new Map<string, Placement>([
      ["a", { from: 40, to: 50 }],
      ["b", null],
    ]);
    expect(visibleThreads(all, "open", "page", placements).map((t) => t.id)).toEqual(["p", "a", "b"]);
  });
  it("header and footer lines", () => {
    expect(threadMeta(a)).toBe("Comment");
    expect(threadMeta(b)).toBe("Comment · 1 reply");
    expect(replySummary(a)).toBeNull();
    expect(replySummary(b)).toBe("1 reply · Amara Okafor");
    const many = thread("m", { names: ["A", "B", "C", "D", "B"] });
    expect(replySummary(many)).toBe("4 replies · B, C +1");
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-11-26T15:00:00");
  it("reads like the mockup", () => {
    expect(relativeTime(new Date("2026-11-26T14:59:40").toISOString(), now)).toBe("just now");
    expect(relativeTime(new Date("2026-11-26T14:25:00").toISOString(), now)).toBe("35m ago");
    expect(relativeTime(new Date("2026-11-26T13:00:00").toISOString(), now)).toBe("2h ago");
    expect(relativeTime(new Date("2026-11-25T09:00:00").toISOString(), now)).toBe("Yesterday");
    expect(relativeTime(new Date("2026-11-22T09:00:00").toISOString(), now)).toBe("Nov 22");
    expect(relativeTime(new Date("2025-11-22T09:00:00").toISOString(), now)).toBe("Nov 22, 2025");
  });
});

describe("bodies and mentions", () => {
  it("draws stored mentions and [[links]] as their own segments, never HTML", () => {
    const segs = bodySegments("Hi @Marcus Reed, see [[Expense reimbursement|the policy]] <b>x</b>", [
      { userId: "u1", name: "Marcus Reed" },
    ]);
    expect(segs).toEqual([
      { kind: "text", text: "Hi " },
      { kind: "mention", text: "@Marcus Reed", userId: "u1" },
      { kind: "text", text: ", see " },
      { kind: "link", text: "the policy", target: "Expense reimbursement" },
      { kind: "text", text: " <b>x</b>" },
    ]);
  });
  it("an @ inside a word or for someone not mentioned stays text", () => {
    expect(bodySegments("mail a@Marcus Reed or @Nobody", [{ userId: "u1", name: "Marcus Reed" }])).toEqual([
      { kind: "text", text: "mail a@Marcus Reed or @Nobody" },
    ]);
  });
  it("the longest name wins when one is a prefix of another", () => {
    const segs = bodySegments("@Ana Lee hi", [
      { userId: "1", name: "Ana" },
      { userId: "2", name: "Ana Lee" },
    ]);
    expect(segs[0]).toEqual({ kind: "mention", text: "@Ana Lee", userId: "2" });
  });
  it("mentionQuery finds the @ before the caret", () => {
    expect(mentionQuery("Hi @Mar", 7)).toEqual({ query: "Mar", at: 3 });
    expect(mentionQuery("@", 1)).toEqual({ query: "", at: 0 });
    expect(mentionQuery("mail a@b", 8)).toBeNull();
    expect(mentionQuery("@a\nb", 4)).toBeNull();
    expect(mentionQuery("no at", 5)).toBeNull();
  });
  it("matches, inserts and keeps only the mentions still in the body", () => {
    const people = [
      { userId: "1", name: "Marcus Reed" },
      { userId: "2", name: "Amara Okafor" },
      { userId: "3", name: "Priya Nair" },
    ];
    expect(mentionMatches(people, "ma").map((p) => p.name)).toEqual(["Marcus Reed", "Amara Okafor"]);
    const next = insertMention("Hi @Mar", 7, 3, people[0]);
    expect(next).toEqual({ value: "Hi @Marcus Reed ", caret: 16 });
    expect(mentionsInBody("Hi @Marcus Reed", [people[0], people[1]])).toEqual(["1"]);
  });
  it("avatars and tags", () => {
    expect(initials("Marcus Reed")).toBe("MR");
    expect(initials("priya")).toBe("PR");
    expect(initials("  ")).toBe("?");
    expect(textOnColor("#2b2a27")).toBe("#fff");
    expect(textOnColor("#f6cf5c")).toBe("#2b2a27");
    expect(authorTag({ author: { kind: "agent" }, via: "mcp" })).toBe("Agent · via MCP");
    expect(authorTag({ author: { kind: "human" }, via: "mcp" })).toBe("via MCP");
    expect(authorTag({ author: { kind: "human" }, via: "web" })).toBeNull();
  });
});

describe("quoteDisplayText", () => {
  it.each([
    ["## Rollout plan", "Rollout plan"],
    ["**Owner:** Dana", "Owner: Dana"],
    ["Ship it *today*, not _tomorrow_", "Ship it today, not tomorrow"],
    ["See [the runbook](https://example.com/rb) first", "See the runbook first"],
    ["Ask [[Paul Johnson|Paul]] or [[Kerry]]", "Ask Paul or Kerry"],
    ["Run `pnpm test` now", "Run pnpm test now"],
    ["> [!note] Read this\n> twice", "Read this twice"],
    ["- [ ] Draft the memo\n- [x] Book the room", "Draft the memo Book the room"],
    ["1. First\n2. Second", "First Second"],
    ["~~old~~ ==new==", "old new"],
    ["| Name | Role |\n| --- | --- |\n| Dana | Lead |", "Name · Role Dana · Lead"],
    ["text\n\n---\n\nmore", "text more"],
    ["Hi <b>there</b> %%hidden%%", "Hi there"],
    ["**half a bold", "half a bold"],
  ])("%j reads as %j", (raw, shown) => {
    expect(quoteDisplayText(raw)).toBe(shown);
  });

  it("keeps escaped characters and plain symbols as written", () => {
    expect(quoteDisplayText("2 \\* 3 = 6 and a < b > c")).toBe("2 * 3 = 6 and a < b > c");
    expect(quoteDisplayText("snake_case_name stays")).toBe("snake_case_name stays");
  });

  it("falls back to the raw quote when only markers were selected", () => {
    expect(quoteDisplayText("**")).toBe("**");
    expect(quoteDisplayText("## ")).toBe("## ");
  });
});

describe("quoteDisplayText keeps technical text", () => {
  it.each([
    ["`Array<string>` here", "Array<string> here"],
    ["Array<string> type", "Array<string> type"],
    ["a<b && c>d", "a<b && c>d"],
    ["`**x**` stays", "**x** stays"],
    ["use `==` here", "use == here"],
    ["a == b", "a == b"],
    ["[link](https://x.com/a_(b)) after", "link after"],
    ["`a`b`c`", "abc"],
    ["file__init__.py stays", "file__init__.py stays"],
    ["__Bold__ word", "Bold word"],
    ["Run `\\*` here", "Run \\* here"],
    ["share `\\\\srv\\a` and \\*", "share \\\\srv\\a and *"],
  ])("%j reads as %j", (raw, shown) => {
    expect(quoteDisplayText(raw)).toBe(shown);
  });
});

it("quoteDisplayText stays fast on a hostile 1000-character quote", () => {
  for (const s of ["<b" + " ".repeat(998), "<b" + " a".repeat(499), "**".repeat(500), "[".repeat(500) + "(".repeat(500), "`".repeat(1000), "<span" + " x=1".repeat(248) + " &", "_a ".repeat(333)]) {
    const t = performance.now();
    quoteDisplayText(s);
    expect(performance.now() - t).toBeLessThan(100);
  }
});
