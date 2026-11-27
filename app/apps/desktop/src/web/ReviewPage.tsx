import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { NeedsReviewCounts, NeedsReviewItem } from "../lib/reviewTypes";
import { toast } from "../lib/toast";
import { ICON, MenuButton } from "./WebChrome";
import {
  chipCount,
  filterItems,
  folderCrumb,
  itemLabel,
  itemTeam,
  nextSelection,
  previewMeta,
  reasonLines,
  reviewErrorText,
  visibleChips,
  SNOOZE_DAYS,
  ruleLine,
  statePill,
  withoutItem,
  type ReviewFilter,
} from "./reviewModel";

// The Needs review inbox (picked option B): the pages this person looks after
// that may be out of date, as a list with a preview of the selected one (why
// it is here, how it starts) and the three things to do about it: confirm it
// is still accurate, open it to fix it, or snooze it for themselves.

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

export const INBOX_ICON = stroke(<path d="M4 13.5 6.5 5.5h11l2.5 8V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 13.5h4.5l1 2.5h5l1-2.5H20" />);

const REASON_ICON = {
  alert: stroke(<path d="M12 4.5 20.5 19h-17zM12 10v4M12 16.6v.01" />),
  clock: stroke(
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v4l2.5 1.5" />
    </>,
  ),
  shield: stroke(<path d="M12 3.5 18.5 6v5.5c0 4-2.8 7-6.5 8.5-3.7-1.5-6.5-4.5-6.5-8.5V6z" />),
};

const EMPTY_COUNTS: NeedsReviewCounts = { in_review: 0, overdue: 0, stale: 0, unapproved: 0, due: 0, total: 0 };

export type ReviewFeedState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; items: NeedsReviewItem[]; counts: NeedsReviewCounts; truncated: boolean };

/**
 * The org's Needs review feed, shared by the sidebar badge and the inbox.
 * `remove` takes a page out locally after an action, before the re-read.
 */
export function useNeedsReview(api: ApiClient, orgId: string | null) {
  const [state, setState] = useState<{ orgId: string; feed: ReviewFeedState } | null>(null);
  // Only the newest request FOR AN ORG may land: an older answer (the first
  // load finishing after a post-action re-read) would bring a removed page
  // back. Sequenced per org, so a stale org's answer or action can never
  // invalidate the current org's load.
  const seqs = useRef(new Map<string, number>());
  const currentOrg = useRef(orgId);
  currentOrg.current = orgId;
  const bump = (id: string) => {
    const n = (seqs.current.get(id) ?? 0) + 1;
    seqs.current.set(id, n);
    return n;
  };
  const load = useCallback(
    (id: string) => {
      const mine = bump(id);
      const live = () => mine === seqs.current.get(id) && currentOrg.current === id;
      return api.needsReview(id).then(
        (f) => {
          if (live()) setState({ orgId: id, feed: { status: "ready", ...f } });
        },
        (e) => {
          if (!live()) return;
          // A failed re-read keeps what is on screen; only a first load shows the error.
          setState((prev) =>
            prev && prev.orgId === id && prev.feed.status === "ready"
              ? prev
              : { orgId: id, feed: { status: "error", message: e instanceof Error ? e.message : String(e) } },
          );
        },
      );
    },
    [api],
  );
  useEffect(() => {
    if (!orgId) return;
    setState({ orgId, feed: { status: "loading" } });
    void load(orgId);
  }, [orgId, load]);
  const feed: ReviewFeedState = state && state.orgId === orgId ? state.feed : { status: "loading" };
  const reload = useCallback(() => {
    // An action that finishes after the user switched orgs does nothing.
    if (orgId && currentOrg.current === orgId) void load(orgId);
  }, [orgId, load]);
  const remove = useCallback(
    (docId: string) => {
      if (!orgId || currentOrg.current !== orgId) return;
      // A request already in flight predates this action: drop its answer.
      bump(orgId);
      setState((prev) =>
        prev && prev.orgId === orgId && prev.feed.status === "ready"
          ? { orgId, feed: { ...prev.feed, ...withoutItem(prev.feed, docId) } }
          : prev,
      );
    },
    [orgId],
  );
  return { feed, reload, remove };
}

type Approval = { approvedAt: string | null; approvedBy: string | null } | null;

export function ReviewPage({
  api,
  feed,
  reload,
  remove,
  onOpenNote,
}: {
  api: ApiClient;
  feed: ReviewFeedState;
  reload: () => void;
  remove: (docId: string) => void;
  onOpenNote: (item: NeedsReviewItem) => void;
}) {
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [selected, setSelected] = useState<string | null>(null);
  /** Phone width: the preview covers the list until Back. */
  const [showPreview, setShowPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const items = feed.status === "ready" ? feed.items : [];
  const counts = feed.status === "ready" ? feed.counts : EMPTY_COUNTS;
  const shown = useMemo(() => filterItems(items, filter), [items, filter]);
  const current = shown.find((i) => i.docId === selected) ?? shown[0] ?? null;
  const now = Date.now();

  // The approval line ("approved Sep 22 by Maya Chen") for the selected page.
  const [approval, setApproval] = useState<{ docId: string; value: Approval } | null>(null);
  const currentId = current?.docId ?? null;
  useEffect(() => {
    if (!currentId) return;
    let cancelled = false;
    api.getNoteApproval(currentId).then(
      (s) =>
        !cancelled &&
        setApproval({
          docId: currentId,
          value: s.status === "none" ? null : { approvedAt: s.approvedAt ?? null, approvedBy: s.approvedBy?.name ?? null },
        }),
      () => !cancelled && setApproval({ docId: currentId, value: null }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, currentId]);
  const currentApproval = approval && approval.docId === currentId ? approval.value : null;

  const act = async (item: NeedsReviewItem, action: { action: "still_accurate" } | { action: "snooze"; days: number }) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await api.reviewNote(item.docId, action);
      setSelected(nextSelection(shown, item.docId));
      remove(item.docId);
      toast(
        action.action === "still_accurate"
          ? `Marked “${itemLabel(item)}” as still accurate.`
          : `Snoozed “${itemLabel(item)}” for ${action.days} days.`,
        "success",
      );
      reload();
    } catch (e) {
      toast(reviewErrorText(e), "error");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (feed.status === "loading") return <div className="web-review web-review-quiet">Loading…</div>;
  if (feed.status === "error") {
    return <div className="web-review web-review-quiet">Couldn't load what needs review: {feed.message}</div>;
  }
  return (
    <div className={`web-review${showPreview && current ? " is-previewing" : ""}`}>
      <section className="web-review-list" aria-labelledby="web-review-title">
        <h1 id="web-review-title">
          Needs review <span className="web-review-count">{counts.total}</span>
        </h1>
        <div className="web-review-chips" role="group" aria-label="Show">
          {visibleChips(counts, filter).map((c) => (
            <button
              key={c.filter}
              type="button"
              aria-pressed={filter === c.filter}
              className={`web-review-chip${filter === c.filter ? " is-active" : ""}`}
              onClick={() => setFilter(c.filter)}
            >
              {c.label} <span>{chipCount(counts, c.filter)}</span>
            </button>
          ))}
        </div>
        {shown.length === 0 ? (
          <p className="web-review-empty">
            {counts.total === 0 ? "You're all caught up. Nothing you look after needs a check." : "Nothing here under this filter."}
          </p>
        ) : (
          <ul className="web-review-items">
            {shown.map((item) => {
              const pill = statePill(item, now);
              const team = ruleLine(item) ?? itemTeam(item);
              const on = current?.docId === item.docId;
              return (
                <li key={item.docId}>
                  <button
                    type="button"
                    className={`web-review-item${on ? " is-selected" : ""}`}
                    aria-current={on ? "true" : undefined}
                    onClick={() => {
                      setSelected(item.docId);
                      setShowPreview(true);
                    }}
                  >
                    <span className="web-review-item-title">{itemLabel(item)}</span>
                    <span className="web-review-item-meta">
                      <span className={`web-review-pill is-${pill.tone}`}>{pill.label}</span>
                      {team && <span>{team}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {feed.truncated && <p className="web-review-foot">Showing the first {items.length}. Clear some to see the rest.</p>}
      </section>
      {current && (
        <section className="web-review-preview" aria-label={`Preview: ${itemLabel(current)}`}>
          <button type="button" className="web-btn web-review-back" onClick={() => setShowPreview(false)}>
            {ICON.chevron}
            All pages
          </button>
          {folderCrumb(current.relPath).length > 0 && (
            <div className="web-review-crumb">{folderCrumb(current.relPath).join(" / ")}</div>
          )}
          <h2>{itemLabel(current)}</h2>
          {ruleLine(current) && <div className="web-review-rule">{ruleLine(current)}</div>}
          <div className="web-review-status">
            <span className={`web-review-pill is-${statePill(current, now).tone}`}>{statePill(current, now).label}</span>
            <span>{previewMeta(current, currentApproval, now)}</span>
          </div>
          <div className="web-review-card">
            <h3>Why it's here</h3>
            {reasonLines(current, now).map((r, i) => (
              <div key={i} className="web-review-reason">
                {REASON_ICON[r.icon]}
                <span>{r.text}</span>
              </div>
            ))}
          </div>
          {current.excerpt && (
            <div className="web-review-card">
              <h3>Start of the page</h3>
              <p className="web-review-excerpt">{current.excerpt}</p>
            </div>
          )}
          <div className="web-review-actions">
            <button type="button" className="web-btn primary-soft" disabled={busy} onClick={() => void act(current, { action: "still_accurate" })}>
              Still accurate
            </button>
            <button type="button" className="web-btn" onClick={() => onOpenNote(current)}>
              Open and edit
            </button>
            <MenuButton
              label="Snooze"
              className="web-btn web-review-snooze"
              align="start"
              content={
                <>
                  Snooze {SNOOZE_DAYS[0]} days
                  <span className="web-review-caret">{ICON.caret}</span>
                </>
              }
              items={SNOOZE_DAYS.map((d) => ({
                key: `snooze:${d}`,
                label: `Snooze ${d} days`,
                disabled: busy,
                onSelect: () => void act(current, { action: "snooze", days: d }),
              }))}
            />
          </div>
          <p className="web-review-note">Snoozing hides a page from your list only.</p>
        </section>
      )}
    </div>
  );
}
