import { describe, expect, it } from "vitest";
import {
  CHUNK_MAX_TOKENS,
  chunkMarkdown,
  embeddingTextOf,
  estimateTokens,
  frontmatterMetadata,
  type Chunk,
} from "@noam/contracts/chunks";

/** Issue #200: the pure structural chunker in `@noam/contracts/chunks`. */

const sentence = (i: number, topic = "parental leave") => `Sentence ${i} explains how ${topic} works for the team in plain words.`;
const prose = (n: number, topic?: string) => Array.from({ length: n }, (_, i) => sentence(i, topic)).join(" ");
const ids = (cs: Chunk[]) => cs.map((c) => c.id);

describe("chunkMarkdown", () => {
  it("splits on headings and carries the heading path, page title first", () => {
    const md = "Preamble line.\n\n## Leave\n\nLeave text.\n\n### Parental\n\nParental text.\n\n## Travel\n\nTravel text.\n";
    const { chunks } = chunkMarkdown(md, { title: "Handbook" });
    expect(chunks.map((c) => [c.heading, c.text])).toEqual([
      ["Handbook", "Preamble line."],
      ["Handbook › Leave", "Leave text."],
      ["Handbook › Leave › Parental", "Parental text."],
      ["Handbook › Travel", "Travel text."],
    ]);
    expect(chunks.map((c) => c.ordinal)).toEqual([0, 1, 2, 3]);
    expect(chunks[2].embeddingText).toBe("Handbook › Leave › Parental\n\nParental text.");
    expect(embeddingTextOf([], "x")).toBe("x");
  });

  it("drops the title from the path when the first H1 already says it", () => {
    const { chunks } = chunkMarkdown("# Handbook\n\nIntro.\n\n## Leave\n\nText.\n", { title: "handbook" });
    expect(chunks.map((c) => c.heading)).toEqual(["Handbook", "Handbook › Leave"]);
  });

  it("strips frontmatter from text and returns type and tags as metadata", () => {
    const md = "---\ntype: Meeting\ntags:\n  - planning\n  - \"#q3\"\naliases: [Kickoff, 'Q3 kick-off']\n---\nBody words.\n";
    const { metadata, chunks } = chunkMarkdown(md);
    expect(metadata).toEqual({ type: "Meeting", types: ["Meeting"], tags: ["planning", "q3"], aliases: ["Kickoff", "Q3 kick-off"] });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].text).toBe("Body words.");
    expect(chunks.some((c) => c.text.includes("type:"))).toBe(false);
    expect(frontmatterMetadata("tags: a, #b c")).toMatchObject({ tags: ["a", "b", "c"], type: null });
  });

  it("packs a long section into balanced chunks within the limit, with overlap", () => {
    const md = `## Leave\n\n${prose(40)}\n\n${prose(40)}\n\n${prose(40)}\n`;
    const { chunks } = chunkMarkdown(md, { title: "P" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.heading).toBe("P › Leave");
      expect(c.tokens).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
    }
    // Each chunk after the first starts with the tail of the one before.
    for (let i = 1; i < chunks.length; i++) {
      const head = chunks[i].text.split("\n\n")[0];
      expect(head.length).toBeGreaterThan(0);
      expect(chunks[i - 1].text.endsWith(head)).toBe(true);
      expect(estimateTokens(head)).toBeLessThanOrEqual(60);
    }
  });

  it("splits an oversized paragraph at sentence boundaries", () => {
    const { chunks } = chunkMarkdown(prose(120));
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      expect(c.tokens).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
      expect(c.text.trim().endsWith(".")).toBe(true);
    }
  });

  it("never splits a table, code fence or callout, even one over the limit", () => {
    const rows = Array.from({ length: 300 }, (_, i) => `| row ${i} | value ${i} |`).join("\n");
    const table = `| a | b |\n| --- | --- |\n${rows}`;
    const code = "```ts\n" + Array.from({ length: 300 }, (_, i) => `const v${i} = ${i}; // padding words here`).join("\n") + "\n```";
    const callout = "> [!note] Big\n" + Array.from({ length: 200 }, (_, i) => `> ${sentence(i)}`).join("\n");
    const md = `## Data\n\nBefore.\n\n${table}\n\n${code}\n\n${callout}\n\nAfter.\n`;
    const { chunks } = chunkMarkdown(md);
    const holding = (needle: string) => chunks.filter((c) => c.text.includes(needle));
    expect(holding("| a | b |")).toHaveLength(1);
    expect(holding("| a | b |")[0].text).toContain("| row 299 | value 299 |");
    expect(holding("const v0 =")).toHaveLength(1);
    expect(holding("const v0 =")[0].text).toContain("const v299 =");
    expect(holding("[!note] Big")).toHaveLength(1);
    expect(holding("[!note] Big")[0].text).toContain(sentence(199));
    // No overlap is cut out of an atomic block either.
    expect(holding("| row 150 |")).toHaveLength(1);
    expect(holding("const v150 =")).toHaveLength(1);
  });

  it("keeps a block's ^id as its chunk id and strips the anchor from the text", () => {
    const md = "## Rules ^rules\n\nFirst rule. ^r1\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n^tbl\n\n## Other\n\nPlain. ^p\n";
    const { chunks } = chunkMarkdown(md);
    expect(ids(chunks)).toEqual(["b:rules", "b:p"]);
    expect(chunks[0].blockIds).toEqual(["rules", "r1", "tbl"]);
    expect(chunks[0].blockId).toBe("rules");
    expect(chunks[0].text).not.toMatch(/\^r1|\^tbl/);
    expect(chunks[1].text).toBe("Plain.");
  });

  it("gives every chunk a unique id when anchors repeat or a section splits", () => {
    const md = `## A ^dup\n\n${prose(60)}\n\n${prose(60)}\n\n## B ^dup\n\nSame. ^x\n\n## C\n\nSame.\n\n## C\n\nSame.\n`;
    const { chunks } = chunkMarkdown(md);
    expect(new Set(ids(chunks)).size).toBe(chunks.length);
    expect(ids(chunks)[0]).toBe("b:dup");
    // The second section's heading id is taken; its paragraph's id is used instead.
    expect(chunks.find((c) => c.heading === "A")).toBeTruthy();
    expect(chunks.find((c) => c.heading === "B")?.id).toBe("b:x");
    const cs = chunks.filter((c) => c.heading === "C");
    expect(cs).toHaveLength(2);
    expect(cs[1].id).toBe(`${cs[0].id}~2`);
  });

  it("keeps every other chunk's id and hash when one section is edited", () => {
    const before = `# Page\n\nIntro.\n\n## Leave\n\n${prose(10)}\n\n## Travel\n\n${prose(10, "travel")}\n\n## Tools\n\nLaptop. ^tools\n`;
    const after = before.replace("Sentence 3 explains how travel works", "Sentence 3 explains how business travel works");
    const a = chunkMarkdown(before, { title: "Page" }).chunks;
    const b = chunkMarkdown(after, { title: "Page" }).chunks;
    expect(b).toHaveLength(a.length);
    const changed = a.map((c, i) => c.id !== b[i].id || c.contentHash !== b[i].contentHash);
    expect(changed).toEqual(a.map((c) => c.heading === "Page › Travel"));
    // A rename changes no id, only the hash of what an embedder sees.
    const renamed = chunkMarkdown(before, { title: "Renamed" }).chunks;
    expect(ids(renamed)).toEqual(ids(chunkMarkdown(before, { title: "Other" }).chunks));
    expect(renamed[1].contentHash).not.toBe(a[1].contentHash);
  });

  it("keeps a heading with nothing under it findable, and skips one with subsections", () => {
    const { chunks } = chunkMarkdown("## Parent\n\n### Child\n\nText.\n\n## Lonely heading\n");
    expect(chunks.map((c) => [c.heading, c.text])).toEqual([
      ["Parent › Child", "Text."],
      ["Lonely heading", "Lonely heading"],
    ]);
  });

  it("handles empty, frontmatter-only and whitespace notes", () => {
    expect(chunkMarkdown("").chunks).toEqual([]);
    expect(chunkMarkdown("   \n\n").chunks).toEqual([]);
    expect(chunkMarkdown("---\ntype: x\n---\n").chunks).toEqual([]);
    expect(chunkMarkdown("---\ntype: x\n---\n").metadata.type).toBe("x");
  });

  it("splits a giant word without halving a surrogate pair, and a giant list by item", () => {
    const blob = "😀".repeat(3000);
    const { chunks } = chunkMarkdown(blob);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((c) => c.text).join("")).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    const list = Array.from({ length: 200 }, (_, i) => `- Item ${i} ${sentence(i)}\n  continued detail ${i}`).join("\n");
    const lc = chunkMarkdown(list).chunks;
    expect(lc.length).toBeGreaterThan(1);
    for (const c of lc) {
      const own = c.text.split("\n\n").at(-1)!;
      expect(own.startsWith("- Item")).toBe(true);
    }
    expect(lc.some((c) => c.text.includes("- Item 199") && c.text.includes("continued detail 199"))).toBe(true);
  });

  it("never splits a fenced block inside a list item, and keeps every item's fence closed", () => {
    const code = Array.from({ length: 220 }, (_, i) => `    const v${i} = compute(${i}); // padding text`).join("\n");
    const md = `- First item ${sentence(1)}\n- Item with code:\n\n    \`\`\`ts\n${code}\n- not an item, still code\n    \`\`\`\n- Last item ${sentence(2)}\n`;
    const { chunks } = chunkMarkdown(md);
    const withCode = chunks.filter((c) => c.text.includes("const v"));
    expect(withCode).toHaveLength(1);
    expect(withCode[0].text).toContain("const v0 =");
    expect(withCode[0].text).toContain("const v219 =");
    expect(withCode[0].text).toContain("- not an item, still code");
    for (const c of chunks) expect((c.text.match(/```/g) ?? []).length % 2, c.text.slice(0, 40)).toBe(0);
  });

  it("never splits a fence, math block or bare-pipe table that opens on or under a list marker", () => {
    const lines = (f: (i: number) => string) => Array.from({ length: 220 }, (_, i) => f(i)).join("\n");
    const fence = `- First ${sentence(1)}\n- \`\`\`js\n${lines((i) => `  const v${i} = compute(${i}); // padding`)}\n  \`\`\`\n- Last ${sentence(2)}\n`;
    const math = `- First ${sentence(1)}\n- $$\n${lines((i) => `  x_{${i}} = y^{${i}} + z_{${i}} \\\\`)}\n  $$\n- Last ${sentence(2)}\n`;
    const table = `- First ${sentence(1)}\n- Table:\n\n  col1 | col2\n  --- | ---\n${lines((i) => `  row ${i} | value ${i}`)}\n- Last ${sentence(2)}\n`;
    for (const [md, first, last] of [
      [fence, "const v0 =", "const v219 ="],
      [math, "x_{0}", "x_{219}"],
      [table, "row 0 |", "row 219 |"],
    ] as const) {
      const { chunks } = chunkMarkdown(md);
      const holding = chunks.filter((c) => c.text.includes(first) || c.text.includes(last));
      expect(holding, first).toHaveLength(1);
      expect(holding[0].text).toContain(first);
      expect(holding[0].text).toContain(last);
      for (const c of chunks) expect((c.text.match(/```/g) ?? []).length % 2).toBe(0);
      for (const c of chunks) expect((c.text.match(/\$\$/g) ?? []).length % 2).toBe(0);
    }
  });

  it("keeps a literal ^word in fences and math that open on a list marker or under a quote", () => {
    const md = "- ```js\n  result = a ^mask\n  ```\n- $$\n  x ^power\n  $$\n- plain item ^t-9\n\n> ```\n> b ^bits\n> ```\n";
    const text = chunkMarkdown(md).chunks.map((c) => c.text).join("\n\n");
    expect(text).toContain("result = a ^mask");
    expect(text).toContain("x ^power");
    expect(text).toContain("> b ^bits");
    expect(text).not.toContain("^t-9");
  });

  it("never closes a list item's fence on a literal `- ```` line inside it (#230)", () => {
    const pad = Array.from({ length: 220 }, (_, i) => `  const v${i} = compute(${i}); // padding`).join("\n");
    const md = `- First ${sentence(1)}\n- \`\`\`js\n  - \`\`\`\n  y = b ^bits\n${pad}\n  \`\`\`\n- next item ^real\n`;
    const { chunks } = chunkMarkdown(md);
    const holding = chunks.filter((c) => c.text.includes("const v") || c.text.includes("^bits"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  - ```\n  y = b ^bits");
    expect(holding[0].text).toContain("const v0 =");
    expect(holding[0].text).toContain("const v219 =");
    const text = chunks.map((c) => c.text).join("\n\n");
    expect(text).toContain("- next item");
    expect(text).not.toContain("^real");
  });

  it("never starts a list item on a `2. cell | x` row of a bare-pipe table in a list item (#230)", () => {
    const rows = Array.from({ length: 96 }, (_, i) => (i % 2 ? `  2. second cell | second ${i}` : `  row ${i} | value ${i}`)).join("\n");
    const md = `- Table:\n\n  col1 | col2\n  --- | ---\n${rows}\n- Last ${sentence(2)}\n`;
    const { chunks } = chunkMarkdown(md);
    const holding = chunks.filter((c) => c.text.includes("col1 | col2") || c.text.includes("second 95"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  row 0 | value 0");
    expect(holding[0].text).toContain("  2. second cell | second 95");
    expect(chunks.some((c) => c.text.includes(`- Last ${sentence(2)}`))).toBe(true);
  });

  it("ends a list item's table at a sibling item, even one holding a `|` (#230)", () => {
    const siblings = Array.from({ length: 40 }, (_, i) => `- Item ${i} ${sentence(i)} | annotation [[Note|Alias]]`).join("\n");
    const md = `- Table:\n\n  a | b\n  --- | ---\n  1 | 2\n${siblings}\n`;
    const { chunks } = chunkMarkdown(md);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokens).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
    const holding = chunks.filter((c) => c.text.includes("--- | ---"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  1 | 2");
    expect(chunks.some((c) => c.text.includes("- Item 39 "))).toBe(true);
  });

  it("keeps a list item's table whole across a one-cell row with no `|` (#230)", () => {
    const rows = Array.from({ length: 96 }, (_, i) =>
      i === 10 ? "  summary row" : i > 10 && i % 2 ? `  2. cell | value ${i}` : `  row ${i} | value ${i}`,
    ).join("\n");
    const md = `- Table:\n\n  col1 | col2\n  --- | ---\n${rows}\n- Last ${sentence(2)}\n`;
    const { chunks } = chunkMarkdown(md);
    const holding = chunks.filter((c) => c.text.includes("col1 | col2") || c.text.includes("value 95"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  summary row");
    expect(holding[0].text).toContain("  2. cell | value 95");
    expect(chunks.some((c) => c.text.includes(`- Last ${sentence(2)}`))).toBe(true);
  });

  it("ends a list item's table by the item's content indent, not an extra-indented delimiter row (#230)", () => {
    const rows = Array.from({ length: 96 }, (_, i) => (i % 2 ? `  2. Next | value ${i}` : `  row ${i} | value ${i}`)).join("\n");
    const md = `- Table:\n\n  col1 | col2\n   --- | ---\n${rows}\n- Last ${sentence(2)}\n`;
    const { chunks } = chunkMarkdown(md);
    const holding = chunks.filter((c) => c.text.includes("col1 | col2") || c.text.includes("value 95"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  2. Next | value 95");
    expect(chunks.some((c) => c.text.includes(`- Last ${sentence(2)}`))).toBe(true);
  });

  it("keeps a `***___` one-cell row in a list item's table: mixed characters are no thematic break (#230)", () => {
    const rows = Array.from({ length: 96 }, (_, i) =>
      i === 10 ? "  ***___" : i > 10 && i % 2 ? `  2. cell | value ${i}` : `  row ${i} | value ${i}`,
    ).join("\n");
    const md = `- Table:\n\n  col1 | col2\n  --- | ---\n${rows}\n- Last ${sentence(2)}\n`;
    const { chunks } = chunkMarkdown(md);
    const holding = chunks.filter((c) => c.text.includes("col1 | col2") || c.text.includes("value 95"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  ***___");
    expect(holding[0].text).toContain("  2. cell | value 95");
  });

  it("tracks a list item's table in a note with CRLF line endings (#230)", () => {
    const rows = Array.from({ length: 96 }, (_, i) => (i % 2 ? `  2. second cell | second ${i}` : `  row ${i} | value ${i}`));
    const md = ["- Table:", "", "  col1 | col2", "  --- | ---", ...rows, `- Last ${sentence(2)}`, ""].join("\r\n");
    const { chunks } = chunkMarkdown(md);
    const holding = chunks.filter((c) => c.text.includes("col1 | col2") || c.text.includes("second 95"));
    expect(holding).toHaveLength(1);
    expect(holding[0].text).toContain("  2. second cell | second 95");
    expect(chunks.some((c) => c.text.includes(`- Last ${sentence(2)}`))).toBe(true);
  });

  it("keeps a literal ^word inside code and math, and strips only real anchors", () => {
    const md = "```js\nresult = a ^mask\n```\n\n^code1\n\n$$\nx ^power\n$$\n\n- item ^t-1\n  ```\n  y = b ^bits\n  ```\n\nProse. ^p1\n";
    const { chunks } = chunkMarkdown(md);
    const text = chunks.map((c) => c.text).join("\n\n");
    expect(text).toContain("result = a ^mask");
    expect(text).toContain("x ^power");
    expect(text).toContain("y = b ^bits");
    expect(text).not.toMatch(/\^code1|\^t-1|\^p1/);
    expect(chunks[0].blockIds).toEqual(expect.arrayContaining(["code1", "p1"]));
  });

  it("counts the separators between paragraphs, so 450 short ones stay under the limit", () => {
    const { chunks } = chunkMarkdown(Array(450).fill("abc").join("\n\n"));
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.tokens).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
    const wide = chunkMarkdown(`## S\n\n${Array(300).fill(sentence(7)).join("\n\n")}`).chunks;
    for (const c of wide) expect(estimateTokens(c.text)).toBeLessThanOrEqual(CHUNK_MAX_TOKENS);
  });

  it("editing one of two identical sections leaves the other's content hash for its embedding", () => {
    const md = "## Same\n\nRepeated words.\n\n## Same\n\nRepeated words.\n";
    const a = chunkMarkdown(md).chunks;
    const b = chunkMarkdown(md.replace("Repeated words.", "Edited words.")).chunks;
    expect(a.map((c) => c.id)).toEqual([a[0].id, `${a[0].id}~2`]);
    // The untouched second section keeps its content hash (its embedding is
    // carried by hash in the store, even though its id lost the ~2).
    expect(b[1].contentHash).toBe(a[1].contentHash);
    expect(b[1].id).toBe(a[0].id);
  });

  it("is deterministic and records offsets of its own blocks", () => {
    const md = "## A\n\nAlpha text.\n\n## B\n\nBeta text.\n";
    const one = chunkMarkdown(md);
    expect(chunkMarkdown(md)).toEqual(one);
    expect(md.slice(one.chunks[1].startOffset, one.chunks[1].endOffset)).toBe("Beta text.");
  });
});
