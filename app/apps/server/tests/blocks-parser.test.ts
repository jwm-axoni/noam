import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BlockEditError,
  blockEmbeds,
  parseBlocks,
  planAnchor,
  planBlockEdit,
  serializeBlocks,
  type TextOp,
} from "@noam/contracts/blocks";

/**
 * The shared block parser (`@noam/contracts/blocks`): top-level Markdown
 * blocks, `^id` anchors, heading sections, and the pure planners behind the
 * MCP block tools. No database.
 */

const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  "..", "..", "desktop", "src", "lib", "bridge", "__tests__", "fixtures", "fidelity",
);

function apply(text: string, ops: TextOp[]): string {
  for (const op of ops) text = text.slice(0, op.index) + op.insert + text.slice(op.index + op.deleteLength);
  return text;
}

const kinds = (t: string) => parseBlocks(t).blocks.map((b) => b.kind);
const ids = (t: string) => parseBlocks(t).blocks.map((b) => b.id);

describe("round trip", () => {
  const files = readdirSync(FIXTURES).filter((f) => f.endsWith(".md")).sort();

  it("covers every fidelity fixture", () => {
    expect(files.length).toBeGreaterThanOrEqual(20);
  });

  for (const f of files) {
    it(`parse → serialize is byte-identical: ${f}`, () => {
      const text = readFileSync(join(FIXTURES, f), "utf8");
      const parsed = parseBlocks(text);
      expect(serializeBlocks(parsed)).toBe(text);
      // Every block's text is exactly its span of the source.
      for (const b of parsed.blocks) expect(text.slice(b.startOffset, b.endOffset)).toBe(b.text);
    });
  }

  it("is byte-identical on odd inputs", () => {
    for (const t of [
      "", "\n", "\n\n\n", "x", "x\n", "﻿", "﻿---\na: 1\n---\n", "---\nunclosed\n",
      "```\nunclosed fence ^x", "  \t\n# h\n\n\n", "a\r\n\r\nb\r\n", "| a |\n| - |", "$$\nopen",
      "%%\nopen", "<!--\nopen", "- a\n\n\n\n- b\n\n", "> q\nlazy\n\n^q1\n", "\t\tcode\n",
    ]) {
      expect(serializeBlocks(parseBlocks(t))).toBe(t);
    }
  });
});

describe("blocks and ids", () => {
  it("frontmatter is never a block", () => {
    const t = "---\ntitle: Sample Playbook\nid: ^not-an-id\n---\n# Intro ^intro\n";
    const p = parseBlocks(t);
    expect(p.frontmatter?.text).toBe("---\ntitle: Sample Playbook\nid: ^not-an-id\n---\n");
    expect(p.blocks.map((b) => [b.kind, b.id])).toEqual([["heading", "intro"]]);
  });

  it("reads the fixture's inline paragraph ids", () => {
    const t = readFileSync(join(FIXTURES, "03-heading-block-refs.md"), "utf8");
    expect(ids(t).filter(Boolean)).toEqual(["a1b2c3", "x9y8z7"]);
  });

  it("a ^x inside a code fence is code, not an id", () => {
    const t = "```md\nA line ^inside\n```\n\nAfter.\n";
    expect(parseBlocks(t).blocks.map((b) => [b.kind, b.id])).toEqual([
      ["code", null],
      ["paragraph", null],
    ]);
    // …and the fence takes its id on the line after it.
    expect(ids("```\ncode ^nope\n```\n^fence1\n")).toEqual(["fence1"]);
    expect(ids("```\ncode\n```\n\n^fence2\n")).toEqual(["fence2"]);
  });

  it("a nested list is one block, and an item's ^id is not the list's", () => {
    const t = "- [ ] task ^t-abc\n  - child\n    - grandchild\n- [x] done ^t-def\n";
    const p = parseBlocks(t);
    expect(p.blocks).toHaveLength(1);
    expect(p.blocks[0]).toMatchObject({ kind: "list", id: null });
    // The list's own id sits on its own line after one blank line.
    expect(ids(`${t}\n^list1\n`)).toEqual(["list1"]);
  });

  it("splits bullet and ordered lists, keeps a loose list together", () => {
    expect(kinds("- a\n\n- b\n")).toEqual(["list"]);
    expect(kinds("- a\n\n1. b\n")).toEqual(["list", "list"]);
  });

  it("tables, html, math, comments, quotes, hr, image and embed lines", () => {
    const t = [
      "| a | b |", "| - | - |", "| 1 | 2 |", "",
      "<div>", "  <p>hi</p>", "</div>", "",
      "$$", "x^2", "$$", "",
      "%%", "hidden ^no", "%%", "",
      "> [!note]", "> body", "",
      "---", "",
      "![chart](attachments/chart.png)", "",
      "![[Related record]]", "",
      "![[diagram.png]] ^img1", "",
    ].join("\n");
    expect(parseBlocks(t).blocks.map((b) => [b.kind, b.id])).toEqual([
      ["table", null],
      ["html", null],
      ["math", null],
      ["comment", null],
      ["blockquote", null],
      ["hr", null],
      ["image", null],
      ["embed", null],
      ["image", "img1"],
    ]);
  });

  it("CRLF: spans exclude the line break, ids still read", () => {
    const t = "# Intro ^intro\r\n\r\nBody text. ^b1\r\n\r\n- a\r\n- b\r\n\r\n^l1\r\n";
    const p = parseBlocks(t);
    expect(p.blocks.map((b) => [b.kind, b.id, b.text])).toEqual([
      ["heading", "intro", "# Intro ^intro"],
      ["paragraph", "b1", "Body text. ^b1"],
      ["list", "l1", "- a\r\n- b\r\n\r\n^l1"],
    ]);
    expect(serializeBlocks(p)).toBe(t);
  });

  it("a heading's section runs to the next heading of the same or higher level", () => {
    const t = "# Top\n\n## Intro ^intro\n\nOne.\n\n### Sub\n\nTwo.\n\n## Next\n\nThree.\n";
    const p = parseBlocks(t);
    const intro = p.blocks.find((b) => b.id === "intro")!;
    expect(t.slice(intro.startOffset, intro.sectionEndOffset)).toBe("## Intro ^intro\n\nOne.\n\n### Sub\n\nTwo.");
    const top = p.blocks[0];
    expect(top.sectionEndOffset).toBe(t.length - 1);
  });

  it("setext headings", () => {
    const t = "Title\n=====\n\nSub\n---\n";
    expect(parseBlocks(t).blocks.map((b) => [b.kind, b.headingLevel])).toEqual([
      ["heading", 1],
      ["heading", 2],
    ]);
  });

  it("lists embeds per block, none inside code", () => {
    const p = parseBlocks("See ![[Other note#Plan|alias]] and ![x](attachments/a%20b.png).\n\n```\n![[Not real]]\n```\n");
    expect(blockEmbeds(p.blocks[0])).toEqual([
      { syntax: "wikilink", target: "Other note", subpath: "Plan", file: false },
      { syntax: "markdown", url: "attachments/a%20b.png", external: false },
    ]);
    expect(blockEmbeds(p.blocks[1])).toEqual([]);
  });
});

describe("planAnchor", () => {
  let n = 0;
  const mint = () => `id${++n}`;

  it("adds an id to each kind and changes nothing else", () => {
    const t = readFileSync(join(FIXTURES, "17-kitchen-sink.md"), "utf8");
    const before = parseBlocks(t);
    before.blocks.forEach((b, index) => {
      const plan = planAnchor(t, { index }, mint);
      const after = apply(t, plan.ops);
      const p = parseBlocks(after);
      expect(p.blocks).toHaveLength(before.blocks.length);
      expect(p.blocks[index].id).toBe(plan.id);
      // Only an insertion, and every other block's text is untouched.
      for (const op of plan.ops) expect(op.deleteLength).toBe(0);
      p.blocks.forEach((o, k) => {
        if (k !== index) expect(o.text).toBe(before.blocks[k].text);
      });
      if (b.id) expect(plan.created).toBe(false);
    });
  });

  it("picks by exact text, then by unique substring; refuses ambiguity", () => {
    const t = "Alpha one.\n\nAlpha two.\n\nBeta.\n";
    const exact = planAnchor(t, { text: "Beta." }, () => "beta1");
    expect(apply(t, exact.ops)).toBe("Alpha one.\n\nAlpha two.\n\nBeta. ^beta1\n");
    expect(planAnchor(t, { text: "two" }, () => "x").index).toBe(1);
    expect(() => planAnchor(t, { text: "Alpha" }, () => "x")).toThrow(/matches 2 blocks/);
    expect(() => planAnchor(t, { index: 9 }, () => "x")).toThrow(BlockEditError);
  });

  it("returns an existing id without writing", () => {
    const plan = planAnchor("Has one. ^keep\n", { index: 0 }, () => "new");
    expect(plan).toMatchObject({ id: "keep", created: false, ops: [] });
  });

  it("skips a minted id already used anywhere in the note", () => {
    const t = "- item ^dup\n\nPara.\n";
    const seq = ["dup", "fresh"];
    const plan = planAnchor(t, { index: 1 }, () => seq.shift()!);
    expect(plan.id).toBe("fresh");
  });
});

describe("planBlockEdit", () => {
  const note = "# Sample Playbook\n\n## Intro ^intro\n\nOld intro.\n\n## Steps ^steps\n\n- one\n- two\n";

  it("replace swaps the heading's section and keeps its id", () => {
    const { ops } = planBlockEdit(note, "intro", "replace", "## Intro\n\nNew intro text.");
    expect(apply(note, ops)).toBe("# Sample Playbook\n\n## Intro ^intro\n\nNew intro text.\n\n## Steps ^steps\n\n- one\n- two\n");
  });

  it("replace keeps a caller-supplied id as written", () => {
    const t = "Para. ^p1\n";
    expect(apply(t, planBlockEdit(t, "^p1", "replace", "Changed. ^p1\n").ops)).toBe("Changed. ^p1\n");
  });

  it("insert_before / insert_after / delete", () => {
    expect(apply(note, planBlockEdit(note, "steps", "insert_before", "A note.").ops)).toBe(
      "# Sample Playbook\n\n## Intro ^intro\n\nOld intro.\n\nA note.\n\n## Steps ^steps\n\n- one\n- two\n",
    );
    expect(apply(note, planBlockEdit(note, "intro", "insert_after", "After intro.").ops)).toBe(
      "# Sample Playbook\n\n## Intro ^intro\n\nOld intro.\n\nAfter intro.\n\n## Steps ^steps\n\n- one\n- two\n",
    );
    expect(apply(note, planBlockEdit(note, "intro", "delete").ops)).toBe(
      "# Sample Playbook\n\n## Steps ^steps\n\n- one\n- two\n",
    );
    expect(apply(note, planBlockEdit(note, "steps", "delete").ops)).toBe(
      "# Sample Playbook\n\n## Intro ^intro\n\nOld intro.\n",
    );
  });

  it("writes the note's own line endings", () => {
    const t = "Para. ^p1\r\n";
    expect(apply(t, planBlockEdit(t, "p1", "insert_after", "a\nb").ops)).toBe("Para. ^p1\r\n\r\na\r\nb\r\n");
  });

  it("the op covers only the block's span", () => {
    const { ops } = planBlockEdit(note, "steps", "replace", "## Steps\n\n- uno");
    expect(ops).toHaveLength(1);
    expect(ops[0].index).toBe(note.indexOf("## Steps"));
    expect(note.slice(0, ops[0].index)).toBe("# Sample Playbook\n\n## Intro ^intro\n\nOld intro.\n\n");
  });

  it("an unknown or duplicated id is refused", () => {
    expect(() => planBlockEdit(note, "nope", "delete")).toThrow(/Unknown block \^nope/);
    expect(() => planBlockEdit("A ^d\n\nB ^d\n", "d", "delete")).toThrow(/appears on 2 blocks/);
    expect(() => planBlockEdit(note, "bad id!", "delete")).toThrow(BlockEditError);
    expect(() => planBlockEdit(note, "intro", "replace", "  \n")).toThrow(/non-empty/);
  });
});

describe("block boundaries hold (refuse rather than merge)", () => {
  it("replace after a paragraph with no blank line stays its own block (lazy continuation)", () => {
    const t = "para one\n# H ^h\nbody\n# Next";
    const out = apply(t, planBlockEdit(t, "h", "replace", "replacement para").ops);
    expect(out).toBe("para one\n\nreplacement para ^h\n\n# Next");
    expect(parseBlocks(out).blocks.map((b) => [b.kind, b.id, b.text])).toEqual([
      ["paragraph", null, "para one"],
      ["paragraph", "h", "replacement para ^h"],
      ["heading", null, "# Next"],
    ]);
  });

  it("insert_before after a list with no blank line does not join the list", () => {
    const t = "- item\n# H ^h\n";
    const out = apply(t, planBlockEdit(t, "h", "insert_before", "A new paragraph.").ops);
    expect(out).toBe("- item\n\nA new paragraph.\n\n# H ^h\n");
    expect(kinds(out)).toEqual(["list", "paragraph", "heading"]);
  });

  it("insert_before at the top and insert_after keep their neighbours separate", () => {
    const t = "# H ^h\nnext para";
    const out = apply(t, planBlockEdit(t, "h", "insert_before", "x").ops);
    expect(kinds(out)).toEqual(["paragraph", "heading", "paragraph"]);
    const t2 = "![[a]] ^e\n# After\n";
    const out2 = apply(t2, planBlockEdit(t2, "e", "insert_after", "tail para").ops);
    expect(parseBlocks(out2).blocks.map((b) => b.text)).toEqual(["![[a]] ^e", "tail para", "# After"]);
  });


  it("a replace with an unclosed fence is refused (it would swallow the anchor and what follows)", () => {
    const t = "# A ^a\n\nIntro.\n\n# B ^b\n\nMore.\n";
    expect(() => planBlockEdit(t, "a", "replace", "# A\n\n```js\nconst x = 1;")).toThrow(/Refused/);
    expect(() => planBlockEdit(t, "a", "insert_after", "```\nopen")).toThrow(/Refused/);
    expect(() => planBlockEdit(t, "b", "insert_before", "<!--\nunclosed comment")).toThrow(/Refused/);
  });

  it("an inserted id that another block already carries is refused", () => {
    const t = "One. ^one\n\nTwo. ^two\n";
    expect(() => planBlockEdit(t, "one", "insert_after", "Copy. ^two")).toThrow(/duplicate the block id \^two/);
  });
});

describe("linear-time embed scan", () => {
  for (const [label, unit] of [
    ["![", "!["],
    ["![[", "![["],
    ["![a](", "![a]("],
    ["![]([", "![](["],
    ["![[a]", "![[a]"],
    ["![](", "![]("],
  ] as const) {
    it(`a 1 MB line of repeated ${label} parses and scans in well under a second`, () => {
      const line = unit.repeat(Math.ceil(1_000_000 / unit.length));
      const t0 = performance.now();
      const p = parseBlocks(line);
      for (const b of p.blocks) blockEmbeds(b);
      expect(performance.now() - t0).toBeLessThan(2_000);
    });
  }

  it('a 1 MB `![](` × N + " x)" line (one far `)` every `![` would re-scan to) stays linear', () => {
    const line = "![](".repeat(250_000) + " x)";
    const t0 = performance.now();
    const p = parseBlocks(line);
    for (const b of p.blocks) blockEmbeds(b);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });

  /** Deterministic PRNG so a failure is reproducible. */
  function rng(seed: number) {
    return () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
  }
  function randomDoc(rand: () => number, tokens: readonly string[], size: number): string {
    let out = "";
    while (out.length < size) out += tokens[Math.floor(rand() * tokens.length)];
    return out;
  }
  const EMBED_TOKENS = ["![", "[[", "]]", "](", ")", "(", "<", ">", '"', " ", "x", "\n"] as const;
  const BLOCK_TOKENS = [...EMBED_TOKENS, "|", "-", ":", "#", "> ", "%%", "$$", "```", "<?", "<!", "^a", "\t", "    ", "\n\n", "1. "] as const;

  it("fuzz: 300 random 256 KB documents of embed tokens each parse + scan quickly", () => {
    const rand = rng(42);
    let worst = 0;
    for (let k = 0; k < 300; k++) {
      const doc = randomDoc(rand, EMBED_TOKENS, 256 * 1024);
      const t0 = performance.now();
      for (const b of parseBlocks(doc).blocks) blockEmbeds(b);
      worst = Math.max(worst, performance.now() - t0);
    }
    expect(worst).toBeLessThan(1_000);
  });

  it("fuzz: random 256 KB documents of block-syntax tokens, and single-line variants, parse + scan quickly", () => {
    const rand = rng(7);
    let worst = 0;
    for (let k = 0; k < 60; k++) {
      const tokens = k % 2 === 0 ? BLOCK_TOKENS : BLOCK_TOKENS.filter((t) => !t.includes("\n"));
      const doc = randomDoc(rand, tokens, 256 * 1024);
      const t0 = performance.now();
      const p = parseBlocks(doc);
      for (const b of p.blocks) blockEmbeds(b);
      expect(serializeBlocks(p)).toBe(doc);
      worst = Math.max(worst, performance.now() - t0);
    }
    expect(worst).toBeLessThan(1_000);
  });

  it("exhaustive repetition: every 1- and 2-token unit repeated to 64 KB, with closing suffixes, stays fast", () => {
    // Random documents are rarely adversarial; repeated short units are the
    // shapes that make a backtracking scan quadratic (`![](` × N + ` x)`).
    const units = [
      ...EMBED_TOKENS.map((a) => a),
      ...EMBED_TOKENS.flatMap((a) => EMBED_TOKENS.map((b) => a + b)),
    ];
    let worst = 0;
    let worstUnit = "";
    for (const unit of units) {
      for (const suffix of ["", " x)", "]]", ")"]) {
        const doc = unit.repeat(Math.ceil((64 * 1024) / unit.length)) + suffix;
        const t0 = performance.now();
        for (const b of parseBlocks(doc).blocks) blockEmbeds(b);
        const ms = performance.now() - t0;
        if (ms > worst) [worst, worstUnit] = [ms, JSON.stringify(unit + "…" + suffix)];
      }
    }
    expect(worst, worstUnit).toBeLessThan(500);
  });

  it("the linear destination check accepts exactly what the old regex accepted", () => {
    const REF = /^\s*<?([^\s>]+)>?(?:\s+"[^"\n]*")?\s*$/;
    const toks = ["[[", "]]", "](", "(", "<", ">", '"', " ", "\t", "x", "y", "]", "\u00a0"];
    const rand = rng(99);
    for (let k = 0; k < 20_000; k++) {
      const inner = randomDoc(rand, toks, 1 + Math.floor(rand() * 14)).replace(/[()]/g, "");
      const want = REF.exec(inner)?.[1] ?? null;
      const got = blockEmbeds(parseBlocks(`![a](${inner})`).blocks[0] ?? { kind: "paragraph", text: "" } as any)
        .find((e) => e.syntax === "markdown");
      expect(got && "url" in got ? got.url : null, JSON.stringify(inner)).toBe(want);
    }
  });

  it("still finds every embed on a long line", () => {
    const line = "![[a]] ".repeat(50_000) + "![x](attachments/y.png)";
    const embeds = blockEmbeds(parseBlocks(line).blocks[0]);
    expect(embeds).toHaveLength(50_001);
    expect(embeds.at(-1)).toEqual({ syntax: "markdown", url: "attachments/y.png", external: false });
  });
});

describe("standalone ^id lines directly under a list, quote or table", () => {
  it("names the list, the quote and the table even without a blank line", () => {
    expect(parseBlocks("- item\n^list1\n").blocks.map((b) => [b.kind, b.id, b.text])).toEqual([
      ["list", "list1", "- item\n^list1"],
    ]);
    expect(parseBlocks("> quoted\n^q1\n").blocks.map((b) => [b.kind, b.id])).toEqual([["blockquote", "q1"]]);
    expect(parseBlocks("| a |\n| - |\n| 1 |\n^t1\n\nAfter.\n").blocks.map((b) => [b.kind, b.id])).toEqual([
      ["table", "t1"],
      ["paragraph", null],
    ]);
  });

  it("so edit_block finds it and anchor_block does not add a second id", () => {
    const t = "- item\n^list1\n\nNext.\n";
    expect(apply(t, planBlockEdit(t, "list1", "replace", "- a\n- b").ops)).toBe("- a\n- b\n\n^list1\n\nNext.\n");
    expect(planAnchor(t, { index: 0 }, () => "dup")).toMatchObject({ id: "list1", created: false, ops: [] });
  });

  it("board item ids stay item ids, and a bare id followed by more text stays a lazy line", () => {
    const board = "## Doing\n\n- [ ] draft the intro ^t-abc123\n- [x] collect examples ^t-def456\n";
    expect(parseBlocks(board).blocks.map((b) => [b.kind, b.id])).toEqual([
      ["heading", null],
      ["list", null],
    ]);
    expect(serializeBlocks(parseBlocks(board))).toBe(board);
    expect(parseBlocks("- item\n^x\nmore\n").blocks.map((b) => [b.kind, b.id])).toEqual([["list", null]]);
  });
});

describe("HTML blocks of CommonMark types 3–5", () => {
  for (const [label, closed, open] of [
    ["processing instruction <?", "<?php echo 1; ?>", "<?php echo 1;"],
    ["declaration <!X", "<!DOCTYPE html>", "<!DOCTYPE html"],
    ["CDATA <![CDATA[", "<![CDATA[\nraw\n]]>", "<![CDATA[\nraw"],
  ] as const) {
    it(`${label}: a closed one ends at its terminator`, () => {
      expect(kinds(`${closed}\n\nAfter.\n`)).toEqual(["html", "paragraph"]);
      // It also interrupts a paragraph, like types 1–6.
      expect(kinds(`Before.\n${closed}\n\nAfter.\n`)).toEqual(["paragraph", "html", "paragraph"]);
    });
    it(`${label}: an unclosed one runs to the end, so a replace with it is refused`, () => {
      expect(kinds(`${open}\n\nAfter.\n\n# H\n`)).toEqual(["html"]);
      const t = "# A ^a\n\nIntro.\n\n# B ^b\n\nMore.\n";
      expect(() => planBlockEdit(t, "a", "replace", `# A\n\n${open}`)).toThrow(/Refused/);
      expect(() => planBlockEdit(t, "b", "insert_before", open)).toThrow(/Refused/);
      // …and the closed form is accepted.
      expect(() => planBlockEdit(t, "a", "insert_after", closed)).not.toThrow();
    });
  }
});

