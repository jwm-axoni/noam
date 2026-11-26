// The Ask box in the Home banner (picked option B). A big question box with
// suggested questions; the answer opens in place under it with its sources as
// cards on the right, and follow-ups carry the earlier turns as `history`.
// Home has no open note, so every ask goes without a docId. Every decision is
// in the pure `./homeAskModel` (and the shared `./askModel`).

import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { ASK_MAX_QUESTION_CHARS, askErrorMessage, historyFor, type AskStatus, type AskTurn } from "./askModel";
import {
  FOLLOW_UP_PLACEHOLDER,
  HOME_ASK_SUGGESTIONS,
  SOURCES_FOOT,
  answerParts,
  approvalLookups,
  canSend,
  homeAskAvailability,
  homeAskPlaceholder,
  latestCitations,
  showSuggestions,
  sourceCards,
  sourcesHeading,
  type HomeAskNote,
  type LiveApproval,
  type SourceCard,
} from "./homeAskModel";
import { ICON } from "./WebChrome";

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
      setTurns((all) => all.map((t) => (t.id === id ? { ...t, ...patch } : t)));
    };
    api.ask(orgId, { question: q, vaultId, ...(history.length ? { history } : {}) }).then(
      (reply) => land({ state: "answered", reply }),
      (err: unknown) => {
        const body = err instanceof ApiError ? (err.body as { error?: string; reason?: string } | undefined) : undefined;
        land({ state: "failed", error: askErrorMessage(err instanceof ApiError ? err.status : 0, body?.error, body?.reason) });
      },
    );
  };

  const close = () => {
    generation.current++;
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

  // Which approved sources have moved on since their approval (one GET each, capped).
  const [live, setLive] = useState<Record<string, LiveApproval>>({});
  const baseCards = useMemo(() => sourceCards(latestCitations(turns), notes), [turns, notes]);
  useEffect(() => {
    const ids = approvalLookups(baseCards, live);
    if (ids.length === 0) return;
    let cancelled = false;
    void Promise.all(
      ids.map((id) =>
        api.getNoteApproval(id).then(
          (a) => [id, a.status] as const,
          () => [id, "approved"] as const,
        ),
      ),
    ).then((rows) => {
      if (!cancelled) setLive((prev) => ({ ...prev, ...Object.fromEntries(rows) }));
    });
    return () => {
      cancelled = true;
    };
  }, [api, baseCards, live]);
  const cards = useMemo(() => sourceCards(latestCitations(turns), notes, live), [turns, notes, live]);
  const busy = turns.some((t) => t.state === "asking");
  const blocked = availability.kind === "blocked" ? availability.notice : null;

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
        <section className="web-home-ask-answer" aria-label="Answer" aria-live="polite">
          <div className="web-home-ask-main">
            {turns.map((t, i) => (
              <div key={t.id} className="web-home-ask-turn">
                {i > 0 && <p className="web-home-ask-q">{t.question}</p>}
                {t.state === "asking" && <p className="web-home-ask-quiet">Thinking…</p>}
                {t.state === "failed" && (
                  <p className="web-home-ask-error" role="alert">
                    {t.error}
                  </p>
                )}
                {t.state === "answered" && t.reply && (
                  <AnswerText
                    text={t.reply.answer}
                    cards={i === turns.length - 1 || !turns.slice(i + 1).some((x) => x.state === "answered") ? cards : []}
                    notes={notes}
                    onOpen={onOpenNote}
                  />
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
          </div>
          {cards.length > 0 && <Sources cards={cards} onOpen={onOpenNote} />}
        </section>
      )}
    </div>
  );
}

function AnswerText({
  text,
  cards,
  notes,
  onOpen,
}: {
  text: string;
  cards: readonly SourceCard[];
  notes: readonly HomeAskNote[];
  onOpen: (docId: string) => void;
}) {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim() !== "");
  return (
    <div className="web-home-ask-text">
      {paragraphs.map((para, pi) => (
        <p key={pi}>
          {answerParts(para, cards, notes).map((p, i) => {
            if (p.kind === "text") return p.bold ? <strong key={i}>{p.text}</strong> : <span key={i}>{p.text}</span>;
            if (!p.docId) return <span key={i}>{p.label}</span>;
            const docId = p.docId;
            return (
              <span key={i}>
                <button type="button" className="web-home-ask-link" onClick={() => onOpen(docId)}>
                  {p.label}
                </button>
                {p.cite !== null && <sup className="web-home-ask-cite">{p.cite}</sup>}
              </span>
            );
          })}
        </p>
      ))}
    </div>
  );
}

function Sources({ cards, onOpen }: { cards: readonly SourceCard[]; onOpen: (docId: string) => void }) {
  return (
    <aside className="web-home-ask-sources" aria-label="Sources">
      <h3>{sourcesHeading(cards.length)}</h3>
      <ol>
        {cards.map((c) => (
          <li key={c.docId}>
            <button type="button" className="web-home-ask-card" onClick={() => onOpen(c.docId)}>
              <span className="web-home-ask-card-n" aria-hidden="true">
                {c.n}
              </span>
              <span className="web-home-ask-card-body">
                <span className="web-home-ask-card-title">{c.title}</span>
                {c.place && <span className="web-home-ask-card-place">{c.place}</span>}
              </span>
              <span className={`web-home-ask-card-badge is-${c.badge.tone}`}>{c.badge.label}</span>
            </button>
          </li>
        ))}
      </ol>
      <p className="web-home-ask-foot">{SOURCES_FOOT}</p>
    </aside>
  );
}
