// The Peekaboo mascot's life (picked design 2, ported from the mascot
// prototype): the back card peeks over the front one and reads along with you.
// It glances around, blinks (now and then twice), ducks down and pops back up,
// taps its hands, follows the pointer when it is near, and every so often the
// front card wakes up (the design-1 face), trades a look, blinks and dozes off.
//
// This module is the behaviour only, pure and clock-injected so it is
// testable: a `MascotMotion` turns timers into POSES, and the component
// (`AskMascot.tsx`) draws whatever pose it is handed. The mood (`idle` /
// `think` / `happy`) comes from the Ask and changes what the loops do. With
// reduced motion nothing is scheduled at all and the mascot holds still.

import type { MascotState } from "./pageAskModel";

/** Where the eyes look, each axis -1..1. */
export interface Look {
  x: number;
  y: number;
}

export interface MascotPose {
  look: Look;
  /** The peeker's lids: 1 open, 0.12 shut (a blink). */
  peerLid: number;
  /** The front card's lids, while it is awake: 1 open, 0.5 drowsy, 0.12 shut. */
  frontLid: number;
  /** The peeker has ducked down behind the front card. */
  ducked: boolean;
  /** Each hand's vertical offset in px (down while ducked, up for a tap). */
  hands: [number, number];
  /** The front card is awake (its face shows while idle). */
  awake: boolean;
  /** The front card is just dozing off (two closed-eye lines, briefly). */
  dozing: boolean;
}

export const RESTING_POSE: MascotPose = {
  look: { x: 0, y: 0 },
  peerLid: 1,
  frontLid: 1,
  ducked: false,
  hands: [0, 0],
  awake: false,
  dozing: false,
};

export interface MotionClock {
  setTimeout: (fn: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
  random: () => number;
}

/** The prototype's timings (ms). */
export const MOTION = {
  glance: [1200, 3600],
  thinkGlance: [260, 520],
  blink: [2600, 5600],
  blinkShut: 130,
  doubleBlinkChance: 0.25,
  doubleBlinkGap: 260,
  peek: [7000, 14000],
  duckChance: 0.55,
  duck: [700, 1300],
  wake: [15000, 30000],
} as const;

/** The idle glance targets. */
const SPOTS: readonly Look[] = [
  { x: -0.9, y: 0.7 },
  { x: -0.6, y: 0.9 },
  { x: 0.2, y: 0.9 },
  { x: 0.8, y: 0.3 },
  { x: 0, y: 0 },
  { x: -1, y: 0.2 },
  { x: 0.6, y: -0.5 },
];

/**
 * Where the eyes look to follow a pointer, or null when it is out of range
 * (about 320 px, more for a large mascot). The eyes sit near the top right of
 * the mascot's box.
 */
export function lookToward(
  pointer: { x: number; y: number } | null,
  rect: { left: number; top: number; width: number; height: number },
): Look | null {
  if (!pointer || rect.width <= 0) return null;
  const cx = rect.left + rect.width * 0.62;
  const cy = rect.top + rect.height * 0.22;
  const dx = pointer.x - cx;
  const dy = pointer.y - cy;
  const d = Math.hypot(dx, dy);
  if (d >= Math.max(320, rect.width * 2.2)) return null;
  if (d === 0) return { x: 0, y: 0 };
  const k = Math.min(1, d / (rect.width * 0.8 + 40));
  return { x: (dx / d) * k, y: (dy / d) * k };
}

export class MascotMotion {
  private pose: MascotPose = RESTING_POSE;
  private state: MascotState = "idle";
  private tracking = false;
  private running = false;
  private readonly timers = new Set<number>();

  constructor(
    private readonly emit: (pose: MascotPose) => void,
    private readonly clock: MotionClock,
    private readonly reduced: boolean,
  ) {}

  /** Timers currently armed (tests; 0 with reduced motion). */
  get pending(): number {
    return this.timers.size;
  }

  current(): MascotPose {
    return this.pose;
  }

  /** Arm the loops. Nothing with reduced motion, or when already running. */
  start(): void {
    if (this.reduced || this.running) return;
    this.running = true;
    this.loopLook();
    this.loopBlink();
    this.loopPeek();
    this.loopWake();
  }

  /** Clear every timer and come to rest (unmount, or the tab went to the background). */
  stop(): void {
    this.running = false;
    for (const id of this.timers) this.clock.clearTimeout(id);
    this.timers.clear();
    this.tracking = false;
    this.set({ ...RESTING_POSE, look: this.pose.look });
  }

  /** The Ask's mood. */
  setState(state: MascotState): void {
    if (state === this.state) return;
    this.state = state;
    if (state === "think") this.set({ ...this.pose, awake: true, ducked: false, hands: [0, 0], dozing: false, frontLid: 1 });
    else if (state === "idle") this.set({ ...this.pose, awake: false, dozing: false, frontLid: 1 });
    else this.set({ ...this.pose, dozing: false });
  }

  /** The pointer moved: follow it while near, otherwise go back to glancing. */
  pointer(look: Look | null): void {
    if (!this.running) return;
    if (look && this.state !== "think") {
      this.tracking = true;
      this.set({ ...this.pose, look });
    } else {
      this.tracking = false;
    }
  }

  /** The front card wakes up (on its own, on pill hover, when the card opens). */
  wake(): void {
    if (!this.running || this.pose.awake || this.state !== "idle") return;
    this.set({ ...this.pose, awake: true, dozing: false, frontLid: 0.12 });
    this.later(() => this.set({ ...this.pose, frontLid: 1 }), 120);
    if (!this.tracking) {
      this.later(() => !this.tracking && this.set({ ...this.pose, look: { x: 0.9, y: -0.7 } }), 500);
      this.later(() => !this.tracking && this.set({ ...this.pose, look: { x: -0.2, y: 0.4 } }), 1700);
    }
    this.later(() => this.blinkFront(), 1300);
    this.later(() => {
      if (this.state === "idle" && this.pose.awake) this.set({ ...this.pose, frontLid: 0.5 });
    }, 2700);
    this.later(() => this.sleep(), 3300);
  }

  // ---- loops ----------------------------------------------------------------

  private set(pose: MascotPose): void {
    this.pose = pose;
    this.emit(pose);
  }

  private later(fn: () => void, ms: number): void {
    const id = this.clock.setTimeout(() => {
      this.timers.delete(id);
      if (this.running) fn();
    }, ms);
    this.timers.add(id);
  }

  private between([a, b]: readonly [number, number]): number {
    return a + this.clock.random() * (b - a);
  }

  private loopLook(): void {
    if (this.state === "think") {
      this.set({ ...this.pose, look: { x: this.between([-1, 1]), y: this.between([-1, -0.4]) } });
      this.later(() => this.loopLook(), this.between(MOTION.thinkGlance));
      return;
    }
    if (!this.tracking && this.state === "idle") {
      this.set({ ...this.pose, look: SPOTS[Math.min(SPOTS.length - 1, Math.floor(this.clock.random() * SPOTS.length))] });
    }
    this.later(() => this.loopLook(), this.between(MOTION.glance));
  }

  private blinkPeer(): void {
    this.set({ ...this.pose, peerLid: 0.12 });
    this.later(() => this.set({ ...this.pose, peerLid: 1 }), MOTION.blinkShut);
  }

  private blinkFront(): void {
    if (!this.pose.awake) return;
    this.set({ ...this.pose, frontLid: 0.12 });
    this.later(() => this.set({ ...this.pose, frontLid: 1 }), MOTION.blinkShut);
  }

  private loopBlink(): void {
    if (this.state !== "happy") {
      this.blinkPeer();
      if (this.clock.random() < MOTION.doubleBlinkChance) this.later(() => this.blinkPeer(), MOTION.doubleBlinkGap);
      if (this.pose.awake && this.state === "idle") this.later(() => this.blinkFront(), this.between([80, 400]));
    }
    this.later(() => this.loopBlink(), this.between(MOTION.blink));
  }

  private loopPeek(): void {
    if (this.state === "idle") {
      if (this.clock.random() < MOTION.duckChance) {
        this.set({ ...this.pose, ducked: true, hands: [3, 3] });
        this.later(() => this.set({ ...this.pose, ducked: false, hands: [0, 0] }), this.between(MOTION.duck));
      } else {
        // The hands tap the edge, one after the other.
        for (const i of [0, 1] as const) {
          this.later(() => {
            const up: [number, number] = [...this.pose.hands];
            up[i] = -1.2;
            this.set({ ...this.pose, hands: up });
            this.later(() => {
              const down: [number, number] = [...this.pose.hands];
              down[i] = 0;
              this.set({ ...this.pose, hands: down });
            }, 180);
          }, i * 140);
        }
      }
    }
    this.later(() => this.loopPeek(), this.between(MOTION.peek));
  }

  private sleep(): void {
    if (this.state !== "idle") return;
    this.set({ ...this.pose, awake: false, frontLid: 1, dozing: true });
    this.later(() => this.set({ ...this.pose, dozing: false }), 700);
  }

  private loopWake(): void {
    this.later(() => {
      this.wake();
      this.loopWake();
    }, this.between(MOTION.wake));
  }
}

// ---- One pointer and visibility listener for every mascot on the page -----

type HubListener = { onPointer: (p: { x: number; y: number } | null) => void; onVisible: (visible: boolean) => void };
const listeners = new Set<HubListener>();
let lastPointer: { x: number; y: number } | null = null;
let frame: number | null = null;
let detach: (() => void) | null = null;

function attach(): () => void {
  const flush = () => {
    frame = null;
    for (const l of listeners) l.onPointer(lastPointer);
  };
  const schedule = () => {
    if (frame === null) frame = window.requestAnimationFrame(flush);
  };
  const onMove = (e: PointerEvent) => {
    lastPointer = { x: e.clientX, y: e.clientY };
    schedule();
  };
  const onLeave = () => {
    lastPointer = null;
    schedule();
  };
  const onVisibility = () => {
    const visible = document.visibilityState !== "hidden";
    for (const l of listeners) l.onVisible(visible);
  };
  window.addEventListener("pointermove", onMove, { passive: true });
  document.documentElement.addEventListener("pointerleave", onLeave);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.removeEventListener("pointermove", onMove);
    document.documentElement.removeEventListener("pointerleave", onLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
  };
}

/** Subscribe a mascot to the page's one shared pointer + visibility listener. */
export function subscribeMascotHub(l: HubListener): () => void {
  listeners.add(l);
  if (!detach) detach = attach();
  return () => {
    listeners.delete(l);
    if (listeners.size === 0 && detach) {
      detach();
      detach = null;
    }
  };
}
