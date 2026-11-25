// A `date` property's value in the expandable Properties layout (the picked
// properties-expanded mockup): the date as a button with "in 10 days" beside
// it, opening a month grid with Today / +1 week / +30 days / Clear. Every
// decision is in the pure `./datePickerModel`. The popover is portalled to
// <body> so neither the editor nor the panel can clip or swallow its clicks.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  formatIso,
  formatShort,
  monthGrid,
  monthTitle,
  parseDay,
  relativeLabel,
  sameDay,
  shiftMonth,
  shortcuts,
  today,
  type Day,
} from "./datePickerModel";

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const POPOVER_WIDTH = 300;
const POPOVER_HEIGHT_GUESS = 350;

export function DatePicker({
  name,
  value,
  readOnly,
  onPick,
  setRef,
  onKeyDown,
}: {
  name: string;
  /** The stored text, `YYYY-MM-DD` when it is a date. */
  value: string;
  readOnly: boolean;
  /** The new stored text: `YYYY-MM-DD`, or "" to clear. */
  onPick: (text: string) => void;
  setRef: (el: HTMLElement | null) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
}) {
  const picked = parseDay(value);
  const now = today();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(() => picked ?? now);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const pop = useRef<HTMLDivElement | null>(null);

  const place = () => {
    const r = button.current?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - POPOVER_WIDTH - 8));
    // Below the button when it fits, above when that fits instead, else
    // pinned inside the window (the popover scrolls past `max-height`).
    const h = Math.min(pop.current?.offsetHeight ?? POPOVER_HEIGHT_GUESS, window.innerHeight - 16);
    const below = r.bottom + 6;
    const above = r.top - 6 - h;
    const top = below + h <= window.innerHeight - 8 ? below : above >= 8 ? above : Math.max(8, window.innerHeight - 8 - h);
    setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }));
  };

  // Once on open, and again once the popover exists and has a real height.
  const mounted = pos !== null;
  useLayoutEffect(() => {
    if (open) place();
  }, [open, mounted]);

  useEffect(() => {
    if (!open) setPos(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      const t = e.target as Node;
      if (pop.current?.contains(t) || button.current?.contains(t)) return;
      setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        button.current?.focus();
      }
    };
    const reposition = () => place();
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  const choose = (d: Day | null) => {
    setOpen(false);
    const next = d ? formatIso(d) : "";
    if (next !== value) onPick(next);
    button.current?.focus();
  };

  const toggle = () => {
    if (readOnly) return;
    if (!open) setShown(picked ?? now);
    setOpen(!open);
  };

  const label = picked ? formatShort(picked) : value || "Pick a date";
  const rel = picked ? relativeLabel(picked, now) : null;
  const prev = shiftMonth(shown.year, shown.month, -1);
  const next = shiftMonth(shown.year, shown.month, 1);

  return (
    <span className="prop-date">
      <button
        ref={(el) => {
          button.current = el;
          setRef(el);
        }}
        type="button"
        className={`prop-date-button${open ? " is-open" : ""}${picked ? "" : " is-empty"}`}
        aria-label={`${name}: ${picked ? formatShort(picked) : "no date"}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={readOnly}
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && e.altKey) {
            e.preventDefault();
            toggle();
            return;
          }
          onKeyDown(e);
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="4" y="5" width="16" height="15" rx="2" />
          <path d="M4 10h16M9 3v4M15 3v4" />
        </svg>
        {label}
      </button>
      {rel && <span className={`prop-date-rel${rel.endsWith("ago") || rel === "yesterday" ? " is-past" : ""}`}>{rel}</span>}
      {open &&
        pos &&
        createPortal(
          <div
            ref={pop}
            className="prop-date-pop"
            role="dialog"
            aria-label={`Choose ${name}`}
            style={{ top: pos.top, left: pos.left, width: POPOVER_WIDTH }}
          >
            <div className="prop-date-head">
              <button type="button" aria-label="Previous month" onClick={() => setShown({ ...prev, day: 1 })}>
                ‹
              </button>
              <strong>{monthTitle(shown.year, shown.month)}</strong>
              <button type="button" aria-label="Next month" onClick={() => setShown({ ...next, day: 1 })}>
                ›
              </button>
            </div>
            <div className="prop-date-grid" role="grid">
              {WEEKDAYS.map((w) => (
                <span key={w} className="prop-date-wd" aria-hidden="true">
                  {w}
                </span>
              ))}
              {monthGrid(shown.year, shown.month).map(({ day, inMonth }) => (
                <button
                  key={formatIso(day)}
                  type="button"
                  className={`prop-date-day${inMonth ? "" : " is-out"}${sameDay(day, picked) ? " is-picked" : ""}${sameDay(day, now) ? " is-today" : ""}`}
                  aria-label={formatShort(day)}
                  aria-pressed={sameDay(day, picked)}
                  onClick={() => choose(day)}
                >
                  {day.day}
                </button>
              ))}
            </div>
            <div className="prop-date-quick">
              {shortcuts(now).map((s) => (
                <button key={s.label} type="button" onClick={() => choose(s.day)}>
                  {s.label}
                </button>
              ))}
              <button type="button" className="prop-date-clear" onClick={() => choose(null)}>
                Clear
              </button>
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}
