// The Ask bar in Home's welcome card (Serenity refresh, PR 2: option A on the
// desktop, option B below 700 px). A pill box with suggested questions under
// it; the answer opens in a soft card under the bar, with a "<helper> · from N
// approved pages" byline and its sources listed by name (no numbers in the
// text, no numbered badges, no revision ids: the owner's picks), and
// follow-ups carry the earlier turns as `history`. Home has no open note, so
// every ask goes without a docId. Every decision is in the pure
// `./homeAskModel` (and the shared `./askModel`).

import { SHIELD_FILLED } from "./VerifiedShield";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { ASK_MAX_QUESTION_CHARS, historyFor, type AskStatus, type AskTurn } from "./askModel";
import {
  answererName,
  askLine,
  draftText,
  landStream,
  streamDone,
  streamFailed,
  streamStarted,
  streamWrote,
  turnErrorText,
  type AskStreamProgress,
} from "./askStreamModel";
import { AskWhoLine, useFollowWriting } from "./AskShared";
import { useHelperPrefs } from "./HelperPrefs";
import {
  FOLLOW_UP_PLACEHOLDER,
  HOME_ASK_SUGGESTIONS,
  answerByline,
  answerParts,
  approvalLookups,
  canSend,
  homeAskAvailability,
  homeAskPlaceholder,
  latestAnswerId,
  latestCitations,
  showSuggestions,
  sourceCards,
  type HomeAskNote,
  type LiveApproval,
  type SourceCard,
} from "./homeAskModel";
import { ICON } from "./WebChrome";
import { sectionsFoot, sectionsHead } from "./askCitationsModel";
import { openAtSection, useSourceSections } from "./AskSources";

const NO_STATUSES: Record<string, LiveApproval> = {};

type StatusLoad = { orgId: string; value: AskStatus | null; failed?: boolean };

export function HomeAsk({
  api,
  orgId,
  vaultId,
  vaultName,
  notes,
  onOpenNote,
  onOpenChange,
}: {
  api: ApiClient;
  orgId: string;
  vaultId: string;
  vaultName: string;
  notes: readonly HomeAskNote[];
  onOpenNote: (docId: string) => void;
  /** Told when a conversation opens or closes, so the banner can step aside. */
  onOpenChange: (open: boolean) => void;
}) {
  const [status, setStatus] = useState<StatusLoad | null>(null);
  useEffect(() => {
    let cancelled = false;
    api.askStatus(orgId).then(
      (value) => !cancelled && setStatus({ orgId, value }),
      () => !cancelled && setStatus({ orgId, value: null, failed: true }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);
  const st = status && status.orgId === orgId ? status : null;
  const availability = homeAskAvailability(st?.value ?? null, st?.failed === true);

  const [turns, setTurns] = useState<AskTurn[]>([]);
  // A conversation's generation: closing one makes any answer still in flight land nowhere.
  const generation = useRef(0);
  const nextId = useRef(1);
  // The answer still being written: closing the conversation, a new one, Stop or leaving Home ends it.
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const [question, setQuestion] = useState("");
  const [followUp, setFollowUp] = useState("");
  const open = turns.length > 0;
  useEffect(() => onOpenChange(open), [open, onOpenChange]);

  const ask = (raw: string, fresh: boolean) => {
    const q = raw.trim();
    const base = fresh ? [] : turns;
    if (!canSend(availability, q, base)) return;
    if (fresh) generation.current++;
    const gen = generation.current;
    const id = nextId.current++;
    const history = historyFor(base);
    setTurns([...base, { id, question: q, state: "asking" }]);
    if (fresh) setQuestion(q);
    else setFollowUp("");
    const land = (patch: Partial<AskTurn>) => {
      if (generation.current !== gen) return;
      setTurns((all) => all.map((t) => (t.id === id ? landStream(t, patch) : t)));
    };
    running.current?.abort();
    const halt = new AbortController();
    running.current = halt;
    let progress: AskStreamProgress = streamStarted([], null);
    api
      .askStreamed(
        orgId,
        { question: q, vaultId, ...(history.length ? { history } : {}) },
        {
          signal: halt.signal,
          onSources: (citations) => {
            progress = streamStarted(citations, null);
            land({ stream: progress });
          },
          onDelta: (text) => {
            progress = streamWrote(progress, text);
            land({ stream: progress });
          },
        },
      )
      .then(
        (reply) => land(streamDone(reply)),
        (err: unknown) => {
          const body = err instanceof ApiError ? (err.body as { error?: string; reason?: string } | undefined) : undefined;
          land(
            streamFailed({ stopped: halt.signal.aborted, status: err instanceof ApiError ? err.status : 0, code: body?.error, reason: body?.reason }),
          );
        },
      )
      .finally(() => {
        if (running.current === halt) running.current = null;
      });
  };

  const close = () => {
    running.current?.abort();
    generation.current++;
    asked.current = { answerId: null, ids: new Set() };
    setLive({ answerId: null, statuses: {} });
    setTurns([]);
    setQuestion("");
    setFollowUp("");
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    ask(question, true);
  };
  const onFollowUpKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      ask(followUp, false);
    }
  };

  // Which approved sources have moved on since their approval (one GET each,
  // at most APPROVAL_LOOKUP_CAP per answer). Scoped to the answer whose sources
  // show: a new answer starts from nothing (a note may have been approved or
  // edited since), and closing the conversation forgets it all.
  const answerId = latestAnswerId(turns);
  const [live, setLive] = useState<{ answerId: number | null; statuses: Record<string, LiveApproval> }>({ answerId: null, statuses: {} });
  const asked = useRef<{ answerId: number | null; ids: Set<string> }>({ answerId: null, ids: new Set() });
  const baseCards = useMemo(() => sourceCards(latestCitations(turns), notes), [turns, notes]);
  useEffect(() => {
    if (asked.current.answerId !== answerId) asked.current = { answerId, ids: new Set() };
    if (answerId === null) return;
    const scope = asked.current;
    const ids = approvalLookups(baseCards, scope.ids);
    if (ids.length === 0) return;
    for (const id of ids) scope.ids.add(id);
    void Promise.all(
      ids.map((id) =>
        api.getNoteApproval(id).then(
          (a) => [id, a.status] as const,
          () => [id, "approved"] as const,
        ),
      ),
    ).then((rows) => {
      // Lands only on the answer it was asked for.
      if (asked.current !== scope) return;
      setLive((prev) => ({ answerId, statuses: { ...(prev.answerId === answerId ? prev.statuses : {}), ...Object.fromEntries(rows) } }));
    });
  }, [api, baseCards, answerId]);
  const statuses = live.answerId === answerId ? live.statuses : NO_STATUSES;
  const cards = useMemo(() => sourceCards(latestCitations(turns), notes, statuses), [turns, notes, statuses]);
  const busy = turns.some((t) => t.state === "asking");
  const blocked = availability.kind === "blocked" ? availability.notice : null;
  const helperPrefs = useHelperPrefs();
  const helperName = answererName({}, { name: helperPrefs.saved.name, status: helperPrefs.status });
  const answerRef = useRef<HTMLElement>(null);
  const lastTurn = turns[turns.length - 1];
  useFollowWriting(answerRef, null, turns.length, lastTurn);
  const byline = answerByline(helperName, cards);

  return (
    <div className={`web-home-ask${open ? " is-open" : ""}`}>
      <form className="web-home-ask-box" onSubmit={onSubmit} role="search">
        <span className="web-home-ask-spark" aria-hidden="true">
          {ICON.sparkle}
        </span>
        <input
          className="web-home-ask-input"
          aria-label={`Ask a question about ${vaultName}`}
          placeholder={homeAskPlaceholder(vaultName)}
          value={question}
          maxLength={ASK_MAX_QUESTION_CHARS}
          disabled={availability.kind !== "ready"}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && open) {
              e.preventDefault();
              close();
            }
          }}
        />
        {open && (
          <button type="button" className="web-home-ask-clear" aria-label="Close the answer" title="Close" onClick={close}>
            {ICON.close}
          </button>
        )}
        <button
          type="submit"
          className="web-home-ask-send"
          aria-label="Ask"
          title="Ask (Enter)"
          disabled={!canSend(availability, question, [])}
        >
          <span className="web-home-ask-send-word" aria-hidden="true">
            Ask
          </span>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      </form>
      {blocked && (
        <p className="web-home-ask-notice" data-ask-blocked="" role="status">
          {ICON.info}
          <span>{blocked}</span>
        </p>
      )}
      {showSuggestions(availability, turns) && (
        <div className="web-home-ask-chips" aria-label="Suggested questions">
          {HOME_ASK_SUGGESTIONS.map((s) => (
            <button key={s} type="button" className="web-home-ask-chip" onClick={() => ask(s, true)}>
              {s}
            </button>
          ))}
        </div>
      )}
      {open && (
        <section className="web-home-ask-answer" aria-label="Answer" aria-live="polite" ref={answerRef}>
          {turns.map((t, i) => (
            <div key={t.id} className="web-home-ask-turn">
              {i > 0 && <p className="web-home-ask-q">{t.question}</p>}
              {t.state === "asking" && (
                <AskWhoLine who={helperName} line={askLine(t)} onStop={() => running.current?.abort()} className="web-home-ask-by" />
              )}
              {t.state === "asking" && !t.stream && <p className="web-home-ask-quiet">Thinking…</p>}
              {t.state === "asking" && t.stream?.text && <AnswerText text={draftText(t.stream.text)} notes={notes} onOpen={onOpenNote} writing />}
              {t.state === "stopped" && (
                <>
                  {t.stream?.text && <AnswerText text={draftText(t.stream.text)} notes={notes} onOpen={onOpenNote} />}
                  <p className="web-home-ask-quiet">Stopped</p>
                </>
              )}
              {t.state === "failed" && (
                <p className="web-home-ask-error" role="alert">
                  {turnErrorText(t, helperName)}
                </p>
              )}
              {t.state === "answered" && t.reply && (
                <>
                  {/* The newest answer carries the byline and its sources; an earlier one is just its text. */}
                  {t.id === answerId && byline && (
                    <p className="web-home-ask-by">
                      {ICON.sparkle}
                      <span>{byline}</span>
                    </p>
                  )}
                  <AnswerText text={t.reply.answer} notes={notes} onOpen={onOpenNote} />
                  {t.id === answerId && cards.length > 0 && <Sources cards={cards} onOpen={onOpenNote} />}
                </>
              )}
            </div>
          ))}
          <input
            className="web-home-ask-follow"
            aria-label="Ask a follow-up"
            placeholder={FOLLOW_UP_PLACEHOLDER}
            value={followUp}
            maxLength={ASK_MAX_QUESTION_CHARS}
            disabled={busy || availability.kind !== "ready"}
            onChange={(e) => setFollowUp(e.target.value)}
            onKeyDown={onFollowUpKey}
          />
        </section>
      )}
    </div>
  );
}

function AnswerText({
  text,
  notes,
  onOpen,
  writing = false,
}: {
  text: string;
  notes: readonly HomeAskNote[];
  onOpen: (docId: string) => void;
  /** Still being written: a soft caret after the last word. */
  writing?: boolean;
}) {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim() !== "");
  return (
    <div className="web-home-ask-text">
      {paragraphs.map((para, pi) => (
        <p key={pi}>
          {answerParts(para, notes).map((p, i) => {
            if (p.kind === "text") return p.bold ? <strong key={i}>{p.text}</strong> : <span key={i}>{p.text}</span>;
            if (!p.docId) return <span key={i}>{p.label}</span>;
            const docId = p.docId;
            return (
              <button key={i} type="button" className="web-home-ask-link" onClick={() => onOpen(docId)}>
                {p.label}
              </button>
            );
          })}
          {writing && pi === paragraphs.length - 1 && <span className="web-ask-caret" aria-hidden="true" />}
        </p>
      ))}
    </div>
  );
}

/** The sources by name: a quiet row each, with where it lives and its approval pill. */
function Sources({ cards, onOpen }: { cards: readonly SourceCard[]; onOpen: (docId: string) => void }) {
  return (
    <ul className="web-home-ask-sources" aria-label="Sources">
      {cards.map((c) => (
        <SourceCardItem key={c.docId} card={c} onOpen={onOpen} />
      ))}
    </ul>
  );
}

/** One source card: as before, plus the sections the answer used beside it (hover, focus) or under it (a tap). */
function SourceCardItem({ card: c, onOpen }: { card: SourceCard; onOpen: (docId: string) => void }) {
  const s = useSourceSections({
    sections: c.sections,
    head: sectionsHead("card", { title: c.title, approved: false }),
    foot: sectionsFoot("card", false),
    side: "left",
    label: `Sections of ${c.title} the answer used`,
    onTop: () => onOpen(c.docId),
    onSection: (target) => openAtSection(c.docId, target, onOpen),
  });
  return (
    <li>
      <button type="button" className={`web-home-ask-card${s.open ? " is-open" : ""}`} {...s.triggerProps}>
        <span className="web-home-ask-card-body">
          <span className="web-home-ask-card-title" title={c.title}>
            {c.title}
          </span>
          {c.place && <span className="web-home-ask-card-place">{c.place}</span>}
        </span>
        <span className={`web-home-ask-card-badge is-${c.badge.tone}`}>
          {c.badge.tone === "approved" && SHIELD_FILLED}
          {c.badge.label}
        </span>
      </button>
      {s.inline}
      {s.popover}
    </li>
  );
}
