import { describe, expect, it } from "vitest";
import type { NeedsReviewItem, ToSortItem } from "../../lib/reviewTypes";
import type { InboxRow } from "../inboxModel";
import {
  confirmLabel,
  doneReason,
  doneWord,
  inboxOpensAsSheet,
  inHand,
  NOTHING_IN_HAND,
  phoneActions,
  phoneInbox,
  pickedWrite,
  placeSettled,
  rowWrites,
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
  const open = (key: string, pick: string | null = null, closedAt: number | null = null): RowsInHand => ({ open: { key, pick }, closedAt });

  it("a trigger opens its row; a chip only selects; the same trigger closes it", () => {
    let s = inHand(NOTHING_IN_HAND, { type: "toggle", key: "a", tap: 1 });
    expect(s).toEqual(open("a"));
    s = inHand(s, { type: "pick", key: "a", value: "type:doc" });
    expect(s).toEqual(open("a", "type:doc"));
    s = inHand(s, { type: "pick", key: "a", value: "type:doc" });
    expect(s).toEqual(open("a", "type:doc"));
    s = inHand(s, { type: "toggle", key: "a", tap: 4 });
    expect(s).toEqual({ open: null, closedAt: 4 });
  });

  it("one row at a time: another trigger moves the choices to its row, with nothing picked", () => {
    const s = inHand(open("a", "type:doc"), { type: "toggle", key: "b", tap: 3 });
    expect(s).toEqual(open("b"));
  });

  it("a chip of a row that is not open changes nothing", () => {
    expect(inHand(open("a"), { type: "pick", key: "b", value: "leave" })).toEqual(open("a"));
    expect(inHand(NOTHING_IN_HAND, { type: "pick", key: "b", value: "leave" })).toEqual(NOTHING_IN_HAND);
  });

  it("a written row settles without a close (it keeps its height); a reset forgets everything", () => {
    expect(inHand(open("a", "leave", 2), { type: "settle", key: "a" })).toEqual({ open: null, closedAt: 2 });
    expect(inHand(open("a"), { type: "settle", key: "b" })).toEqual(open("a"));
    expect(inHand(open("a", "leave", 2), { type: "reset" })).toEqual(NOTHING_IN_HAND);
  });

  it("Escape or a row gone closes in place; with nothing open it changes nothing", () => {
    expect(inHand(open("a"), { type: "close", tap: 7 })).toEqual({ open: null, closedAt: 7 });
    expect(inHand(NOTHING_IN_HAND, { type: "close", tap: 7 })).toEqual(NOTHING_IN_HAND);
  });

  it("while a row is open, only its own write button acts", () => {
    expect(rowWrites(open("a"), "a", 5)).toBe(true);
    expect(rowWrites(open("a"), "b", 5)).toBe(false);
    expect(rowWrites(NOTHING_IN_HAND, "b", 5)).toBe(true);
  });

  it("the one tap right after choices close in place writes nothing; the one after it does", () => {
    const s: RowsInHand = { open: null, closedAt: 4 };
    expect(rowWrites(s, "b", 5)).toBe(false);
    expect(rowWrites(s, "a", 5)).toBe(false);
    expect(rowWrites(s, "b", 6)).toBe(true);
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
