import { describe, expect, it } from "vitest";
import {
  buildMessages,
  contextBlock,
  MAX_RELATED_NOTES,
  NOTE_CHAR_CAP,
  parseProposalInput,
  PROPOSE_TOOL,
  splitWikilinks,
} from "../prompt";

describe("contextBlock", () => {
  it("wraps the open note, selection and related notes in tags", () => {
    const block = contextBlock({
      note: { path: "Plans/Launch.md", text: "body" },
      selection: "sel",
      related: [{ path: "Pricing.md", text: "free" }],
    });
    expect(block).toContain('<open_note path="Plans/Launch.md">\nbody\n</open_note>');
    expect(block).toContain("<selection>\nsel\n</selection>");
    expect(block).toContain('<related_note path="Pricing.md">\nfree\n</related_note>');
  });

  it("says when no note is open and neutralises quotes in paths", () => {
    expect(contextBlock({ related: [] })).toContain("(no note is open)");
    const block = contextBlock({ note: { path: 'a"><x>.md', text: "" }, related: [] });
    expect(block).toContain('path="a___x_.md"');
  });

  it("caps long notes and the number of related notes", () => {
    const block = contextBlock({
      note: { path: "n.md", text: "x".repeat(NOTE_CHAR_CAP + 50) },
      related: Array.from({ length: MAX_RELATED_NOTES + 3 }, (_, i) => ({ path: `r${i}.md`, text: "t" })),
    });
    expect(block).toContain("[... truncated, 50 more characters]");
    expect(block.match(/<related_note /g)).toHaveLength(MAX_RELATED_NOTES);
  });
});

describe("buildMessages", () => {
  const ctx = { note: { path: "n.md", text: "NOTE" }, related: [] };

  it("puts the context on the last user turn only", () => {
    const msgs = buildMessages(
      [
        { role: "user", text: "first" },
        { role: "assistant", text: "answer" },
      ],
      "second",
      ctx,
    );
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(msgs[0].content).toBe("first");
    expect(msgs[2].content).toContain("<open_note");
    expect(msgs[2].content.endsWith("second")).toBe(true);
  });

  it("keeps roles alternating and starts with a user turn", () => {
    const msgs = buildMessages(
      [
        { role: "assistant", text: "stray" },
        { role: "user", text: "a" },
        { role: "user", text: "b" },
        { role: "assistant", text: "" },
      ],
      "q",
      ctx,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0].role).toBe("user");
    expect(msgs[0].content.startsWith("a\n\nb")).toBe(true);
  });
});

describe("parseProposalInput", () => {
  it("accepts a well-formed call", () => {
    expect(parseProposalInput({ title: "t", anchor: "a", replacement: "b", mode: "replace" })).toEqual({
      title: "t",
      anchor: "a",
      replacement: "b",
      mode: "replace",
    });
  });

  it("refuses anything malformed instead of coercing it", () => {
    expect(parseProposalInput(null)).toBeNull();
    expect(parseProposalInput([])).toBeNull();
    expect(parseProposalInput({ title: "t", anchor: "a", replacement: 3, mode: "replace" })).toBeNull();
    expect(parseProposalInput({ title: "t", anchor: "a", replacement: "b", mode: "overwrite_file" })).toBeNull();
    expect(parseProposalInput({ title: "t", anchor: "a", mode: "replace" })).toBeNull();
  });

  it("the tool schema requires every field the parser needs", () => {
    expect(PROPOSE_TOOL.input_schema.required.sort()).toEqual(["anchor", "mode", "replacement", "title"]);
    expect(PROPOSE_TOOL.strict).toBe(true);
  });
});

describe("splitWikilinks", () => {
  it("splits text and links, honouring aliases", () => {
    expect(splitWikilinks("See [[Pricing questions]] and [[Plans/Q3|the plan]].")).toEqual([
      { type: "text", text: "See " },
      { type: "link", target: "Pricing questions", label: "Pricing questions" },
      { type: "text", text: " and " },
      { type: "link", target: "Plans/Q3", label: "the plan" },
      { type: "text", text: "." },
    ]);
  });

  it("leaves text without links alone", () => {
    expect(splitWikilinks("plain <b>text</b>")).toEqual([{ type: "text", text: "plain <b>text</b>" }]);
  });
});
