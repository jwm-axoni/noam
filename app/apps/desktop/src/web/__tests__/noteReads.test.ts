import { describe, expect, it } from "vitest";
import { createNoteReadTracker, READ_DEBOUNCE_MS } from "../noteReads";
import type { NoteReadState } from "../../lib/askTypes";

function harness(opts: { hidden?: boolean } = {}) {
  let hidden = !!opts.hidden;
  const calls: string[] = [];
  const reads: NoteReadState[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  const answers: Array<(r: NoteReadState) => void> = [];
  const tracker = createNoteReadTracker({
    record: (phase) => {
      calls.push(phase);
      if (phase === "leave") return Promise.resolve({ lastReadAt: null, edits: null });
      return new Promise((resolve) => answers.push(resolve));
    },
    onRead: (r) => reads.push(r),
    isHidden: () => hidden,
    setTimer: (fn, ms) => {
      const id = next++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (h) => timers.delete(h as number),
  });
  const fire = () => {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, t] of pending) t.fn();
  };
  return {
    tracker,
    calls,
    reads,
    timers,
    fire,
    answer: (r: NoteReadState) => answers.shift()!(r),
    setHidden: (h: boolean) => (hidden = h),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("note read tracker", () => {
  it("records an open after the debounce and a leave after it", async () => {
    const h = harness();
    h.tracker.start();
    expect([...h.timers.values()][0].ms).toBe(READ_DEBOUNCE_MS);
    expect(h.calls).toEqual([]);
    h.fire();
    expect(h.calls).toEqual(["open"]);
    h.answer({ lastReadAt: "2026-11-01T00:00:00Z", edits: 3 });
    await tick();
    expect(h.reads).toEqual([{ lastReadAt: "2026-11-01T00:00:00Z", edits: 3 }]);
    h.tracker.leave();
    expect(h.calls).toEqual(["open", "leave"]);
  });

  it("does not count a note loaded in a hidden tab as read", () => {
    const h = harness({ hidden: true });
    h.tracker.start();
    expect(h.timers.size).toBe(0);
    h.tracker.leave();
    expect(h.calls).toEqual([]);
    // It counts once the tab is shown and the note stays up.
    h.setHidden(false);
    h.tracker.visibility(false);
    h.fire();
    expect(h.calls).toEqual(["open"]);
  });

  it("a note closed before the debounce records nothing", () => {
    const h = harness();
    h.tracker.start();
    h.tracker.dispose();
    expect(h.timers.size).toBe(0);
    expect(h.calls).toEqual([]);
  });

  it("flush sends a pending open at once and resolves when it is answered", async () => {
    const h = harness();
    h.tracker.start();
    let settled = false;
    const p = h.tracker.flush().then(() => (settled = true));
    expect(h.calls).toEqual(["open"]);
    expect(h.timers.size).toBe(0);
    await tick();
    expect(settled).toBe(false);
    h.answer({ lastReadAt: null, edits: 0 });
    await p;
    expect(settled).toBe(true);
  });

  it("flush waits for an open already in flight, and resolves at once after it landed", async () => {
    const h = harness();
    h.tracker.start();
    h.fire();
    let settled = false;
    const p = h.tracker.flush().then(() => (settled = true));
    expect(h.calls).toEqual(["open"]);
    await tick();
    expect(settled).toBe(false);
    h.answer({ lastReadAt: null, edits: 1 });
    await p;
    await h.tracker.flush();
    expect(h.calls).toEqual(["open"]);
  });

  it("flush resolves when the open fails, and leaves the count unknown", async () => {
    const h = createNoteReadTracker({
      record: () => Promise.reject(new Error("offline")),
      onRead: () => {
        throw new Error("no read on failure");
      },
      isHidden: () => false,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    h.start();
    await expect(h.flush()).resolves.toBeUndefined();
  });

  it("an answer that lands after dispose is dropped", async () => {
    const h = harness();
    h.tracker.start();
    h.fire();
    h.tracker.dispose();
    expect(h.calls).toEqual(["open", "leave"]);
    h.answer({ lastReadAt: null, edits: 2 });
    await tick();
    expect(h.reads).toEqual([]);
  });
});
