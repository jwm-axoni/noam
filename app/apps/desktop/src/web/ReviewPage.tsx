import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { NeedsReviewCounts, NeedsReviewItem } from "../lib/reviewTypes";
import { withoutItem } from "./reviewModel";

// The review half of the Inbox: the pages this person looks after that wait
// on their approval or may be out of date (`GET /api/orgs/:orgId/needs-review`).
// The Inbox column (Inbox.tsx) draws it; this is the shared read and the icon.

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);

export const INBOX_ICON = stroke(<path d="M4 13.5 6.5 5.5h11l2.5 8V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 13.5h4.5l1 2.5h5l1-2.5H20" />);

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
