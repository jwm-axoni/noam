import { describe, expect, it } from "vitest";
import type { NeedsReviewItem, ToSortItem } from "../../lib/reviewTypes";
import type { InboxRow } from "../inboxModel";
import {
  confirmLabel,
  COVER_STEP,
  coverChanges,
  coverPoints,
  doneReason,
  doneWord,
  inboxOpensAsSheet,
  inHand,
  LAYOUT_SETTLE_MS,
  NOTHING_IN_HAND,
  phoneActions,
  phoneInbox,
  pickedWrite,
  placeMoved,
  placeSettled,
  activationOf,
  clickOfPress,
  pressActs,
  pressGate,
  rowWrites,
  settlesHere,
  type Box,
  type InboxPlace,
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
});

/** A finger's press: touch pointer 3, the primary button. */
const FINGER = { id: 3, button: 0 };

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
    gate.pressed(t, FINGER);
    t = 500;
    expect(gate.acts()).toBe(false);
    gate.ended();
    t = 450;
    gate.pressed(t, FINGER);
    expect(gate.acts()).toBe(true);
  });

  it("acts on the first activation once 400 ms have passed, at 450 ms, 1.5 s and 5 s", () => {
    for (const after of [450, 1500, 5000]) {
      let t = 10_000;
      const gate = pressGate(() => t);
      gate.moved();
      t += after;
      gate.pressed(t, FINGER);
      expect(gate.acts()).toBe(true);
    }
  });

  it("a key press is never held, however soon after the move", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.pressed(t, FINGER);
    gate.moved();
    t = 10;
    gate.ended();
    expect(gate.acts()).toBe(true);
  });

  it("judges a press by when it BEGAN, not when its handler ran (review round 5): began at 384, handled at 402", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved(0);
    t = 402;
    gate.pressed(384, FINGER);
    expect(gate.acts()).toBe(false);
    // Began at 450 and handled at 480 (a busy page): it acts.
    t = 480;
    gate.pressed(450, FINGER);
    expect(gate.acts()).toBe(true);
  });

  it("a move is stamped when it happened: a resize at 100 seen by the frame at 116 holds a press begun at 505, not 510", () => {
    let t = 116;
    const gate = pressGate(() => t);
    gate.moved(100);
    t = 520;
    gate.pressed(499, FINGER);
    expect(gate.acts()).toBe(false);
    gate.pressed(500, FINGER);
    expect(gate.acts()).toBe(true);
    // A later move than the one stamped wins; an earlier one reported late does not move the clock back.
    gate.moved(300);
    gate.moved(200);
    gate.pressed(650, FINGER);
    expect(gate.acts()).toBe(false);
    gate.pressed(700, FINGER);
    expect(gate.acts()).toBe(true);
  });

  it("a click no press made acts (review round 6: a key, `.click()`, assistive technology)", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved(0);
    t = 100;
    gate.pressed(100, FINGER);
    // The press's own click is judged by it, whether or not the click names its pointer, and ends it.
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(false);
    gate.pressed(100, FINGER);
    expect(gate.acts({ detail: 1 })).toBe(false);
    // A held tap whose click never came, then `.click()` (detail 0): it acts.
    gate.pressed(100, FINGER);
    expect(gate.acts({ detail: 0, pointerId: -1 })).toBe(true);
  });

  it("presses are kept one to a pointer: a second pointer neither stands in for the first nor ends it (review round 7)", () => {
    let t = 0;
    const gate = pressGate(() => t);
    const MOUSE = { id: 1, button: 0 };
    gate.moved(0);
    t = 100;
    // The mouse goes down and is held; a finger touches the same button and is cancelled; the mouse is released.
    gate.pressed(100, MOUSE);
    gate.pressed(120, FINGER);
    expect(gate.holds(MOUSE.id)).toBe(true);
    expect(gate.holds(FINGER.id)).toBe(true);
    gate.ended(FINGER.id);
    expect(gate.holds(MOUSE.id)).toBe(true);
    expect(gate.acts({ detail: 1, pointerId: MOUSE.id })).toBe(false);
    // The other order: the finger's click comes first and is held too, then the mouse's.
    gate.pressed(100, MOUSE);
    gate.pressed(120, FINGER);
    expect(gate.acts({ detail: 1, pointerId: FINGER.id })).toBe(false);
    expect(gate.acts({ detail: 1, pointerId: MOUSE.id })).toBe(false);
    // Each later press is judged by its own start.
    gate.pressed(450, MOUSE);
    gate.pressed(100, FINGER);
    expect(gate.acts({ detail: 1, pointerId: MOUSE.id })).toBe(true);
    expect(gate.acts({ detail: 1, pointerId: FINGER.id })).toBe(false);
  });

  it("a press still held when a later layer is recorded is judged by the change it began under (review round 8)", () => {
    let t = 0;
    const gate = pressGate(() => t);
    const SEARCH: [number, number, number, number] = [0, 0, 390, 400];
    const TOAST: [number, number, number, number] = [0, 600, 390, 60];
    // Search leaves at 0; a press begins at 100 on a button it had covered, and is held.
    gate.movedOver(SEARCH, 0);
    t = 100;
    gate.pressed(100, FINGER, [100, 200]);
    // A toast arrives elsewhere at 650, while the press is still down.
    t = 650;
    gate.movedOver(TOAST, 650);
    t = 900;
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(false);
    // One toast is some hundred boxes (review round 9): however many are recorded while the press stays down, it is
    // still held by the change it began under.
    gate.movedOver(SEARCH, 1000);
    t = 1100;
    gate.pressed(1100, FINGER, [100, 200]);
    t = 1650;
    for (let i = 0; i < 200; i++) gate.movedOver([0, 600 + (i % 60), 390, 1], 1650);
    t = 1900;
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(false);
    t = 2000;
    // A press that begins 400 ms after the toast, under it, acts.
    gate.pressed(2050, FINGER, [100, 620]);
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(true);
    gate.pressed(1900, FINGER, [100, 620]);
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(false);
  });

  it("a move stamped while a press is held does not cancel it when its click lands on what it began on (review round 10)", () => {
    let t = 0;
    const gate = pressGate(() => t);
    const A = { button: "a" };
    const B = { button: "b" };
    gate.moved(0);
    // A press that began 450 ms after the move, held while a re-read is stamped at 1000, released on the same button.
    gate.pressed(450, FINGER, [10, 10], A);
    gate.moved(1000);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(true);
    // The same, but another row's button is under the pointer at the release: held.
    gate.pressed(1500, FINGER, [10, 10], A);
    gate.moved(2000);
    expect(gate.acts({ detail: 1, pointerId: 3, target: B })).toBe(false);
    // With no targets given (the page gate), any later move holds it, as before.
    gate.pressed(2500, FINGER);
    gate.moved(3000);
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(false);
    // A press that began under 400 ms after a move stays held whatever is stamped later, same button or not.
    gate.pressed(3100, FINGER, [10, 10], A);
    gate.moved(3700);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(false);
    // A move stamped a moment after the press began (a late stamp) counts as its own: held.
    gate.pressed(4200, FINGER, [10, 10], A);
    gate.moved(4230);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(false);
    // And a fresh press 400 ms after the last move acts.
    gate.pressed(4700, FINGER, [10, 10], A);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(true);
  });

  it("a press that began on nothing that could write never writes; many later moves forget nothing (review round 11)", () => {
    let t = 0;
    const gate = pressGate(() => t);
    const A = { button: "a" };
    gate.moved(0);
    // Began on a muted word (target null), 450 ms after the move; the muting row goes during the hold.
    gate.pressed(450, FINGER, [10, 10], null);
    gate.moved(1000);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(false);
    // …and with no later move at all.
    gate.pressed(1500, FINGER, [10, 10], null);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(false);
    // Began 300 ms after a move, then 40 more moves during a long hold: still held on release, same button or not.
    gate.moved(2000);
    gate.pressed(2300, FINGER, [10, 10], A);
    for (let i = 0; i < 40; i++) gate.moved(2400 + i * 50);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(false);
    // Began 450 ms after the last of them, then 40 more during the hold: acts on the same button.
    gate.pressed(4800, FINGER, [10, 10], A);
    for (let i = 0; i < 40; i++) gate.moved(4900 + i * 50);
    expect(gate.acts({ detail: 1, pointerId: 3, target: A })).toBe(true);
  });

  it("a change drawn over a point is not pushed out by a burst of others before the press begins", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.movedOver([0, 0, 390, 400], 0);
    t = 200;
    for (let i = 0; i < 500; i++) gate.movedOver([0, 600 + (i % 60), 390, 1], 200);
    t = 300;
    gate.pressed(300, FINGER, [100, 200]);
    expect(gate.acts({ detail: 1, pointerId: 3 })).toBe(false);
  });

  it("another pointer's click is judged by no press", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved(0);
    t = 100;
    gate.pressed(100, FINGER);
    expect(gate.acts({ detail: 1, pointerId: 7 })).toBe(true);
    expect(clickOfPress({ detail: 1, pointerId: 7 }, 3)).toBe(false);
    expect(clickOfPress({ detail: 1, pointerId: 3 }, null)).toBe(false);
  });

  it("only the primary button begins a press: a right-click begins none and ends the one under way", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved(0);
    t = 100;
    gate.pressed(100, { id: 1, button: 2 });
    expect(gate.acts()).toBe(true);
    gate.pressed(120, FINGER);
    expect(gate.acts()).toBe(false);
    gate.pressed(150, { id: 1, button: 2 });
    expect(gate.acts({ detail: 0 })).toBe(true);
  });

  it("a second press is judged by its own pointerdown, not by a held one before it", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved(0);
    t = 60;
    gate.pressed(50, FINGER);
    expect(gate.acts()).toBe(false);
    // Its click never came (the tap was held); the next finger is pointer 4.
    t = 460;
    gate.pressed(450, { id: 4, button: 0 });
    expect(gate.acts({ detail: 1, pointerId: 4 })).toBe(true);
    t = 600;
    gate.moved(560);
    gate.pressed(600, { id: 5, button: 0 });
    expect(gate.acts({ detail: 1, pointerId: 5 })).toBe(false);
  });

  it("reads a click off its event: a PointerEvent's pointer, and none on a plain MouseEvent", () => {
    expect(activationOf({ detail: 1, pointerId: 9 } as unknown as MouseEvent)).toEqual({ detail: 1, pointerId: 9 });
    expect(activationOf({ detail: 0 } as MouseEvent)).toEqual({ detail: 0, pointerId: undefined });
  });

  it("each move starts the 400 ms again", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.moved();
    t = 600;
    gate.moved();
    t = 900;
    gate.pressed(t, FINGER);
    expect(gate.acts()).toBe(false);
    t = 1000;
    gate.pressed(t, FINGER);
    expect(gate.acts()).toBe(true);
  });
});

describe("what is under the finger", () => {
  const place = (over: Partial<InboxPlace> = {}): InboxPlace => ({ root: [0, 236, 390, 608], list: [0, 280, 390, 564], viewport: [390, 844, 390, 844], ...over });

  it("the Inbox's place: a move, a resize or another viewport is a move; the same place read again is not", () => {
    expect(placeMoved(null, place())).toBe(false);
    expect(placeMoved(place(), place())).toBe(false);
    expect(placeMoved(place(), place({ root: [0, 236.3, 390, 608] }))).toBe(false);
    // The sheet when the window shrinks to 490 px: higher and shorter, its list with it (review round 3).
    expect(placeMoved(place(), place({ root: [0, 137, 390, 353], list: [0, 181, 390, 309], viewport: [390, 490, 390, 490] }))).toBe(true);
    expect(placeMoved(place(), place({ list: [0, 320, 390, 524] }))).toBe(true);
    // The on-screen keyboard shrinks the visual viewport alone.
    expect(placeMoved(place(), place({ viewport: [390, 844, 390, 508] }))).toBe(true);
  });

  it("the points a look tests sit on a grid fixed to the screen, inside the word", () => {
    const pts = coverPoints([301.5, 760.2, 52, 44]);
    expect(pts.length).toBeGreaterThan(20);
    for (const [x, y] of pts) {
      expect(x % COVER_STEP).toBe(0);
      expect(y % COVER_STEP).toBe(0);
      expect(x > 302.5 && x < 352.5 && y > 761.2 && y < 803.2).toBe(true);
    }
    // A 22 px square that overlaps a word by 11 px each way (a finger aimed at its centre lands in the word) holds a point.
    const hits = (sq: Box) => pts.some(([x, y]) => x >= sq[0] && x <= sq[0] + sq[2] && y >= sq[1] && y <= sq[1] + sq[3]);
    for (let dx = 0; dx < 8; dx++) for (let dy = 0; dy < 8; dy++) expect(hits([301.5 + 41 + dx / 8, 760.2 + 33 + dy / 8, 22, 22])).toBe(true);
  });

  const box = (x: number, y: number): Box => [x, y, 120, 40];
  const gone = () => null;

  it("what lies over the words: where something came, moved or went is where presses wait", () => {
    const toast = box(16, 780);
    expect(coverChanges(new Map(), new Map([["toast", toast]]), gone)).toEqual([toast]);
    expect(coverChanges(new Map([["toast", toast]]), new Map([["toast", box(40, 780)]]), gone)).toEqual([toast, box(40, 780)]);
    expect(coverChanges(new Map([["toast", toast]]), new Map(), gone)).toEqual([toast]);
    // Still drawn but moved off the words: where it was and where it is.
    expect(coverChanges(new Map([["toast", toast]]), new Map(), () => box(16, 900))).toEqual([toast, box(16, 900)]);
    expect(coverChanges(new Map([["toast", toast]]), new Map([["toast", toast]]), gone)).toEqual([]);
  });

  it("the person's own scroll: an element still there, unmoved, that no word is under any more, changes nothing", () => {
    const toast = box(16, 780);
    expect(coverChanges(new Map([["toast", toast]]), new Map(), () => toast)).toEqual([]);
  });

  it("a press inside a part of the screen something left under 400 ms ago waits; one elsewhere acts", () => {
    let t = 0;
    const gate = pressGate(() => t);
    gate.movedOver(box(16, 780));
    t = 50;
    gate.pressed(t, FINGER, [60, 800]);
    expect(gate.acts()).toBe(false);
    gate.pressed(t, FINGER, [60, 300]);
    expect(gate.acts()).toBe(true);
    // A key, or a press whose point is unknown (the page under the sheet), is judged by whole moves only.
    gate.pressed(t, FINGER);
    expect(gate.acts()).toBe(true);
    t = 399;
    gate.pressed(t, FINGER, [60, 800]);
    expect(gate.acts()).toBe(false);
    t = 400;
    gate.pressed(t, FINGER, [60, 800]);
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
    // Written bottom to top (b, then a above it): b's neighbour is placed after it in the list of writes.
    expect(
      placeSettled(["c"], [
        { key: "b", after: "a", index: 1 },
        { key: "a", after: null, index: 0 },
      ]),
    ).toEqual(["a", "b", "c"]);
    expect(
      placeSettled(["a", "d"], [
        { key: "c", after: "b", index: 2 },
        { key: "b", after: "a", index: 1 },
      ]),
    ).toEqual(["a", "b", "c", "d"]);
    // A neighbour that is gone for good: by its old index.
    expect(placeSettled(["a", "c"], [{ key: "b", after: "x", index: 1 }])).toEqual(["a", "b", "c"]);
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
