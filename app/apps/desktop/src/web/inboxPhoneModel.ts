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
// - A pointer press that BEGINS less than 400 ms after what is drawn under the finger changed writes nothing, and
//   once the sheet went, does not reach the page under it (`pressGate`): a write word that ends up under a point
//   where, less than 400 ms earlier, something else was, does not act. Such a press was aimed at what was there
//   before: nobody reads a new screen and aims again that fast. A press that begins later acts on its first
//   activation; a key press is never held; the person's own scrolling changes nothing. What changed is observed,
//   never listed by cause (`placeMoved`, `coverChanged`; `inboxUnderFinger.ts` watches), so a cause nobody
//   thought of starts the clock too.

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

// ---- The press that began on a layout that has since moved ----

/** How long after the layout moved a pointer press that begins is taken as aimed at the old layout. */
export const LAYOUT_SETTLE_MS = 400;

/**
 * Whether the pointer press under way may act. Measured when the press BEGINS (its pointerdown's own time), never at
 * its release and never when a handler got to it: a press that began 350 ms after the move and released at 500, or
 * that began at 384 and reached its handler at 402 (a busy page), was still aimed at what was there before.
 * `pressAt` null: no pointer press is under way (a key, or a click with no press, such as assistive technology),
 * which is never held. `movedAt` null: nothing moved yet.
 */
export function pressActs(movedAt: number | null, pressAt: number | null): boolean {
  return pressAt === null || movedAt === null || pressAt - movedAt >= LAYOUT_SETTLE_MS;
}

/**
 * The click being handled, as the 400 ms rule reads it: `detail` is 0 when no pointer press made it (a key, `.click()`,
 * assistive technology), and `pointerId` names the pointer that made it when the click is a PointerEvent.
 */
export interface Activation {
  detail: number;
  pointerId?: number;
  /** What the click landed on (the write button), compared by identity with what its press began on. */
  target?: unknown;
}

/** The click being handled, read off its DOM event. */
export function activationOf(e: { detail: number }): Activation {
  return { detail: e.detail, pointerId: "pointerId" in e ? (e as { pointerId: number }).pointerId : undefined };
}

/**
 * Whether `click` is the click of the press pointer `pointer` began (review round 6). A press is under way only from its
 * pointerdown until that press's click or its end, so a click no press made (`detail` 0) or another pointer's click
 * is judged by no press at all: a press whose click never came (a held tap, a press dragged off) cannot swallow it.
 */
export function clickOfPress(click: Activation, pointer: number | null): boolean {
  return pointer !== null && click.detail > 0 && (click.pointerId === undefined || click.pointerId === pointer);
}

export interface PressGate {
  /**
   * Everything under the pointer changed: the rows moved, or the Inbox moved or resized on the screen. `at`: when it
   * did, as early as is known and never earlier than it happened (a later move than the last one stamped counts).
   */
  moved(at?: number): void;
  /** What is drawn over this part of the screen changed (something came, moved or went): a press inside it waits. */
  movedOver(box: Box, at?: number): void;
  /**
   * A pointer went down at `began` (its pointerdown event's own `timeStamp`, on the clock `now` reads), at this point of
   * the screen when it is known. Not when a handler got to it: a busy page delivers a press late. Only the primary
   * button (`button` 0; touch and pen report 0) begins a press; any other ends the one under way and begins none.
   */
  pressed(began: number, pointer: { id: number; button: number }, at?: readonly [number, number], target?: unknown): void;
  /**
   * That pointer's press is over (its click was handled, or it was cancelled). With no pointer: every press is.
   * Presses are kept one to a pointer (review round 7): a second pointer going down while the first is still held
   * must not stand in for the first, nor its end clear it.
   */
  ended(pointer?: number): void;
  /** Whether the press that pointer began is one the rule holds (it began under 400 ms after a move). */
  holds(pointer: number): boolean;
  /**
   * Whether the press under way may act (`pressActs`), or with `click`, whether that click may: it is judged by the
   * press of the pointer it names, a click no press made (`clickOfPress`) acts, and either way that press is over.
   */
  acts(click?: Activation): boolean;
}

/** How long, and how many, changes of what is drawn over the Inbox are remembered: longer than a press is held. */
const OVER_KEPT_MS = 30_000;
/** Many: one animated toast is a hundred boxes, and none under 400 ms old may fall off (a press not yet begun needs it). */
const OVER_KEPT = 4096;

/**
 * How much later than a press began a move may be stamped and still count as having come before it: a move is
 * stamped when an observer or a frame reports it, up to a few frames after it happened.
 */
const MOVE_STAMP_SLACK_MS = 50;
/** Moves remembered until the next press begins, which takes those of its own time with it. */
const MOVES_KEPT = 32;

/** Presses kept at once: more than any hand has pointers; older ones whose click never came fall off. */
const PRESSES_KEPT = 8;

/**
 * The 400 ms rule over one clock (`now`, injected: `performance.now` in the app, a counter in the tests). Times given
 * to it (a press's start, a move's) are on that clock.
 */
export function pressGate(now: () => number): PressGate {
  /** When the layout moved, oldest first. */
  let moves: number[] = [];
  interface Press {
    at: number;
    point: readonly [number, number] | null;
    /**
     * Held by what was drawn over its point when it began, settled then (review round 9): however many changes are
     * recorded while it stays down (one toast is some hundred boxes), it is still judged by the one it began under.
     */
    covered: boolean;
    /** What it began on, when the caller says (the write button); null: nothing that could write then. */
    target: unknown;
    /** The newest move of its own time (stamped up to a little after it began), kept on the press. */
    ownMove: number | null;
    /** Whether a move was stamped later, while it was held. */
    later: boolean;
  }
  /** The presses under way, by pointer, oldest first. */
  const presses = new Map<number, Press>();
  /** The parts of the screen something was drawn over, came to or left, and when. */
  let over: Array<{ box: Box; at: number }> = [];
  const inside = ([x, y]: readonly [number, number], [left, top, width, height]: Box) => x >= left && x <= left + width && y >= top && y <= top + height;
  const coveredAt = (point: readonly [number, number] | null, at: number) => point !== null && over.some((o) => !pressActs(o.at, at) && inside(point, o.box));
  /**
   * A press is judged by the moves of its own time: those stamped up to when it began (and a little after, for a
   * late stamp). A move stamped later, while it is held, does not cancel it (review round 10: a re-read landing
   * 550 ms into a hold left the same button under the pointer, and the press was dropped) so long as its click lands
   * on the very thing it began on; if the caller cannot say that (no targets given), any later move holds it, as
   * before. A button that moved from under a held pointer gets no click from the browser, and another row's button
   * that moved under it is another target.
   */
  const judge = (press: Press | undefined, click?: Activation): boolean => {
    if (!press) return true;
    // It began on nothing that could write then (a muted or busy word, the row's own text): whatever that spot has
    // become by the release, it writes nothing (review round 11).
    if (press.covered || press.target === null) return false;
    if (!pressActs(press.ownMove, press.at)) return false;
    if (press.later && !(click && click.target !== undefined && press.target !== undefined && click.target === press.target)) return false;
    return !coveredAt(press.point, press.at);
  };
  const latest = (): [number, Press] | undefined => [...presses].pop();
  return {
    moved: (at = now()) => {
      moves = [...moves, at].sort((a, b) => a - b).slice(-MOVES_KEPT);
      // Each press under way learns of it at once and keeps what it learnt (review round 11: however many moves
      // are stamped during a long hold, the one it began under is not forgotten).
      for (const press of presses.values()) {
        if (at <= press.at + MOVE_STAMP_SLACK_MS) press.ownMove = press.ownMove === null ? at : Math.max(press.ownMove, at);
        else press.later = true;
      }
    },
    movedOver: (box, at = now()) => {
      // Kept well past 400 ms (review round 8): a press is judged by when it BEGAN, so one still held when a later
      // layer is recorded must still find the change it began under.
      const t = now();
      over = [...over.filter((o) => t - o.at < OVER_KEPT_MS), { box, at }].slice(-OVER_KEPT);
    },
    pressed: (began, pointer, at, target) => {
      presses.delete(pointer.id);
      if (pointer.button !== 0) return;
      const own = moves.filter((m) => m <= began + MOVE_STAMP_SLACK_MS);
      presses.set(pointer.id, {
        at: began,
        point: at ?? null,
        covered: coveredAt(at ?? null, began),
        target,
        ownMove: own.length ? Math.max(...own) : null,
        later: moves.length > own.length,
      });
      while (presses.size > PRESSES_KEPT) presses.delete(presses.keys().next().value as number);
    },
    ended: (pointer) => {
      if (pointer === undefined) presses.clear();
      else presses.delete(pointer);
    },
    holds: (pointer) => !judge(presses.get(pointer)),
    acts: (click) => {
      if (!click) return judge(latest()?.[1]);
      if (click.detail === 0) return true;
      const own = click.pointerId === undefined ? latest() : presses.has(click.pointerId) ? ([click.pointerId, presses.get(click.pointerId)!] as [number, Press]) : undefined;
      if (!own) return true;
      presses.delete(own[0]);
      return judge(own[1], click);
    },
  };
}

// ---- What is under the finger ----
//
// Three things change what a finger on the Inbox lands on without the person scrolling, and each one starts the
// 400 ms again (`inboxUnderFinger.ts watchUnderFinger` looks at them):
// (a) the rows: a row's height changes, or a row comes or goes (a re-read, another tab, a font arriving);
// (b) the Inbox's place on the screen: its box or its list's box moves or resizes, or the viewport does (the
//     window, a rotation, the on-screen keyboard, zoom, anything above the list growing), read every frame;
// (c) what is drawn over a write word: a toast, a dim, a menu, a window, the sidebar sheet, anything, found by
//     hit-testing the write words whenever something outside the Inbox changed or moves. Only presses inside the
//     part of the screen it came to, moved over or left wait (`movedOver`): a toast that arrives at the foot of the
//     list holds nothing at its top.
// The person's own scrolling moves the rows inside the list and changes none of the three. The Inbox's own scroll
// of opened choices into view is stamped where it happens.

/** A box on the screen: left, top, width, height, in CSS px. */
export type Box = readonly [number, number, number, number];

/** Where the Inbox is drawn, at one look. */
export interface InboxPlace {
  /** The Inbox's own box, and its list's (the list's own scroll does not move it). */
  root: Box;
  list: Box;
  /**
   * The window's inner size, then the visual viewport's size at its scale: the on-screen keyboard changes the second
   * pair, a person's pinch zoom does not (its width and height shrink as its scale grows).
   */
  viewport: Box;
}

/** Less than this between two looks is the same place (a box read twice can differ in its last bits). */
const SAME_PX = 0.5;

const sameBox = (a: Box, b: Box) => a.every((v, i) => Math.abs(v - b[i]) < SAME_PX);

/** Whether the Inbox moved or resized on the screen between two looks. The first look is not a move. */
export function placeMoved(before: InboxPlace | null, now: InboxPlace): boolean {
  return !!before && !(sameBox(before.root, now.root) && sameBox(before.list, now.list) && sameBox(before.viewport, now.viewport));
}

/** The points a look tests inside a write word: an 8 px grid fixed to the screen, so a scroll lines them up again. */
export const COVER_STEP = 8;

/** The grid points inside `box`, 1 px in from its edges. */
export function coverPoints(box: Box, step = COVER_STEP): Array<[number, number]> {
  const [left, top, width, height] = box;
  const out: Array<[number, number]> = [];
  const x0 = Math.ceil((left + 1) / step) * step;
  const y0 = Math.ceil((top + 1) / step) * step;
  for (let y = y0; y < top + height - 1; y += step) for (let x = x0; x < left + width - 1; x += step) out.push([x, y]);
  return out;
}

/** What lies over the write words at one look: each foreign element found on top of one, and its box then. */
export type Cover<E> = ReadonlyMap<E, Box>;

/**
 * The parts of the screen where what lies over the write words changed between two looks (`movedOver`): where
 * something new is on top of one, where something was and is now (it moved), where something was that is gone.
 * `stillThere` reads an element's box now, or null when it is no longer drawn or no longer takes a press: an element
 * still there, unmoved, only stopped covering a word because the words moved under the person's own scroll, and that
 * changes nothing.
 */
export function coverChanges<E>(before: Cover<E>, now: Cover<E>, stillThere: (el: E) => Box | null): Box[] {
  const out: Box[] = [];
  for (const [el, box] of now) {
    const was = before.get(el);
    if (!was) out.push(box);
    else if (!sameBox(was, box)) out.push(was, box);
  }
  for (const [el, box] of before) {
    if (now.has(el)) continue;
    const is = stillThere(el);
    if (!is) out.push(box);
    else if (!sameBox(is, box)) out.push(box, is);
  }
  return out;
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
  // A written row goes back right after the row it followed, which may itself be a written row placed later in the
  // list of writes (B was written, then A above it): place those whose neighbour is there, again and again, and only
  // what is left by its old index.
  let waiting = [...settled];
  for (let placed = true; placed && waiting.length; ) {
    placed = false;
    const still: SettledPlace[] = [];
    for (const s of waiting) {
      const after = s.after === null ? -1 : out.indexOf(s.after);
      if (s.after !== null && after < 0) still.push(s);
      else {
        out.splice(after + 1, 0, s.key);
        placed = true;
      }
    }
    waiting = still;
  }
  for (const s of [...waiting].sort((a, b) => a.index - b.index)) out.splice(Math.min(s.index, out.length), 0, s.key);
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
