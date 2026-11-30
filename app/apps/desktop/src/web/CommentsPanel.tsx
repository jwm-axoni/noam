// The note rail's Comments panel (picked option B, mockups in
// docs/design/comments/): Open / Resolved tabs, one card per thread with the
// quoted text, replies, Resolve, and a composer for a fresh selection. Every
// decision (order, counts, times, how a body is drawn, the "@" picker) is in
// the pure `commentsModel.ts`; this file draws it and sends the writes. Each
// write answers with the note's whole thread list, which replaces the screen.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ApiError, type ApiClient, type CommentAnchor, type CommentThread, type CommentView, type NoteComments } from "../lib/api";
import {
  authorTag,
  bodySegments,
  initials,
  insertMention,
  mentionMatches,
  mentionQuery,
  mentionsInBody,
  quoteDisplayText,
  relativeTime,
  replySummary,
  selectionProblem,
  textOnColor,
  threadCounts,
  threadMeta,
  visibleThreads,
  type MentionCandidate,
  type Placement,
  type ThreadOrder,
  type ThreadTab,
} from "./commentsModel";
import { MenuButton } from "./WebChrome";

export type CommentsLoad =
  | { docId: string; status: "loading" }
  | { docId: string; status: "ready"; data: NoteComments }
  | { docId: string; status: "error"; message: string };

/**
 * The open note's threads: read when the note opens and again whenever the
 * vault channel says they changed (`reload`). Only the newest read may land.
 */
export function useNoteComments(api: ApiClient, docId: string | null) {
  const [load, setLoad] = useState<CommentsLoad | null>(null);
  const seq = useRef(0);
  // The note open NOW: a write's answer can land after the reader moved on,
  // through a callback that still closes over the earlier note.
  const current = useRef(docId);
  current.current = docId;
  const read = useCallback(
    (quiet: boolean) => {
      if (!docId) return;
      const n = ++seq.current;
      if (!quiet) setLoad({ docId, status: "loading" });
      api.listComments(docId).then(
        (data) => n === seq.current && setLoad({ docId, status: "ready", data }),
        (e: unknown) => {
          if (n !== seq.current) return;
          // A quiet re-read that fails keeps what is on screen.
          setLoad((prev) =>
            quiet && prev?.docId === docId && prev.status === "ready"
              ? prev
              : { docId, status: "error", message: errorText(e, "Couldn't load comments.") },
          );
        },
      );
    },
    [api, docId],
  );
  useEffect(() => {
    seq.current++;
    setLoad(null);
    read(false);
  }, [read]);
  const shown = load && load.docId === docId ? load : null;
  const set = useCallback(
    (data: NoteComments) => {
      if (!current.current || data.docId !== current.current) return;
      seq.current++;
      setLoad({ docId: data.docId, status: "ready", data });
    },
    [],
  );
  return { load: shown, reload: () => read(true), set };
}

function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    const body = e.body as { error?: unknown } | undefined;
    if (body && typeof body.error === "string" && body.error) return body.error;
    if (e.status === 403) return "You don't have access to this note's comments.";
  }
  return e instanceof Error && e.message ? e.message : fallback;
}

const ICON = {
  check: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  ),
  dots: (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5.5" cy="12" r="1.5" />
      <circle cx="12" cy="12" r="1.5" />
      <circle cx="18.5" cy="12" r="1.5" />
    </svg>
  ),
  bot: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <rect x="5" y="8" width="14" height="11" rx="3" />
      <path d="M12 4v4M9.5 13v1M14.5 13v1" />
    </svg>
  ),
};

function AuthorAvatar({ author }: { author: { kind: "human" | "agent"; name: string; color: string } }) {
  if (author.kind === "agent") {
    return (
      <span className="web-cmt-av is-agent" style={{ background: author.color, color: textOnColor(author.color) }} aria-hidden="true">
        {ICON.bot}
      </span>
    );
  }
  return (
    <span className="web-cmt-av" style={{ background: author.color, color: textOnColor(author.color) }} aria-hidden="true">
      {initials(author.name)}
    </span>
  );
}

function Body({ c, onOpenLink }: { c: Pick<CommentView, "body" | "mentions">; onOpenLink: (target: string) => void }) {
  return (
    <div className="web-cmt-body">
      {bodySegments(c.body, c.mentions).map((s, i) =>
        s.kind === "text" ? (
          <span key={i}>{s.text}</span>
        ) : s.kind === "mention" ? (
          <span key={i} className="web-cmt-mention">
            {s.text}
          </span>
        ) : (
          <button key={i} type="button" className="web-cmt-link" onClick={() => onOpenLink(s.target)}>
            [[{s.text}]]
          </button>
        ),
      )}
    </div>
  );
}

/**
 * A comment box with the "@" picker. Enter sends, Shift+Enter is a new line;
 * while the picker is open the arrows move in it and Enter or Tab picks.
 */
function CommentBox({
  placeholder,
  initial = "",
  initialMentions = [],
  people,
  autoFocus,
  busy,
  onSend,
  onCancel,
  submitLabel,
  hint,
}: {
  placeholder: string;
  initial?: string;
  /** The mentions an edited comment already carries, so a save keeps them. */
  initialMentions?: readonly MentionCandidate[];
  people: readonly MentionCandidate[];
  autoFocus?: boolean;
  busy: boolean;
  onSend: (body: string, mentions: string[]) => Promise<boolean>;
  onCancel?: () => void;
  /** A Comment/Save button row under the box; without one, "Enter to send" sits inside it. */
  submitLabel?: string;
  hint?: string;
}) {
  const [value, setValue] = useState(initial);
  const [caret, setCaret] = useState(initial.length);
  const [picked, setPicked] = useState<MentionCandidate[]>(() => [...initialMentions]);
  const [pick, setPick] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  // A picked mention moves the caret; it must land before the next keystroke.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at === null) return;
    pendingCaret.current = null;
    ref.current?.focus();
    ref.current?.setSelectionRange(at, at);
  }, [value]);
  useEffect(() => {
    if (!autoFocus) return;
    const el = ref.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
  }, [autoFocus]);
  const q = people.length > 0 ? mentionQuery(value, caret) : null;
  const matches = q ? mentionMatches(people, q.query) : [];
  const pickerOpen = matches.length > 0;
  useEffect(() => setPick(0), [q?.query]);

  const choose = (person: MentionCandidate) => {
    if (!q) return;
    const next = insertMention(value, caret, q.at, person);
    setValue(next.value);
    setCaret(next.caret);
    setPicked((p) => (p.some((x) => x.userId === person.userId) ? p : [...p, person]));
    pendingCaret.current = next.caret;
  };
  const send = async () => {
    const body = value.trim();
    if (!body || busy) return;
    const ok = await onSend(body, mentionsInBody(body, picked));
    if (ok) {
      setValue("");
      setCaret(0);
      setPicked([]);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (pickerOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setPick((i) => (i + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        choose(matches[Math.min(pick, matches.length - 1)]);
        return;
      }
    }
    if (e.key === "Escape" && onCancel) {
      e.preventDefault();
      e.stopPropagation();
      onCancel();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="web-cmt-box-wrap">
      <div className={`web-cmt-box${submitLabel ? " has-actions" : ""}`}>
        <textarea
          ref={ref}
          rows={submitLabel ? 3 : 1}
          value={value}
          placeholder={placeholder}
          aria-label={placeholder.replace(/…$/, "")}
          disabled={busy}
          onChange={(e) => {
            setValue(e.target.value);
            setCaret(e.target.selectionStart);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKey}
        />
        {!submitLabel && <span className="web-cmt-send-hint">{hint ?? "Enter to send"}</span>}
      </div>
      {pickerOpen && (
        <ul className="web-cmt-picker" role="listbox" aria-label="Mention someone">
          {matches.map((p, i) => (
            <li key={p.userId} role="option" aria-selected={i === pick}>
              <button
                type="button"
                className={i === pick ? "is-active" : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(p)}
              >
                {p.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      {submitLabel && (
        <div className="web-cmt-box-actions">
          {onCancel && (
            <button type="button" className="web-cmt-btn is-ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
          )}
          <button type="button" className="web-cmt-btn is-dark" onClick={() => void send()} disabled={busy || !value.trim()}>
            {submitLabel}
          </button>
        </div>
      )}
    </div>
  );
}

function CommentRow({
  c,
  first,
  now,
  people,
  onOpenLink,
  onEdit,
  onDelete,
}: {
  c: CommentView;
  first: boolean;
  now: Date;
  people: readonly MentionCandidate[];
  onOpenLink: (target: string) => void;
  onEdit: (body: string, mentions: string[]) => Promise<boolean>;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const tag = authorTag(c);
  const actions = [
    ...(c.canEdit ? [{ key: "edit", label: "Edit", onSelect: () => setEditing(true) }] : []),
    ...(c.canDelete ? [{ key: "delete", label: first ? "Delete thread" : "Delete", onSelect: onDelete }] : []),
  ];
  return (
    <div className="web-cmt" data-comment-id={c.id}>
      <AuthorAvatar author={c.author} />
      <div className="web-cmt-main">
        <div className="web-cmt-head">
          <span className="web-cmt-who">{c.author.name}</span>
          {tag && <span className={`web-cmt-tag${c.author.kind === "agent" ? " is-agent" : ""}`}>{tag}</span>}
          <time className="web-cmt-when" dateTime={c.createdAt} title={new Date(c.createdAt).toLocaleString()}>
            {relativeTime(c.createdAt, now)}
            {c.editedAt ? " · edited" : ""}
          </time>
          {actions.length > 0 && !editing && (
            <MenuButton label="Comment actions" className="web-cmt-more" content={ICON.dots} items={actions} />
          )}
        </div>
        {editing ? (
          <CommentBox
            placeholder="Edit comment…"
            initial={c.body}
            initialMentions={c.mentions}
            people={people}
            autoFocus
            busy={busy}
            submitLabel="Save"
            onCancel={() => setEditing(false)}
            onSend={async (body, mentions) => {
              setBusy(true);
              const ok = await onEdit(body, mentions);
              setBusy(false);
              if (ok) setEditing(false);
              return ok;
            }}
          />
        ) : (
          <Body c={c} onOpenLink={onOpenLink} />
        )}
      </div>
    </div>
  );
}

function Quote({ thread, placement }: { thread: CommentThread; placement: Placement | undefined }) {
  if (thread.anchor.quote === null) return <div className="web-cmt-quote is-page">On the whole page</div>;
  const orphaned = placement === null;
  return (
    <>
      <div className={`web-cmt-quote${thread.resolved ? " is-resolved" : ""}${orphaned ? " is-orphaned" : ""}`}>
        {quoteDisplayText(thread.anchor.quote)}
      </div>
      {orphaned && !thread.resolved && (
        <p className="web-cmt-orphan">The text this was on has changed or been removed.</p>
      )}
    </>
  );
}

export function CommentsPanel({
  load,
  api,
  placements,
  active,
  onActivate,
  draft,
  onDraftDone,
  self,
  people,
  onChanged,
  onOpenLink,
  tab,
  onTab,
}: {
  load: CommentsLoad | null;
  api: ApiClient;
  placements: ReadonlyMap<string, Placement>;
  active: string | null;
  onActivate: (id: string | null) => void;
  draft: CommentAnchor | null;
  onDraftDone: () => void;
  self: { name: string; color: string };
  people: readonly MentionCandidate[];
  onChanged: (data: NoteComments) => void;
  onOpenLink: (target: string) => void;
  tab: ThreadTab;
  onTab: (tab: ThreadTab) => void;
}) {
  const [order, setOrder] = useState<ThreadOrder>("newest");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ where: string; text: string } | null>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, []);
  const activeCard = useRef<HTMLElement | null>(null);
  useEffect(() => {
    activeCard.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  /** Run one write; its answer replaces the screen. False (and the server's words) when it is refused. */
  const write = async (where: string, run: () => Promise<NoteComments>): Promise<boolean> => {
    setBusy(where);
    setError(null);
    try {
      onChanged(await run());
      return true;
    } catch (e) {
      setError({ where, text: errorText(e, "That didn't go through. Try again.") });
      return false;
    } finally {
      setBusy(null);
    }
  };

  if (!load || load.status === "loading") return <p className="muted web-cmt-empty">Loading comments…</p>;
  if (load.status === "error") return <p className="web-cmt-error" role="alert">{load.message}</p>;
  const { data } = load;
  const counts = threadCounts(data.threads);
  const list = visibleThreads(data.threads, tab, order, placements);
  const draftProblem = draft?.quote ? selectionProblem(draft.quote) : null;
  const errorFor = (where: string): ReactNode =>
    error && error.where === where ? (
      <p className="web-cmt-error" role="alert">
        {error.text}
      </p>
    ) : null;

  return (
    <div className="web-cmts">
      <div className="web-cmts-bar">
        <div className="web-cmts-tabs" role="tablist" aria-label="Comment threads">
          {(["open", "resolved"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={tab === t ? "is-on" : undefined}
              onClick={() => onTab(t)}
            >
              {t === "open" ? "Open" : "Resolved"} <span className="web-cmts-count">{counts[t]}</span>
            </button>
          ))}
        </div>
        <select
          className="web-cmts-order"
          aria-label="Order"
          value={order}
          onChange={(e) => setOrder(e.target.value as ThreadOrder)}
        >
          <option value="newest">Newest</option>
          <option value="page">Page order</option>
        </select>
      </div>

      {draft && data.canComment && (
        <section className="web-cmt-card is-active is-draft" aria-label="New comment">
          <div className="web-cmt-quote is-draft">{draft.quote ? quoteDisplayText(draft.quote) : "On the whole page"}</div>
          <div className="web-cmt">
            <AuthorAvatar author={{ kind: "human", name: self.name, color: self.color }} />
            <div className="web-cmt-main">
              <div className="web-cmt-head">
                <span className="web-cmt-who">{self.name}</span>
              </div>
              {draftProblem ? (
                <>
                  <p className="web-cmt-error" role="alert">
                    {draftProblem}
                  </p>
                  <div className="web-cmt-box-actions">
                    <button type="button" className="web-cmt-btn is-ghost" onClick={onDraftDone}>
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <CommentBox
                  placeholder="Add a comment…"
                  people={people}
                  autoFocus
                  busy={busy === "draft"}
                  submitLabel="Comment"
                  onCancel={onDraftDone}
                  onSend={async (body, mentions) => {
                    let created: string | null = null;
                    const ok = await write("draft", async () => {
                      const r = await api.createComment(data.docId, { anchor: draft, body, mentions });
                      created = r.threadId;
                      return r;
                    });
                    if (ok) {
                      onDraftDone();
                      onTab("open");
                      onActivate(created);
                    }
                    return ok;
                  }}
                />
              )}
              {errorFor("draft")}
            </div>
          </div>
        </section>
      )}

      {list.length === 0 && !draft && (
        <p className="muted web-cmt-empty">{tab === "open" ? "No open comments on this page." : "No resolved comments yet."}</p>
      )}

      {list.map((t) => {
        const isActive = t.id === active;
        const placement = placements.get(t.id);
        const first = t.comments[0];
        const shown = isActive || t.resolved ? t.comments : t.comments.slice(0, 1);
        const summary = isActive || t.resolved ? null : replySummary(t);
        const where = `t:${t.id}`;
        return (
          <section
            key={t.id}
            ref={isActive ? (el) => void (activeCard.current = el) : undefined}
            className={`web-cmt-card${isActive ? " is-active" : ""}${t.resolved ? " is-resolved" : ""}`}
            aria-label={`Comment by ${first?.author.name ?? "someone"}`}
            data-thread-id={t.id}
            onClick={(e) => {
              if (isActive) return;
              // A click on a control inside the card does its own thing.
              if ((e.target as Element).closest("button, a, textarea, select, input, [role=menu]")) return;
              onActivate(t.id);
            }}
          >
            {(isActive || t.resolved) && (
              <div className="web-cmt-card-head">
                {t.resolved ? (
                  <span className="web-cmt-resolved">
                    {ICON.check}
                    Resolved{t.resolved.by ? ` by ${t.resolved.by.name}` : ""} · {relativeTime(t.resolved.at, now)}
                  </span>
                ) : (
                  <span className="web-cmt-meta">{threadMeta(t)}</span>
                )}
                {t.canResolve && (
                  <button
                    type="button"
                    className={`web-cmt-btn${t.resolved ? " is-ghost" : ""}`}
                    disabled={busy === where}
                    onClick={() =>
                      void write(where, () => api.resolveCommentThread(t.id, !t.resolved)).then((ok) => {
                        if (ok && !t.resolved) onActivate(null);
                      })
                    }
                  >
                    {!t.resolved && ICON.check}
                    {t.resolved ? "Reopen" : "Resolve"}
                  </button>
                )}
              </div>
            )}
            <Quote thread={t} placement={placement} />
            {shown.map((c, i) => (
              <CommentRow
                key={c.id}
                c={c}
                first={i === 0}
                now={now}
                people={people}
                onOpenLink={onOpenLink}
                onEdit={(body, mentions) => write(where, () => api.editComment(c.id, { body, mentions }))}
                onDelete={() => void write(where, () => api.deleteComment(c.id))}
              />
            ))}
            {summary && (
              <button type="button" className="web-cmt-summary" onClick={() => onActivate(t.id)}>
                {summary}
              </button>
            )}
            {isActive && !t.resolved && data.canComment && (
              <CommentBox
                placeholder="Reply…"
                people={people}
                busy={busy === where}
                onSend={(body, mentions) => write(where, () => api.replyComment(t.id, { body, mentions }))}
              />
            )}
            {errorFor(where)}
          </section>
        );
      })}

      {data.truncated && <p className="muted web-cmt-empty">Showing the newest 500 threads.</p>}
      {data.canComment && <p className="web-cmts-hint">Select text in the page to comment on it</p>}
    </div>
  );
}
