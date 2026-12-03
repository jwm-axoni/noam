// What every Ask surface on a note shares: the rail's Ask panel
// (`AskPanel.tsx`) and the floating "Ask about this page" card
// (`PageAsk.tsx`), and the box under a selection (`SelectionAsk.tsx`). One
// status read per org, one conversation per (vault,
// page) held for the whole signed-in app (so the card and the panel continue
// each other), one way to send, one way to Apply, and the same drawing of a
// turn: the answer's text, the other pages it read as chips (in Serenity's
// quiet drawer, one folded "N sources" line), and the suggested changes as a
// numbered diff with Apply / Reject.

import { SHIELD_FILLED } from "./VerifiedShield";
import { useCallback, useEffect, useId, useReducer, useRef, useState, type MutableRefObject } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { DiffText } from "../components/review/DiffText";
import { splitWikilinks } from "../lib/ask/prompt";
import { sha256Text } from "../lib/workflows/packages/bytes";
import {
  answerSources,
  applyRefusal,
  askErrorMessage,
  askWhoShown,
  boldParts,
  historyFor,
  planAskEdits,
  quietAsk,
  suggestionDiff,
  withheldMessage,
  type AnswerSource,
  type AskCitation,
  type AskStatus,
  type AskTurn,
} from "./askModel";
import { useMascotTheme } from "./HelperPrefs";
import { READ_ONLY_MESSAGE, quoteLabel } from "./selectionAskModel";
import { quoteDisplayText } from "./commentsModel";
import { askThreadsReducer, threadBusy, type AskThreads } from "./askThreads";
import type { LiveEditHandle } from "./LiveNote";
import { ICON } from "./WebChrome";
import type { AskBackend } from "../lib/ask/backend";
import { ASK_WITH_NAMES, localAskError, runLocalAsk, type LocalAskAgent } from "./localAskModel";
import { citedSections, sectionsFoot, sectionsHead, sourceName } from "./askCitationsModel";
import { openAtSection, useSourceSections } from "./AskSources";

export type AskStatusLoad = { orgId: string; value: AskStatus | null; failed?: boolean };

/** `GET …/ask/status` once per org; null while it loads (or belongs to another org). */
export function useAskStatus(api: ApiClient, orgId: string | null, wanted: boolean): AskStatusLoad | null {
  const [status, setStatus] = useState<AskStatusLoad | null>(null);
  useEffect(() => {
    if (!orgId || !wanted) return;
    if (status && status.orgId === orgId) return;
    let cancelled = false;
    api.askStatus(orgId).then(
      (value) => !cancelled && setStatus({ orgId, value }),
      () => !cancelled && setStatus({ orgId, value: null, failed: true }),
    );
    return () => {
      cancelled = true;
    };
    // `status` is read only to skip a second fetch for the same org.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, orgId, wanted]);
  return status && status.orgId === orgId ? status : null;
}

export interface AskSendInput {
  orgId: string;
  vaultId: string;
  docId: string | null;
  question: string;
  /** The question bubble's text instead of `question` (a page action). */
  label?: string;
  since?: "last_read";
  /** Text from the open note the question is about (`selection`), shown as the turn's quote. */
  selection?: string;
}

/** Ask on this Mac: the CLI that answers instead of the server (localAskModel.ts). */
export interface LocalAskRunner {
  agent: LocalAskAgent;
  backend: AskBackend;
  /** The open note as the editor holds it now: what the CLI reads. Null when no editor is bound. */
  openNote: () => { docId: string; path: string; text: string; answerOnly?: boolean } | null;
  /** The workspace's policy read again right before a question goes out: anything but true stops it. */
  recheck: () => Promise<boolean | "unknown">;
}

export interface AskThreadsApi {
  threads: AskThreads;
  /** Ask in thread `key`, with its earlier answered turns as history. The new turn's id, or null when one is in flight there. */
  send: (key: string, input: AskSendInput) => number | null;
  patch: (key: string, id: number, patch: Partial<AskTurn>) => void;
  clear: (key: string) => void;
}

class PolicyLocked extends Error {
  constructor(readonly unknown: boolean) {
    super("policy");
  }
}
const LOCAL_UNCHECKED = "Couldn't check your workspace's AI settings, so nothing was sent. Check your connection and ask again.";
const LOCAL_LOCKED = "Your workspace now uses company AI only, so nothing was sent to this Mac's tool. Ask again to use the company's Claude.";
const LOCAL_NO_PAGE = "This page isn't open here yet, so nothing was sent. Try again in a moment.";

export function useAskThreads(api: ApiClient, local: LocalAskRunner | null = null): AskThreadsApi {
  const [threads, dispatch] = useReducer(askThreadsReducer, {} as AskThreads);
  const localRef = useRef(local);
  localRef.current = local;
  const latest = useRef(threads);
  latest.current = threads;
  const nextId = useRef(1);
  const patch = useCallback((key: string, id: number, p: Partial<AskTurn>) => dispatch({ type: "patch", key, id, patch: p }), []);
  const clear = useCallback((key: string) => dispatch({ type: "clear", key }), []);
  const send = useCallback(
    (key: string, input: AskSendInput) => {
      const q = input.question.trim();
      const turns = latest.current[key] ?? [];
      if (!q || threadBusy(turns)) return null;
      const id = nextId.current++;
      const history = historyFor(turns);
      const selection = input.selection && input.docId ? input.selection : undefined;
      // "What changed since I last read it" needs the server's read history, so it always asks the server.
      const runner = localRef.current && input.docId && !input.since ? localRef.current : null;
      const open = runner?.openNote() ?? null;
      dispatch({
        type: "start",
        key,
        turn: {
          id,
          question: q,
          ...(input.label ? { label: input.label } : {}),
          ...(selection ? { quote: selection } : {}),
          ...(runner ? { who: ASK_WITH_NAMES[runner.agent] } : {}),
          state: "asking",
        },
      });
      if (runner) {
        // The chosen CLI answers or nothing does: never a silent switch to the server.
        if (!open || open.docId !== input.docId) {
          patch(key, id, { state: "failed", error: LOCAL_NO_PAGE });
          return id;
        }
        const note = { docId: open.docId, path: open.path, text: open.text };
        runner
          .recheck()
          .then((allowed) => {
            if (allowed !== true) throw new PolicyLocked(allowed === "unknown");
            return runLocalAsk(runner, note, { question: q, history, selection }, undefined, !!open.answerOnly);
          })
          .then(
            (reply) => patch(key, id, { state: "answered", reply }),
            (err: unknown) =>
              patch(key, id, {
                state: "failed",
                error: err instanceof PolicyLocked ? (err.unknown ? LOCAL_UNCHECKED : LOCAL_LOCKED) : localAskError(runner.agent, err),
              }),
          );
        return id;
      }
      api
        .ask(input.orgId, {
          question: q,
          vaultId: input.vaultId,
          ...(input.docId ? { docId: input.docId } : {}),
          ...(selection ? { selection } : {}),
          ...(history.length ? { history } : {}),
          ...(input.since && input.docId ? { since: input.since } : {}),
        })
        .then(
          (reply) => patch(key, id, { state: "answered", reply }),
          (err: unknown) => {
            const body = err instanceof ApiError ? (err.body as { error?: string; reason?: string } | undefined) : undefined;
            const status = err instanceof ApiError ? err.status : 0;
            patch(key, id, { state: "failed", error: askErrorMessage(status, body?.error, body?.reason) });
          },
        );
      return id;
    },
    [api, patch],
  );
  return { threads, send, patch, clear };
}

/**
 * Apply ALL of a turn's suggestions as one editor transaction, only while the
 * editor is editable and its text still hashes to every suggestion's
 * revision and the edits still plan. Returns the turn's new `changes` state.
 */
export async function applyAskTurn(
  editHandle: MutableRefObject<LiveEditHandle | null>,
  turn: AskTurn,
): Promise<Pick<AskTurn, "changes" | "error">> {
  const suggestions = turn.reply?.suggestions ?? [];
  const handle = editHandle.current;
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
    return { changes: "stale", error: refusal ?? "This page changed after Claude read it. Ask again to get changes for the current text." };
  }
  try {
    handle.apply(ops);
    return { changes: "applied", error: undefined };
  } catch {
    return { changes: "failed", error: "Couldn't apply these changes." };
  }
}

/** One question and its answer, as both the panel and the card draw it. */
export function AskTurnView({
  turn,
  docId,
  onOpenLink,
  onOpenNote,
  onApply,
  onReject,
  canApply = true,
}: {
  turn: AskTurn;
  /** The open page: chips list only the OTHER pages the answer read. */
  docId: string | null;
  onOpenLink: (target: string) => void;
  onOpenNote: (docId: string) => void;
  onApply: () => void;
  onReject: () => void;
  /** False on a note this person can't edit: suggestions are shown, never offered to apply. */
  canApply?: boolean;
}) {
  const t = turn;
  const quiet = useQuietAsk();
  const withheld = t.reply ? withheldMessage(t.reply.suggestionsWithheld) : null;
  return (
    <div className="web-ask-turn">
      {t.quote && <SelectionQuote text={t.quote} />}
      <p className="web-ask-question">{t.label ?? t.question}</p>
      <div className="web-ask-reply">
        {askWhoShown(t.who, quiet) && (
          <p className="web-ask-who">
            {ICON.sparkle}
            {t.who ?? "Claude"}
          </p>
        )}
        {t.state === "asking" && <p className="muted">Thinking…</p>}
        {t.state === "failed" && (
          <p className="web-ask-error" role="alert">
            {t.error}
          </p>
        )}
        {t.state === "answered" && t.reply && (
          <>
            <AnswerText text={t.reply.answer} onOpen={onOpenLink} />
            <AnswerSourcesView label="Also looked at" citations={t.reply.citations} docId={docId} onOpenNote={onOpenNote} />
            {withheld && <p className="muted web-ask-note">{withheld}</p>}
            {(t.reply.suggestions?.length ?? 0) > 0 && <Changes turn={t} onApply={onApply} onReject={onReject} canApply={canApply} />}
          </>
        )}
      </div>
    </div>
  );
}

/** The selected text a turn is about, as a quote (one line, cut, the whole text on hover). */
export function SelectionQuote({ text, onRemove }: { text: string; onRemove?: () => void }) {
  return (
    <div className="web-ask-quote" title={quoteDisplayText(text)}>
      <span className="web-ask-quote-text">“{quoteLabel(text)}”</span>
      {onRemove && (
        <button type="button" className="web-ask-quote-x" aria-label="Remove the selection" onClick={onRemove}>
          ×
        </button>
      )}
    </div>
  );
}

/** The other pages an answer read, as chips (a shield on an approved one). Nothing when there are none. */
export function CitedChips({
  label,
  citations,
  onOpenNote,
}: {
  label: string;
  citations: readonly AskCitation[];
  onOpenNote: (docId: string) => void;
}) {
  if (citations.length === 0) return null;
  return (
    <p className="web-ask-cited">
      <span className="muted">{label}</span>
      {citations.map((c) => (
        <CitedChip key={c.docId} citation={c} onOpenNote={onOpenNote} />
      ))}
    </p>
  );
}

/** Whether this colour theme draws the quiet Ask (Serenity), kept current as the person changes theme. */
export function useQuietAsk(): boolean {
  return quietAsk(useMascotTheme().preset);
}

/**
 * The pages an answer read: in the quiet drawer one folded "N sources" line,
 * elsewhere the chips of the other pages (`label` names that row, as before).
 */
export function AnswerSourcesView({
  label,
  citations,
  docId,
  onOpenNote,
}: {
  label: string;
  citations: readonly AskCitation[];
  /** The open page. */
  docId: string | null;
  onOpenNote: (docId: string) => void;
}) {
  const view = answerSources(citations, docId, useQuietAsk());
  if (!view) return null;
  if (view.layout === "chips") return <CitedChips label={label} citations={view.citations} onOpenNote={onOpenNote} />;
  return <FoldedSources label={view.label} sources={view.sources} onOpenNote={onOpenNote} />;
}

const CHEVRON = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="m6 4 4 4-4 4" />
  </svg>
);

/** "› N sources", which opens to the pages by name: the open page as plain text, every other one a link. */
function FoldedSources({
  label,
  sources,
  onOpenNote,
}: {
  label: string;
  sources: readonly AnswerSource[];
  onOpenNote: (docId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <div className={`web-ask-sources${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="web-ask-sources-toggle"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        {CHEVRON}
        <span>{label}</span>
      </button>
      {open && (
        <ul className="web-ask-sources-list" id={listId}>
          {sources.map((s) => (
            <li key={s.citation.docId}>
              {s.here ? (
                <span className="web-ask-source is-here">
                  <span className="web-ask-source-name">{sourceName(s.citation)}</span>
                  <span className="web-ask-source-here"> · this page</span>
                </span>
              ) : (
                <SourceNameLink citation={s.citation} onOpenNote={onOpenNote} />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The top of the folded list a name sits in. */
const listTop = (name: HTMLElement) => name.closest(".web-ask-sources-list")?.getBoundingClientRect().top ?? name.getBoundingClientRect().top;

/** One page in the folded list: a link, whose sections show beside it like Home's source rows (#254). */
function SourceNameLink({ citation: c, onOpenNote }: { citation: AskCitation; onOpenNote: (docId: string) => void }) {
  const name = sourceName(c);
  const s = useSourceSections({
    sections: citedSections(c),
    head: sectionsHead("name", c),
    foot: sectionsFoot("name", c.approved),
    side: "left",
    anchorTop: listTop,
    within: sourcesBox,
    floor: composerTop,
    label: `Sections of ${name} the answer used`,
    onTop: () => onOpenNote(c.docId),
    onSection: (target) => openAtSection(c.docId, target, onOpenNote),
  });
  return (
    <>
      <button type="button" className={`web-ask-source${s.open ? " is-open" : ""}`} title={name} {...s.triggerProps}>
        {name}
      </button>
      {s.inline}
      {s.popover}
    </>
  );
}

/** The top of a turn's first row of source chips: a chip's popover opens above every row, never over another chip. */
const sourcesTop = (chip: HTMLElement) => chip.closest(".web-ask-reply, .sel-ask")?.querySelector(".web-ask-cited")?.getBoundingClientRect().top ?? chip.getBoundingClientRect().top;

/** The rail or the floating card a chip sits in: its popover stays inside it across. */
const sourcesBox = (chip: HTMLElement) => chip.closest(".web-drawer, .web-page-ask-card")?.getBoundingClientRect() ?? null;

/** The top of the box you type in below a chip's answer (the rail's, the card's, the selection box's). */
const composerTop = (chip: HTMLElement) =>
  chip.closest(".web-drawer, .web-page-ask-card, .sel-ask")?.querySelector(".web-ask-compose, .sel-ask-compose")?.getBoundingClientRect().top ?? null;

/**
 * One source chip. A chip whose answer used sections shows them on hover,
 * keyboard focus or (below 700 px) a tap, and its click goes to the best one
 * (`askCitationsModel.ts`); one cited whole opens its page, as before.
 */
function CitedChip({ citation: c, onOpenNote }: { citation: AskCitation; onOpenNote: (docId: string) => void }) {
  const sections = citedSections(c);
  const s = useSourceSections({
    sections,
    head: sectionsHead("chip", c),
    foot: sectionsFoot("chip", c.approved),
    side: "above",
    anchorTop: sourcesTop,
    within: sourcesBox,
    floor: composerTop,
    label: `Sections of ${sourceName(c)} the answer used`,
    onTop: () => onOpenNote(c.docId),
    onSection: (target) => openAtSection(c.docId, target, onOpenNote),
  });
  return (
    <>
      <button
        type="button"
        className={`web-ask-chip${s.open ? " is-open" : ""}`}
        title={c.approved && sections.length === 0 ? "Approved version" : undefined}
        {...s.triggerProps}
      >
        {c.approved && <span className="web-ask-chip-verified">{SHIELD_FILLED}</span>}
        <span className="web-ask-chip-name">{c.title}</span>
        {s.open && s.mode === "inline" && (
          <span className="web-ask-chip-more" aria-hidden="true">
            ⌃
          </span>
        )}
      </button>
      {s.inline}
      {s.popover}
    </>
  );
}

/** The answer as text: `[[wikilinks]]` open the note, `**bold**` is bold, nothing else is markup. */
export function AnswerText({ text, onOpen }: { text: string; onOpen: (target: string) => void }) {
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

function Changes({
  turn,
  onApply,
  onReject,
  canApply,
}: {
  turn: AskTurn;
  onApply: () => void;
  onReject: () => void;
  canApply: boolean;
}) {
  const list = turn.reply?.suggestions ?? [];
  const done = turn.changes === "applied" || turn.changes === "rejected" || !canApply;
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
      {!canApply && !turn.changes && <p className="muted web-ask-note web-ask-changes-note">{READ_ONLY_MESSAGE}</p>}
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
