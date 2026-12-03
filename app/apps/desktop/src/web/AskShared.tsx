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
import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import { DiffText } from "../components/review/DiffText";
import { splitWikilinks } from "../lib/ask/prompt";
import { sha256Text } from "../lib/workflows/packages/bytes";
import {
  answerSources,
  applyRefusal,
  applyRefusalText,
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
import {
  answererName,
  askLine,
  draftText,
  followScrollBy,
  readerFollows,
  scrollOnSettle,
  stillFollowing,
  streamDone,
  streamFailed,
  streamStarted,
  streamWrote,
  turnErrorText,
  type AskStreamProgress,
} from "./askStreamModel";
import { useHelperPrefs } from "./HelperPrefs";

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
  /** Stop a turn that is still being written: the request ends, and the turn keeps what was written (askStreamModel.ts). */
  stop: (key: string, id: number) => void;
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
  // A streamed answer's events land only while their turn is still being answered.
  const land = useCallback((key: string, id: number, p: Partial<AskTurn>) => dispatch({ type: "stream", key, id, patch: p }), []);
  // The server asks still in flight, so Stop and Start over can end them. Closing the
  // card or rail or leaving the note does not: the conversation lives as long as the
  // signed-in app, and the answer is there on return. Signing out reloads the page,
  // which ends them; anything else that unmounts the app ends them here.
  const running = useRef(new Map<number, { key: string; stop: AbortController }>());
  useEffect(() => {
    const all = running.current;
    return () => {
      for (const r of all.values()) r.stop.abort();
    };
  }, []);
  const stop = useCallback((key: string, id: number) => {
    const r = running.current.get(id);
    if (r && r.key === key) r.stop.abort();
  }, []);
  const clear = useCallback((key: string) => {
    for (const r of running.current.values()) if (r.key === key) r.stop.abort();
    dispatch({ type: "clear", key });
  }, []);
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
          ...(runner ? { who: ASK_WITH_NAMES[runner.agent], local: true } : {}),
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
      const halt = new AbortController();
      running.current.set(id, { key, stop: halt });
      let progress: AskStreamProgress = streamStarted([], input.docId);
      api
        .askStreamed(
          input.orgId,
          {
            question: q,
            vaultId: input.vaultId,
            ...(input.docId ? { docId: input.docId } : {}),
            ...(selection ? { selection } : {}),
            ...(history.length ? { history } : {}),
            ...(input.since && input.docId ? { since: input.since } : {}),
          },
          {
            signal: halt.signal,
            onSources: (citations) => {
              progress = streamStarted(citations, input.docId);
              land(key, id, { stream: progress });
            },
            onDelta: (text) => {
              progress = streamWrote(progress, text);
              land(key, id, { stream: progress });
            },
          },
        )
        .then(
          (reply) => land(key, id, streamDone(reply)),
          (err: unknown) => {
            const body = err instanceof ApiError ? (err.body as { error?: string; reason?: string } | undefined) : undefined;
            const status = err instanceof ApiError ? err.status : 0;
            land(key, id, streamFailed({ stopped: halt.signal.aborted, status, code: body?.error, reason: body?.reason }));
          },
        )
        .finally(() => running.current.delete(id));
      return id;
    },
    [api, patch, land],
  );
  return { threads, send, patch, stop, clear };
}

/**
 * Apply ALL of a turn's suggestions as one editor transaction, only while the
 * editor is editable and its text still hashes to every suggestion's
 * revision and the edits still plan. Returns the turn's new `changes` state.
 */
export async function applyAskTurn(
  editHandle: MutableRefObject<LiveEditHandle | null>,
  turn: AskTurn,
): Promise<Pick<AskTurn, "changes" | "error" | "refusal">> {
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
    // A code, never words: they name the helper and are made when drawn.
    return { changes: "stale", refusal: refusal ?? "changed", error: undefined };
  }
  try {
    handle.apply(ops);
    return { changes: "applied", error: undefined, refusal: undefined };
  } catch {
    return { changes: "failed", error: "Couldn't apply these changes.", refusal: undefined };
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
  onStop,
  canApply = true,
}: {
  turn: AskTurn;
  /** The open page: chips list only the OTHER pages the answer read; the quiet drawer's sources name it first. */
  docId: string | null;
  onOpenLink: (target: string) => void;
  onOpenNote: (docId: string) => void;
  onApply: () => void;
  onReject: () => void;
  /** Stop the answer while it is written (absent: no Stop is drawn). */
  onStop?: () => void;
  /** False on a note this person can't edit: suggestions are shown, never offered to apply. */
  canApply?: boolean;
}) {
  const t = turn;
  const quiet = useQuietAsk();
  const helper = useHelperPrefs();
  const name = answererName(t, { name: helper.saved.name, status: helper.status });
  const withheld = t.reply ? withheldMessage(t.reply.suggestionsWithheld, name) : null;
  const line = askLine(t);
  return (
    <div className="web-ask-turn">
      {t.quote && <SelectionQuote text={t.quote} />}
      <p className="web-ask-question">{t.label ?? t.question}</p>
      <div className="web-ask-reply">
        {/* The quiet drawer names the company's Claude only while it works: the status and Stop live on this line. */}
        {(askWhoShown(t.who, quiet) || !!line) && <AskWhoLine who={name} line={line} onStop={onStop} />}
        {t.state === "asking" && !t.stream && <p className="muted">Thinking…</p>}
        {t.state === "asking" && t.stream?.text && <AnswerText text={draftText(t.stream.text)} onOpen={onOpenLink} writing />}
        {t.state === "stopped" && (
          <>
            {t.stream?.text && <AnswerText text={draftText(t.stream.text)} onOpen={onOpenLink} />}
            <p className="muted web-ask-note">Stopped</p>
          </>
        )}
        {t.state === "failed" && (
          <p className="web-ask-error" role="alert">
            {turnErrorText(t, name)}
          </p>
        )}
        {t.state === "answered" && t.reply && (
          <>
            <AnswerText text={t.reply.answer} onOpen={onOpenLink} />
            <AnswerSourcesView label="Also looked at" citations={t.reply.citations} docId={docId} onOpenNote={onOpenNote} />
            {withheld && <p className="muted web-ask-note">{withheld}</p>}
            {(t.reply.suggestions?.length ?? 0) > 0 && <Changes turn={t} name={name} onApply={onApply} onReject={onReject} canApply={canApply} />}
          </>
        )}
      </div>
    </div>
  );
}

/** The nearest element that scrolls (itself included), else the page. */
function scrollParent(el: HTMLElement): HTMLElement {
  for (let n: HTMLElement | null = el; n; n = n.parentElement) {
    const o = getComputedStyle(n).overflowY;
    if (o === "auto" || o === "scroll") return n;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/**
 * Keep the newest text of an answer being written in view, only while the
 * reader is at its end (`askStreamModel.ts readerFollows`); someone who
 * scrolled up to read is left where they are. The end is the writing caret
 * under `root` (before the first word, `end`). A new question (`count`) and the panel opening go to `end`;
 * when the answer settles (`done`, an error, Stop) the list goes to `end` only
 * for a reader who was at the end (`scrollOnSettle`). Home passes no `end`: its
 * answer does not move the page when it settles. Never animated.
 */
export function useFollowWriting(
  root: RefObject<HTMLElement | null>,
  end: RefObject<HTMLElement | null> | null,
  count: number,
  last: Pick<AskTurn, "id" | "state" | "stream"> | undefined,
) {
  const turnId = last?.id ?? null;
  const text = last?.stream?.text ?? "";
  const settled = useRef<{ id: number | null; state: AskTurn["state"] | null }>({ id: null, state: null });
  const following = useRef(true);
  const lastTop = useRef<number | null>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const detach = useRef<(() => void) | null>(null);
  const view = (s: HTMLElement) => (s === document.scrollingElement ? window.innerHeight : Math.min(s.getBoundingClientRect().bottom, window.innerHeight));
  useEffect(() => {
    following.current = true;
    lastTop.current = null;
  }, [turnId]);
  useEffect(() => () => detach.current?.(), []);
  // A new question (or the list appearing) goes to its end, as before streaming.
  useEffect(() => {
    end?.current?.scrollIntoView?.({ block: "end" });
  }, [end, count]);
  // The answer settled: to the end only for a reader who was there.
  useLayoutEffect(() => {
    const prev = settled.current;
    settled.current = { id: turnId, state: last?.state ?? null };
    if (prev.id !== turnId || prev.state !== "asking" || !last || last.state === "asking") return;
    const s = scroller.current;
    const go = s ? scrollOnSettle({ following: following.current, lastTop: lastTop.current, nowTop: s.scrollTop }) : true;
    if (go) end?.current?.scrollIntoView?.({ block: "end" });
  }, [end, turnId, last?.state]);
  // Before the first word there is no caret yet: the list's end marker stands in for it, so a
  // reader who scrolls up while it reads is known before an error or Stop settles the turn.
  const asking = last?.state === "asking";
  useLayoutEffect(() => {
    const caret = root.current?.querySelector<HTMLElement>(".web-ask-caret");
    const mark = caret ?? (asking ? end?.current : null);
    if (!mark) return;
    const s = scrollParent(mark);
    if (scroller.current !== s) {
      scroller.current = s;
      lastTop.current = null;
      const target: HTMLElement | Window = s === document.scrollingElement ? window : s;
      const onScroll = () => {
        const c = root.current?.querySelector<HTMLElement>(".web-ask-caret") ?? end?.current;
        if (c) following.current = readerFollows({ endBottom: c.getBoundingClientRect().bottom, viewBottom: view(s) });
        lastTop.current = s.scrollTop;
      };
      detach.current?.();
      target.addEventListener("scroll", onScroll, { passive: true });
      detach.current = () => target.removeEventListener("scroll", onScroll);
    }
    if (!caret) return;
    following.current = stillFollowing({ following: following.current, lastTop: lastTop.current, nowTop: s.scrollTop });
    const by = followScrollBy({ endBottom: caret.getBoundingClientRect().bottom, viewBottom: view(s), following: following.current });
    if (by > 0) s.scrollTop += by;
    lastTop.current = s.scrollTop;
  }, [root, end, text, asking]);
}

/**
 * The turn's answerer line (the person's helper, or this Mac's tool). While the answer is read and written it says so
 * ("· reading 4 pages", "· writing", the pages' names in its tooltip) and ends
 * in Stop; once settled it is just the name, as today.
 */
export function AskWhoLine({
  who,
  line,
  onStop,
  className = "web-ask-who",
}: {
  who: string;
  line: ReturnType<typeof askLine>;
  onStop?: () => void;
  className?: string;
}) {
  return (
    <p className={`${className}${line ? " is-streaming" : ""}`} title={line?.title ?? undefined}>
      {ICON.sparkle}
      <span>{who}</span>
      {line?.status && (
        <span className="web-ask-status" data-ask-status={line.status.startsWith("reading") ? "reading" : "writing"}>
          · {line.status}
          {line.status.startsWith("reading") && <span className="web-ask-dots" aria-hidden="true" />}
        </span>
      )}
      {line?.stop && onStop && (
        <button type="button" className="web-ask-stop" onClick={onStop} aria-label="Stop the answer">
          <span className="web-ask-stop-square" aria-hidden="true" />
          Stop
        </button>
      )}
    </p>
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
                  {sourceName(s.citation)}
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
export function AnswerText({ text, onOpen, writing = false }: { text: string; onOpen: (target: string) => void; writing?: boolean }) {
  return (
    <div className={`web-ask-answer${writing ? " is-writing" : ""}`}>
      {splitWikilinks(text).map((p, i) =>
        p.type === "text" ? (
          boldParts(p.text).map((b, j) => (b.bold ? <strong key={`${i}-${j}`}>{b.text}</strong> : <span key={`${i}-${j}`}>{b.text}</span>))
        ) : (
          <button key={i} type="button" className="web-ask-link" onClick={() => onOpen(p.target)}>
            {p.label}
          </button>
        ),
      )}
      {writing && <span className="web-ask-caret" aria-hidden="true" />}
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
  name,
  onApply,
  onReject,
  canApply,
}: {
  turn: AskTurn;
  /** Who answered, for a refusal's words. */
  name: string;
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
      {(turn.refusal || turn.error) && turn.changes && (
        <p className="web-ask-error" role="alert">
          {turn.refusal ? applyRefusalText(turn.refusal, name) : turn.error}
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
