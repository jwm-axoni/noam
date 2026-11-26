// Ask on a selection, the box under the text (picked option B2: highlight
// text, then edit in place). The box is rendered through a portal into the
// block widget `LiveNote` puts under the selection's line
// (`lib/editor/selectionAsk.ts`). It offers quick edits as chips and an "Ask
// about the selection…" box; every ask goes through the same server Ask as
// the rail and the card (`POST …/ask` with the open docId and `selection`),
// into the same conversation (`./AskShared`), so the rail shows the turn with
// its quote.
//
// An answer that proposes edits is drawn as tracked changes inside the page
// (never written) with Keep, Discard and Try again under it. Keep is the
// rail's Apply (`applyAskTurn`: ONE editor transaction, refused in plain words
// when the text moved on). Every decision is in the pure
// `./selectionAskModel`.

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MutableRefObject } from "react";
import { createPortal } from "react-dom";
import { sha256Text } from "../lib/workflows/packages/bytes";
import { ASK_MAX_QUESTION_CHARS, planAskEdits, statusMessage } from "./askModel";
import { AnswerText, CitedChips, applyAskTurn, type AskStatusLoad, type AskThreadsApi } from "./AskShared";
import { threadKey } from "./askThreads";
import { resolveWikilink } from "./links";
import type { LiveEditHandle, SelectionAskSession } from "./LiveNote";
import {
  SELECTION_ASK_PLACEHOLDER,
  SELECTION_BUSY_MESSAGE,
  SELECTION_TOO_LONG_MESSAGE,
  STALE_MESSAGE,
  selectionBoxEffect,
  selectionChipRequest,
  selectionChips,
  selectionOutcome,
  selectionPending,
  selectionTooLong,
  selectionTypedRequest,
  type SelectionBoxAction,
  type SelectionOutcome,
  type SelectionRequest,
} from "./selectionAskModel";
import type { WebTreeNote } from "./tree";
import { ICON } from "./WebChrome";

export function SelectionAsk({
  session,
  orgId,
  vaultId,
  pageName,
  notes,
  editHandle,
  status,
  asks,
  onOpenNote,
  onClosed,
}: {
  session: SelectionAskSession;
  orgId: string;
  vaultId: string;
  pageName: string;
  notes: readonly WebTreeNote[];
  editHandle: MutableRefObject<LiveEditHandle | null>;
  status: AskStatusLoad | null;
  asks: AskThreadsApi;
  onOpenNote: (docId: string) => void;
  /** The box closed (Esc, a click outside, Keep, Discard, or its view went away). */
  onClosed: () => void;
}) {
  const docId = session.docId;
  const key = threadKey(vaultId, docId);
  const st = status && status.orgId === orgId ? status : null;
  const blocked = st?.failed ? "Couldn't check whether Ask is set up. Reload to try again." : st?.value ? statusMessage(st.value) : null;
  const ready = !!st?.value && !blocked;

  // Re-render on every change of the box in the editor (an edit, a redraw, its close).
  const [, setTick] = useState(0);
  const closedRef = useRef(false);
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  useEffect(
    () =>
      session.subscribe(() => {
        if (!session.status().open) {
          if (!closedRef.current) {
            closedRef.current = true;
            onClosedRef.current();
          }
          return;
        }
        setTick((n) => n + 1);
      }),
    [session],
  );

  const handle = editHandle.current;
  const editable = !!handle && handle.docId === docId && handle.editable();
  const chips = selectionChips(editable);
  const tooLong = selectionTooLong(session.quote);

  const [turnId, setTurnId] = useState<number | null>(null);
  const [request, setRequest] = useState<SelectionRequest | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const turn = turnId === null ? undefined : (asks.threads[key] ?? []).find((t) => t.id === turnId);

  // What the answer becomes in the page: worked out against the editor's text
  // right now (its hash, and the plan), then drawn once per turn.
  const [outcome, setOutcome] = useState<SelectionOutcome | null>(null);
  const drawnFor = useRef<number | null>(null);
  useEffect(() => {
    if (!turn) {
      setOutcome(null);
      return;
    }
    let cancelled = false;
    const h = editHandle.current;
    const text = h?.text() ?? "";
    const suggestions = turn.reply?.suggestions ?? [];
    void sha256Text(text).then((liveRevision) => {
      if (cancelled) return;
      const ops = suggestions.length ? planAskEdits(text, suggestions.map((s) => s.edit)) : null;
      const sameNote = !!h && h.docId === docId && suggestions.every((s) => s.docId === h.docId);
      const next = selectionOutcome({ turn, editable: !!h && h.editable(), sameNote, liveRevision, docLength: text.length, ops });
      setOutcome(next);
      if (next.kind === "tracked" && drawnFor.current !== turn.id) {
        // The text may have moved while the hash was computed: then it is refused on Keep.
        if (editHandle.current === h && h?.text() === text) {
          drawnFor.current = turn.id;
          session.track(next.ranges);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [turn, docId, editHandle, session]);

  const now = session.status();
  const pending = !!outcome && selectionPending(outcome);
  // A drawn change an edit touched is no longer drawn: say so instead of showing wrong spans.
  const touched = outcome?.kind === "tracked" && now.touched;

  const closeBox = () => {
    if (closedRef.current) return;
    closedRef.current = true;
    session.close();
    onClosedRef.current();
  };

  const send = (req: SelectionRequest) => {
    if (!ready) return;
    const id = asks.send(key, { orgId, vaultId, docId, question: req.question, label: req.label, selection: req.selection });
    if (id === null) {
      setNotice(SELECTION_BUSY_MESSAGE);
      return;
    }
    setNotice(null);
    drawnFor.current = null;
    setRequest(req);
    setTurnId(id);
  };

  const act = (action: SelectionBoxAction) => {
    const effect = selectionBoxEffect(action, pending);
    if (effect.apply && turn) {
      void applyAskTurn(editHandle, turn).then((p) => {
        asks.patch(key, turn.id, p);
        if (p.changes === "applied") closeBox();
        else session.track(null);
      });
      return;
    }
    if (effect.patch && turn) asks.patch(key, turn.id, effect.patch);
    if (effect.untrack) session.track(null);
    if (effect.resend && request) send(request);
    if (effect.close) closeBox();
  };
  const actRef = useRef(act);
  actRef.current = act;

  // Kept or discarded somewhere else (the rail's Apply / Reject on this turn): the box is done.
  useEffect(() => {
    if (outcome?.kind === "settled") {
      session.track(null);
      closeBox();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outcome?.kind]);

  // Esc or a click outside closes the box; with a change pending that is a Discard.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      actRef.current("close");
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || session.host.contains(target)) return;
      actRef.current("close");
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [session]);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (outcome?.kind === "tracked") keepRef.current?.focus({ preventScroll: true });
  }, [outcome?.kind]);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!question.trim() || !ready) return;
    send(selectionTypedRequest(question, session.quote));
    setQuestion("");
  };
  const onInputKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  const openTarget = (target: string) => {
    const hit = resolveWikilink(notes, target);
    if (hit) onOpenNote(hit.docId);
  };

  const label = request?.label ?? turn?.label ?? "";
  const others = turn?.reply ? turn.reply.citations.filter((c) => c.docId !== docId) : [];
  const asking = !!turn && (turn.state === "asking" || outcome === null || outcome.kind === "asking");
  const showCompose = ready && !tooLong && (!turn || outcome?.kind === "answer" || outcome?.kind === "failed");

  const bar = (actions: SelectionBoxAction[]) => (
    <div className="sel-ask-bar">
      <span className="sel-ask-label">
        {ICON.sparkle}
        <span className="sel-ask-label-text">{label}</span>
      </span>
      <span className="sel-ask-actions">
        {actions.map((a) =>
          a === "keep" ? (
            <button key={a} ref={keepRef} type="button" className="sel-ask-btn is-keep" onClick={() => act("keep")}>
              {ICON.check}
              Keep
            </button>
          ) : a === "discard" ? (
            <button key={a} type="button" className="sel-ask-btn" onClick={() => act("discard")}>
              Discard
            </button>
          ) : a === "retry" ? (
            <button key={a} type="button" className="sel-ask-btn is-ghost" onClick={() => act("retry")} disabled={!request}>
              Try again
            </button>
          ) : (
            <button key={a} type="button" className="sel-ask-btn is-ghost" onClick={() => act("close")}>
              Done
            </button>
          ),
        )}
      </span>
    </div>
  );

  let body;
  if (!turn) {
    body = (
      <>
        {blocked && (
          <p className="sel-ask-note" data-ask-blocked="" role="status">
            {blocked}
          </p>
        )}
        {st === null && <p className="sel-ask-note muted">Loading…</p>}
        {tooLong && (
          <p className="sel-ask-note" role="status">
            {SELECTION_TOO_LONG_MESSAGE}
          </p>
        )}
        {ready && !tooLong && (
          <div className="sel-ask-chips" role="group" aria-label="Quick edits">
            {chips.map((c) => (
              <button
                key={c.id}
                type="button"
                className="sel-ask-chip"
                data-chip={c.id}
                onClick={() => send(selectionChipRequest(c.id, pageName, session.quote))}
              >
                {c.label}
              </button>
            ))}
          </div>
        )}
      </>
    );
  } else if (asking) {
    body = (
      <div className="sel-ask-bar">
        <span className="sel-ask-label">
          {ICON.sparkle}
          <span className="sel-ask-label-text">{label}</span>
        </span>
        <span className="muted sel-ask-thinking">Thinking…</span>
      </div>
    );
  } else if (outcome?.kind === "failed") {
    body = (
      <>
        {bar(["retry", "close"])}
        <p className="sel-ask-error" role="alert">
          {outcome.message}
        </p>
      </>
    );
  } else if (outcome?.kind === "tracked" && !touched) {
    body = (
      <>
        {bar(["keep", "discard", "retry"])}
        <CitedChips label="Used" citations={others} onOpenNote={onOpenNote} />
      </>
    );
  } else if (outcome?.kind === "tracked" || outcome?.kind === "stale") {
    body = (
      <>
        {bar(["discard", "retry"])}
        <p className="sel-ask-error" role="alert">
          {outcome.kind === "stale" ? outcome.message : STALE_MESSAGE}
        </p>
      </>
    );
  } else if (outcome?.kind === "answer" && turn.reply) {
    body = (
      <>
        {bar(["retry", "close"])}
        <div className="sel-ask-answer">
          <AnswerText text={turn.reply.answer} onOpen={openTarget} />
        </div>
        {outcome.note && <p className="sel-ask-note muted">{outcome.note}</p>}
        <CitedChips label="Used" citations={others} onOpenNote={onOpenNote} />
      </>
    );
  } else {
    body = null;
  }

  return createPortal(
    <section
      className="sel-ask"
      role="dialog"
      aria-label="Ask about the selection"
      data-state={!turn ? "choose" : asking ? "asking" : (outcome?.kind ?? "asking")}
    >
      {body}
      {notice && (
        <p className="sel-ask-note" role="status">
          {notice}
        </p>
      )}
      {showCompose && (
        <form className="sel-ask-compose" onSubmit={submit}>
          {ICON.sparkle}
          <textarea
            ref={inputRef}
            className="sel-ask-input"
            aria-label="Ask about the selection"
            placeholder={SELECTION_ASK_PLACEHOLDER}
            value={question}
            maxLength={ASK_MAX_QUESTION_CHARS}
            rows={1}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={onInputKey}
          />
          <button type="submit" className="web-ask-send" aria-label="Send" title="Send (Enter)" disabled={!question.trim() || asking}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 19V5M6 11l6-6 6 6" />
            </svg>
          </button>
        </form>
      )}
    </section>,
    session.host,
  );
}
