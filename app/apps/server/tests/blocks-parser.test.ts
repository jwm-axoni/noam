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
