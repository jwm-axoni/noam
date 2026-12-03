import { describe, expect, it } from "vitest";
import { createAnswerDecoder } from "../src/ask/answer-stream.js";

/** Feed `raw` in the given pieces; return what was emitted. */
function decode(pieces: string[]): string[] {
  const out: string[] = [];
  const push = createAnswerDecoder((t) => out.push(t));
  for (const p of pieces) push(p);
  return out;
}

function everySplit(raw: string): string[][] {
  const splits: string[][] = [];
  for (let i = 0; i <= raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
  return splits;
}

describe("streamed answer decoder", () => {
  const answer = 'Line one\n"quoted" \\ back/slash \t tab — café 🚀 \u0001 end';
  const raw = JSON.stringify({
    answer,
    cited: ["S1", "S2.1"],
    suggestions: [{ description: "x", type: "replace", target: '"answer": "no"', text: "y" }],
  });

  it("emits exactly the answer's text, whatever the chunk boundaries", () => {
    for (const pieces of everySplit(raw)) expect(decode(pieces).join("")).toBe(answer);
    // One character at a time, too (UTF-16 units, so a surrogate pair is split).
    const units = raw.split("");
    const out = decode(units);
    expect(out.join("")).toBe(answer);
    // No piece ends in half a character.
    for (const t of out) expect(/[\ud800-\udbff]$/.test(t)).toBe(false);
  });

  it("decodes \\u escapes, including a surrogate pair split across chunks", () => {
    const escaped = '{"answer":"a\\ud83d\\ude80b \\u00e9","cited":[],"suggestions":[]}';
    for (const pieces of everySplit(escaped)) expect(decode(pieces).join("")).toBe("a🚀b é");
  });

  it("never emits the model's JSON: not cited, not suggestions, not a nested answer key", () => {
    const nested = JSON.stringify({
      cited: ["S1"],
      suggestions: [{ answer: "nested, never sent", description: "d", type: "replace", target: "t", text: "u" }],
      answer: "only this",
    });
    expect(decode([nested]).join("")).toBe("only this");
    const none = JSON.stringify({ cited: ["S9"], suggestions: [] });
    expect(decode([none])).toEqual([]);
    // A string VALUE that reads "answer" is not the key.
    expect(decode(['{"cited":["answer"],"answer":"real","suggestions":[]}']).join("")).toBe("real");
  });

  it("stops at the answer's closing quote", () => {
    const out = decode(['{"answer":"done"', ',"cited":["S1"],"suggestions":[{"text":"after"}]}']);
    expect(out.join("")).toBe("done");
  });
});
