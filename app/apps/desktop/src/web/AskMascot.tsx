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
// looks up), `happy` (both smile). Colours are custom properties set ON the
// mascot (--mascot-front / -back / -gap / -eye / -pupil / -ink) from the
// person's helper colour and the theme preset in light and dark
// (`helperModel.ts mascotVars`, the one authority; web.css keeps a fallback);
// the front card's outline is the surface colour, which is what separates the
// two cards at any size. The person's accessory (Your helper) is drawn on the
// back card, inside its own group, so it ducks and peeks with it.

import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { useHelperPrefs, useMascotTheme } from "./HelperPrefs";
import { mascotVars, type HelperAccessory, type HelperColor } from "./helperModel";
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

/** The accessories' outline: the mascot's ink, so a hat reads on a light and a dark surface. */
const INK: CSSProperties = { stroke: "var(--mascot-ink)", strokeWidth: 1.1, strokeLinejoin: "round" };
const inkLine = (width: number, color = "var(--mascot-ink)"): CSSProperties => ({ stroke: color, strokeWidth: width, fill: "none", strokeLinecap: "round" });

/**
 * The seven accessories, original drawings in the back card's own (rotated)
 * coordinates: its top edge is y = 7, its eyes sit at (37.2, 13) and (45.2, 13).
 */
export function MascotAccessory({ id }: { id: HelperAccessory }) {
  switch (id) {
    case "beanie":
      return (
        <g data-accessory-part="beanie">
          <path d="M24 9.5Q36-3 48 9.5Z" style={{ ...INK, fill: "#e2574c" }} />
          <rect x="23" y="7.6" width="26" height="3.6" rx="1.6" style={{ ...INK, fill: "#f2f0ea" }} />
          <circle cx="36" cy="0.8" r="2.4" style={{ ...INK, fill: "#f2f0ea" }} />
        </g>
      );
    case "headphones":
      return (
        <g data-accessory-part="headphones">
          <path d="M24 13Q24 0 36 0Q48 0 48 13" style={inkLine(2)} />
          <rect x="21.5" y="10" width="4.6" height="7" rx="2" style={{ ...INK, fill: "#4f8fd6" }} />
          <rect x="46" y="10" width="4.6" height="7" rx="2" style={{ ...INK, fill: "#4f8fd6" }} />
        </g>
      );
    case "glasses":
      return (
        <g data-accessory-part="glasses">
          <circle cx="37.2" cy="13" r="3.9" style={inkLine(1.3)} />
          <circle cx="45.2" cy="13" r="3.9" style={inkLine(1.3)} />
          <path d="M41.1 13h0.2" style={inkLine(1.3)} />
        </g>
      );
    case "party":
      return (
        <g data-accessory-part="party">
          <path d="M31 8.5L36.5-6L42 8.5Z" style={{ ...INK, fill: "#f3c74b" }} />
          <path d="M33 3.5l6 1.8M34.6-1l3.6 1.1" style={inkLine(1.3, "#e2574c")} />
          <circle cx="36.5" cy="-6.6" r="1.7" style={{ ...INK, fill: "#e2574c" }} />
        </g>
      );
    case "sprout":
      return (
        <g data-accessory-part="sprout">
          <path d="M36 8V1.5" style={inkLine(1.5, "#3e8d52")} />
          <path d="M36 3Q30 3 29.5-2Q35-2.5 36 3Z" style={{ ...INK, fill: "#6cc07c" }} />
          <path d="M36 2Q42 2.5 43-3Q37-3.5 36 2Z" style={{ ...INK, fill: "#6cc07c" }} />
        </g>
      );
    case "crown":
      return (
        <g data-accessory-part="crown">
          <path d="M27 8.5L27.5 0.5L31.5 4.5L36 -1.5L40.5 4.5L44.5 0.5L45 8.5Z" style={{ ...INK, fill: "#f3c74b" }} />
          <circle cx="36" cy="4.8" r="1.2" style={{ fill: "#4f8fd6" }} />
        </g>
      );
    case "bow":
      return (
        <g data-accessory-part="bow">
          <path d="M44 7.5L39.5 4.2L39.5 10.8ZM44 7.5L48.5 4.2L48.5 10.8Z" style={{ ...INK, fill: "#ec7fb0" }} />
          <circle cx="44" cy="7.5" r="1.4" style={{ ...INK, fill: "#d9558f" }} />
        </g>
      );
    default:
      return null;
  }
}

function BackCard({ accessory }: { accessory: HelperAccessory }) {
  return (
    <g transform="rotate(12 36 28)">
      <rect x="21" y="7" width="30" height="42" rx="8" style={BACK} />
      <MascotAccessory id={accessory} />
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
function Peekaboo({ state, pose, accessory }: { state: MascotState; pose: MascotPose; accessory: HelperAccessory }) {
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
          <MascotAccessory id={accessory} />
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
function CardBuddy({ state, accessory }: { state: MascotState; accessory: HelperAccessory }) {
  const px = state === "think" ? 1.2 : 0;
  const py = state === "think" ? -1.4 : 0;
  return (
    <>
      <BackCard accessory={accessory} />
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
function LittleBot({ state, accessory }: { state: MascotState; accessory: HelperAccessory }) {
  const px = state === "think" ? 1.2 : 0;
  const py = state === "think" ? -1.4 : 0;
  return (
    <>
      <BackCard accessory={accessory} />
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

const STILL: Record<"1" | "3", (p: { state: MascotState; accessory: HelperAccessory }) => ReactElement> = { "1": CardBuddy, "3": LittleBot };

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
  color,
  accessory,
  still = false,
}: {
  size: number;
  state?: MascotState;
  design?: MascotDesign;
  /** The card colour; the person's saved one when left out. */
  color?: HelperColor;
  /** The accessory; the person's saved one when left out. */
  accessory?: HelperAccessory;
  /** A still drawing (the picker's tiles): no motion, no pointer following. */
  still?: boolean;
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
  const { saved } = useHelperPrefs();
  const theme = useMascotTheme();
  const shownColor = color ?? saved.color;
  const shownAccessory = accessory ?? saved.accessory;

  useEffect(() => {
    if (design !== "2" || still) return;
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
  }, [design, still]);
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
      data-color={shownColor}
      data-accessory={shownAccessory}
      style={mascotVars(shownColor, theme) as CSSProperties}
      width={size}
      height={size}
      viewBox="2 0 56 62"
      aria-hidden="true"
      focusable="false"
    >
      {Still ? <Still state={state} accessory={shownAccessory} /> : <Peekaboo state={state} pose={still ? RESTING_POSE : pose} accessory={shownAccessory} />}
    </svg>
  );
}
