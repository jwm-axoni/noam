import { describe, expect, it } from "vitest";
import type { TextOp } from "../src/mcp/doc-writer.js";
import { frontmatterEntries } from "../src/knowledge/markdown.js";
import {
  planSetProperty,
  serializePropertyValue,
  SetPropertyError,
} from "../src/knowledge/frontmatter-set.js";

/**
 * The one-property frontmatter write behind board drags and table edits
 * (pure, no DB): a minimal span, every other byte kept, unsupported shapes
 * refused rather than rewritten, and the result read back by the same reader
 * `/notes-list` uses.
 */

function apply(text: string, ops: TextOp[]): string {
  let out = text;
  for (const op of [...ops].sort((a, b) => b.index - a.index)) {
    out = out.slice(0, op.index) + op.insert + out.slice(op.index + op.deleteLength);
  }
  return out;
}

function set(text: string, key: string, value: string | null): string {
  return apply(text, planSetProperty(text, key, value));
}

function read(text: string, key: string): string[] | undefined {
  return frontmatterEntries(text).find((e) => e.key === key)?.values;
}

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof SetPropertyError ? err.code : "other";
  }
}

const NOTE = "---\ntype: project\nstatus: Planned # set by the team\nowner: Priya Nair\n---\n# Office move\n\nBody text.\n";

describe("planSetProperty", () => {
  it("replaces only the value token and keeps the comment, other keys and the body", () => {
    const out = set(NOTE, "status", "In progress");
    expect(out).toBe(NOTE.replace("status: Planned #", "status: In progress #"));
    expect(read(out, "status")).toEqual(["In progress"]);
    expect(planSetProperty(NOTE, "status", "In progress")).toHaveLength(1);
  });

  it("writes nothing when the value is already there, quoted or not", () => {
    expect(planSetProperty(NOTE, "status", "Planned")).toEqual([]);
    expect(planSetProperty('---\nstatus: "Done"\n---\n', "status", "Done")).toEqual([]);
    expect(planSetProperty(NOTE, "missing", null)).toEqual([]);
    expect(planSetProperty("no frontmatter\n", "status", null)).toEqual([]);
  });

  it("adds a missing key just before the closing line", () => {
    const out = set(NOTE, "due", "2026-12-12");
    expect(out).toContain("owner: Priya Nair\ndue: 2026-12-12\n---\n");
    expect(read(out, "due")).toEqual(["2026-12-12"]);
  });

  it("creates a frontmatter block when the note has none, after a BOM", () => {
    expect(set("# Title\n", "status", "Done")).toBe("---\nstatus: Done\n---\n# Title\n");
    expect(set("﻿# Title\n", "status", "Done")).toBe("﻿---\nstatus: Done\n---\n# Title\n");
    expect(set("", "status", "Done")).toBe("---\nstatus: Done\n---\n");
  });

  it("clears a key by removing its line", () => {
    expect(set(NOTE, "owner", null)).toBe(NOTE.replace("owner: Priya Nair\n", ""));
  });

  it("fills an empty value and keeps a comment after it", () => {
    expect(set("---\nstatus:\n---\n", "status", "Done")).toBe("---\nstatus: Done\n---\n");
    expect(set("---\nstatus: # pick one\n---\n", "status", "Done")).toBe("---\nstatus: Done # pick one\n---\n");
  });

  it("keeps CRLF line endings", () => {
    const crlf = "---\r\nstatus: Planned\r\n---\r\nBody\r\n";
    expect(set(crlf, "status", "Done")).toBe("---\r\nstatus: Done\r\n---\r\nBody\r\n");
    expect(set(crlf, "owner", "Sam")).toBe("---\r\nstatus: Planned\r\nowner: Sam\r\n---\r\nBody\r\n");
  });

  it("replaces quoted values whole, including escapes and doubled quotes", () => {
    expect(set('---\nstatus: "a \\" b" # c\n---\n', "status", "Done")).toBe("---\nstatus: Done # c\n---\n");
    expect(set("---\nstatus: 'it''s'\n---\n", "status", "Done")).toBe("---\nstatus: Done\n---\n");
  });

  it("refuses lists, block scalars, mappings, anchors and duplicates instead of rewriting them", () => {
    expect(code(() => planSetProperty("---\nstatus: [a, b]\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus:\n  - a\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus:\n- a\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus: |\n  a\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus: {a: 1}\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus: &x a\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus: a\nstatus: b\n---\n", "status", "x"))).toBe("duplicate_key");
    expect(code(() => planSetProperty("---\nstatus: a\n", "status", "x"))).toBe("unsupported_frontmatter");
  });

  it("refuses a clear it can't make safely, leaving the note as it was", () => {
    // Deleting the line would leave an alias dangling, an orphaned block or half a flow list.
    expect(code(() => planSetProperty("---\nbase: &x val\nother: *x\n---\n", "base", null))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\na: b\ndesc: |\n\n  text\n---\n", "desc", null))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus: [a,\nb]\n---\n", "status", null))).toBe("unsupported_frontmatter");
    expect(code(() => planSetProperty("---\nstatus: [Planned]\n---\n", "status", null))).toBe("unsupported_value");
    expect(set("---\nstatus: Planned # note\nb: 1\n---\n", "status", null)).toBe("---\nb: 1\n---\n");
  });

  it("sees a block list past blank and comment lines", () => {
    expect(code(() => planSetProperty("---\ntags:\n\n  - a\n  - b\n---\n", "tags", "x"))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\ntags:\n\n  - a\n---\n", "tags", null))).toBe("unsupported_value");
    expect(code(() => planSetProperty("---\nstatus:\n# why\n- a\n---\n", "status", "x"))).toBe("unsupported_value");
    expect(set("---\nstatus:\n\nb: 1\n---\n", "status", "x")).toBe("---\nstatus: x\n\nb: 1\n---\n");
  });

  it("refuses a key the reader sees but YAML doesn't, and a quoted value over several lines", () => {
    expect(code(() => planSetProperty("---\nstatus:done\n---\n", "status", "x"))).toBe("unsupported_frontmatter");
    expect(code(() => planSetProperty('---\ntitle: "foo\nstatus: x"\n---\n', "status", "y"))).toBe("unsupported_frontmatter");
  });

  it("refuses bad keys and values", () => {
    expect(code(() => planSetProperty(NOTE, "noam_kind", "x"))).toBe("invalid_key");
    expect(code(() => planSetProperty(NOTE, "a:b", "x"))).toBe("invalid_key");
    expect(code(() => planSetProperty(NOTE, "", "x"))).toBe("invalid_key");
    expect(code(() => planSetProperty(NOTE, "status", "a\nb: c"))).toBe("invalid_value");
    expect(code(() => planSetProperty(NOTE, "status", " padded"))).toBe("invalid_value");
    expect(code(() => planSetProperty(NOTE, "status", ""))).toBe("invalid_value");
    expect(code(() => planSetProperty(NOTE, "status", "x".repeat(501)))).toBe("invalid_value");
    expect(code(() => planSetProperty(NOTE, "status", "a‮b"))).toBe("invalid_value");
  });

  it("does not mistake a body line or a nested key for the frontmatter key", () => {
    const text = "---\nmeta:\n  status: nested\n---\nstatus: body\n";
    expect(code(() => planSetProperty(text, "meta", "x"))).toBe("unsupported_value");
    expect(set(text, "status", "Done")).toBe("---\nmeta:\n  status: nested\nstatus: Done\n---\nstatus: body\n");
  });
});

describe("planSetProperty on shapes it does not model", () => {
  it("refuses an indented root mapping instead of adding a column-0 key beside it", () => {
    const text = "---\n  owner: Alice\n  status: Planned\n---\n";
    expect(code(() => planSetProperty(text, "status", "Done"))).toBe("unsupported_frontmatter");
    expect(code(() => planSetProperty(text, "due", "2026-12-12"))).toBe("unsupported_frontmatter");
    expect(code(() => planSetProperty("---\n- a\n- b\n---\n", "status", "Done"))).toBe("unsupported_frontmatter");
  });

  it("refuses a {…} or […] that runs onto the next lines, for a set and a clear", () => {
    const map = "---\nmeta: {\nstatus: Planned,\nowner: Alice\n}\n---\n";
    expect(code(() => planSetProperty(map, "status", "Done"))).toBe("unsupported_frontmatter");
    expect(code(() => planSetProperty(map, "status", null))).toBe("unsupported_frontmatter");
    const half = "---\ntags: [a,\nstatus: b]\n---\n";
    expect(code(() => planSetProperty(half, "status", "Done"))).toBe("unsupported_frontmatter");
    // On one line it is just another key's value.
    expect(set("---\nmeta: {a: 1, b: \"}\"}\nstatus: x\n---\n", "status", "Done")).toBe(
      '---\nmeta: {a: 1, b: "}"}\nstatus: Done\n---\n',
    );
  });

  it("refuses a column-0 line that is no key", () => {
    expect(code(() => planSetProperty("---\nstatus: x\njust words\n---\n", "status", "Done"))).toBe(
      "unsupported_frontmatter",
    );
  });

  it("refuses text after a quoted value, which YAML rejects", () => {
    expect(code(() => planSetProperty('---\nstatus: "a" trailing\n---\n', "status", "Done"))).toBe(
      "unsupported_frontmatter",
    );
    expect(code(() => planSetProperty('---\nstatus: "x"#c\n---\n', "status", "Done"))).toBe("unsupported_frontmatter");
    expect(code(() => planSetProperty("---\nowner: 'a' b\nstatus: x\n---\n", "status", "Done"))).toBe(
      "unsupported_frontmatter",
    );
    // A comment after the quote is fine.
    expect(set('---\nstatus: "a" # note\n---\n', "status", "Done")).toBe("---\nstatus: Done # note\n---\n");
  });

  it("quotes an apostrophe so a comment beside it never reads as part of the value", () => {
    const out = set("---\nstatus: Open # set by triage\n---\n", "status", "Won't fix");
    expect(out).toBe('---\nstatus: "Won\'t fix" # set by triage\n---\n');
    expect(read(out, "status")).toEqual(["Won't fix"]);
  });

  it("rewrites a plain null-like value to the string asked for", () => {
    for (const plain of ["null", "~", "Null", "NULL", "true"]) {
      const value = plain === "~" ? "~" : plain;
      const text = `---\nstatus: ${plain}\n---\n`;
      expect(set(text, "status", value)).toBe(`---\nstatus: ${JSON.stringify(value)}\n---\n`);
      expect(read(set(text, "status", value), "status")).toEqual([value]);
    }
    expect(planSetProperty('---\nstatus: "null"\n---\n', "status", "null")).toEqual([]);
  });
});

describe("serializePropertyValue", () => {
  it("reads back as the same string", () => {
    for (const value of ["In progress", "true", "no", "3", "1e3", "a: b", "x #y", "#tag", "- item", "[x]", "Zoë", 'say "hi"', "trailing.", "2026-12-12"]) {
      const text = `---\nk: ${serializePropertyValue(value)}\n---\n`;
      expect(read(text, "k"), value).toEqual([value]);
    }
  });

  it("quotes only what YAML would not read as plain text", () => {
    expect(serializePropertyValue("In progress")).toBe("In progress");
    expect(serializePropertyValue("2026-12-12")).toBe("2026-12-12");
    expect(serializePropertyValue("true")).toBe('"true"');
    expect(serializePropertyValue("42")).toBe('"42"');
    expect(serializePropertyValue("a: b")).toBe('"a: b"');
    expect(serializePropertyValue("2026-13-45")).toBe('"2026-13-45"');
  });
});
