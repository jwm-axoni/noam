import { describe, expect, it } from "vitest";
import { EXCERPT_MAX_CHARS, passageExcerpt } from "@noam/contracts/excerpt";
import {
  OPENING_SECTION,
  citedSections,
  moveFocus,
  opensFromKey,
  placeOf,
  popoverPosition,
  scrollToShow,
  tabBeside,
  sectionsFoot,
  sectionsHead,
  sourceClick,
  sourceName,
} from "../askCitationsModel";
import { sourceCards } from "../homeAskModel";

const cite = {
  docId: "d-remote",
  title: "Remote work (server title)",
  relPath: "HR/Policies/Remote work.md",
  revision: "r",
  approved: true,
  headingPath: "Remote work › Working from another country",
  blockId: "abroad",
  passages: [
    { headingPath: "Remote work › Working from another country", blockId: "abroad", excerpt: "You can work from another country for up to 30 days." },
    { headingPath: "Remote work › Equipment › Shipping", blockId: null, excerpt: "Everyone gets a laptop." },
    // The same section and quote again: listed once.
    { headingPath: "Remote work › Working from another country", blockId: "abroad", excerpt: "You can work from another country for up to 30 days." },
    { headingPath: "Remote work", blockId: null, excerpt: "  " },
  ],
};

describe("citedSections", () => {
  it("lists each cited section once, best first, its trail without the page title and its excerpt quoted", () => {
    expect(citedSections(cite).map((s) => [s.label, s.quote, s.target.blockId])).toEqual([
      ["Working from another country", "“You can work from another country for up to 30 days.”", "abroad"],
      ["Equipment › Shipping", "“Everyone gets a laptop.”", null],
      [OPENING_SECTION, null, null],
    ]);
    expect(citedSections(cite)[1].target).toEqual({ headingPath: "Remote work › Equipment › Shipping", blockId: null, excerpt: "Everyone gets a laptop." });
  });

  it("has none for a page cited whole or from an older server, so its source behaves as before", () => {
    expect(citedSections({ passages: [] })).toEqual([]);
    expect(citedSections({})).toEqual([]);
    expect(citedSections({ passages: [null as never, { headingPath: 3 } as never] })).toEqual([]);
  });
});

describe("how a source reads", () => {
  it("names the page by its file name, with its folders beside it", () => {
    expect(sourceName(cite)).toBe("Remote work");
    expect(sourceName({ title: "Fallback" })).toBe("Fallback");
    expect(placeOf(cite.relPath)).toBe("HR · Policies");
    expect(placeOf("Root.md")).toBeNull();
    expect(sectionsHead("chip", cite)).toEqual({ name: "Remote work", approved: true, aside: "HR · Policies" });
    expect(sectionsHead("card", { title: "Remote work", approved: true })).toEqual({ name: "Sections used", approved: false, aside: "Remote work" });
  });

  it("says in the foot what a click does", () => {
    expect(sectionsFoot("chip", true)).toBe("Approved version · click a section to jump there");
    expect(sectionsFoot("chip", false)).toBe("Click a section to jump there");
    expect(sectionsFoot("card", true)).toBeNull();
  });

  it("gives a name in the quiet drawer's sources Home's head and the chip's foot (the name shows no approval)", () => {
    expect(sectionsHead("name", cite)).toEqual({ name: "Sections used", approved: false, aside: "Remote work" });
    expect(sectionsFoot("name", true)).toBe("Approved version · click a section to jump there");
    expect(sectionsFoot("name", false)).toBe("Click a section to jump there");
  });

  it("gives Home's cards their sections", () => {
    const [card] = sourceCards([cite], []);
    expect(card.sections.map((s) => s.label)).toEqual(["Working from another country", "Equipment › Shipping", OPENING_SECTION]);
  });
});

describe("clicks, taps and keys", () => {
  it("a click goes to the best section with a pointer; on touch the first tap shows them, the second opens the top", () => {
    expect(sourceClick({ mode: "popover", sections: 2, open: true })).toBe("best");
    expect(sourceClick({ mode: "popover", sections: 0, open: false })).toBe("top");
    expect(sourceClick({ mode: "inline", sections: 2, open: false })).toBe("show");
    expect(sourceClick({ mode: "inline", sections: 2, open: true })).toBe("top");
    expect(sourceClick({ mode: "inline", sections: 0, open: false })).toBe("top");
  });

  it("opens from Enter, Space or Down, and walks the list with wrapping arrows, Home and End", () => {
    expect(["Enter", " ", "ArrowDown"].every(opensFromKey)).toBe(true);
    expect(opensFromKey("a")).toBe(false);
    expect(moveFocus(0, 3, "ArrowDown")).toBe(1);
    expect(moveFocus(2, 3, "ArrowDown")).toBe(0);
    expect(moveFocus(0, 3, "ArrowUp")).toBe(2);
    expect(moveFocus(1, 3, "Home")).toBe(0);
    expect(moveFocus(1, 3, "End")).toBe(2);
    expect(moveFocus(1, 3, "x")).toBeNull();
    expect(moveFocus(0, 0, "ArrowDown")).toBeNull();
  });
});

describe("popoverPosition", () => {
  const view = { width: 1280, height: 800 };
  const pop = { width: 312, height: 180 };
  it("opens above a chip, over the answer, and below only without room above", () => {
    expect(popoverPosition({ left: 960, right: 1060, top: 500, bottom: 522 }, "above", pop, view)).toEqual({ left: 960, top: 314 });
    expect(popoverPosition({ left: 1200, right: 1270, top: 500, bottom: 522 }, "above", pop, view)).toEqual({ left: 960, top: 314 });
    expect(popoverPosition({ left: 20, right: 90, top: 60, bottom: 82 }, "above", pop, view)).toEqual({ left: 20, top: 88 });
  });
  it("stays inside the rail or card it opens from, across, when it fits there", () => {
    const rail = { left: 900, right: 1236 };
    expect(popoverPosition({ left: 1006, right: 1150, top: 500, bottom: 522 }, "above", pop, view, rail)).toEqual({ left: 916, top: 314 });
    expect(popoverPosition({ left: 910, right: 1000, top: 500, bottom: 522 }, "above", pop, view, rail).left).toBe(910);
    // Too narrow for it: the window is the limit instead.
    expect(popoverPosition({ left: 1006, right: 1150, top: 500, bottom: 522 }, "above", pop, view, { left: 1000, right: 1200 }).left).toBe(960);
  });
  it("with room on neither side, takes the roomier one shortened to fit, never over its chip or the box below", () => {
    const tall = { width: 312, height: 600 };
    // A chip near the top of a 520 px window, the box you type in at 420.
    const nearTop = popoverPosition({ left: 960, right: 1060, top: 200, bottom: 222 }, "above", tall, { width: 1280, height: 520 }, undefined, 420);
    expect(nearTop).toEqual({ left: 960, top: 8, maxHeight: 186 });
    const lowChip = popoverPosition({ left: 960, right: 1060, top: 60, bottom: 82 }, "above", tall, { width: 1280, height: 520 }, undefined, 420);
    expect(lowChip).toEqual({ left: 960, top: 88, maxHeight: 326 });
    // Below with room: kept above the box.
    expect(popoverPosition({ left: 20, right: 90, top: 60, bottom: 82 }, "above", pop, view, undefined, 400)).toEqual({ left: 20, top: 88 });
  });
  it("opens left of a Home card, else above it", () => {
    expect(popoverPosition({ left: 900, right: 1240, top: 300, bottom: 360 }, "left", pop, view)).toEqual({ left: 582, top: 300 });
    expect(popoverPosition({ left: 200, right: 540, top: 300, bottom: 360 }, "left", pop, view)).toEqual({ left: 200, top: 114 });
    // Low on the page with no box below it: pulled up inside the window, as before.
    expect(popoverPosition({ left: 900, right: 1240, top: 700, bottom: 760 }, "left", pop, view)).toEqual({ left: 582, top: 612 });
  });
  it("beside a name low in the drawer, stays above the box you type in", () => {
    const name = { left: 988, right: 1120, top: 600, bottom: 618 };
    // Room above the box (at 720): pulled up so its foot clears it.
    expect(popoverPosition(name, "left", pop, view, undefined, 720)).toEqual({ left: 670, top: 534 });
    // Room right where it is: left at the name, as before.
    expect(popoverPosition({ ...name, top: 300, bottom: 318 }, "left", pop, view, undefined, 720)).toEqual({ left: 670, top: 300 });
    // Taller than the room above the box: from the top of the window, shortened (its sections scroll).
    const eight = { width: 312, height: 760 };
    expect(popoverPosition(name, "left", eight, view, undefined, 720)).toEqual({ left: 670, top: 8, maxHeight: 706 });
  });
});

describe("the excerpt contract", () => {
  it("is one plain line, at most 160 characters, cut at a word with an ellipsis", () => {
    expect(passageExcerpt("> [!note] Heads up\n> Claim up to **$600** via [[Expenses|the expense tool]] ^p1")).toBe(
      "Heads up Claim up to $600 via the expense tool",
    );
    const long = passageExcerpt("word ".repeat(80))!;
    expect(long.length).toBeLessThanOrEqual(EXCERPT_MAX_CHARS);
    expect(long.endsWith("word…")).toBe(true);
    expect(passageExcerpt("![](a.png)")).toBeNull();
  });
});

describe("review round 1", () => {
  it("keeps two same-named sections whose excerpts differ", () => {
    const twins = citedSections({
      passages: [
        { headingPath: "Plan › Notes", blockId: null, excerpt: "First notes." },
        { headingPath: "Plan › Notes", blockId: null, excerpt: "Second notes." },
        { headingPath: "Plan › Notes", blockId: null, excerpt: "Second notes." },
      ],
    });
    expect(twins.map((s) => s.quote)).toEqual(["“First notes.”", "“Second notes.”"]);
  });

  it("shows a heading's Markdown as plain words", () => {
    expect(citedSections({ passages: [{ headingPath: "Plan › The **big** `idea`", blockId: null, excerpt: null }] })[0].label).toBe("The big idea");
  });

  it("cuts the excerpt in one pass however many unmatched brackets the text holds", () => {
    for (const bad of ["<".repeat(200_000), "[".repeat(200_000), "<!--".repeat(50_000), "[a](".repeat(50_000), "%%".repeat(1) + "x".repeat(200_000), "| --- ".repeat(40_000) + "x"]) {
      const t = performance.now();
      passageExcerpt(bad);
      expect(performance.now() - t).toBeLessThan(300);
    }
  });
});

describe("leaving and scrolling the sections", () => {
  it("Tab and Shift+Tab continue from the source's place in the page, not from the end of it", () => {
    expect(tabBeside(10, 4, false)).toBe(5);
    expect(tabBeside(10, 4, true)).toBe(3);
    expect(tabBeside(10, 9, false)).toBeNull();
    expect(tabBeside(10, 0, true)).toBeNull();
    expect(tabBeside(10, -1, false)).toBeNull();
  });
  it("scrolls a tall list just enough to show the focused section", () => {
    expect(scrollToShow({ top: 400, bottom: 460 }, 0, 300)).toBe(160);
    expect(scrollToShow({ top: 20, bottom: 80 }, 100, 300)).toBe(20);
    expect(scrollToShow({ top: 120, bottom: 180 }, 100, 300)).toBe(100);
  });
});
