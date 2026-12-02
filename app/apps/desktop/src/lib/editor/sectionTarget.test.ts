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
