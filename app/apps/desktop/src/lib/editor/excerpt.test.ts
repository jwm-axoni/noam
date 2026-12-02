import { describe, expect, it } from "vitest";
import { PLAIN_LINE_MAX_CHARS, passageExcerpt, plainLine } from "@noam/contracts/excerpt";

// The excerpt contract (`@noam/contracts/excerpt`): the server cuts a cited
// passage's excerpt with it and the web matches a page's text against it, so the
// two must agree byte for byte. The table was recorded from the earlier
// regular-expression implementation; the hand-written passes must give the same.
const TABLE: [string, string][] = [
  ["Plain words, nothing else.", "Plain words, nothing else."],
  ["Some **bold**, __strong__, *em*, _em_ and ~~gone~~ and ==marked== text.", "Some bold, strong, em, em and gone and marked text."],
  ["snake_case_word and 2*3*4 and a * b and file_name.md", "snake_case_word and 2*3*4 and a * b and file_name.md"],
  ["`inline code` and ``double `tick` code`` here", "inline code and double tick code here"],
  ["A [link](https://example.com/a(b)) and [text](url \"title\") and ![alt text](img.png)", "A [link](https://example.com/a(b)) and text and alt text"],
  ["Wiki [[Page]] and [[Page|shown]] and [[Page#Heading]] and [[Page#^block]] and ![[embed.png]] and ![[Doc|w]]", "Wiki Page and shown and Page Heading and Page block and and"],
  ["Tags #tag and #nested/tag stay as text, ^anchor at end ^abc-1", "Tags #tag and #nested/tag stay as text, at end"],
  ["| Col A | Col B |\n| --- | :---: |\n| 1 | **2** |", "Col A Col B 1 2"],
  ["<span class=\"x\">html</span> and <br/> and a < b > c and 3 < 4", "html and and a c and 3 < 4"],
  ["Entities &amp; &lt; &gt; &nbsp; stay", "Entities &amp; &lt; &gt; &nbsp; stay"],
  ["> [!note] Title\n> body **bold**\n>> nested quote", "Title body bold nested quote"],
  ["# Heading\n## Sub ##\nText under", "Heading Sub ## Text under"],
  ["- item one\n- [ ] task\n- [x] done\n1. first\n2) second\n   * nested *emph*", "item one task done first second nested emph"],
  ["```js\nconst a = 1;\n```\nafter fence", "const a = 1; after fence"],
  ["$$\nx^2\n$$\nafter math", "x^2 after math"],
  ["%%hidden comment%% visible <!-- html comment --> end", "visible end"],
  ["Line one\n\nLine two\twith\ttabs   and   spaces  ", "Line one Line two with tabs and spaces"],
  ["(*paren emphasis*) and *a*, *b*. *c*; *d*: *e*! *f*? end*", "(paren emphasis) and a, b. c; d: e! f? end"],
  ["***both*** and _*mixed*_ and **unclosed", "both and mixed and unclosed"],
  ["Price is $600 a year (incl. VAT) — see “quotes” and ‘single’ … ellipsis", "Price is $600 a year (incl. VAT) — see “quotes” and ‘single’ … ellipsis"],
  ["Non-breaking space and em space", "Non-breaking space and em space"],
  ["Trailing anchor ^id", "Trailing anchor"],
  ["^lead anchor then text", "anchor then text"],
  ["x^2 and a^b^c and ^ alone", "x^2 and a^b^c and ^ alone"],
  ["", ""],
  ["   ", ""],
  ["Emoji 🎉 and CJK 中文 and RTL עברית", "Emoji 🎉 and CJK 中文 and RTL עברית"],
  ["Escaped \\*not em\\* and \\[not link\\]", "Escaped \\*not em\\ and \\[not link\\]"],
  ["[[a]] [b](c) ![d](e) <f> | g", "a b d g"],
];

describe("plainLine", () => {
  it("gives today's output for representative Markdown, byte for byte", () => {
    for (const [markdown, plain] of TABLE) expect(plainLine(markdown), JSON.stringify(markdown)).toBe(plain);
  });

  it("is linear at its cap on inputs that made the old patterns rescan", () => {
    const n = PLAIN_LINE_MAX_CHARS;
    const hostile: Record<string, string> = {
      "unmatched <": "<".repeat(n),
      "alternating *_ between letters": `a${"*_".repeat(n / 2 - 1)}b`,
      "nested brackets": `${"[".repeat(n / 2)}${"]".repeat(n / 2)}`,
      "unclosed wikilinks": "[[".repeat(n / 2),
      "unclosed links": "[a](".repeat(n / 4),
      "a long backtick run": "`".repeat(n),
      "a mix of every marker": "*_[<(|^`".repeat(n / 8),
    };
    for (const [name, text] of Object.entries(hostile)) {
      // The fastest of five runs, so a busy test machine's pause is not counted (a quadratic pass takes seconds here).
      let best = Infinity;
      for (let k = 0; k < 5; k++) {
        const t = performance.now();
        plainLine(text);
        best = Math.min(best, performance.now() - t);
      }
      expect(best, name).toBeLessThan(100);
    }
  });

  it("reads at most PLAIN_LINE_MAX_CHARS of its input", () => {
    expect(plainLine(`${"a".repeat(PLAIN_LINE_MAX_CHARS)} tail`)).toBe("a".repeat(PLAIN_LINE_MAX_CHARS));
  });

  it("cuts the same excerpt the server sends", () => {
    expect(passageExcerpt("Everyone gets a [laptop](x) and **one** monitor.\n\n- a dock")).toBe("Everyone gets a laptop and one monitor. a dock");
  });
});
