import { describe, expect, it } from "vitest";
import type { NeedsReviewItem, ToSortItem } from "../../lib/reviewTypes";
import type { InboxRow } from "../inboxModel";
import {
  confirmLabel,
  doneReason,
  doneWord,
  inboxOpensAsSheet,
  inHand,
  LAYOUT_SETTLE_MS,
  movesLayout,
  NOTHING_IN_HAND,
  phoneActions,
  phoneInbox,
  pickedWrite,
  placeSettled,
  pressActs,
  pressGate,
  rowWrites,
  settlesHere,
  type RowsInHand,
} from "../inboxPhoneModel";

const NOW = Date.parse("2026-11-27T12:00:00Z");

const sortRow = (docId: string, suggestion: ToSortItem["suggestion"] = null): InboxRow => ({
  kind: "sort",
  key: `s:${docId}`,
  item: { docId, vaultId: "v", relPath: `Notes/${docId}.md`, excerpt: null, createdAt: new Date(NOW).toISOString(), by: { kind: "you" }, suggestion },
});
const reviewRow = (docId: string, state: string, extra: Partial<NeedsReviewItem> = {}): InboxRow => ({
  kind: "review",
  key: `r:${docId}`,
  item: { docId, vaultId: "v", title: docId, relPath: `HR/${docId}.md`, state, reasons: [], since: null, lastReviewedAt: null, reviewDueAt: null, ...extra },
});

describe("where the phone Inbox is drawn", () => {
  it("is Serenity at phone width only", () => {
    expect(phoneInbox("serenity", true)).toBe(true);
    expect(phoneInbox("serenity", false)).toBe(false);
    expect(phoneInbox("graphite", true)).toBe(false);
    expect(phoneInbox(null, true)).toBe(false);
  });

  it("opens as a sheet over an open page, else as the full-screen list", () => {
    expect(inboxOpensAsSheet({ phoneInbox: true, onNote: true })).toBe(true);
    expect(inboxOpensAsSheet({ phoneInbox: true, onNote: false })).toBe(false);
    expect(inboxOpensAsSheet({ phoneInbox: false, onNote: true })).toBe(false);
  });
});

describe("what a phone row offers", () => {
  const types = ["doc", "meeting", "Policy"];

  it("a suggested page: Change opens the types (the suggested one first) and Leave; File it files it", () => {
    const a = phoneActions(sortRow("call", { type: "meeting", why: "name" }), types, NOW);
    expect(a.trigger).toBe("Change");
    expect(a.main).toEqual({ does: "file", label: "File it" });
    expect(a.choices.map((c) => c.label)).toEqual(["Meeting", "Doc", "Policy", "Leave without a type"]);
    expect(a.choices.map((c) => c.value)).toEqual(["type:meeting", "type:doc", "type:Policy", "leave"]);
    expect(a.choices[a.choices.length - 1].quiet).toBe(true);
    expect(a.heading).toBe("File under…");
  });

  it("a page with no suggestion: Choose type is the main word and opens the same choices", () => {
    const a = phoneActions(sortRow("idea"), types, NOW);
    expect(a.trigger).toBe("Choose type");
    expect(a.main).toBeNull();
    expect(a.choices.map((c) => c.label)).toEqual(["Doc", "Meeting", "Policy", "Leave without a type"]);
  });

  it("a page due a check: Snooze opens 7, 14 and 30 days; Still accurate writes", () => {
    const a = phoneActions(reviewRow("old", "overdue"), types, NOW);
    expect(a.trigger).toBe("Snooze");
    expect(a.main).toEqual({ does: "still_accurate", label: "Still accurate" });
    expect(a.choices.map((c) => c.label)).toEqual(["7 days", "14 days", "30 days"]);
    expect(a.heading).toBe("Snooze for…");
  });

  it("a page sent to this person: Approve and publish, which asks first; no trigger", () => {
    const a = phoneActions(reviewRow("exp", "in_review", { canApprove: true, request: { by: "Priya", at: new Date(NOW).toISOString(), message: null } }), types, NOW);
    expect(a.trigger).toBeNull();
    expect(a.main).toEqual({ does: "ask_publish", label: "Approve and publish" });
  });

  it("a page waiting on someone else: nothing (the row opens the page)", () => {
    const a = phoneActions(reviewRow("exp", "in_review", { canApprove: false, request: { by: "Priya", at: new Date(NOW).toISOString(), message: null } }), types, NOW);
    expect(a.trigger).toBeNull();
    expect(a.main).toBeNull();
    expect(a.choices).toEqual([]);
  });
});

describe("a picked chip and its confirm", () => {
  it("names the write it stands for", () => {
    expect(pickedWrite("type:meeting")).toEqual({ kind: "file", type: "meeting" });
    expect(pickedWrite("leave")).toEqual({ kind: "leave" });
    expect(pickedWrite("snooze:14")).toEqual({ kind: "snooze", days: 14 });
    expect(pickedWrite("type:")).toBeNull();
    expect(pickedWrite("snooze:soon")).toBeNull();
  });

  it("says what it will do", () => {
    expect(confirmLabel("type:meeting")).toBe("File as Meeting");
    expect(confirmLabel("leave")).toBe("Leave it without a type");
    expect(confirmLabel("snooze:7")).toBe("Snooze 7 days");
  });
});

describe("the row in hand", () => {
  const open = (key: string, pick: string | null = null): RowsInHand => ({ open: { key, pick } });

  it("a trigger opens its row; a chip only selects; the same trigger closes it", () => {
    let s = inHand(NOTHING_IN_HAND, { type: "toggle", key: "a" });
    expect(s).toEqual(open("a"));
    s = inHand(s, { type: "pick", key: "a", value: "type:doc" });
    expect(s).toEqual(open("a", "type:doc"));
    s = inHand(s, { type: "pick", key: "a", value: "type:doc" });
    expect(s).toEqual(open("a", "type:doc"));
    s = inHand(s, { type: "toggle", key: "a" });
    expect(s).toEqual(NOTHING_IN_HAND);
  });

  it("one row at a time: another trigger moves the choices to its row, with nothing picked", () => {
    expect(inHand(open("a", "type:doc"), { type: "toggle", key: "b" })).toEqual(open("b"));
  });

  it("a chip of a row that is not open changes nothing", () => {
    expect(inHand(open("a"), { type: "pick", key: "b", value: "leave" })).toEqual(open("a"));
    expect(inHand(NOTHING_IN_HAND, { type: "pick", key: "b", value: "leave" })).toEqual(NOTHING_IN_HAND);
  });

  it("a written row settles; Escape or a row gone closes; a reset forgets everything", () => {
    expect(inHand(open("a", "leave"), { type: "settle", key: "a" })).toEqual(NOTHING_IN_HAND);
    expect(inHand(open("a"), { type: "settle", key: "b" })).toEqual(open("a"));
    expect(inHand(open("a"), { type: "close" })).toEqual(NOTHING_IN_HAND);
    expect(inHand(NOTHING_IN_HAND, { type: "close" })).toEqual(NOTHING_IN_HAND);
    expect(inHand(open("a", "leave"), { type: "reset" })).toEqual(NOTHING_IN_HAND);
  });

  it("while a row is open, only its own write button acts; with none open, every row's does", () => {
    expect(rowWrites(open("a"), "a")).toBe(true);
    expect(rowWrites(open("a"), "b")).toBe(false);
    expect(rowWrites(NOTHING_IN_HAND, "b")).toBe(true);
  });

  it("opening, closing and moving the choices move the layout; a chip and a written row settling do not", () => {
    expect(movesLayout(NOTHING_IN_HAND, { type: "toggle", key: "a" })).toBe(true);
    expect(movesLayout(open("a"), { type: "toggle", key: "a" })).toBe(true);
    expect(movesLayout(open("a"), { type: "toggle", key: "b" })).toBe(true);
    expect(movesLayout(open("a"), { type: "close" })).toBe(true);
    expect(movesLayout(open("a"), { type: "pick", key: "a", value: "leave" })).toBe(false);
    expect(movesLayout(open("a", "leave"), { type: "settle", key: "a" })).toBe(false);
    expect(movesLayout(NOTHING_IN_HAND, { type: "close" })).toBe(false);
  });
});

describe("a press that began on a layout that has since moved (400 ms)", () => {
  it("is held when it begins under 400 ms after the move, and acts from 400 ms on", () => {
    expect(LAYOUT_SETTLE_MS).toBe(400);
    for (const after of [0, 60, 150, 250, 350, 399]) expect(pressActs(1000, 1000 + after)).toBe(false);
    for (const after of [400, 450, 1500, 5000]) expect(pressActs(1000, 1000 + after)).toBe(true);
  });

  it("a key, a click with no press under way, or nothing moved yet: always acts", () => {
    expect(pressActs(1000, null)).toBe(true);
    expect(pressActs(null, 1001)).toBe(true);
  });

  it("is measured when the press begins: one that began at 350 and is released at 500 is still held", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved();
    t = 350;
    gate.pressed();
    t = 500;
    expect(gate.acts()).toBe(false);
    gate.ended();
    t = 450;
    gate.pressed();
    expect(gate.acts()).toBe(true);
  });

  it("acts on the first activation once 400 ms have passed, at 450 ms, 1.5 s and 5 s", () => {
    for (const after of [450, 1500, 5000]) {
      let t = 10_000;
      const gate = pressGate(() => t);
      gate.moved();
      t += after;
      gate.pressed();
      expect(gate.acts()).toBe(true);
    }
  });

  it("a key press is never held, however soon after the move", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.pressed();
    gate.moved();
    t = 10;
    gate.ended();
    expect(gate.acts()).toBe(true);
  });

  it("each move starts the 400 ms again", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved();
    t = 600;
    gate.moved();
    t = 900;
    gate.pressed();
    expect(gate.acts()).toBe(false);
    t = 1000;
    gate.pressed();
    expect(gate.acts()).toBe(true);
  });
});

describe("a written row's done marker", () => {
  it("is kept only in the view it was written from", () => {
    expect(settlesHere(3, 3)).toBe(true);
    expect(settlesHere(3, 4)).toBe(false);
  });
});

describe("written rows stay where they were", () => {
  it("keeps a row the server dropped right after the row it followed", () => {
    expect(placeSettled(["a", "c", "d"], [{ key: "b", after: "a", index: 1 }])).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps the first row first", () => {
    expect(placeSettled(["b", "c"], [{ key: "a", after: null, index: 0 }])).toEqual(["a", "b", "c"]);
  });

  it("falls back to where it was when the row it followed is gone too", () => {
    expect(placeSettled(["a", "d"], [{ key: "c", after: "b", index: 2 }])).toEqual(["a", "d", "c"]);
    expect(placeSettled(["a", "d", "e"], [{ key: "c", after: "b", index: 1 }])).toEqual(["a", "c", "d", "e"]);
  });

  it("chains rows written one after another, and draws a row both lists hold once", () => {
    expect(
      placeSettled(
        ["a", "b", "d"],
        [
          { key: "b", after: "a", index: 1 },
          { key: "c", after: "b", index: 2 },
        ],
      ),
    ).toEqual(["a", "b", "c", "d"]);
  });
});

describe("what a written row says", () => {
  it("says what was done, in the reason line and where the action was", () => {
    expect(doneReason({ kind: "file", type: "meeting" })).toEqual([{ text: "Filed under " }, { text: "Meeting", strong: true }]);
    expect(doneReason({ kind: "leave" })).toEqual([{ text: "Left without a type" }]);
    expect(doneReason({ kind: "snooze", days: 14 }).map((p) => p.text).join("")).toBe("Snoozed for 14 days");
    expect(doneReason({ kind: "still_accurate" }).map((p) => p.text).join("")).toBe("Marked still accurate");
    expect(doneReason({ kind: "published" }).map((p) => p.text).join("")).toBe("Approved and published");
    expect(doneWord({ kind: "file", type: "doc" })).toBe("Filed");
    expect(doneWord({ kind: "published" })).toBe("Published");
  });
});
