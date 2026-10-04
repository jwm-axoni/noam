import { describe, expect, it } from "vitest";
import {
  ASK_AGENT,
  caretProposal,
  locateAnchor,
  locateProposal,
  planAccept,
  resolveProposal,
  type AskProposal,
} from "../proposals";

const NOTE = "# Launch\n\nThe beta opens to fifty teams who already self-host the server.\n\n## Open questions\n- Pricing\n";

function resolved(input: Parameters<typeof resolveProposal>[2], doc = NOTE): AskProposal {
  const p = resolveProposal(doc, "doc-1", input, 1000);
  if (typeof p === "string") throw new Error(`expected a proposal, got ${p}`);
  return p;
}

const apply = (doc: string, p: AskProposal) => {
  const plan = planAccept(doc, p);
  if (!plan) return null;
  return doc.slice(0, plan.from) + plan.insert + doc.slice(plan.to);
};

describe("locateAnchor", () => {
  it("finds a unique anchor and refuses missing, repeated or empty ones", () => {
    expect(locateAnchor("a fifty b", "fifty")).toEqual({ from: 2, to: 7 });
    expect(locateAnchor("a b", "fifty")).toBe("anchor_missing");
    expect(locateAnchor("fifty fifty", "fifty")).toBe("anchor_ambiguous");
    expect(locateAnchor("abc", "")).toBe("empty_anchor");
  });
});

describe("resolveProposal", () => {
  it("turns a replace into a pending suggestion authored by the Ask agent", () => {
    const p = resolved({ title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" });
    expect(p).toMatchObject({
      docId: "doc-1",
      kind: "replace",
      before: "fifty",
      after: "twenty",
      state: "pending",
      author: ASK_AGENT,
    });
    expect(NOTE.slice(p.from, p.to)).toBe("fifty");
  });

  it("an empty replacement is a delete; insert_after lands after the anchor", () => {
    expect(resolved({ title: "x", anchor: " already", replacement: "", mode: "replace" }).kind).toBe("delete");
    const ins = resolved({ title: "Add item", anchor: "- Pricing", replacement: "\n- Rollout comms", mode: "insert_after" });
    expect(ins).toMatchObject({ kind: "insert", before: "", after: "\n- Rollout comms" });
    expect(ins.from).toBe(NOTE.indexOf("- Pricing") + "- Pricing".length);
  });

  it("refuses no-op edits and anchors that do not pin one place", () => {
    expect(resolveProposal(NOTE, "d", { title: "x", anchor: "fifty", replacement: "fifty", mode: "replace" })).toBe("no_change");
    expect(resolveProposal(NOTE, "d", { title: "x", anchor: "se", replacement: "a", mode: "replace" })).toBe("anchor_ambiguous");
    expect(resolveProposal(NOTE, "d", { title: "x", anchor: "Pricing", replacement: "", mode: "insert_after" })).toBe("no_change");
  });

  it("gives every proposal its own id", () => {
    const a = resolved({ title: "a", anchor: "fifty", replacement: "twenty", mode: "replace" });
    const b = resolved({ title: "b", anchor: "fifty", replacement: "ten", mode: "replace" });
    expect(a.id).not.toBe(b.id);
  });
});

describe("accepting against a document that moved on", () => {
  const p = resolved({ title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" });

  it("applies in place when nothing changed", () => {
    expect(apply(NOTE, p)).toBe(NOTE.replace("fifty", "twenty"));
  });

  it("follows the anchor when a teammate typed above it", () => {
    const edited = NOTE.replace("# Launch", "# Launch plan (v2)");
    expect(locateProposal(edited, p)).not.toBeNull();
    expect(apply(edited, p)).toBe(edited.replace("fifty", "twenty"));
  });

  it("is stale once the targeted text is gone or no longer unique", () => {
    expect(apply(NOTE.replace("fifty", "forty"), p)).toBeNull();
    // Shifted AND repeated: the stored range no longer holds it and the anchor is ambiguous.
    expect(apply(`fifty and ${NOTE}`, p)).toBeNull();
  });

  it("an insert follows its anchor and goes stale with it", () => {
    const ins = resolved({ title: "Add", anchor: "- Pricing", replacement: "\n- Comms", mode: "insert_after" });
    const edited = `Intro line\n${NOTE}`;
    expect(apply(edited, ins)).toBe(edited.replace("- Pricing", "- Pricing\n- Comms"));
    expect(apply(NOTE.replace("- Pricing", "- Cost"), ins)).toBeNull();
  });

  it("a replace whose target was copied in at its old offset is refused, not applied to the copy", () => {
    const doc = "foo bar\n";
    const p = resolved({ title: "x", anchor: "foo", replacement: "baz", mode: "replace" }, doc);
    expect(p.from).toBe(0);
    expect(apply(`foo ${doc}`, p)).toBeNull();
    expect(apply(`Intro\n${doc}`, p)).toBe("Intro\nbaz bar\n");
  });

  it("a caret insert follows the text before it when someone types above", () => {
    const doc = "Intro line\nOwner: Sam\nRest of the note\n";
    const pos = doc.indexOf("\nRest");
    const c = caretProposal("doc-1", doc, pos, " (backup: Ana)")!;
    expect(apply(doc, c)).toBe(doc.replace("Sam", "Sam (backup: Ana)"));
    const edited = `A teammate's new line\n${doc}`;
    expect(apply(edited, c)).toBe(edited.replace("Sam", "Sam (backup: Ana)"));
    // The text that pinned it is gone: refused, not dropped at the old offset.
    expect(apply(doc.replace("Owner: Sam", "Owner: Kim"), c)).toBeNull();
  });

  it("a caret insert at the top needs no anchor; one with no distinctive text before it is refused", () => {
    const top = caretProposal("doc-1", "abc", 0, "X")!;
    expect(apply("zzabc", top)).toBe("Xzzabc");
    expect(caretProposal("doc-1", "abab", 2, "X")).toBeNull();
  });
});

describe("planAccept is minimal", () => {
  it("only rewrites the characters that differ", () => {
    const doc = "We widen it once the guard has run clean for two weeks.";
    const p = resolved(
      { title: "x", anchor: "the guard has run clean for two weeks", replacement: "the guard has run clean for three weeks", mode: "replace" },
      doc,
    );
    const plan = planAccept(doc, p)!;
    // "two" -> "three" share their leading "t": only "wo" is replaced.
    expect(doc.slice(plan.from, plan.to)).toBe("wo");
    expect(plan.insert).toBe("hree");
    expect(apply(doc, p)).toBe("We widen it once the guard has run clean for three weeks.");
  });

  it("a pure deletion inserts nothing", () => {
    const p = resolved({ title: "x", anchor: " already", replacement: "", mode: "replace" });
    const plan = planAccept(NOTE, p)!;
    expect(plan.insert).toBe("");
    expect(NOTE.slice(plan.from, plan.to)).toBe(" already");
  });
});
