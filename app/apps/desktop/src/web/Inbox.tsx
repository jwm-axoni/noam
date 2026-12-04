import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import type { NeedsReviewItem, ToSortItem, ToSortList } from "../lib/reviewTypes";
import { toast } from "../lib/toast";
import type { ReviewFeedState } from "./ReviewPage";
import { ICON, MenuButton, type MenuEntry } from "./WebChrome";
import {
  approveErrorText,
  emptyText,
  fileErrorText,
  INBOX_TABS,
  inboxCounts,
  inboxRows,
  inboxTabStep,
  loadErrorText,
  phoneMenuPlace,
  quietReason,
  quietRowTitle,
  reviewByLine,
  reviewStrip,
  reviewSummary,
  rowDocId,
  rowTitle,
  rowWhen,
  suggestionWhy,
  suggestionWords,
  type InboxRow,
  type InboxTab,
  type MenuPlace,
  typeChoices,
  typeShown,
  withoutSort,
  withType,
} from "./inboxModel";
import { reviewErrorText, SNOOZE_DAYS } from "./reviewModel";
import { inboxRenamed } from "./renameReviewModel";
import { useQuietList } from "./NoteListColumn";
import { tabStops, trapTabTarget } from "./drawer";
import { useRailPhone } from "./sidebarRail";

// The Inbox (picked option A): one list in the middle column with three chips.
// "To sort" is this person's new pages with no type, each with a suggested
// type and one click to file it. "To approve" is what waits on their approval
// or their check. The page itself opens beside the list.

function withoutHidden(list: ToSortList, hidden: Map<string, number>): ToSortList {
  const now = Date.now();
  let out = list;
  for (const [id, until] of hidden) {
    if (until < now) hidden.delete(id);
    else out = withoutSort(out, id);
  }
  return out;
}

export type ToSortState = { status: "loading" } | { status: "error"; message: string } | ({ status: "ready" } & ToSortList);

/**
 * The "To sort" list of one workspace, in the open space's scope. Shared by
 * the sidebar's number and the Inbox. `refreshKey` re-reads it (the tree
 * changed, a type was set up); only the newest request may land.
 */
export function useToSort(
  api: ApiClient,
  vaultId: string | null,
  scope: { teamGroupId?: string; folderId?: string; subteams?: 1 } | null,
  refreshKey: string,
) {
  const scopeKey = scope ? `${scope.teamGroupId ?? ""}|${scope.folderId ?? ""}|${scope.subteams ?? ""}` : "";
  const key = vaultId ? `${vaultId}#${scopeKey}` : null;
  const [state, setState] = useState<{ key: string; list: ToSortState } | null>(null);
  const seq = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const keyRef = useRef(key);
  keyRef.current = key;
  // Pages filed or left a moment ago. The server reads a page's type from its search index, which
  // trails a write by a couple of seconds, so a read made right after "File it" can still list the page.
  const hidden = useRef(new Map<string, number>());
  const load = useCallback(() => {
    const k = keyRef.current;
    // A callback kept from another workspace (an action that finished after a switch) reads nothing:
    // its answer would land under the workspace now open.
    if (!vaultId || !k || !k.startsWith(`${vaultId}#`)) return;
    const mine = ++seq.current;
    const live = () => mine === seq.current && keyRef.current === k;
    api.toSort(vaultId, scopeRef.current ?? {}).then(
      (list) => {
        if (live()) setState({ key: k, list: { status: "ready", ...withoutHidden(list, hidden.current) } });
      },
      (e) => {
        if (!live()) return;
        // A failed re-read keeps what is on screen; only a first load shows the error.
        setState((prev) =>
          prev && prev.key === k && prev.list.status === "ready"
            ? prev
            : { key: k, list: { status: "error", message: e instanceof Error ? e.message : String(e) } },
        );
      },
    );
  }, [api, vaultId]);
  useEffect(() => {
    load();
  }, [load, key, refreshKey]);
  const list: ToSortState = state && state.key === key ? state.list : { status: "loading" };
  /**
   * Apply a local change (a page filed or left) and drop any read already out, which predates it.
   * Bound to the list it was made for: an action that finishes after a switch to another workspace
   * or space changes nothing there, and never drops that list's own read.
   */
  const change = useCallback(
    (fn: (list: ToSortList) => ToSortList) => {
      if (key === null || keyRef.current !== key) return;
      seq.current += 1;
      setState((prev) => {
        if (!prev || prev.key !== key || prev.list.status !== "ready") return prev;
        const { status: _status, ...rest } = prev.list;
        return { key: prev.key, list: { status: "ready", ...fn(rest) } };
      });
    },
    [key],
  );
  /** Take a page out now, and keep it out of the reads of the next few seconds. */
  const hide = useCallback(
    (docId: string, also?: (list: ToSortList) => ToSortList) => {
      hidden.current.set(docId, Date.now() + HIDE_MS);
      change((l) => (also ?? ((x) => x))(withoutSort(l, docId)));
    },
    [change],
  );
  return { list, reload: load, hide };
}

const HIDE_MS = 15_000;

const EMPTY_SORT: ToSortItem[] = [];
const EMPTY_REVIEW: NeedsReviewItem[] = [];

type RowMenuProps = { label: string; className: string; wrapClassName?: string; content: ReactNode; items: readonly MenuEntry[] };

/**
 * A row's menu on a phone (Serenity): the app's own `MenuButton`, as on main, placed on the window (`fixed`, so
 * neither the list's nor the Inbox sheet's scroll box cuts it off; review round 1: one opened past the window's
 * bottom) on the side of its button with more room, lined up with the button's nearer edge
 * (`inboxModel.ts phoneMenuPlace`). It never covers its button, so the second tap of a double tap lands on the
 * button again (review round 6). Measured as the button is pressed, before the press opens the menu.
 */
function PhoneRowMenu(menu: RowMenuProps) {
  const [place, setPlace] = useState<MenuPlace>({ up: false, align: "start" });
  const measure = (e: { target: EventTarget; currentTarget: Element }) => {
    const button = e.currentTarget.querySelector<HTMLElement>('[aria-haspopup="menu"]');
    if (!button || !(e.target instanceof Node) || !button.contains(e.target)) return;
    setPlace(phoneMenuPlace(button.getBoundingClientRect(), { width: window.innerWidth, height: window.innerHeight }));
  };
  return (
    <span className="web-inbox-menu-anchor" onPointerDownCapture={measure} onKeyDownCapture={measure}>
      <MenuButton {...menu} fixed align={place.align} menuClassName={`web-inbox-menu${place.up ? " is-up" : ""}`} />
    </span>
  );
}

export function InboxColumn({
  api,
  sort,
  hideSorted,
  reloadSort,
  feed,
  reloadFeed,
  removeFromFeed,
  spaceName,
  selectedDocId,
  onOpen,
  onOpenSidebar,
  onClose,
  onFiled,
  onApproved,
  sheet = null,
}: {
  api: ApiClient;
  sort: ToSortState;
  /** Take a page out of To sort (it was filed or left), optionally changing the list too. */
  hideSorted: (docId: string, also?: (list: ToSortList) => ToSortList) => void;
  reloadSort: () => void;
  feed: ReviewFeedState;
  reloadFeed: () => void;
  removeFromFeed: (docId: string) => void;
  /** The team or My notes the Inbox is narrowed to, or null in the company space. */
  spaceName: string | null;
  selectedDocId: string | null;
  onOpen: (row: { docId: string; vaultId: string }) => void;
  onOpenSidebar: () => void;
  /** Close the column (only while a page is open beside it). */
  onClose: (() => void) | null;
  /** A page got a type: the sidebar's Types and every list follow. */
  onFiled: (docId: string) => void;
  onApproved: (docId: string) => void;
  /** Below 700 px over an open page (Serenity): drawn as a bottom sheet; `onClose` puts it away. */
  sheet?: { onClose: () => void } | null;
}) {
  const quiet = useQuietList();
  const phone = useRailPhone();
  const panelId = useId();
  const [tab, setTab] = useState<InboxTab>("all");
  /** The row whose "Approve and publish" is asking to be confirmed. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const inFlight = useRef(false);
  const now = Date.now();

  const sortItems = sort.status === "ready" ? sort.items : EMPTY_SORT;
  const reviewItems = feed.status === "ready" ? feed.items : EMPTY_REVIEW;
  const counts = inboxCounts(
    sort.status === "ready" ? sort : null,
    feed.status === "ready" ? { items: feed.items, total: feed.counts.total } : null,
  );
  const rows = useMemo(() => inboxRows(sortItems, reviewItems, tab), [sortItems, reviewItems, tab]);
  const types = sort.status === "ready" ? sort.types : [];
  const loading = sort.status === "loading" || feed.status === "loading";
  const loadError = loadErrorText(tab, { sort: sort.status === "error", approve: feed.status === "error" });

  const run = async (docId: string, work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(docId);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  const file = (item: ToSortItem, type: string) =>
    run(item.docId, async () => {
      try {
        await api.setNoteProperty(item.docId, "type", type);
      } catch (e) {
        toast(fileErrorText(e), "error");
        return;
      }
      hideSorted(item.docId, (l) => withType(l, type));
      toast(`Filed “${rowTitle({ kind: "sort", key: "", item })}” under ${typeShown(type)}.`, "success");
      onFiled(item.docId);
    });

  const leave = (item: ToSortItem) =>
    run(item.docId, async () => {
      try {
        await api.setInboxDismissed(item.docId, true);
      } catch (e) {
        toast(fileErrorText(e), "error");
        return;
      }
      hideSorted(item.docId);
      toast(`Left “${rowTitle({ kind: "sort", key: "", item })}” without a type.`, "success");
      reloadSort();
    });

  const approve = (item: NeedsReviewItem) =>
    run(item.docId, async () => {
      try {
        const status = await api.getNoteApproval(item.docId);
        if (!status.liveRevision) throw Object.assign(new Error("not on server"), { status: 409, body: { code: "content_not_on_server" } });
        await api.approveNote(item.docId, status.liveRevision);
      } catch (e) {
        toast(approveErrorText(e), "error");
        return;
      } finally {
        setConfirming(null);
      }
      removeFromFeed(item.docId);
      toast(`Approved and published “${rowTitle({ kind: "review", key: "", item })}”.`, "success");
      onApproved(item.docId);
      reloadFeed();
    });

  const check = (item: NeedsReviewItem, action: { action: "still_accurate" } | { action: "snooze"; days: number }) =>
    run(item.docId, async () => {
      try {
        await api.reviewNote(item.docId, action);
      } catch (e) {
        toast(reviewErrorText(e), "error");
        return;
      }
      removeFromFeed(item.docId);
      const name = rowTitle({ kind: "review", key: "", item });
      toast(action.action === "still_accurate" ? `Marked “${name}” as still accurate.` : `Snoozed “${name}” for ${action.days} days.`, "success");
      reloadFeed();
    });

  // The quiet column (Serenity) says on the row's one reason line what the strip's words said, so
  // its strip is the actions alone (the "Publish this version?" question excepted).
  const stripWords = (words: ReactNode) => (quiet ? null : words);
  // A hovered row's actions are drawn over the end of its reason line, so they take as little of it as
  // they can (review round 2): its main action, and a "⋯" standing for the action beside it (the same
  // menu). "Open" goes there, since the whole row opens the page. The selected row and touch keep every word.
  const secondary = quiet ? "is-secondary" : "";
  // On a phone a row's menu is the app's own, kept inside the window (`PhoneRowMenu`); elsewhere as on main. In the
  // Inbox sheet it is drawn anew when the sheet goes, so Back, or anything else that puts the sheet away, closes it.
  // `slot` keeps a row's two menus (the action and its "⋯") apart in that key.
  const rowMenu = (menu: RowMenuProps, slot = "action") =>
    quiet && phone ? <PhoneRowMenu key={`${slot}:${sheet ? "in-sheet" : "in-column"}`} {...menu} /> : <MenuButton {...menu} menuClassName="web-inbox-menu" />;
  const more = (label: string, items: readonly MenuEntry[]) =>
    quiet && rowMenu({ label, wrapClassName: "is-more", className: "web-btn web-inbox-btn web-inbox-more", content: ICON.more, items }, "more");

  const sortStrip = (item: ToSortItem) => {
    const words = suggestionWords(item.suggestion);
    const off = busy !== null;
    const name = rowTitle({ kind: "sort", key: "", item });
    const menu: MenuEntry[] = [
      ...typeChoices(types, item.suggestion?.type ?? null).map((t) => ({
        key: `type:${t}`,
        label: typeShown(t),
        disabled: off,
        onSelect: () => void file(item, t),
      })),
      ...(types.length > 0 ? (["separator"] as const) : []),
      { key: "leave", label: "Leave it without a type", disabled: off, onSelect: () => void leave(item) },
    ];
    return (
      <div className="web-inbox-strip" data-strip="sort">
        {stripWords(
          words ? (
            <span className="web-inbox-strip-text" title={suggestionWhy(item.suggestion!)}>
              {words.lead} <strong>{words.type}</strong>
            </span>
          ) : (
            <span className="web-inbox-strip-text is-quiet">No type yet</span>
          ),
        )}
        <span className="web-inbox-strip-actions">
          {rowMenu({
            label: words ? `Change the type for ${name}` : `Choose a type for ${name}`,
            className: `web-btn web-inbox-btn${words ? "" : " is-main"}`,
            wrapClassName: words ? secondary : "",
            content: words ? "Change" : "Choose type",
            items: menu,
          })}
          {words && (
            <button type="button" className="web-btn primary-soft web-inbox-btn is-main" disabled={off} onClick={() => void file(item, item.suggestion!.type)}>
              File it
            </button>
          )}
          {words && more(`Change the type for ${name}`, menu)}
        </span>
      </div>
    );
  };

  const reviewStripOf = (item: NeedsReviewItem) => {
    const strip = reviewStrip(item, now);
    const off = busy !== null;
    const open = (
      <button type="button" className="web-btn web-inbox-btn" onClick={() => onOpen(item)}>
        Open
      </button>
    );
    if (strip.kind === "waiting") {
      if (confirming === item.docId) {
        return (
          <div className="web-inbox-strip is-waiting is-confirming" data-strip="confirm" role="group" aria-label="Approve and publish">
            <span className="web-inbox-strip-text">Publish this version?</span>
            <span className="web-inbox-strip-actions">
              <button type="button" className="web-btn web-inbox-btn" disabled={off} onClick={() => setConfirming(null)}>
                Cancel
              </button>
              <button type="button" className="web-btn primary-soft web-inbox-btn is-main" disabled={off} autoFocus onClick={() => void approve(item)}>
                Publish
              </button>
            </span>
          </div>
        );
      }
      return (
        <div className="web-inbox-strip is-waiting" data-strip="waiting">
          {stripWords(
            <span className="web-inbox-strip-text">
              <span className="web-inbox-dot" aria-hidden="true" />
              Waiting on you
            </span>,
          )}
          <span className="web-inbox-strip-actions">
            {quiet ? (
              <button type="button" className="web-btn web-inbox-btn is-secondary" onClick={() => onOpen(item)}>
                Open
              </button>
            ) : (
              open
            )}
            {strip.stillAccurate ? (
              <button type="button" className="web-btn primary-soft web-inbox-btn is-main" disabled={off} onClick={() => void check(item, { action: "still_accurate" })}>
                Still accurate
              </button>
            ) : (
              <button type="button" className="web-btn primary-soft web-inbox-btn is-main" disabled={off} onClick={() => setConfirming(item.docId)}>
                Approve and publish
              </button>
            )}
          </span>
        </div>
      );
    }
    if (strip.kind === "in_review") {
      return (
        <div className="web-inbox-strip" data-strip="in_review">
          {stripWords(
            <span className="web-inbox-strip-text">
              <span className="web-review-pill is-in_review">In review</span>
            </span>,
          )}
          <span className="web-inbox-strip-actions">{open}</span>
        </div>
      );
    }
    const name = rowTitle({ kind: "review", key: "", item });
    const snoozeItems: MenuEntry[] = SNOOZE_DAYS.map((d) => ({
      key: `snooze:${d}`,
      label: `Snooze ${d} days`,
      disabled: off,
      onSelect: () => void check(item, { action: "snooze", days: d }),
    }));
    return (
      <div className="web-inbox-strip" data-strip="check">
        {stripWords(
          <span className="web-inbox-strip-text">
            <span className={`web-review-pill is-${strip.pill.tone}`}>{strip.pill.label}</span>
          </span>,
        )}
        <span className="web-inbox-strip-actions">
          {rowMenu({
            label: `Snooze ${name}`,
            className: "web-btn web-inbox-btn",
            wrapClassName: secondary,
            content: (
              <>
                Snooze
                <span className="web-inbox-caret">{ICON.caret}</span>
              </>
            ),
            items: snoozeItems,
          })}
          <button type="button" className="web-btn primary-soft web-inbox-btn is-main" disabled={off} onClick={() => void check(item, { action: "still_accurate" })}>
            Still accurate
          </button>
          {more(`Snooze ${name}`, snoozeItems)}
        </span>
      </div>
    );
  };

  /** A quiet row: name and time, one reason line, then its actions (shown on the row in hand). */
  const quietRow = (r: InboxRow) => {
    const id = rowDocId(r);
    const on = selectedDocId === id;
    // The row keeps its actions in view while it asks to confirm or works, wherever the pointer went.
    const held = confirming === id || busy === id;
    return (
      <li key={r.key} className={`web-inbox-row${on ? " is-selected" : ""}${held ? " is-held" : ""}${busy === id ? " is-busy" : ""}`} data-kind={r.kind}>
        <button type="button" className="web-inbox-open" aria-current={on ? "true" : undefined} title={quietRowTitle(r, now)} onClick={() => onOpen(r.item)}>
          <span className="web-inbox-top">
            <span className="web-inbox-name">{rowTitle(r)}</span>
            <span className="web-inbox-when">{rowWhen(r, now)}</span>
          </span>
          <span className="web-inbox-reason">
            {quietReason(r, now).map((p, i) =>
              p.strong ? <strong key={i}>{p.text}</strong> : p.struck ? <s key={i}>{p.text}</s> : <span key={i}>{p.text}</span>,
            )}
          </span>
        </button>
        {r.kind === "sort" ? sortStrip(r.item) : reviewStripOf(r.item)}
      </li>
    );
  };

  const row = (r: InboxRow) => {
    if (quiet) return quietRow(r);
    const on = selectedDocId === rowDocId(r);
    const title = rowTitle(r);
    const summary = r.kind === "sort" ? r.item.excerpt : reviewSummary(r.item, now);
    const renamed = r.kind === "review" ? inboxRenamed(r.item) : null;
    const by = r.kind === "review" ? reviewByLine(r.item) : null;
    return (
      <li key={r.key} className={`web-inbox-row${on ? " is-selected" : ""}${busy === rowDocId(r) ? " is-busy" : ""}`} data-kind={r.kind}>
        <button type="button" className="web-inbox-open" aria-current={on ? "true" : undefined} onClick={() => onOpen(r.item)}>
          <span className="web-inbox-top">
            <span className="web-inbox-name">{title}</span>
            <span className="web-inbox-when">{rowWhen(r, now)}</span>
          </span>
          {renamed ? (
            <span className="web-inbox-summary web-inbox-renamed">
              {ICON.pencil}
              <span>
                {renamed.who} renamed it from <s>{renamed.from}</s>
              </span>
            </span>
          ) : (
            summary && <span className="web-inbox-summary">{summary}</span>
          )}
          {r.kind === "sort" ? (
            <span className="web-inbox-by">
              {r.item.by.kind === "agent" ? (
                <>
                  <span className="web-inbox-agent">
                    {ICON.sparkle}
                    {r.item.by.name}
                  </span>
                  <span>via MCP</span>
                </>
              ) : (
                "You"
              )}
            </span>
          ) : (
            by && <span className="web-inbox-by">{by}</span>
          )}
        </button>
        {r.kind === "sort" ? sortStrip(r.item) : reviewStripOf(r.item)}
      </li>
    );
  };

  const truncated = (sort.status === "ready" && sort.truncated && tab !== "approve") || (feed.status === "ready" && feed.truncated && tab !== "sort");

  const body = loading ? (
    <p className="web-list-quiet">Loading…</p>
  ) : rows.length === 0 ? (
    <p className="web-list-quiet" role={loadError ? "alert" : undefined}>
      {loadError ?? emptyText(tab, counts)}
    </p>
  ) : (
    <ul className="web-list web-inbox-rows">
      {rows.map(row)}
      {loadError && (
        <li className="web-list-quiet" role="alert">
          {loadError}
        </li>
      )}
      {truncated && <li className="web-list-quiet">Showing the first {rows.length}. Clear some to see the rest.</li>}
    </ul>
  );

  const pickTab = (t: InboxTab) => {
    setTab(t);
    setConfirming(null);
  };
  // The quiet column's tabs: one stop for Tab, the arrow keys move between them (and show that tab).
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const onTabKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const next = inboxTabStep(tab, e.key);
    if (!next) return;
    e.preventDefault();
    pickTab(next);
    tabsRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  };
  const tabs = quiet ? (
    <div ref={tabsRef} className="web-inbox-tabs" role="tablist" aria-label="Show" onKeyDown={onTabKey}>
      {INBOX_TABS.map((t) => (
        <button
          key={t.tab}
          type="button"
          role="tab"
          id={`${panelId}-${t.tab}`}
          data-tab={t.tab}
          aria-selected={tab === t.tab}
          aria-controls={panelId}
          tabIndex={tab === t.tab ? 0 : -1}
          className={`web-review-chip web-inbox-tab${tab === t.tab ? " is-active" : ""}`}
          onClick={() => pickTab(t.tab)}
        >
          {t.label} {!loading && <span className="web-inbox-tab-count">{counts[t.tab]}</span>}
        </button>
      ))}
    </div>
  ) : (
    <div className="web-review-chips web-inbox-chips" role="group" aria-label="Show">
      {INBOX_TABS.map((t) => (
        <button
          key={t.tab}
          type="button"
          aria-pressed={tab === t.tab}
          className={`web-review-chip${tab === t.tab ? " is-active" : ""}`}
          onClick={() => pickTab(t.tab)}
        >
          {t.label} {!loading && <span>{counts[t.tab]}</span>}
        </button>
      ))}
    </div>
  );

  // Below 700 px, over an open page (picked option 3, "Peek sheet"): a modal bottom sheet. Focus starts
  // on its chosen tab, Tab and Shift+Tab go round inside it (the drawer's trap), Escape closes it
  // wherever focus is (a menu inside takes its own Escape first), and focus goes back after.
  const sheetRef = useRef<HTMLElement | null>(null);
  const sheetOpen = !!sheet;
  const closeSheet = useRef<(() => void) | null>(null);
  closeSheet.current = sheet?.onClose ?? null;
  useEffect(() => {
    if (!sheetOpen) return;
    const back = document.activeElement as HTMLElement | null;
    sheetRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      const root = sheetRef.current;
      if (!root || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeSheet.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      const items = tabStops(root);
      const target = trapTabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, e.shiftKey);
      if (target === null) return;
      e.preventDefault();
      items[target].focus();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      // Opened from the sidebar's sheet, which has closed: focus goes to the button that opens it again.
      const shown = !!back && back !== document.body && back.isConnected && back.getClientRects().length > 0;
      (shown ? back : document.querySelector<HTMLElement>(".web-topbar .web-sheet-open"))?.focus?.();
    };
  }, [sheetOpen]);

  return (
    <section
      ref={sheetRef}
      className={`web-list-col web-inbox-col${sheet ? " is-sheet" : ""}`}
      aria-label="Inbox"
      {...(sheet ? { role: "dialog", "aria-modal": true } : {})}
    >
      {sheet && (
        <button type="button" className="web-inbox-handle" aria-label="Close Inbox" onClick={sheet.onClose}>
          <span aria-hidden="true" />
        </button>
      )}
      <header className="web-list-head">
        <button type="button" className="web-icon-btn web-list-menu" aria-label="Open sidebar" onClick={onOpenSidebar}>
          {ICON.menu}
        </button>
        {spaceName ? (
          <div className="web-list-heading">
            <h2>Inbox</h2>
            <span className="web-list-count" title={spaceName}>
              {spaceName}
              {!loading && ` · ${counts.all.toLocaleString("en-US")}`}
            </span>
          </div>
        ) : (
          <>
            <h2>Inbox</h2>
            {!loading && <span className="web-list-count">{counts.all.toLocaleString("en-US")}</span>}
          </>
        )}
        {onClose && (
          <span className="web-list-tools">
            <button type="button" className="web-icon-btn" aria-label="Close Inbox" onClick={onClose}>
              {ICON.close}
            </button>
          </span>
        )}
      </header>
      {tabs}
      {quiet ? (
        <div className="web-inbox-panel" id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${tab}`}>
          {body}
        </div>
      ) : (
        body
      )}
    </section>
  );
}
