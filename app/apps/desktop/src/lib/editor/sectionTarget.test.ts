import { describe, expect, it } from "vitest";
import { chunkMarkdown } from "@noam/contracts/chunks";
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

  // The Equipment passage, as the server cuts it: both paragraphs of the section.
  const equipment = { from: at("Everyone gets"), to: lineOf("Equipment stays").to };
  const servedPage = () => served(PAGE, "Remote work");
  const excerptOf = (blockOrHeading: string) => servedPage().find((s) => s.target.blockId === blockOrHeading || s.target.headingPath.endsWith(blockOrHeading))!.target.excerpt;

  it("lights a paragraph that carries the block id itself", () => {
    const spot = locateSection(PAGE, { headingPath: "Remote work › Equipment", blockId: "kit", excerpt: excerptOf("kit") });
    expect(spot).toEqual({ scrollTo: at("Everyone gets"), lit: equipment });
  });

  it("falls back to the heading trail, ignoring case and Markdown, and lights the passage by its excerpt", () => {
    const spot = locateSection(PAGE, { headingPath: "Remote work › equipment", blockId: "gone", excerpt: excerptOf("kit") });
    expect(spot).toEqual({ scrollTo: at("## Equipment"), lit: equipment });
  });

  it("follows a deeper trail and never lights a subsection's text for its parent", () => {
    const excerpt = excerptOf("Returns");
    const spot = locateSection(PAGE, { headingPath: "Remote work › Equipment › Returns", blockId: null, excerpt });
    expect(spot).toEqual({ scrollTo: at("### Returns"), lit: lineOf("Return it") });
    const parent = locateSection(PAGE, { headingPath: "Remote work › Equipment", blockId: null, excerpt });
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
    const [{ target }] = served(text, "Guide");
    expect(target.excerpt).toBe("Everyone gets a laptop and one monitor. a dock a headset More.");
    expect(locateSection(text, target)?.lit).toEqual({ from: text.indexOf("Everyone"), to: text.indexOf("More.") + "More.".length });
    const long = text.replace("More.", "More, in words enough to run this passage well past the hundred and sixty characters that any one excerpt holds.");
    const [cut] = served(long, "Guide");
    expect(cut.target.excerpt?.endsWith("…")).toBe(true);
    expect(locateSection(long, cut.target)?.lit).toEqual({ from: long.indexOf("Everyone"), to: long.indexOf("holds.") + "holds.".length });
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

  it("a quote of `600 a year` does not light `$1600 a year`", () => {
    const [{ target: quoted }] = served(page("600 a year for a desk."), "Expenses");
    expect(locateSection(page("$1600 a year for a desk."), quoted)?.lit).toBeNull();
    expect(locateSection(page("600 a year for a desk."), quoted)?.lit).not.toBeNull();
  });

  it("lights the passage holding item 175 of a 180-item list where its quote starts, overlap included, and scrolls there", () => {
    const items = Array.from({ length: 180 }, (_, i) => `- Item ${i + 1} is the rule for case number ${i + 1} of the long list.`);
    const text = page(items.join("\n"));
    const line = "- Item 175 is the rule for case number 175 of the long list.";
    const { chunk, target: quoted } = served(text, "Expenses").find((s) => s.chunk.startOffset <= text.indexOf(line) && text.indexOf(line) < s.chunk.endOffset)!;
    // The chunk's text opens with the tail of the passage before it: that is where its quote starts.
    const opening = chunk.text.split("\n")[0];
    const quoteLine = text.lastIndexOf("\n", text.lastIndexOf(opening, chunk.startOffset)) + 1;
    expect(quoteLine).toBeLessThan(chunk.startOffset);
    const spot = locateSection(text, quoted);
    expect(spot?.lit?.from).toBe(quoteLine);
    expect(spot?.scrollTo).toBe(quoteLine);
    expect(litQuotes(text, spot?.lit, quoted.excerpt)).toBe(true);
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

/** What the server sends for each passage of `text` (`ask/service.ts citationsOf`), beside the chunk it was cut from. */
function served(text: string, title: string) {
  return chunkMarkdown(text, { title }).chunks.map((c) => ({
    chunk: c,
    target: { headingPath: c.heading, blockId: c.blockId, excerpt: passageExcerpt(c.text) },
  }));
}

const WORDS = /[\p{L}\p{N}]+/gu;
const wordsOf = (s: string) => s.match(WORDS) ?? [];

/**
 * Does the lit range hold the quoted text, and start and end on its lines? Its words in order, the
 * first lit line holding the quote's first word and the last lit line its last.
 */
function litQuotes(text: string, lit: { from: number; to: number } | null | undefined, excerpt: string | null): boolean {
  const want = wordsOf((excerpt ?? "").replace(/…$/, ""));
  const first = want[0];
  const last = want[want.length - 1];
  if (!lit || first === undefined || last === undefined) return false;
  const shown = text.slice(lit.from, lit.to);
  let i = 0;
  for (const w of wordsOf(shown)) if (i < want.length && w === want[i]) i++;
  const lines = shown.split("\n");
  return i === want.length && lines[0].includes(first) && lines[lines.length - 1].includes(last);
}

describe("locateSection, issue #256: the server's own passages", () => {
  const filler = "Each team member can claim one home office payment toward a desk, a chair or a lamp, and it is paid with the next salary run, at most";
  const limits = (amount: string) => `# Expenses\n\n## Limits\n\n${filler} ${amount} reimbursement-eligible, receipts attached.\n`;

  it("a cut excerpt ending in `$60…` does not light the passage once it says `$600`", () => {
    const [{ target }] = served(limits("$60"), "Expenses");
    expect(target.excerpt?.endsWith("$60…")).toBe(true);
    expect(locateSection(limits("$60"), target)?.lit).not.toBeNull();
    expect(locateSection(limits("$600"), target)).toEqual({ scrollTo: limits("$600").indexOf("## Limits"), lit: null });
  });

  it("an uncut `600 a year.` does not light `1600 a year.`, nor pick that section over the one it quotes", () => {
    const page = (first: string) => `# Expenses\n\n## Limits\n\n${first} a year for a desk.\n\n## Other\n\nx\n\n## Limits\n\n600 a year for a chair.\n`;
    const [desk, , chair] = served(page("600"), "Expenses");
    expect(desk.target.excerpt).toBe("600 a year for a desk.");
    expect(locateSection(page("1600"), desk.target)?.lit).toBeNull();
    const now = page("$1600");
    const second = now.lastIndexOf("## Limits");
    const quoted = served(now.replace("600 a year for a chair.", "600 a year for a desk."), "Expenses")[2];
    const spot = locateSection(now.replace("600 a year for a chair.", "600 a year for a desk."), quoted.target);
    expect(spot?.scrollTo).toBe(second);
    expect(spot?.lit).toEqual({ from: quoted.chunk.startOffset, to: quoted.chunk.endOffset });
    expect(chair.target.excerpt).toBe("600 a year for a chair.");
  });

  it("lights two short paragraphs the server quoted together across a standalone `***`", () => {
    const text = "# Guide\n\n## Notes\n\nFirst short note.\n\n***\n\nSecond short note.\n";
    const [{ chunk, target }] = served(text, "Guide");
    expect(target.excerpt).toBe("First short note. Second short note.");
    expect(locateSection(text, target)?.lit).toEqual({ from: chunk.startOffset, to: chunk.endOffset });
  });

  it("lights a later item of a list longer than 200,000 characters", () => {
    const items: string[] = [];
    for (let n = 1; items.join("\n").length < 210_000; n++) items.push(`- Item ${n} is the rule for case number ${n} of the long list.`);
    const text = `# Rules\n\n## All\n\n${items.join("\n")}\n`;
    const all = served(text, "Rules");
    const last = all[all.length - 1];
    expect(last.chunk.startOffset).toBeGreaterThan(200_000);
    const spot = locateSection(text, last.target);
    expect(spot?.lit?.from).toBeGreaterThan(200_000);
    expect(spot?.scrollTo).toBe(spot?.lit?.from);
    expect(litQuotes(text, spot?.lit, last.target.excerpt)).toBe(true);
  });
});

describe("locateSection, review of #259", () => {
  it("lights an approved quote on the Draft side after a paragraph was added to its section", () => {
    const approved = "# Expenses\n\n## Claims\n\nSubmit receipts within 30 days.\n";
    const [{ target }] = served(approved, "Expenses");
    const draft = approved.replace("30 days.\n", "30 days.\n\nKeep the paper originals for a year.\n");
    const from = draft.indexOf("Submit");
    expect(locateSection(draft, target)?.lit).toEqual({ from, to: draft.indexOf("\n", from) });
  });

  it("lights a first passage the Ask's page budget cut to exactly 160 plain characters at a word", () => {
    // 31 four-letter words, then a five-letter one: the 160th character ends a word, a space follows.
    const words = `${"abcd ".repeat(31)}abcde and then more words, so the passage runs well past the excerpt's room`;
    const text = `# Notes\n\n## Long\n\n${words}.\n`;
    const [{ chunk, target }] = served(text, "Notes");
    const sent = chunk.text.slice(0, 160);
    expect(chunk.text[160]).toBe(" ");
    const cited = { ...target, excerpt: passageExcerpt(sent) };
    expect(cited.excerpt).toBe(sent);
    expect(target.excerpt).not.toBe(sent);
    const from = text.indexOf("abcd");
    expect(locateSection(text, cited)?.lit).toEqual({ from, to: text.indexOf("\n", from) });
  });

  describe("costs nothing for the rest of the page", () => {
    const repeated = (n: number, cited: string) =>
      `# Page\n\n${"## Notes\n\nThe same short note.\n\n".repeat(n)}## Target\n\n${cited}\n`;
    for (const n of [5_000, 10_000]) {
      it(`a page with ${n.toLocaleString("en")} identical sections answers within 200 ms`, () => {
        const text = repeated(n, "The passage the answer cited.");
        const target = { headingPath: "Page › Target", blockId: null, excerpt: "The passage the answer cited." };
        const t0 = performance.now();
        const spot = locateSection(text, target);
        expect(performance.now() - t0).toBeLessThan(200);
        expect(spot?.lit).not.toBeNull();
        // Every one of the identical sections is a candidate, and none quotes the excerpt.
        const t1 = performance.now();
        expect(locateSection(text, { headingPath: "Page › Notes", blockId: null, excerpt: "A note that is not there." })?.lit).toBeNull();
        expect(performance.now() - t1).toBeLessThan(200);
      });
    }
  });
});

/** Representative pages: headings repeated and closed, a preamble, lists, a table, code, a callout, breaks, ids, long sections. */
const DOCS: Array<{ title: string; text: string }> = [
  { title: "Remote work", text: PAGE },
  {
    title: "Expenses",
    text: [
      "Read this before you claim anything.",
      "",
      "## Limits ##",
      "",
      "Up to **$600** a year for a desk, see [[Equipment|the equipment page]]. ^limits",
      "",
      "***",
      "",
      "Mileage is paid at 30 cents per kilometre.",
      "",
      "## Steps",
      "",
      "1. Keep the receipt.",
      "2. Upload it within 14 days.",
      "   - Photos are fine.",
      "",
      "| Item | Cap |",
      "| --- | --- |",
      "| Chair | 250 |",
      "",
      "> [!note] Heads up",
      "> Late claims wait for the next run.",
      "",
      "## Limits",
      "",
      "A second limits section for contractors: 60 a month.",
      "",
    ].join("\n"),
  },
  {
    title: "Handbook",
    text: [
      "---",
      "type: policy",
      "---",
      "# Handbook",
      "",
      "## Long section",
      "",
      ...Array.from({ length: 60 }, (_, i) => `Rule ${i + 1} says that request ${i + 1} is handled by desk ${(i * 7) % 13} within ${i + 2} days.`),
      "",
      "```js",
      "const x = 1;",
      "```",
      "",
      "## Long list ^list",
      "",
      ...Array.from({ length: 120 }, (_, i) => `- Case ${i + 1}: refund ${i * 3} euros, *once*, to account ${1000 + i}.`),
      "",
      "### Empty",
      "",
      "## Last",
      "",
      "Plain `code` and ==marks== and a [link](https://example.invalid).",
      "",
    ].join("\n"),
  },
];

/** `text` with an `insert` at `at`. */
const insertAt = (text: string, at: number, insert: string) => text.slice(0, at) + insert + text.slice(at);
const WORD = /[\p{L}\p{N}]+/gu;

describe("locateSection, property: every passage the server can cite", () => {
  it("lights the text its excerpt quotes, and nothing once a word inside the quote changes", () => {
    let mutated = 0;
    for (const { title, text } of DOCS) {
      const all = served(text, title);
      for (const { chunk, target } of all) {
        expect(litQuotes(text, locateSection(text, target)?.lit, target.excerpt), `${title}: ${target.excerpt}`).toBe(true);
        // Grow the excerpt's first and its last word where the passage holds them (`600` → `1600`, `$60` → `$600`).
        const words = [...(target.excerpt ?? "").replace(/…$/, "").matchAll(WORD)].map((m) => m[0]);
        for (const [word, before] of [
          [words[0], true],
          [words[words.length - 1], false],
        ] as const) {
          for (const m of text.slice(0, chunk.endOffset).matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "gu"))) {
            const at = m.index! + (before ? 0 : word.length);
            if (at < chunk.startOffset - 400) continue;
            const changed = insertAt(text, at, before ? "1" : "0");
            // Only where the change reached the quoted span: the server would no longer cut this excerpt from any passage.
            if (served(changed, title).some((s) => s.target.excerpt === target.excerpt)) continue;
            mutated++;
            expect(locateSection(changed, target)?.lit ?? null, `${title}: ${word} in ${target.excerpt}`).toBeNull();
          }
        }
      }
    }
    expect(mutated).toBeGreaterThan(20);
  });
});

describe("locateSection, review of #259, round 2", () => {
  const placeholder = "# Notes\n\n## Draft\n\n…\n";
  const replaced = "# Notes\n\n## Draft\n\nThe real text that replaced the placeholder.\n";
  const heading = replaced.indexOf("## Draft");

  it("a placeholder paragraph's citation is the bare ellipsis the server cuts", () => {
    expect(served(placeholder, "Notes")[0].target.excerpt).toBe("…");
  });

  for (const excerpt of ["…", "", "   ", "?!.,"]) {
    it(`answers at once, at the heading and unlit, for the excerpt ${JSON.stringify(excerpt)}`, () => {
      const t0 = performance.now();
      const spot = locateSection(replaced, { headingPath: "Notes › Draft", blockId: null, excerpt });
      const opening = locateSection(replaced, { headingPath: "Notes", blockId: null, excerpt });
      expect(performance.now() - t0).toBeLessThan(50);
      expect(spot).toEqual({ scrollTo: heading, lit: null });
      expect(opening).toBeNull();
    });
  }

  it("fails safe on a budget cut that fell right before punctuation: `$600` never lights `$600,000`", () => {
    const page = (body: string) => `# Expenses\n\n## Claims\n\n${body}\n`;
    expect(locateSection(page("Notify Finance, then file the receipt."), { headingPath: "Expenses › Claims", blockId: null, excerpt: "Notify Finance" })?.lit).toBeNull();
    expect(locateSection(page("Claims up to $600,000 need a director."), { headingPath: "Expenses › Claims", blockId: null, excerpt: "Claims up to $600" })?.lit).toBeNull();
  });
});
