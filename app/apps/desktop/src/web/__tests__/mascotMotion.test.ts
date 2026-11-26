import { describe, expect, it } from "vitest";
import { MOTION, MascotMotion, RESTING_POSE, lookToward, type MascotPose, type MotionClock } from "../mascotMotion";

/** A fake clock: timers run only when the test advances time. */
function fakeClock(randoms: number[] = []) {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let r = 0;
  const clock: MotionClock = {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id),
    random: () => (randoms.length ? randoms[r++ % randoms.length] : 0.5),
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
  };
  return { clock, advance, size: () => timers.size };
}

function motion(randoms?: number[], reduced = false) {
  const c = fakeClock(randoms);
  const poses: MascotPose[] = [];
  const m = new MascotMotion((p) => poses.push(p), c.clock, reduced);
  return { m, c, poses, last: () => poses[poses.length - 1] ?? RESTING_POSE };
}

describe("the Peekaboo mascot's motion", () => {
  it("with reduced motion schedules nothing and holds still", () => {
    const { m, c, poses } = motion(undefined, true);
    m.start();
    m.wake();
    m.pointer({ x: 1, y: 1 });
    c.advance(60_000);
    expect(m.pending).toBe(0);
    expect(c.size()).toBe(0);
    expect(poses).toEqual([]);
    // The mood still changes the drawing (the component reads it), without a timer.
    m.setState("think");
    expect(c.size()).toBe(0);
  });

  it("arms its four loops on start, and stop clears every timer and rests", () => {
    const { m, c, last } = motion();
    m.start();
    const armed = m.pending;
    expect(armed).toBeGreaterThanOrEqual(4); // the four loops, plus a blink and taps under way
    m.start(); // idempotent
    expect(m.pending).toBe(armed);
    c.advance(5_000);
    m.stop();
    expect(m.pending).toBe(0);
    expect(c.size()).toBe(0);
    expect({ ...last(), look: RESTING_POSE.look }).toEqual(RESTING_POSE);
    // Nothing moves after a stop.
    const before = last();
    c.advance(60_000);
    expect(last()).toBe(before);
  });

  it("glances between its spots while idle, and blinks (shut, then open)", () => {
    const { m, c, poses } = motion([0]);
    m.start();
    // random 0 → the first spot; a blink shuts the peeker's lids for a moment.
    expect(poses.some((p) => p.look.x === -0.9 && p.look.y === 0.7)).toBe(true);
    expect(poses.some((p) => p.peerLid === 0.12)).toBe(true);
    c.advance(MOTION.blinkShut);
    expect(m.current().peerLid).toBe(1);
  });

  it("ducks down and pops back up, hands with it", () => {
    const { m, c } = motion([0]); // random 0 < duckChance → a duck
    m.start();
    c.advance(MOTION.peek[0]);
    expect(m.current().ducked).toBe(true);
    expect(m.current().hands).toEqual([3, 3]);
    c.advance(MOTION.duck[0]);
    expect(m.current().ducked).toBe(false);
    expect(m.current().hands).toEqual([0, 0]);
  });

  it("taps its hands when it does not duck", () => {
    const { m, c, poses } = motion([0.9]); // 0.9 ≥ duckChance → a tap
    m.start();
    c.advance(MOTION.peek[0] + MOTION.peek[1]);
    expect(poses.some((p) => p.hands[0] === -1.2)).toBe(true);
    expect(poses.some((p) => p.hands[1] === -1.2)).toBe(true);
    expect(poses.every((p) => !p.ducked)).toBe(true);
  });

  it("wakes the front card, trades a look, then dozes off", () => {
    const { m, c, poses } = motion();
    m.start();
    m.wake();
    expect(m.current().awake).toBe(true);
    m.wake(); // already awake: nothing new
    c.advance(500);
    expect(m.current().look).toEqual({ x: 0.9, y: -0.7 });
    c.advance(2_300); // 2.8 s: drowsy
    expect(m.current().frontLid).toBe(0.5);
    c.advance(600); // 3.4 s: asleep, closed eyes for a moment
    expect(m.current().awake).toBe(false);
    expect(m.current().dozing).toBe(true);
    c.advance(700);
    expect(m.current().dozing).toBe(false);
    expect(poses.some((p) => p.awake && p.frontLid === 0.12)).toBe(true);
  });

  it("wakes on its own every 15 to 30 seconds", () => {
    const { m, c } = motion([0]);
    m.start();
    c.advance(MOTION.wake[0]);
    expect(m.current().awake).toBe(true);
  });

  it("thinking keeps the front card awake, never ducks, darts and looks up; idle again puts it to sleep", () => {
    const { m, c, poses } = motion([0]);
    m.start();
    m.setState("think");
    expect(m.current().awake).toBe(true);
    const from = poses.length;
    c.advance(5_000);
    const thinking = poses.slice(from);
    expect(thinking.every((p) => !p.ducked)).toBe(true);
    expect(thinking.some((p) => p.look.y <= -0.4)).toBe(true);
    // No wake-up while thinking.
    m.wake();
    m.setState("idle");
    expect(m.current().awake).toBe(false);
  });

  it("happy stops the blinking", () => {
    const { m, c, poses } = motion([0.9]);
    m.start();
    m.setState("happy");
    c.advance(MOTION.blinkShut); // the blink already under way reopens
    const from = poses.length;
    c.advance(MOTION.blink[1] * 2);
    expect(poses.slice(from).filter((p) => p.peerLid !== 1), JSON.stringify(poses)).toEqual([]);
  });

  it("follows a nearby pointer instead of glancing, except while thinking", () => {
    const { m, c } = motion([0]);
    m.start();
    m.pointer({ x: 0.5, y: -0.25 });
    c.advance(MOTION.glance[1]);
    expect(m.current().look).toEqual({ x: 0.5, y: -0.25 });
    m.pointer(null);
    c.advance(MOTION.glance[1]);
    expect(m.current().look).not.toEqual({ x: 0.5, y: -0.25 });
    m.setState("think");
    m.pointer({ x: 1, y: 1 });
    expect(m.current().look).not.toEqual({ x: 1, y: 1 });
  });
});

describe("lookToward", () => {
  const rect = { left: 100, top: 100, width: 26, height: 26 };
  it("points the eyes at a near pointer, capped at 1", () => {
    const l = lookToward({ x: 600, y: 100 + 26 * 0.22 }, { ...rect, left: 100 })!;
    expect(l).toBeNull(); // ~484 px away: out of range
    const near = lookToward({ x: 300, y: 100 + 26 * 0.22 }, rect)!;
    expect(near.x).toBeCloseTo(1);
    expect(near.y).toBeCloseTo(0);
    const close = lookToward({ x: 100 + 26 * 0.62 + 10, y: 100 + 26 * 0.22 }, rect)!;
    expect(close.x).toBeGreaterThan(0);
    expect(close.x).toBeLessThan(1);
  });
  it("is null with no pointer or no box, and centred on the eyes themselves", () => {
    expect(lookToward(null, rect)).toBeNull();
    expect(lookToward({ x: 1, y: 1 }, { ...rect, width: 0 })).toBeNull();
    expect(lookToward({ x: 100 + 26 * 0.62, y: 100 + 26 * 0.22 }, rect)).toEqual({ x: 0, y: 0 });
  });
});
