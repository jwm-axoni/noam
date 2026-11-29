// Page analytics on the web (picked option B for the page: "Activity tab in the
// side panel" + thumbs in the top bar; mockup docs/design/analytics/). The
// rail's Activity tool shows the last 30 days of views, people and helpful
// votes, who viewed (only for the page's owner and workspace admins, which the
// server decides), recent edits, comments and agent reads, and the notes people
// left with a "no". The thumbs in the top bar are the person's own vote.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApiClient, PageActivity } from "../lib/api";
import {
  agoShort,
  barHeights,
  dayLabel,
  FEEDBACK_NOTE_MAX,
  helpfulLine,
  initials,
  n,
  nextVote,
  timelineRows,
} from "./analyticsModel";

/** Fired after this person's vote changes, so an open Activity panel re-reads. */
const VOTED_EVENT = "noam:page-feedback";
const VIEWERS_DRAWN = 6;

function emitVoted(docId: string) {
  window.dispatchEvent(new CustomEvent(VOTED_EVENT, { detail: { docId } }));
}

const stroke = (d: string) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

export const THUMB_UP = stroke("M7 10v10H4.5V10zM7 10l3.6-6.5c1.5 0 2.6 1.1 2.6 2.6V9.5h5.1a1.9 1.9 0 0 1 1.9 2.2l-1.2 6.6a2 2 0 0 1-2 1.7H7");
export const THUMB_DOWN = stroke("M17 14V4h2.5v10zM17 14l-3.6 6.5c-1.5 0-2.6-1.1-2.6-2.6V14.5H5.7a1.9 1.9 0 0 1-1.9-2.2L5 5.7A2 2 0 0 1 7 4h10");
/** The rail's Activity tool: three bars. */
export const ACTIVITY_ICON = stroke("M5 19.5v-6M12 19.5v-15M19 19.5v-9");
const LOCK = stroke("M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v9h-13z");

type Load = { docId: string; status: "loading" } | { docId: string; status: "ready"; data: PageActivity } | { docId: string; status: "error" };

export function ActivityPanel({ api, docId }: { api: ApiClient; docId: string }) {
  const [load, setLoad] = useState<Load>({ docId, status: "loading" });
  const seq = useRef(0);
  const read = useCallback(() => {
    const mine = ++seq.current;
    api.pageActivity(docId, 30).then(
      (data) => mine === seq.current && setLoad({ docId, status: "ready", data }),
      () => mine === seq.current && setLoad({ docId, status: "error" }),
    );
  }, [api, docId]);
  useEffect(() => {
    setLoad({ docId, status: "loading" });
    read();
  }, [docId, read]);
  useEffect(() => {
    const on = (e: Event) => (e as CustomEvent<{ docId: string }>).detail?.docId === docId && read();
    window.addEventListener(VOTED_EVENT, on);
    return () => window.removeEventListener(VOTED_EVENT, on);
  }, [docId, read]);

  const shown = load.docId === docId ? load : null;
  if (!shown || shown.status === "loading") return <p className="muted web-info-empty">Loading…</p>;
  if (shown.status === "error") return <p className="web-info-empty">Couldn't load this page's activity.</p>;
  const a = shown.data;
  const heights = barHeights(a.daily.map((d) => d.views));
  const timeline = timelineRows(a);
  const now = Date.now();

  return (
    <div className="web-info web-activity">
      <section aria-labelledby="web-activity-window">
        <h3 className="web-info-head" id="web-activity-window">
          Last {a.days} days
        </h3>
        <dl className="web-activity-kv">
          <div>
            <dt>Views</dt>
            <dd>{n(a.views)}</dd>
          </div>
          <div>
            <dt>People</dt>
            <dd>{n(a.people)}</dd>
          </div>
          <div>
            <dt>Helpful</dt>
            <dd>{helpfulLine(a.helpful)}</dd>
          </div>
        </dl>
        <div className="web-activity-bars" role="img" aria-label={`Views per day over the last ${a.days} days, ${n(a.views)} in all`}>
          {heights.map((h, i) => (
            <i key={a.daily[i].day} style={{ height: `${h}%` }} title={`${dayLabel(a.daily[i].day)}: ${a.daily[i].views}`} />
          ))}
        </div>
        {a.daily.length > 0 && (
          <div className="web-activity-axis" aria-hidden="true">
            <span>{dayLabel(a.daily[0].day)}</span>
            <span>Today</span>
          </div>
        )}
      </section>
      {a.viewers && (
        <section aria-labelledby="web-activity-viewers">
          <h3 className="web-info-head web-activity-lockhead" id="web-activity-viewers">
            <span>Who viewed</span>
            <span className="web-activity-lock" title="Only the page's owner and workspace admins see this">
              {LOCK}
              Owner and admins
            </span>
          </h3>
          {a.viewers.total === 0 ? (
            <p className="muted web-info-empty">Nobody opened it in the last {a.days} days.</p>
          ) : (
            <ul className="web-activity-avatars" aria-label={`${a.viewers.total} ${a.viewers.total === 1 ? "person" : "people"} viewed`}>
              {a.viewers.people.slice(0, VIEWERS_DRAWN).map((p) => (
                <li key={p.userId} title={`${p.name ?? "Someone"}, ${agoShort(p.lastViewedAt, now)} ago`}>
                  {initials(p.name)}
                </li>
              ))}
              {a.viewers.total > VIEWERS_DRAWN && (
                <li className="is-more" title={`${a.viewers.total - VIEWERS_DRAWN} more`}>
                  +{a.viewers.total - VIEWERS_DRAWN}
                </li>
              )}
            </ul>
          )}
        </section>
      )}
      <section aria-labelledby="web-activity-recent">
        <h3 className="web-info-head" id="web-activity-recent">
          Recent activity
        </h3>
        {timeline.length === 0 ? (
          <p className="muted web-info-empty">No edits or comments yet.</p>
        ) : (
          <ul className="web-activity-list">
            {timeline.map((r) => (
              <li key={r.key}>
                <span>{r.text}</span>
                {r.at && <small>{agoShort(r.at, now)}</small>}
              </li>
            ))}
          </ul>
        )}
      </section>
      {a.feedback && a.feedback.length > 0 && (
        <section aria-labelledby="web-activity-feedback">
          <h3 className="web-info-head" id="web-activity-feedback">
            Feedback
          </h3>
          <ul className="web-activity-list">
            {a.feedback.map((f, i) => (
              <li key={`${f.at}:${i}`} title={f.name ?? undefined}>
                <span>“{f.note}”</span>
                <small>{agoShort(f.at, now)}</small>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/**
 * Counts a view of a page whose published side is open (the reads route only
 * hears the live editor): once, 1.5 s after it opens with the tab visible.
 */
export function usePublishedView(api: ApiClient, docId: string | null): void {
  useEffect(() => {
    if (!docId) return;
    let sent = false;
    const send = () => {
      if (sent || document.visibilityState !== "visible") return;
      sent = true;
      api.recordPageView(docId).catch(() => undefined);
    };
    const t = setTimeout(send, 1500);
    const vis = () => document.visibilityState === "visible" && setTimeout(send, 1500);
    document.addEventListener("visibilitychange", vis);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [api, docId]);
}

/**
 * The person's helpful vote, two thumbs in the note's top bar. The same thumb
 * again takes the vote back. A "no" opens a small box for what was missing
 * (optional), which the page's owner reads on the Activity tab.
 */
export function HelpfulThumbs({ api, docId }: { api: ApiClient; docId: string }) {
  const [vote, setVote] = useState<{ docId: string; value: boolean | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const downRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let cancelled = false;
    setVote(null);
    setAsking(false);
    setError(null);
    api.pageActivity(docId, 7).then(
      (a) => !cancelled && setVote({ docId, value: a.myVote }),
      () => !cancelled && setVote({ docId, value: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, docId]);

  const current = vote && vote.docId === docId ? vote.value : null;
  const send = async (value: boolean | null, note?: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.setPageFeedback(docId, value, note ?? null);
      setVote({ docId, value: r.helpful });
      emitVoted(docId);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't save your vote");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const click = async (clicked: boolean) => {
    const next = nextVote(current, clicked);
    const ok = await send(next);
    setAsking(ok && next === false);
  };

  return (
    <>
      <button
        type="button"
        className={`icon-btn web-topbar-icon web-thumb${current === true ? " is-on" : ""}`}
        aria-pressed={current === true}
        aria-label="Helpful"
        title={current === true ? "You found this helpful (click to undo)" : "This page was helpful"}
        disabled={busy || !vote}
        onClick={() => void click(true)}
      >
        {THUMB_UP}
      </button>
      <button
        ref={downRef}
        type="button"
        className={`icon-btn web-topbar-icon web-thumb${current === false ? " is-on is-down" : ""}`}
        aria-pressed={current === false}
        aria-label="Not helpful"
        title={current === false ? "You said this wasn't helpful (click to undo)" : "This page wasn't helpful"}
        disabled={busy || !vote}
        onClick={() => void click(false)}
      >
        {THUMB_DOWN}
      </button>
      {(asking || error) && (
        <MissingBox
          anchor={downRef.current}
          error={error}
          busy={busy}
          onClose={() => {
            setAsking(false);
            setError(null);
          }}
          onSend={async (note) => {
            if (await send(false, note)) setAsking(false);
          }}
        />
      )}
    </>
  );
}

function MissingBox({
  anchor,
  error,
  busy,
  onClose,
  onSend,
}: {
  anchor: HTMLElement | null;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onSend: (note: string) => void;
}) {
  const [text, setText] = useState("");
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    setPos({ top: r.bottom + 8, right: Math.max(16, window.innerWidth - r.right) });
  }, [anchor]);
  useEffect(() => {
    boxRef.current?.querySelector("textarea")?.focus();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const down = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node) && !anchor?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("mousedown", down);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("mousedown", down);
    };
  }, [anchor, onClose]);
  if (!pos) return null;
  return createPortal(
    <div
      ref={boxRef}
      className="web-missing"
      role="dialog"
      aria-label="What was missing?"
      style={{ top: pos.top, right: pos.right }}
    >
      {error && !text && !busy ? (
        <p className="web-features-error" role="alert">
          {error}
        </p>
      ) : null}
      <label className="web-missing-label" htmlFor="web-missing-text">
        <b>What was missing?</b> <span className="muted">Optional. The page's owner sees it.</span>
      </label>
      <textarea
        id="web-missing-text"
        value={text}
        maxLength={FEEDBACK_NOTE_MAX}
        rows={3}
        placeholder="It doesn't say…"
        onChange={(e) => setText(e.target.value)}
      />
      <div className="web-missing-actions">
        <button type="button" className="web-btn" onClick={onClose}>
          Skip
        </button>
        <button type="button" className="web-btn primary-soft" disabled={busy || !text.trim()} onClick={() => onSend(text.trim())}>
          Send
        </button>
      </div>
    </div>,
    document.body,
  );
}
