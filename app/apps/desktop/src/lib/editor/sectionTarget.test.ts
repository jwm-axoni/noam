import { describe, expect, it } from "vitest";
import { passageExcerpt } from "@noam/contracts/excerpt";
import { headingTrail, locateSection } from "./sectionTarget";

const PAGE = [
  "---",
  "status: Live",
  "---",
  "# Remote work",
  "",
  "Who can work remotely and how equipment is shipped.",
  "",
  "## Working from another country ^abroad",
  "",
  "You can work from another country for up to **30 days** a year, with your manager's okay.",
  "",
  "## Equipment",
  "",
  "Everyone gets a [laptop](https://it.example) and one monitor, shipped to your home before your first day. ^kit",
  "",
  "Equipment stays the company's.",
  "",
  "### Returns",
  "",
  "Return it within two weeks of your last day.",
  "",
].join("\n");

const at = (needle: string) => PAGE.indexOf(needle);
const lineOf = (needle: string) => {
  const from = at(needle);
  return { from, to: PAGE.indexOf("\n", from) };
};

describe("headingTrail", () => {
  it("drops the server's page title, the first segment", () => {
    expect(headingTrail("Remote work › Equipment › Returns")).toEqual(["Equipment", "Returns"]);
    expect(headingTrail("Remote work")).toEqual([]);
  });
});

describe("locateSection", () => {
  it("finds a section by its block id first, even after the heading was renamed", () => {
    const renamed = PAGE.replace("## Working from another country ^abroad", "## Working abroad ^abroad");
    const spot = locateSection(renamed, {
      headingPath: "Remote work › Working from another country",
      blockId: "abroad",
      excerpt: "You can work from another country for up to 30 days a year, with your manager's okay.",
    });
    expect(spot?.scrollTo).toBe(renamed.indexOf("## Working abroad"));
    const para = renamed.indexOf("You can work");
    expect(spot?.lit).toEqual({ from: para, to: renamed.indexOf("\n", para) });
  });

  it("lights a paragraph that carries the block id itself", () => {
    const spot = locateSection(PAGE, { headingPath: "Remote work › Equipment", blockId: "kit", excerpt: "Everyone gets a laptop and one monitor…" });
    expect(spot).toEqual({ scrollTo: at("Everyone gets"), lit: lineOf("Everyone gets") });
  });

  it("falls back to the heading trail, ignoring case and Markdown, and lights the passage by its excerpt", () => {
    const excerpt = passageExcerpt("Equipment stays the company's.");
    const spot = locateSection(PAGE, { headingPath: "Remote work › equipment", blockId: "gone", excerpt });
    expect(spot).toEqual({ scrollTo: at("## Equipment"), lit: lineOf("Equipment stays") });
  });

  it("follows a deeper trail and never lights a subsection's text for its parent", () => {
    const spot = locateSection(PAGE, { headingPath: "Remote work › Equipment › Returns", blockId: null, excerpt: "Return it within two weeks" });
    expect(spot).toEqual({ scrollTo: at("### Returns"), lit: lineOf("Return it") });
    const parent = locateSection(PAGE, { headingPath: "Remote work › Equipment", blockId: null, excerpt: "Return it within two weeks" });
    expect(parent).toEqual({ scrollTo: at("## Equipment"), lit: null });
  });

  it("scrolls to the heading, unlit, when the passage's text has changed since the answer", () => {
    const spot = locateSection(PAGE, { headingPath: "Remote work › Equipment", blockId: null, excerpt: "Everyone gets two monitors and a dock." });
    expect(spot).toEqual({ scrollTo: at("## Equipment"), lit: null });
  });

  it("matches the excerpt the server cuts from the same passage text", () => {
    const passage = "You can work from another country for up to **30 days** a year, with your manager's okay.";
    const spot = locateSection(PAGE, { headingPath: "Remote work › Working from another country", blockId: null, excerpt: passageExcerpt(passage) });
    expect(spot?.lit).toEqual(lineOf("You can work"));
  });

  it("finds the page's opening text (no heading above it) only by its words", () => {
    expect(locateSection(PAGE, { headingPath: "Remote work", blockId: null, excerpt: "Who can work remotely and how equipment is shipped." })).toEqual({
      scrollTo: at("Who can work"),
      lit: lineOf("Who can work"),
    });
    expect(locateSection(PAGE, { headingPath: "Remote work", blockId: null, excerpt: null })).toBeNull();
  });

  it("is null when the section no longer exists (the page opens at its top)", () => {
    expect(locateSection(PAGE, { headingPath: "Remote work › Home-office stipend", blockId: "stipend", excerpt: "Claim up to $600" })).toBeNull();
    expect(locateSection("", { headingPath: "Remote work › Equipment", blockId: null, excerpt: null })).toBeNull();
  });

  it("never treats a heading-like line inside a code fence as a heading", () => {
    const text = "# Guide\n\n```\n## Equipment\n```\n\n## Other\n\nx\n";
    expect(locateSection(text, { headingPath: "Guide › Equipment", blockId: null, excerpt: null })).toBeNull();
  });
});

describe("locateSection, review round 1", () => {
  it("finds a heading with closing hashes, named as the server's chunker names it", () => {
    const text = "# Guide\n\n## Equipment ##\n\nEveryone gets a laptop.\n";
    const spot = locateSection(text, { headingPath: "Guide › Equipment", blockId: null, excerpt: "Everyone gets a laptop." });
    expect(spot?.scrollTo).toBe(text.indexOf("## Equipment"));
    expect(spot?.lit).not.toBeNull();
  });

  it("picks the repeated heading whose passage the excerpt quotes, not the first one", () => {
    const text = "# Plan\n\n## Notes\n\nFirst notes about budgets.\n\n## Other\n\nx\n\n## Notes\n\nSecond notes about hiring.\n";
    const second = text.lastIndexOf("## Notes");
    const spot = locateSection(text, { headingPath: "Plan › Notes", blockId: null, excerpt: "Second notes about hiring." });
    expect(spot?.scrollTo).toBe(second);
    expect(spot?.lit?.from).toBe(text.indexOf("Second notes"));
    // With no excerpt to tell them apart, the first one.
    expect(locateSection(text, { headingPath: "Plan › Notes", blockId: null, excerpt: null })?.scrollTo).toBe(text.indexOf("## Notes"));
  });

  it("lights nothing when the passage changed after its first 40 characters", () => {
    const now = "# Guide\n\n## Equipment\n\nEveryone gets a laptop and one monitor, shipped to your home before the first week.\n";
    const quoted = "Everyone gets a laptop and one monitor, shipped to your home before your first day.";
    const spot = locateSection(now, { headingPath: "Guide › Equipment", blockId: null, excerpt: quoted });
    expect(spot).toEqual({ scrollTo: now.indexOf("## Equipment"), lit: null });
  });

  it("matches a cut excerpt (ending in an ellipsis) and one that runs across a paragraph and a list", () => {
    const text = "# Guide\n\n## Equipment\n\nEveryone gets a laptop and one monitor.\n\n- a dock\n- a headset\n\nMore.\n";
    const excerpt = passageExcerpt("Everyone gets a laptop and one monitor.\n\n- a dock\n- a headset");
    const spot = locateSection(text, { headingPath: "Guide › Equipment", blockId: null, excerpt });
    expect(spot?.lit).toEqual({ from: text.indexOf("Everyone"), to: text.indexOf("a headset") + "a headset".length });
    const cut = locateSection(text, { headingPath: "Guide › Equipment", blockId: null, excerpt: "Everyone gets a laptop and…" });
    expect(cut?.lit).toEqual({ from: text.indexOf("Everyone"), to: text.indexOf("monitor.") + "monitor.".length });
  });
});

describe("locateSection, review round 2: whole tokens and whole sections", () => {
  const page = (body: string) => `# Expenses\n\n## Limits\n\n${body}\n`;
  const target = (excerpt: string) => ({ headingPath: "Expenses › Limits", blockId: null, excerpt });

  it("does not light a quote that now ends inside a longer number ($60 became $600)", () => {
    const now = page("Reimbursement up to $600 a year.");
    expect(locateSection(now, target("Reimbursement up to $60"))?.lit).toBeNull();
  });

  it("does not light a quote whose number shrank ($600 became $60)", () => {
    const now = page("Reimbursement up to $60 a year.");
    expect(locateSection(now, target("Reimbursement up to $600 a year."))?.lit).toBeNull();
  });

  it("a cut excerpt must start at a word: a quote of `600 a year…` does not light `$1600 a year`", () => {
    expect(locateSection(page("Up to $1600 a year for a desk."), target("600 a year…"))?.lit).toBeNull();
    expect(locateSection(page("Up to $600 a year for a desk."), target("600 a year…"))?.lit).not.toBeNull();
  });

  it("lights item 175 of a 180-item list, far past any prefix, and scrolls to it", () => {
    const items = Array.from({ length: 180 }, (_, i) => `- Item ${i + 1} is the rule for case number ${i + 1} of the long list.`);
    const text = page(items.join("\n"));
    const line = "- Item 175 is the rule for case number 175 of the long list.";
    const spot = locateSection(text, target("Item 175 is the rule for case number 175 of the long list."));
    const from = text.indexOf(line);
    expect(spot).toEqual({ scrollTo: from, lit: { from, to: from + line.length } });
  });
});

describe("locateSection, a block id inside its passage", () => {
  it("lights the whole passage when the server named a later paragraph's ^id but cut the excerpt from the first", () => {
    const text = "# Guide\n\n## Equipment\n\nEveryone gets a laptop.\n\nReturn it when you leave. ^returns\n";
    // What the server's chunker and excerpt give for this page (checked against `chunkMarkdown`).
    const spot = locateSection(text, { headingPath: "Guide › Equipment", blockId: "returns", excerpt: passageExcerpt("Everyone gets a laptop.\n\nReturn it when you leave.") });
    const from = text.indexOf("Everyone");
    const to = text.indexOf(" ^returns") + " ^returns".length;
    expect(spot?.lit).toEqual({ from, to });
  });
});
