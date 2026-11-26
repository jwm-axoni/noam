// The Ask mascot: a small character built from the two cards of the Noam
// mark, with eyes. The picked design is "2" Peekaboo: the back card peeks over
// the front one and reads along with you, alive (glances, blinks, ducks, taps
// its hands, follows a nearby pointer), and now and then the front card wakes
// up with the design-1 face, trades a look and dozes off again. The behaviour
// is the pure `./mascotMotion`; this file only draws the pose it is handed.
//
// The two other mockup designs stay as still drawings, so a different pick is
// still the one-line change of ASK_MASCOT_DESIGN:
//   "1" Card buddy  — the front card gets two eyes and a smile.
//   "3" Little bot  — the front card turns violet, with an antenna and rosy cheeks.
//
// States: `idle`, `think` (typing dots on the front card, the peeker darts and
// looks up), `happy` (both smile). Colours are custom properties set on the
// mascot in web.css (--mascot-front / -back / -gap / -eye / -pupil), from the
// theme preset in light and dark, so a later "personalize" setting only has to
// override them; the front card's outline is the surface colour, which is what
// separates the two cards at any size.

import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { MascotMotion, RESTING_POSE, lookToward, subscribeMascotHub, type MascotPose } from "./mascotMotion";
import type { MascotState } from "./pageAskModel";

export type MascotDesign = "1" | "2" | "3";

/** The design every Ask surface draws. Change this one line to switch the mascot. */
export const ASK_MASCOT_DESIGN: MascotDesign = "2";

const FRONT = "var(--mascot-front)";
const BACK: CSSProperties = { fill: "var(--mascot-back)" };
const GAP: CSSProperties = { fill: "var(--mascot-gap)" };
const EYE: CSSProperties = { fill: "var(--mascot-eye)" };
const PUPIL: CSSProperties = { fill: "var(--mascot-pupil)" };
const WHITE = "#fff";

function stroke(color: string, width: number, opacity = 1): CSSProperties {
  return { stroke: color, strokeWidth: width, fill: "none", strokeLinecap: "round", opacity };
}

function BackCard() {
  return (
    <g transform="rotate(12 36 28)">
      <rect x="21" y="7" width="30" height="42" rx="8" style={BACK} />
    </g>
  );
}

function FrontCard({ fill = FRONT }: { fill?: string }) {
  return (
    <rect
      x="11"
      y="16"
      width="30"
      height="42"
      rx="8"
      paintOrder="stroke"
      style={{ fill, stroke: "var(--mascot-gap)", strokeWidth: 3 }}
    />
  );
}

/** Design 2, alive: drawn from the motion's pose and the Ask's mood. */
function Peekaboo({ state, pose }: { state: MascotState; pose: MascotPose }) {
  const happy = state === "happy";
  const think = state === "think";
  const faceOn = state === "idle" && pose.awake;
  const { x, y } = pose.look;
  const peerPupil: CSSProperties = { ...PUPIL, transform: `translate(${x * 1.1}px, ${y * 0.9}px)` };
  const frontPupil: CSSProperties = { ...PUPIL, transform: `translate(${x}px, ${y * 1.1}px)` };
  return (
    <>
      <g className="ask-mascot-peek" style={pose.ducked ? { transform: "translate(-1.5px, 6px) rotate(-4deg)" } : undefined}>
        <g transform="rotate(12 36 28)">
          <rect x="21" y="7" width="30" height="42" rx="8" style={BACK} />
          {[37.2, 45.2].map((cx) => (
            <g key={cx} className="ask-mascot-lid" style={{ transform: `scaleY(${pose.peerLid})`, opacity: happy ? 0 : 1 }}>
              <circle cx={cx} cy="13" r="2.6" style={EYE} />
              <circle className="ask-mascot-pupil" cx={cx - 0.6} cy="13.6" r="1.2" style={peerPupil} />
            </g>
          ))}
          <path d="M35 13.5q2.2-2.6 4.4 0M43 13.5q2.2-2.6 4.4 0" style={stroke(FRONT, 1.7, happy ? 1 : 0)} />
        </g>
      </g>
      <FrontCard />
      <g className="ask-mascot-face" style={{ opacity: faceOn ? 1 : 0 }}>
        {[21, 31].map((cx) => (
          <g key={cx} className="ask-mascot-lid" style={{ transform: `scaleY(${pose.frontLid})` }}>
            <ellipse cx={cx} cy="35" rx="2.5" ry="3.3" style={EYE} />
            <circle className="ask-mascot-pupil" cx={cx + 0.4} cy="35.6" r="1.1" style={frontPupil} />
          </g>
        ))}
        <path d="M22.5 42.5q3.5 3.2 7 0" style={stroke("var(--mascot-gap)", 1.8)} />
      </g>
      <path d="M18.5 35.5h5M28.5 35.5h5" style={stroke("var(--mascot-gap)", 1.8, pose.dozing && !happy && !think ? 1 : 0)} />
      <path d="M18 35.5q2.6-3 5.2 0M28.8 35.5q2.6-3 5.2 0M22.5 42.5q3.5 3.2 7 0" style={stroke("var(--mascot-gap)", 1.9, happy ? 1 : 0)} />
      <g className="ask-mascot-dots" style={{ ...GAP, opacity: think ? 1 : 0 }}>
        <circle cx="20" cy="39" r="1.6" />
        <circle cx="26" cy="39" r="1.6" />
        <circle cx="32" cy="39" r="1.6" />
      </g>
      {[
        [33, 17.2],
        [39.6, 18.6],
      ].map(([cx, cy], i) => (
        <circle key={cx} className="ask-mascot-hand" cx={cx} cy={cy} r="2" style={{ ...BACK, transform: `translateY(${pose.hands[i]}px)` }} />
      ))}
    </>
  );
}

/** Design 1, still: eyes and a mouth on the front card. */
function CardBuddy({ state }: { state: MascotState }) {
  const px = state === "think" ? 1.2 : 0;
  const py = state === "think" ? -1.4 : 0;
  return (
    <>
      <BackCard />
      <FrontCard />
      {state === "happy" ? (
        <path d="M18 35.5q2.6-3 5.2 0M28.8 35.5q2.6-3 5.2 0" style={stroke("var(--mascot-gap)", 1.9)} />
      ) : (
        <>
          <ellipse cx="21" cy="35" rx="2.5" ry="3.3" style={EYE} />
          <ellipse cx="31" cy="35" rx="2.5" ry="3.3" style={EYE} />
          <circle cx={21.4 + px} cy={35.6 + py} r="1.1" style={PUPIL} />
          <circle cx={31.4 + px} cy={35.6 + py} r="1.1" style={PUPIL} />
        </>
      )}
      <path d={state === "think" ? "M23.5 44h5" : "M22.5 42.5q3.5 3.2 7 0"} style={stroke("var(--mascot-gap)", 1.8)} />
    </>
  );
}

/** Design 3, still: a violet bot with an antenna, round eyes and rosy cheeks. */
function LittleBot({ state }: { state: MascotState }) {
  const px = state === "think" ? 1.2 : 0;
  const py = state === "think" ? -1.4 : 0;
  return (
    <>
      <BackCard />
      <FrontCard fill="var(--mascot-violet)" />
      <path d="M26 16V9.5" style={stroke("var(--mascot-violet)", 2.2)} />
      <circle cx="26" cy="8" r="2.8" style={{ fill: state === "think" ? "#ffd36b" : "var(--mascot-violet)" }} />
      {state === "happy" ? (
        <path d="M17.6 35q2.9-3.4 5.8 0M28.6 35q2.9-3.4 5.8 0" style={stroke(WHITE, 2)} />
      ) : (
        <>
          <circle cx="20.5" cy="34.5" r="3.6" fill={WHITE} />
          <circle cx="31.5" cy="34.5" r="3.6" fill={WHITE} />
          <circle cx={21 + px} cy={35 + py} r="1.9" fill="#231f3d" />
          <circle cx={32 + px} cy={35 + py} r="1.9" fill="#231f3d" />
        </>
      )}
      <ellipse cx="16.6" cy="40.5" rx="2.2" ry="1.4" fill="#ffb3c7" opacity={0.85} />
      <ellipse cx="35.4" cy="40.5" rx="2.2" ry="1.4" fill="#ffb3c7" opacity={0.85} />
      {state === "think" ? <circle cx="26" cy="43.5" r="1.6" fill={WHITE} /> : <path d="M23 42.3q3 2.8 6 0" style={stroke(WHITE, 1.8)} />}
    </>
  );
}

const STILL: Record<"1" | "3", (p: { state: MascotState }) => ReactElement> = { "1": CardBuddy, "3": LittleBot };

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export function AskMascot({
  size,
  state = "idle",
  design = ASK_MASCOT_DESIGN,
  wakeKey = 0,
  wakeOnMount = false,
}: {
  size: number;
  state?: MascotState;
  design?: MascotDesign;
  /** Bump to wake the front card (the pill does on hover). */
  wakeKey?: number;
  /** Wake the front card as soon as the mascot appears (the card does on open). */
  wakeOnMount?: boolean;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const motion = useRef<MascotMotion | null>(null);
  const [pose, setPose] = useState<MascotPose>(RESTING_POSE);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    if (design !== "2") return;
    let alive = true;
    const m = new MascotMotion(
      (p) => alive && setPose(p),
      { setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: (id) => window.clearTimeout(id), random: Math.random },
      prefersReducedMotion(),
    );
    motion.current = m;
    m.setState(stateRef.current);
    if (document.visibilityState !== "hidden") m.start();
    const unsubscribe = subscribeMascotHub({
      onPointer: (p) => {
        const r = svgRef.current?.getBoundingClientRect();
        m.pointer(r ? lookToward(p, r) : null);
      },
      // No motion while the tab is in the background.
      onVisible: (visible) => (visible ? m.start() : m.stop()),
    });
    if (wakeOnMount) m.wake();
    return () => {
      unsubscribe();
      m.stop();
      alive = false;
      motion.current = null;
    };
    // wakeOnMount is read once, at mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [design]);
  useEffect(() => motion.current?.setState(state), [state]);
  useEffect(() => {
    if (wakeKey) motion.current?.wake();
  }, [wakeKey]);

  const Still = design === "2" ? null : STILL[design];
  return (
    <svg
      ref={svgRef}
      className={`ask-mascot is-${state}`}
      data-mascot={design}
      data-state={state}
      data-awake={design === "2" && pose.awake ? "" : undefined}
      width={size}
      height={size}
      viewBox="2 0 56 62"
      aria-hidden="true"
      focusable="false"
    >
      {Still ? <Still state={state} /> : <Peekaboo state={state} pose={pose} />}
    </svg>
  );
}
