// The web Ask panel (picked option A): a rail panel that answers about the
// page you are on and the vault around it, through the server's Ask
// (`POST /api/orgs/:orgId/ask`). The server never writes: suggested changes
// come back as exact edits, shown here as a numbered diff, and only an Apply
// here writes them, as one editor transaction against the text they were
// planned for. Every decision is in the pure `./askModel`.

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MutableRefObject } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { DiffText } from "../components/review/DiffText";
import { splitWikilinks } from "../lib/ask/prompt";
import { sha256Text } from "../lib/workflows/packages/bytes";
import {
  ASK_MAX_QUESTION_CHARS,
  applyRefusal,
  askErrorMessage,
  boldParts,
  historyFor,
  planAskEdits,
  statusMessage,
  suggestionDiff,
  withheldMessage,
  type AskStatus,
  type AskTurn,
} from "./askModel";
import { resolveWikilink } from "./links";
import type { LiveEditHandle } from "./LiveNote";
import type { WebTreeNote } from "./tree";
import { ICON } from "./WebChrome";

type StatusLoad = { orgId: string; value: AskStatus | null; failed?: boolean };

export function AskPanel({
  api,
  orgId,
  vaultId,
  vaultName,
  docId,
  notes,
  editHandle,
  onOpenNote,
}: {
  api: ApiClient;
  orgId: string;
  vaultId: string;
  vaultName: string;
  /** The open note, which the ask is "on"; null asks about the vault. */
  docId: string | null;
  notes: readonly WebTreeNote[];
  editHandle: MutableRefObject<LiveEditHandle | null>;
  onOpenNote: (docId: string) => void;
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
  const blocked = st?.value ? statusMessage(st.value) : null;

  // One conversation per page (and one for the vault with no page open),
  // kept while the panel stays mounted.
  const key = `${vaultId}:${docId ?? ""}`;
  const [threads, setThreads] = useState<Record<string, AskTurn[]>>({});
  const turns = threads[key] ?? [];
  const nextId = useRef(1);
  const [question, setQuestion] = useState("");
  const asking = turns.some((t) => t.state === "asking");
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [turns.length, turns[turns.length - 1]?.state]);

  const update = (k: string, id: number, patch: Partial<AskTurn>) =>
    setThreads((all) => ({ ...all, [k]: (all[k] ?? []).map((t) => (t.id === id ? { ...t, ...patch } : t)) }));

  const send = (e?: FormEvent) => {
    e?.preventDefault();
    const q = question.trim();
    if (!q || asking || blocked || !st?.value) return;
    const id = nextId.current++;
    const k = key;
    const history = historyFor(turns);
    setThreads((all) => ({ ...all, [k]: [...(all[k] ?? []), { id, question: q, state: "asking" }] }));
    setQuestion("");
    api
      .ask(orgId, { question: q, vaultId, ...(docId ? { docId } : {}), ...(history.length ? { history } : {}) })
      .then(
        (reply) => update(k, id, { state: "answered", reply }),
        (err: unknown) => {
          const body = err instanceof ApiError ? (err.body as { error?: string; reason?: string } | undefined) : undefined;
          const status = err instanceof ApiError ? err.status : 0;
          update(k, id, { state: "failed", error: askErrorMessage(status, body?.error, body?.reason) });
        },
      );
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  const apply = async (turn: AskTurn) => {
    const suggestions = turn.reply?.suggestions ?? [];
    const handle = editHandle.current;
    const k = key;
    const text = handle?.text() ?? "";
    const liveRevision = await sha256Text(text);
    const ops = planAskEdits(text, suggestions.map((s) => s.edit));
    const refusal = applyRefusal({
      editable: !!handle?.editable(),
      sameNote: !!handle && suggestions.every((s) => s.docId === handle.docId),
      liveRevision,
      suggestions,
      planned: ops !== null,
    });
    // The text may have moved while the hash was computed.
    // The view may also have been rebuilt (a reconnect, a note switch) meanwhile.
    if (refusal || !handle || !ops || editHandle.current !== handle || handle.text() !== text) {
      update(k, turn.id, { changes: "stale", error: refusal ?? "This page changed after Claude read it. Ask again to get changes for the current text." });
      return;
    }
    try {
      handle.apply(ops);
      update(k, turn.id, { changes: "applied", error: undefined });
    } catch {
      update(k, turn.id, { changes: "failed", error: "Couldn't apply these changes." });
    }
  };

  const openTarget = (target: string) => {
    const hit = resolveWikilink(notes, target);
    if (hit) onOpenNote(hit.docId);
  };

  return (
    <div className="web-ask">
      <div className="web-ask-log" aria-live="polite">
        {st === null && <p className="muted web-ask-note">Loading…</p>}
        {st?.failed && <p className="web-ask-note">Couldn't check whether Ask is set up. Reload to try again.</p>}
        {blocked && <p className="web-ask-note" data-ask-blocked="">{blocked}</p>}
        {!blocked && st?.value && turns.length === 0 && (
          <p className="muted web-ask-note">
            {docId
              ? "Ask about this page, or ask for an edit. Answers come from approved pages first."
              : "Ask about anything in this vault. Answers come from approved pages first."}
          </p>
        )}
        {turns.map((t) => (
          <div key={t.id} className="web-ask-turn">
            <p className="web-ask-question">{t.question}</p>
            <div className="web-ask-reply">
              <p className="web-ask-who">
                {ICON.sparkle}
                Claude
              </p>
              {t.state === "asking" && <p className="muted">Thinking…</p>}
              {t.state === "failed" && (
                <p className="web-ask-error" role="alert">
                  {t.error}
                </p>
              )}
              {t.state === "answered" && t.reply && (
                <>
                  <AnswerText text={t.reply.answer} onOpen={openTarget} />
                  {t.reply.citations.filter((c) => c.docId !== docId).length > 0 && (
                    <p className="web-ask-cited">
                      <span className="muted">Also looked at</span>
                      {t.reply.citations
                        .filter((c) => c.docId !== docId)
                        .map((c) => (
                          <button
                            key={c.docId}
                            type="button"
                            className="web-ask-chip"
                            title={c.approved ? "Approved version" : undefined}
                            onClick={() => onOpenNote(c.docId)}
                          >
                            {c.approved && ICON.shield}
                            {c.title}
                          </button>
                        ))}
                    </p>
                  )}
                  {withheldMessage(t.reply.suggestionsWithheld) && (
                    <p className="muted web-ask-note">{withheldMessage(t.reply.suggestionsWithheld)}</p>
                  )}
                  {(t.reply.suggestions?.length ?? 0) > 0 && (
                    <Changes
                      turn={t}
                      onApply={() => void apply(t)}
                      onReject={() => update(key, t.id, { changes: "rejected", error: undefined })}
                    />
                  )}
                </>
              )}
            </div>
          </div>
        ))}
        <div ref={endRef} />
      </div>
      <form className="web-ask-compose" onSubmit={send}>
        <textarea
          className="web-ask-input"
          aria-label={docId ? "Ask about this page" : "Ask about this vault"}
          placeholder={docId ? "Ask about this page or ask for an edit…" : "Ask about this vault…"}
          value={question}
          maxLength={ASK_MAX_QUESTION_CHARS}
          rows={2}
          disabled={!!blocked || !st?.value}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={onKey}
        />
        <button
          type="submit"
          className="web-ask-send"
          aria-label="Send"
          title="Send (Enter)"
          disabled={!question.trim() || asking || !!blocked || !st?.value}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 19V5M6 11l6-6 6 6" />
          </svg>
        </button>
      </form>
      {st?.value?.configured && st.value.model && (
        <p className="web-ask-foot muted">
          {ICON.lock}
          {st.value.model} · runs through {vaultName}'s server
        </p>
      )}
    </div>
  );
}

/** The answer as text: `[[wikilinks]]` open the note, `**bold**` is bold, nothing else is markup. */
function AnswerText({ text, onOpen }: { text: string; onOpen: (target: string) => void }) {
  return (
    <div className="web-ask-answer">
      {splitWikilinks(text).map((p, i) =>
        p.type === "text" ? (
          boldParts(p.text).map((b, j) => (b.bold ? <strong key={`${i}-${j}`}>{b.text}</strong> : <span key={`${i}-${j}`}>{b.text}</span>))
        ) : (
          <button key={i} type="button" className="web-ask-link" onClick={() => onOpen(p.target)}>
            {p.label}
          </button>
        ),
      )}
    </div>
  );
}

const CHANGES_LABEL: Record<NonNullable<AskTurn["changes"]>, string> = {
  applied: "Applied",
  rejected: "Rejected",
  stale: "Not applied",
  failed: "Not applied",
};

function Changes({ turn, onApply, onReject }: { turn: AskTurn; onApply: () => void; onReject: () => void }) {
  const list = turn.reply?.suggestions ?? [];
  const done = turn.changes === "applied" || turn.changes === "rejected";
  return (
    <section className="web-ask-changes" aria-label="Suggested changes">
      <header className="web-ask-changes-head">
        {ICON.pencil}
        <strong>Suggested changes · {list.length}</strong>
        <span className={`web-ask-pill${turn.changes === "applied" ? " is-applied" : ""}`}>
          {turn.changes ? CHANGES_LABEL[turn.changes] : "Not applied yet"}
        </span>
      </header>
      <ol className="web-ask-change-list">
        {list.map((s, i) => {
          const d = suggestionDiff(s.edit);
          return (
            <li key={s.id} className="web-ask-change">
              <span className="web-ask-change-n" aria-hidden="true">
                {i + 1}
              </span>
              <span className="web-ask-change-body">
                <DiffText before={d.before} after={d.after} />
                {s.description && <span className="web-ask-change-why muted">{s.description}</span>}
              </span>
            </li>
          );
        })}
      </ol>
      {turn.error && turn.changes && (
        <p className="web-ask-error" role="alert">
          {turn.error}
        </p>
      )}
      {!done && (
        <div className="web-ask-change-actions">
          <button type="button" className="web-ask-apply" onClick={onApply}>
            Apply changes
          </button>
          <button type="button" className="web-ask-reject" onClick={onReject}>
            Reject
          </button>
        </div>
      )}
    </section>
  );
}
