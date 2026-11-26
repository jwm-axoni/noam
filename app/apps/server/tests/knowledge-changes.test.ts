import { describe, expect, it } from "vitest";
import { attributeChanges, contributors, countChanges, joinsChanges, type ChangeOp } from "../src/knowledge/changes.js";

/** Pure: the published text against the draft, credited per saved version. */

const dana = { id: "u-dana", name: "Dana Ruiz" };
const jordan = { id: "u-jordan", name: "Jordan Miles" };

const before = (ops: ChangeOp[]) => ops.filter((o) => o.t !== "+").map((o) => o.text).join("");
const after = (ops: ChangeOp[]) => ops.filter((o) => o.t !== "-").map((o) => o.text).join("");

describe("attributeChanges", () => {
  it("rebuilds both texts exactly and credits each change to who made it", () => {
    const pub = "Answer within 2 working days.\nFinance reviews anything over $250k.\n";
    const v1 = "Answer within 1 working day.\nFinance reviews anything over $250k.\n";
    const live = "Answer within 1 working day.\nPartners need an OK.\n";
    const ops = attributeChanges(pub, [
      { text: v1, by: dana },
      { text: live, by: jordan },
    ]);
    expect(before(ops)).toBe(pub);
    expect(after(ops)).toBe(live);
    const by = (t: "+" | "-", s: string) => (ops.find((o) => o.t === t && o.text.includes(s)) as { by: unknown })?.by;
    expect(by("-", "2")).toEqual(dana);
    expect(by("+", "day")).toEqual(dana);
    expect(by("-", "Finance")).toEqual(jordan);
    expect(by("+", "Partners")).toEqual(jordan);
    expect(countChanges(ops)).toBe(2);
    expect(contributors(ops)).toEqual([dana, jordan]);
  });

  it("no change is no op, and a change undone later is not a change", () => {
    const pub = "Same text here.";
    expect(attributeChanges(pub, [{ text: pub, by: dana }])).toEqual([{ t: "=", text: pub }]);
    const ops = attributeChanges(pub, [
      { text: "Same new text here.", by: dana },
      { text: pub, by: jordan },
    ]);
    expect(countChanges(ops)).toBe(0);
    expect(after(ops)).toBe(pub);
  });

  it("keeps rebuilding exactly when the middle is too big to align word by word", () => {
    const words = (n: number, w: string) => Array.from({ length: n }, (_, i) => `${w}${i}`).join(" ");
    const pub = `head ${words(800, "a")} tail`;
    const live = `head ${words(800, "b")} tail`;
    const ops = attributeChanges(pub, [{ text: live, by: dana }]);
    expect(before(ops)).toBe(pub);
    expect(after(ops)).toBe(live);
    expect(countChanges(ops)).toBe(1);
  });

  it("an empty published text is all additions", () => {
    const ops = attributeChanges("", [{ text: "New page", by: dana }]);
    expect(ops).toEqual([{ t: "+", text: "New page", by: dana, at: null }]);
  });

  it("dates each change by the save that carried it, the newest when one person saved a run twice", () => {
    const pub = "Leads go to the owner.";
    const ops = attributeChanges(pub, [
      { text: "Leads go to the owner. Partners first.", by: dana, at: "2026-11-24T10:00:00.000Z" },
      { text: "Leads go to the owner. Partners first, always.", by: dana, at: "2026-11-25T10:00:00.000Z" },
      { text: "Named leads go to the owner. Partners first, always.", by: jordan, at: null },
    ]);
    const added = ops.filter((o) => o.t === "+") as { text: string; by: unknown; at: string | null }[];
    expect(added[0]).toMatchObject({ text: "Named leads", by: jordan, at: null });
    expect(added[1]).toMatchObject({ by: dana, at: "2026-11-25T10:00:00.000Z" });
    expect(added[1].text).toContain("Partners first, always.");
  });

  it("counts one change per person's edit, joined across at most two words on a line", () => {
    const pub = "| 10% to 20% | lead | 2 working days |\n\nThen term length.\n";
    const v1 = "| 10% to 20% | lead | 1 working day |\n\nThen term length.\n";
    const live = "| 10% to 20% | lead | 1 working day |\n\nThen term length. Partners need an OK.\n";
    const ops = attributeChanges(pub, [
      { text: v1, by: dana },
      { text: live, by: jordan },
    ]);
    expect(countChanges(ops)).toBe(2);
    expect(joinsChanges(" working ")).toBe(true);
    expect(joinsChanges("\n\n")).toBe(false);
  });

  it("a replaced word put back later is not a change", () => {
    const ops = attributeChanges("A B C", [
      { text: "A X C", by: dana },
      { text: "A B C D", by: jordan },
    ]);
    expect(after(ops)).toBe("A B C D");
    expect(before(ops)).toBe("A B C");
    expect(ops.filter((o) => o.t !== "=")).toEqual([{ t: "+", text: " D", by: jordan, at: null }]);
    expect(countChanges(ops)).toBe(1);
  });

  it("a section cut in one save and pasted elsewhere in a later save stays one move, every change credited", () => {
    const pub = "## Discounts\n\nAsk the lead first.\n\n## Terms\n\nNet 30 by default.\n";
    const v1 = "## Terms\n\nNet 30 by default.\n";
    const live = "## Terms\n\nNet 30 by default.\n\n## Discounts\n\nAsk the lead first.\n";
    const ops = attributeChanges(pub, [
      { text: v1, by: dana },
      { text: live, by: dana },
    ]);
    expect(before(ops)).toBe(pub);
    expect(after(ops)).toBe(live);
    expect(countChanges(ops)).toBe(2);
    expect(ops.filter((o) => o.t !== "=").every((o) => (o as { by: unknown }).by !== null)).toBe(true);

    const small = attributeChanges("K M1 M2 M3", [
      { text: "K", by: dana },
      { text: "M1 M2 M3 K", by: jordan },
    ]);
    expect(after(small)).toBe("M1 M2 M3 K");
    expect(small.find((o) => o.t === "=" && o.text.includes("K"))).toBeTruthy();
    expect(countChanges(small)).toBe(2);
  });

  it("one person's removal next to another's addition stays two changes, never word salad", () => {
    const pub = "Then term length.\n\nFinance reviews anything over $250k. A request goes to the lead.\n";
    const v1 = "Then term length.\n\nA request goes to the lead.\n";
    const live = "Then term length. Deals with a partner involved also need an OK.\n\nA request goes to the lead.\n";
    const ops = attributeChanges(pub, [
      { text: v1, by: dana },
      { text: live, by: jordan },
    ]);
    expect(before(ops)).toBe(pub);
    expect(after(ops)).toBe(live);
    expect(countChanges(ops)).toBe(2);
    expect(ops.filter((o) => o.t !== "=").map((o) => o.t)).toEqual(["+", "-"]);
  });
});
