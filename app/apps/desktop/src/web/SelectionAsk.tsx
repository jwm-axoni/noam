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
// when the text moved on). While the answer is read and written the box shows
// the helper's status with Stop and one fixed line of the newest words
// (picked option C, #266, `docs/design/selection-streaming/`). Every decision
// is in the pure `./selectionAskModel`.

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { sha256Text } from "../lib/workflows/packages/bytes";
import { ASK_MAX_QUESTION_CHARS, planAskEdits, statusMessage } from "./askModel";
import { AnswerSourcesView, AnswerText, applyAskTurn, useQuietAsk, type AskStatusLoad, type AskThreadsApi } from "./AskShared";
import { inSourceSections } from "./AskSources";
import { answererName } from "./askStreamModel";
import { useHelperPrefs } from "./HelperPrefs";
import { threadKey } from "./askThreads";
import { resolveWikilink } from "./links";
import type { LiveEditHandle, SelectionAskSession } from "./LiveNote";
import {
  SELECTION_ASK_PLACEHOLDER,
  SELECTION_TOO_LONG_MESSAGE,
  selectionBusyMessage,
  staleMessage,
  retrySelectionRequest,
  selectionBoxEffect,
  selectionChipRequest,
  selectionChips,
  selectionOutcome,
  selectionPending,
  selectionStreamView,
  selectionTooLong,
  selectionTypedRequest,
  type SelectionBoxAction,
  type SelectionOutcome,
  type SelectionRequest,
  type SelectionStreamView,
} from "./selectionAskModel";
import type { WebTreeNote } from "./tree";
import { ICON } from "./WebChrome";

/**
 * The shared turn's Apply / Reject (`AskShared` `Changes`) and its Stop, in the
 * rail and in the card or sheet: pressing them settles the turn itself, so the
 * box stays to say what became of it.
 */
const SHARED_TURN_ACTIONS = ".web-ask-change-actions, .web-ask-stop";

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
  // Settles a change still waiting on Keep or Discard when the box goes away
  // without either (its view rebuilt, another note opened, this box dropped):
  // the same Discard that Esc and a click outside make. Set below each render.
  const discardPendingRef = useRef<() => void>(() => {});
  useEffect(
    () =>
      session.subscribe(() => {
        if (!session.status().open) {
          if (!closedRef.current) {
            closedRef.current = true;
            discardPendingRef.current();
            onClosedRef.current();
          }
          return;
        }
        setTick((n) => n + 1);
      }),
    [session],
  );
  // Dropped while the editor stays (a note switch unmounts the box before the
  // view goes): discard what is pending and take its marks out of the page.
  // Deferred a microtask, because StrictMode's rehearsal unmounts and mounts
  // again at once, and that is no reason to close the box.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (mountedRef.current || closedRef.current) return;
        closedRef.current = true;
        discardPendingRef.current();
        session.track(null);
        session.close();
        onClosedRef.current();
      });
    };
  }, [session]);

  const handle = editHandle.current;
  const editable = !!handle && handle.docId === docId && handle.editable();
  const chips = selectionChips(editable);
  const tooLong = selectionTooLong(session.quote);

  const [turnId, setTurnId] = useState<number | null>(null);
  const [request, setRequest] = useState<SelectionRequest | null>(null);
  // A code, never words: the words name the helper and are made when drawn.
  const [notice, setNotice] = useState<"busy" | null>(null);
  // Try again found the selected text gone: the box only asks for a new selection.
  const [gone, setGone] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const turn = turnId === null ? undefined : (asks.threads[key] ?? []).find((t) => t.id === turnId);
  const helper = useHelperPrefs();
  const name = answererName(turn ?? {}, { name: helper.saved.name, status: helper.status });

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
      const next = selectionOutcome({ turn, editable: !!h && h.editable(), sameNote, liveRevision, docLength: text.length, ops, name });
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
  }, [turn, docId, editHandle, session, name]);

  const now = session.status();
  const pending = !!outcome && selectionPending(outcome);
  // A drawn change an edit touched is no longer drawn: say so instead of showing wrong spans.
  const touched = outcome?.kind === "tracked" && now.touched;
  discardPendingRef.current = () => {
    const patch = selectionBoxEffect("close", pending).patch;
    if (patch && turn) asks.patch(key, turn.id, patch);
  };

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
      setNotice("busy");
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
    if (effect.resend && request) {
      // Re-ask about the range as it is now: a teammate's edit inside it would
      // make the first text unknown to the server, and every retry fail alike.
      const next = retrySelectionRequest(request, session.currentQuote());
      if (next.kind === "send") send(next.request);
      else {
        setTurnId(null);
        setGone(next.message);
      }
    }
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
      if (!target || session.host.contains(target) || inSourceSections(target, session.host)) return;
      // Apply / Reject on this conversation's turn in the rail or the card is
      // not "outside": its click settles the turn itself (and so the box).
      const el = target instanceof Element ? target : target.parentElement;
      if (el?.closest(SHARED_TURN_ACTIONS)) return;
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
  const cited = turn?.reply?.citations ?? [];
  const asking = !!turn && (turn.state === "asking" || outcome === null || outcome.kind === "asking");
  const showCompose = ready && !tooLong && !gone && (!turn || outcome?.kind === "answer" || outcome?.kind === "failed" || outcome?.kind === "stopped");
  // Option C: while the answer is read and written (never on this Mac's own route).
  const live = asking ? selectionStreamView(turn, pageName) : null;

  const quiet = useQuietAsk();
  const bar = (actions: SelectionBoxAction[]) => (
    <div className="sel-ask-bar">
      {!quiet && (
        <span className="sel-ask-label">
          {ICON.sparkle}
          <span className="sel-ask-label-text">{label}</span>
        </span>
      )}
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
  // Serenity's quiet Ask: the request is the drawer's bubble on top, and the actions follow what came back.
  const asked = quiet && label ? <p className="web-ask-question sel-ask-question">{label}</p> : null;
  const framed = (actions: SelectionBoxAction[], content: ReactNode) =>
    quiet ? (
      <>
        {asked}
        {content}
        {bar(actions)}
      </>
    ) : (
      <>
        {bar(actions)}
        {content}
      </>
    );

  let body;
  if (gone) {
    body = framed(
      ["close"],
      <p className="sel-ask-error" role="alert">
        {gone}
      </p>,
    );
  } else if (!turn) {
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
  } else if (live) {
    const liveBar = (
      <div className="sel-ask-bar">
        {!quiet && (
          <span className="sel-ask-label">
            {ICON.sparkle}
            <span className="sel-ask-label-text">{label}</span>
          </span>
        )}
        <span className="sel-ask-actions">
          <span
            className="sel-ask-status"
            role="status"
            title={live.title ?? undefined}
            data-ask-status={live.status ? (live.status.startsWith("reading") ? "reading" : "writing") : "waiting"}
          >
            {live.status ? `${name} · ${live.status}` : name}
            {live.status?.startsWith("reading") && <span className="web-ask-dots" aria-hidden="true" />}
          </span>
          {live.stop && turn && (
            <button type="button" className="sel-ask-btn is-ghost is-stop" aria-label="Stop the answer" onClick={() => asks.stop(key, turn.id)}>
              <span className="web-ask-stop-square" aria-hidden="true" />
              Stop
            </button>
          )}
        </span>
      </div>
    );
    body = (
      <>
        {asked}
        {liveBar}
        <SelectionPreview preview={live.preview} writing={live.stop} />
      </>
    );
  } else if (asking) {
    body = quiet ? (
      <>
        {asked}
        <p className="sel-ask-note sel-ask-thinking muted">Thinking…</p>
      </>
    ) : (
      <div className="sel-ask-bar">
        <span className="sel-ask-label">
          {ICON.sparkle}
          <span className="sel-ask-label-text">{label}</span>
        </span>
        <span className="muted sel-ask-thinking">Thinking…</span>
      </div>
    );
  } else if (outcome?.kind === "stopped") {
    body = framed(["retry", "close"], <p className="sel-ask-note muted">{outcome.message}</p>);
  } else if (outcome?.kind === "failed") {
    body = framed(
      ["retry", "close"],
      <p className="sel-ask-error" role="alert">
        {outcome.message}
      </p>,
    );
  } else if (outcome?.kind === "tracked" && !touched) {
    body = framed(["keep", "discard", "retry"], <AnswerSourcesView label="Used" citations={cited} docId={docId} onOpenNote={onOpenNote} />);
  } else if (outcome?.kind === "tracked" || outcome?.kind === "stale") {
    body = framed(
      ["discard", "retry"],
      <p className="sel-ask-error" role="alert">
        {outcome.kind === "stale" ? outcome.message : staleMessage(name)}
      </p>,
    );
  } else if (outcome?.kind === "answer" && turn.reply) {
    body = framed(
      ["retry", "close"],
      <>
        <div className="sel-ask-answer">
          <AnswerText text={turn.reply.answer} onOpen={openTarget} />
        </div>
        {outcome.note && <p className="sel-ask-note muted">{outcome.note}</p>}
        <AnswerSourcesView label="Used" citations={cited} docId={docId} onOpenNote={onOpenNote} />
      </>,
    );
  } else {
    body = null;
  }

  return createPortal(
    <section
      className="sel-ask"
      role="dialog"
      aria-label="Ask about the selection"
      data-state={gone ? "gone" : !turn ? "choose" : asking ? "asking" : (outcome?.kind ?? "asking")}
    >
      {body}
      {notice && (
        <p className="sel-ask-note" role="status">
          {notice === "busy" ? selectionBusyMessage(name) : null}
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

/**
 * Option C's one line under the status: the pages being read, then the newest
 * words of the answer (plain text, `selectionPreviewWords`) with the caret. Its
 * height is fixed, so the box never grows while it writes. `dir="auto"` takes the
 * answer's own direction, so the flex line keeps its inline END in view (the
 * newest words: on the right in English, on the left in Hebrew or Arabic), and
 * the older words leave from the start side under a soft fade, which only shows
 * once they do (`data-overflow` names the side for the stylesheet).
 */
function SelectionPreview({ preview, writing }: { preview: SelectionStreamView["preview"]; writing: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const text = preview.kind === "waiting" ? "Thinking…" : preview.text;
  useLayoutEffect(() => {
    const el = box.current;
    const line = el?.firstElementChild as HTMLElement | null;
    if (!el || !line) return;
    if (preview.kind === "words" && line.offsetWidth > el.clientWidth + 1) el.dataset.overflow = getComputedStyle(el).direction === "rtl" ? "rtl" : "ltr";
    else delete el.dataset.overflow;
  }, [preview.kind, text]);
  return (
    <div ref={box} dir="auto" className={`sel-ask-preview is-${preview.kind}`} data-preview={preview.kind} title={preview.kind === "pages" ? preview.text : undefined}>
      <span>
        {text}
        {preview.kind === "words" && writing && <span className="web-ask-caret" aria-hidden="true" />}
      </span>
    </div>
  );
}
