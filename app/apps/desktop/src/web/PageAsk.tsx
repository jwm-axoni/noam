// The floating "Ask about this page" button and its pop-up card (picked option
// B1: a floating Ask button on every page, like Notion). The button is the
// mascot alone in a round 56 px button at every width (its name and tooltip
// carry "Ask about this page" and the shortcut); it sits at the bottom right
// of the note; Ctrl/⌘ J or a click opens the card above it with
// the mascot, the page actions and an "Ask anything…" box. Every ask goes
// through the same server Ask as the rail (`POST …/ask` with the open docId),
// into the same conversation the rail's panel shows (`./AskShared`), so "Open
// in panel" continues it there. Below 700 px the card is a bottom sheet.
// Every decision is in the pure `./pageAskModel` (and the shared `./askModel`).

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { ASK_MAX_QUESTION_CHARS, statusMessage } from "./askModel";
import { AskMascot } from "./AskMascot";
import { useHelperPrefs } from "./HelperPrefs";
import { helperBubbleText, helperGreeting, helperPlaceholder } from "./helperModel";
import { AskTurnView, SelectionQuote, applyAskTurn, useFollowWriting, type AskStatusLoad, type AskThreadsApi } from "./AskShared";
import { answererName, startOverOffered } from "./askStreamModel";
import { inSourceSections } from "./AskSources";
import { threadBusy, threadKey } from "./askThreads";
import { resolveWikilink } from "./links";
import type { LiveEditHandle } from "./LiveNote";
import {
  MASCOT_HAPPY_MS,
  PAGE_ACTIONS,
  PAGE_ASK_PILL_LABEL,
  pageAskShortcutHint,
  editsMeta,
  justAnswered,
  mascotState,
  pageActionRequest,
  type PageAction,
} from "./pageAskModel";
import {
  SELECTION_ASK_PLACEHOLDER,
  SELECTION_TOO_LONG_MESSAGE,
  selectionChipRequest,
  selectionChips,
  selectionTooLong,
  selectionTypedRequest,
} from "./selectionAskModel";
import type { WebTreeNote } from "./tree";

/** Below this the card is a bottom sheet (web.css). */
const PAGE_ASK_PHONE_QUERY = "(max-width: 700px)";

function icon(path: ReactNode) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {path}
    </svg>
  );
}

const ACTION_ICON: Record<PageAction["icon"], ReactNode> = {
  lines: icon(<path d="M5 7h14M5 11h14M5 15h9M5 19h6" />),
  history: icon(<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v3.2h3.2M12 8v4.2l2.8 1.8" />),
  related: icon(
    <>
      <circle cx="6.5" cy="12" r="2.2" />
      <circle cx="17.5" cy="6.5" r="2.2" />
      <circle cx="17.5" cy="17.5" r="2.2" />
      <path d="M8.5 11 15.5 7.5M8.5 13l7 3.5" />
    </>,
  ),
  checklist: icon(<path d="M10 7h10M10 12h10M10 17h10M4 7l1.2 1.2L7.5 6M4 12l1.2 1.2L7.5 11M4 17l1.2 1.2 2.3-2.2" />),
  shield: icon(<path d="M12 3.5 18.5 6v5.5c0 4-2.8 7-6.5 8.5-3.7-1.5-6.5-4.5-6.5-8.5V6z" />),
};


export function PageAsk({
  open,
  onOpenChange,
  orgId,
  vaultId,
  docId,
  pageName,
  notes,
  editHandle,
  onOpenNote,
  onOpenPanel,
  status,
  asks,
  edits,
  readsSettled,
  quote = null,
  onUnpin,
  onPersonalize,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  vaultId: string;
  docId: string;
  /** The page's name as the UI shows it (its filename stem), quoted by the page actions. */
  pageName: string;
  notes: readonly WebTreeNote[];
  editHandle: MutableRefObject<LiveEditHandle | null>;
  onOpenNote: (docId: string) => void;
  /** Move the conversation to the rail's Ask panel. */
  onOpenPanel: () => void;
  status: AskStatusLoad | null;
  asks: AskThreadsApi;
  /** Edit sittings since this reader's last visit (null = unknown, not drawn). */
  edits: number | null;
  /**
   * Resolves once this visit's read is recorded (sent at once if still
   * pending). "What changed" waits for it: the server freezes the baseline on
   * a visit's first open, so asking earlier would diff against an older read.
   */
  readsSettled: () => Promise<void>;
  /**
   * Text selected on the page (Ask in the phone's selection bar): pinned as a
   * quote above the box, every ask from here sends it as `selection`, and the
   * selection's quick edits stand in for the page actions.
   */
  quote?: string | null;
  onUnpin?: () => void;
  /** Open the Personalize window (the chip on the card's mascot); the card closes first. */
  onPersonalize?: () => void;
}) {
  const helper = useHelperPrefs();
  const helperName = helper.saved.name;
  const st = status && status.orgId === orgId ? status : null;
  const blocked = st?.failed ? "Couldn't check whether Ask is set up. Reload to try again." : st?.value ? statusMessage(st.value) : null;
  const ready = !!st?.value && !blocked;

  const key = threadKey(vaultId, docId);
  const turns = asks.threads[key] ?? [];
  const busy = threadBusy(turns);
  const [question, setQuestion] = useState("");
  // Hovering (or focusing) the mascot wakes its front card.
  const [pillWake, setPillWake] = useState(0);
  const shortcutHint = pageAskShortcutHint(typeof navigator === "undefined" ? "" : navigator.platform || "");

  // The mascot cheers for a moment when an answer lands.
  const [happyUntil, setHappyUntil] = useState(0);
  const prevTurns = useRef(turns);
  useEffect(() => {
    if (justAnswered(prevTurns.current, turns)) {
      setHappyUntil(Date.now() + MASCOT_HAPPY_MS);
      const t = window.setTimeout(() => setHappyUntil(0), MASCOT_HAPPY_MS);
      prevTurns.current = turns;
      return () => window.clearTimeout(t);
    }
    prevTurns.current = turns;
  }, [turns]);
  const mood = mascotState(turns, happyUntil, Date.now());

  const cardRef = useRef<HTMLElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const lastTurn = turns[turns.length - 1];
  useFollowWriting(logRef, lastTurn?.id ?? null, lastTurn?.stream?.text ?? "");

  // Esc and a click outside close the card; Esc hands focus back to the pill.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      onOpenChange(false);
      pillRef.current?.focus();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (cardRef.current?.contains(target) || pillRef.current?.contains(target) || inSourceSections(target, cardRef.current)) return;
      onOpenChange(false);
    };
    // Capture: the card is on top, so its Esc wins over the drawer's.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, onOpenChange]);

  // The box takes focus on open, except on a phone, where the keyboard it
  // brings up would cover the page actions: there the sheet itself does.
  useEffect(() => {
    if (!open) return;
    const phone = typeof window !== "undefined" && !!window.matchMedia?.(PAGE_ASK_PHONE_QUERY).matches;
    if (!phone && inputRef.current && !inputRef.current.disabled) inputRef.current.focus();
    else cardRef.current?.focus();
  }, [open]);
  useEffect(() => {
    if (open) endRef.current?.scrollIntoView?.({ block: "end" });
  }, [open, turns.length, turns[turns.length - 1]?.state]);

  const handle = editHandle.current;
  const editable = !!handle && handle.docId === docId && handle.editable();
  const pinned = quote && quote.trim() ? quote : null;
  const pinnedTooLong = !!pinned && selectionTooLong(pinned);
  const send = (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready || busy || !question.trim() || pinnedTooLong) return;
    const req = pinned ? { ...selectionTypedRequest(question, pinned) } : { question };
    if (asks.send(key, { orgId, vaultId, docId, ...req }) !== null) setQuestion("");
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };
  // The page the card is on now, so an action that waited for the read lands
  // only if the reader is still on the page it was asked about.
  const keyNow = useRef(key);
  keyNow.current = key;
  const [waiting, setWaiting] = useState(false);
  const runAction = (a: PageAction) => {
    if (!ready || busy || waiting) return;
    const req = { orgId, vaultId, docId, ...pageActionRequest(a.id, pageName) };
    if (a.id !== "changes") {
      asks.send(key, req);
      return;
    }
    setWaiting(true);
    void readsSettled().then(() => {
      setWaiting(false);
      if (keyNow.current === key) asks.send(key, req);
    });
  };
  const openTarget = (target: string) => {
    const hit = resolveWikilink(notes, target);
    if (hit) onOpenNote(hit.docId);
  };
  const meta = editsMeta(edits);

  return (
    <div className={`web-page-ask${open ? " is-open" : ""}`}>
      {open && <div className="web-page-ask-backdrop" aria-hidden="true" />}
      {open && (
        <section
          ref={cardRef}
          className="web-page-ask-card"
          role="dialog"
          aria-label={PAGE_ASK_PILL_LABEL}
          tabIndex={-1}
          data-mascot-state={mood}
        >
          <span className="web-page-ask-grip" aria-hidden="true" />
          <header className="web-page-ask-head">
            <span className="web-page-ask-me">
              <AskMascot size={36} state={mood} wakeOnMount />
              {onPersonalize && (
                <button
                  type="button"
                  className="web-page-ask-personalize"
                  onClick={() => {
                    onOpenChange(false);
                    onPersonalize();
                  }}
                >
                  <span aria-hidden="true">✎</span> Personalize
                </button>
              )}
            </span>
            <span className="web-page-ask-head-actions">
              {startOverOffered(turns) && (
                // While an answer is written, Start over stops it too.
                <button type="button" className="web-page-ask-link" onClick={() => asks.clear(key)}>
                  Start over
                </button>
              )}
              <button
                type="button"
                className="web-page-ask-link"
                onClick={() => {
                  onOpenChange(false);
                  onOpenPanel();
                }}
              >
                Open in panel <span aria-hidden="true">↗</span>
              </button>
            </span>
          </header>
          {turns.length === 0 ? (
            <>
              <h2 className="web-page-ask-greet">{helperGreeting(helperName)}</h2>
              {st === null && <p className="muted web-page-ask-note">Loading…</p>}
              {blocked && (
                <p className="web-page-ask-note" data-ask-blocked="" role="status">
                  {blocked}
                </p>
              )}
              {ready && !pinned && (
                <ul className="web-page-ask-actions" aria-label="Page actions">
                  {/* "What changed" needs the server's read history, which a CLI on this Mac doesn't have. */}
                  {PAGE_ACTIONS.filter((a) => !(st?.value?.onThisMac && a.id === "changes")).map((a) => (
                    <li key={a.id}>
                      <button type="button" className="web-page-ask-action" data-action={a.id} onClick={() => runAction(a)}>
                        <span className="web-page-ask-action-icon">{ACTION_ICON[a.icon]}</span>
                        <span className="web-page-ask-action-label">{a.label}</span>
                        {a.id === "changes" && meta && <span className="web-page-ask-action-meta">{meta}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div className="web-page-ask-log web-ask-log" aria-live="polite" ref={logRef}>
              {turns.map((t) => (
                <AskTurnView
                  key={t.id}
                  turn={t}
                  docId={docId}
                  onOpenLink={openTarget}
                  onOpenNote={onOpenNote}
                  onApply={() =>
                    void applyAskTurn(editHandle, t, answererName(t, { name: helper.saved.name, status: helper.status })).then((p) => asks.patch(key, t.id, p))
                  }
                  onReject={() => asks.patch(key, t.id, { changes: "rejected", error: undefined })}
                  onStop={() => asks.stop(key, t.id)}
                  canApply={editable}
                />
              ))}
              <div ref={endRef} />
            </div>
          )}
          {pinned && (
            <div className="web-page-ask-pinned">
              <SelectionQuote text={pinned} onRemove={onUnpin} />
              {pinnedTooLong && (
                <p className="web-page-ask-note" role="status">
                  {SELECTION_TOO_LONG_MESSAGE}
                </p>
              )}
              {ready && !pinnedTooLong && (
                <div className="sel-ask-chips" role="group" aria-label="Quick edits">
                  {selectionChips(editable).map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="sel-ask-chip"
                      data-chip={c.id}
                      disabled={busy}
                      onClick={() => asks.send(key, { orgId, vaultId, docId, ...selectionChipRequest(c.id, pageName, pinned) })}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <form className="web-ask-compose web-page-ask-compose" onSubmit={send}>
            <textarea
              ref={inputRef}
              className="web-ask-input"
              aria-label={pinned ? "Ask about the selection" : "Ask anything about this page"}
              placeholder={pinned ? SELECTION_ASK_PLACEHOLDER : helperPlaceholder(helperName)}
              value={question}
              maxLength={ASK_MAX_QUESTION_CHARS}
              rows={1}
              disabled={!ready}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={onKey}
            />
            <button
              type="submit"
              className="web-ask-send"
              aria-label="Send"
              title="Send (Enter)"
              disabled={!ready || busy || !question.trim()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 19V5M6 11l6-6 6 6" />
              </svg>
            </button>
          </form>
        </section>
      )}
      <button
        ref={pillRef}
        type="button"
        className="web-page-ask-pill"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={PAGE_ASK_PILL_LABEL}
        aria-keyshortcuts="Control+J Meta+J"
        onClick={() => onOpenChange(!open)}
        onPointerEnter={() => setPillWake((n) => n + 1)}
        onFocus={() => setPillWake((n) => n + 1)}
      >
        <AskMascot size={56} state={mood} wakeKey={pillWake} />
      </button>
      {/* Shown by CSS on hover or keyboard focus; the button's own name already says it. */}
      {!open && (
        <span className="web-page-ask-bubble" aria-hidden="true">
          {helperBubbleText(helperName)}
          <kbd>{shortcutHint}</kbd>
        </span>
      )}
    </div>
  );
}
