// The Inbox on a phone in Serenity (the refresh's phone Inbox: board option 3 "Peek sheet" for where it
// opens, row actions option A "opens inside the row"; docs/design/serenity-refresh/). Pure decisions,
// no DOM. Every other theme, and Serenity wider than 700 px, never reach this file.
//
// The rule every decision here serves: a stray tap never writes. A tap that lands somewhere it was not
// aimed (the list moved under the finger, the second tap of a double tap) may select a chip or open a
// row's choices, never send a request.
// - A chip only selects. The write is a separate confirm that appears after a pick, on the row's action
//   line to the right of the trigger: never where the trigger or a chip is, and above every row below,
//   so a tap aimed at a lower row can't reach it.
// - While a row's choices are open, every other row's write buttons do nothing (the open row moved them).
// - A row that was written settles in place at the height it had (it is not taken out of the list), so
//   the second tap of a double tap lands on it, never on the row that would have moved up.
// - A pointer press that BEGINS less than 400 ms after the layout moved under it (a row's choices opened or
//   closed, the sheet came or went) writes nothing, and once the sheet went, does not reach the page under
//   it (`pressGate`). Such a press was aimed at a layout that is gone: nobody reads a new layout and aims
//   again that fast. A press that begins later acts on its first activation; a key press is never held.

import { reviewStrip, typeChoices, typeShown, type InboxRow, type ReasonPart } from "./inboxModel";
import { SNOOZE_DAYS } from "./reviewModel";

/** Serenity at the app's phone width (`sidebarRail.ts RAIL_PHONE_QUERY`, 700 px and under) draws the phone Inbox. */
export function phoneInbox(preset: string | null, phone: boolean): boolean {
  return preset === "serenity" && phone;
}

/**
 * The sidebar's Inbox over an open page is a bottom sheet over that page, and picking a row closes it.
 * With no page open (Home, settings, the Inbox itself) it is the full-screen list, as before.
 */
export function inboxOpensAsSheet(at: { phoneInbox: boolean; onNote: boolean }): boolean {
  return at.phoneInbox && at.onNote;
}

/** One chip inside an open row: a type, "Leave without a type", or a snooze length. */
export interface Choice {
  value: string;
  label: string;
  /** Drawn dashed: the choice that is not a type. */
  quiet?: true;
}

export type MainAction = "file" | "still_accurate" | "ask_publish";

/** What a phone row offers: a trigger that opens its choices, and the one-tap action beside it. */
export interface PhoneActions {
  trigger: "Change" | "Choose type" | "Snooze" | null;
  main: { does: MainAction; label: string } | null;
  choices: readonly Choice[];
  /** The reason line while the choices are open, as drawn ("File under…"). */
  heading: string;
}

const NONE: PhoneActions = { trigger: null, main: null, choices: [], heading: "" };

export function phoneActions(row: InboxRow, types: readonly string[], now: number): PhoneActions {
  if (row.kind === "sort") {
    const suggested = row.item.suggestion?.type ?? null;
    const choices: Choice[] = [
      ...typeChoices(types, suggested).map((t) => ({ value: `type:${t}`, label: typeShown(t) })),
      { value: "leave", label: "Leave without a type", quiet: true },
    ];
    return suggested
      ? { trigger: "Change", main: { does: "file", label: "File it" }, choices, heading: "File under…" }
      : { trigger: "Choose type", main: null, choices, heading: "File under…" };
  }
  const strip = reviewStrip(row.item, now);
  if (strip.kind === "waiting") {
    return { ...NONE, main: strip.stillAccurate ? { does: "still_accurate", label: "Still accurate" } : { does: "ask_publish", label: "Approve and publish" } };
  }
  // Waiting on someone else: the row opens the page, and there is nothing to do here.
  if (strip.kind === "in_review") return NONE;
  return {
    trigger: "Snooze",
    main: { does: "still_accurate", label: "Still accurate" },
    choices: SNOOZE_DAYS.map((d) => ({ value: `snooze:${d}`, label: `${d} days` })),
    heading: "Snooze for…",
  };
}

/** The write a picked chip stands for. */
export type PickedWrite = { kind: "file"; type: string } | { kind: "leave" } | { kind: "snooze"; days: number };

export function pickedWrite(value: string): PickedWrite | null {
  if (value === "leave") return { kind: "leave" };
  if (value.startsWith("type:") && value.length > 5) return { kind: "file", type: value.slice(5) };
  const days = /^snooze:(\d+)$/.exec(value);
  return days ? { kind: "snooze", days: Number(days[1]) } : null;
}

/** The confirm that appears once a chip is picked: "File as Meeting", "Leave it without a type", "Snooze 7 days". */
export function confirmLabel(value: string): string {
  const w = pickedWrite(value);
  if (!w) return "";
  if (w.kind === "file") return `File as ${typeShown(w.type)}`;
  if (w.kind === "leave") return "Leave it without a type";
  return `Snooze ${w.days} days`;
}

// ---- The row in hand ----

export interface RowsInHand {
  /** The row whose choices are open, and the chip picked in it. One at a time. */
  open: { key: string; pick: string | null } | null;
}

export const NOTHING_IN_HAND: RowsInHand = { open: null };

export type InHandEvent =
  /** A row's trigger: opens its choices (closing another's), or closes them when they are open. */
  | { type: "toggle"; key: string }
  /** A chip: selects it, nothing else. */
  | { type: "pick"; key: string; value: string }
  /** Escape, Search over the list, or the open row left the list: its choices close in place. */
  | { type: "close" }
  /** The open row's confirm wrote: the row settles at the height it has, so nothing moves. */
  | { type: "settle"; key: string }
  /** The list is drawn anew (another tab, page or width, the sheet opened or closed). */
  | { type: "reset" };

export function inHand(state: RowsInHand, ev: InHandEvent): RowsInHand {
  switch (ev.type) {
    case "toggle":
      // Another row's choices take the place of these: the new row is in hand, so every other row still waits.
      return { open: state.open?.key === ev.key ? null : { key: ev.key, pick: null } };
    case "pick":
      return state.open?.key === ev.key ? { open: { key: ev.key, pick: ev.value } } : state;
    case "close":
      return state.open ? NOTHING_IN_HAND : state;
    case "settle":
      return state.open?.key === ev.key ? NOTHING_IN_HAND : state;
    case "reset":
      return NOTHING_IN_HAND;
  }
}

/** Whether the open row (if any) leaves row `key`'s write buttons working: its own do, every other row's wait. */
export function rowWrites(state: RowsInHand, key: string): boolean {
  return !state.open || state.open.key === key;
}

/**
 * Whether the layout moved, in the sense of the 400 ms rule: the rows under the finger are no longer where they
 * were. Opening or closing a row's choices, or another row's taking their place, moves them; a chip, a written
 * row settling in place and the publish question do not.
 */
export function movesLayout(state: RowsInHand, ev: InHandEvent): boolean {
  const next = inHand(state, ev);
  return (state.open?.key ?? null) !== (next.open?.key ?? null) && ev.type !== "settle";
}

// ---- The press that began on a layout that has since moved ----

/** How long after the layout moved a pointer press that begins is taken as aimed at the old layout. */
export const LAYOUT_SETTLE_MS = 400;

/**
 * Whether the pointer press under way may act. Measured when the press BEGINS (pointerdown), never at its
 * release: a press that began 350 ms after the move and released at 500 was still aimed at what was there before.
 * `pressAt` null: no pointer press is under way (a key, or a click with no press, such as assistive technology),
 * which is never held. `movedAt` null: nothing moved yet.
 */
export function pressActs(movedAt: number | null, pressAt: number | null): boolean {
  return pressAt === null || movedAt === null || pressAt - movedAt >= LAYOUT_SETTLE_MS;
}

export interface PressGate {
  /** The layout moved under the pointer: a row's choices opened or closed, the list or the sheet came or went. */
  moved(): void;
  /** A pointer press began (pointerdown). */
  pressed(): void;
  /** No pointer press is under way any more: it ended in an activation or was cancelled, or a key was pressed. */
  ended(): void;
  /** Whether the activation being handled may act (`pressActs`). */
  acts(): boolean;
}

/** The 400 ms rule over one clock (`now`, injected: `performance.now` in the app, a counter in the tests). */
export function pressGate(now: () => number): PressGate {
  let movedAt: number | null = null;
  let pressAt: number | null = null;
  return {
    moved: () => {
      movedAt = now();
    },
    pressed: () => {
      pressAt = now();
    },
    ended: () => {
      pressAt = null;
    },
    acts: () => pressActs(movedAt, pressAt),
  };
}

// ---- Rows that were written stay where they were ----

/**
 * Whether a finished write leaves its row drawn as done. Only in the list it was written from, while that list is
 * still the one on screen: `view` counts the times the list was drawn anew (another tab, page or width, the sheet
 * opened or closed). A write that lands after its list is gone draws nothing anywhere.
 */
export function settlesHere(writtenInView: number, viewNow: number): boolean {
  return writtenInView === viewNow;
}

/** Where a written row was: right after `after` (null: first), else at `index`. */
export interface SettledPlace {
  key: string;
  after: string | null;
  index: number;
}

/**
 * The order the list draws: the live rows, with each written row kept where it was, even once the server
 * no longer lists it (it is drawn as done). A row both lists hold is drawn once, as written.
 */
export function placeSettled(liveKeys: readonly string[], settled: readonly SettledPlace[]): string[] {
  const done = new Set(settled.map((s) => s.key));
  const out = liveKeys.filter((k) => !done.has(k));
  for (const s of settled) {
    const after = s.after === null ? -1 : out.indexOf(s.after);
    const at = s.after === null ? 0 : after >= 0 ? after + 1 : Math.min(s.index, out.length);
    out.splice(at, 0, s.key);
  }
  return out;
}

/** What was done to a written row. */
export type Done = PickedWrite | { kind: "still_accurate" } | { kind: "published" };

/** A written row's reason line: "Filed under **Meeting**", "Snoozed for **7 days**". */
export function doneReason(d: Done): ReasonPart[] {
  switch (d.kind) {
    case "file":
      return [{ text: "Filed under " }, { text: typeShown(d.type), strong: true }];
    case "leave":
      return [{ text: "Left without a type" }];
    case "snooze":
      return [{ text: "Snoozed for " }, { text: `${d.days} days`, strong: true }];
    case "still_accurate":
      return [{ text: "Marked " }, { text: "still accurate", strong: true }];
    case "published":
      return [{ text: "Approved and published", strong: true }];
  }
}

/** The word a written row shows where its action was. */
export function doneWord(d: Done): string {
  return { file: "Filed", leave: "Left", snooze: "Snoozed", still_accurate: "Checked", published: "Published" }[d.kind];
}
