import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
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
  typeChoices,
  typeShown,
  withoutSort,
  withType,
} from "./inboxModel";
import { reviewErrorText, SNOOZE_DAYS } from "./reviewModel";
import { inboxRenamed } from "./renameReviewModel";
import { useQuietList } from "./NoteListColumn";
import { useMascotTheme } from "./HelperPrefs";
import { useRailPhone } from "./sidebarRail";
import { cycleTabTarget, tabStops } from "./drawer";
import {
  activationOf,
  confirmLabel,
  doneReason,
  doneWord,
  inHand,
  NOTHING_IN_HAND,
  phoneActions,
  phoneInbox,
  pickedWrite,
  placeSettled,
  pressGate,
  rowWrites,
  settlesHere,
  type Done,
  type InHandEvent,
  type RowsInHand,
  type SettledPlace,
} from "./inboxPhoneModel";
import { watchUnderFinger, type UnderFinger } from "./inboxUnderFinger";

// The Inbox (picked option A): one list in the middle column with three chips.
// "To sort" is this person's new pages with no type, each with a suggested
// type and one click to file it. "To approve" is what waits on their approval
// or their check. The page itself opens beside the list.

/** Whether the phone Inbox is drawn (Serenity, 700 px and under), kept current as the theme or the width changes. */
export function usePhoneInbox(): boolean {
  return phoneInbox(useMascotTheme().preset, useRailPhone());
}

/**
 * A row that was written, kept where it was and drawn as done (`inboxPhoneModel.ts placeSettled`): `open`, its choices
 * were open then (drawn as they were); `height`, what it measured then, kept until the list is drawn anew.
 */
type Settled = SettledPlace & { row: InboxRow; done: Done; open: boolean; pick: string | null; height: number };

/** Publish takes the focus when its question opens, so an Enter still held from opening it must not confirm it. */
function ignoreHeldEnter(e: KeyboardEvent) {
  if (e.repeat && e.key === "Enter") e.preventDefault();
}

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

/** The button a press began on or a click landed on, for the 400 ms rule's "same thing" (identity); null off any. */
const buttonOf = (target: EventTarget | null): Element | null => (target instanceof Element ? target.closest("button") : null);
/**
 * Whether that button could act when the press began: not disabled (another write of the same kind in flight), not
 * marked so for assistive technology, and not inside an inert part (a busy or written row's words). Review round 12.
 */
const canAct = (button: Element | null): boolean =>
  !!button && !(button as HTMLButtonElement).disabled && button.getAttribute("aria-disabled") !== "true" && !button.closest("[inert]");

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
  resetKey = "",
  shown = true,
  covered = false,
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
  /** On a phone in Serenity over an open page: drawn as a bottom sheet; `onClose` puts it away. */
  sheet?: { onClose: () => void } | null;
  /**
   * Whether the Inbox is on the screen: false on a phone while an opened page covers it (`WebApp.tsx`, the same
   * condition as the `list-up` class). What is under the finger is watched only while it is (review round 4).
   */
  shown?: boolean;
  /** Changes when the list is drawn anew around it (another page): an open row closes, written rows go. */
  resetKey?: string;
  /** Something modal is over it (Search): an open row closes in place, written rows stay. */
  covered?: boolean;
}) {
  const quiet = useQuietList();
  const phone = usePhoneInbox();
  const panelId = useId();
  const [tab, setTab] = useState<InboxTab>("all");
  /** The row whose "Approve and publish" is asking to be confirmed. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // The quiet row and the plain row are different markup, so crossing 700 px redraws the list. An open
  // "Publish this version?" would come back with Publish focused, so the crossing closes it instead.
  useEffect(() => setConfirming(null), [quiet]);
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

  // ---- The phone Inbox (Serenity, 700 px and under): the row in hand, the 400 ms rule, the rows written ----
  // `inboxPhoneModel.ts` says why each of these exists: no stray tap may write.
  const rootRef = useRef<HTMLElement | null>(null);
  const [hand, setHand] = useState<RowsInHand>(NOTHING_IN_HAND);
  const handRef = useRef(hand);
  handRef.current = hand;
  /**
   * A press that begins under 400 ms after what is under it changed writes nothing (`pressGate`). One clock:
   * `performance.now`. What changed is observed, never listed: the watcher below stamps it.
   */
  const gate = useMemo(() => pressGate(() => performance.now()), []);
  const go = (ev: InHandEvent) => setHand((h) => inHand(h, ev));
  /** Whether a row's write button acts on this click (a key's, `.click()`'s, or a press's own; `clickOfPress`). */
  const writes = (key: string, click: MouseEvent) => rowWrites(handRef.current, key) && gate.acts({ ...activationOf(click), target: buttonOf(click.target) });
  const [settled, setSettled] = useState<Settled[]>([]);
  /** Counts the times the list was drawn anew, so a write that finishes later knows its list is gone. */
  const view = useRef(0);
  const liveByKey = useMemo(() => new Map(rows.map((r) => [r.key, r])), [rows]);
  const settledByKey = useMemo(() => new Map(settled.map((s) => [s.key, s])), [settled]);
  const shownKeys = useMemo(() => (phone ? placeSettled([...liveByKey.keys()], settled) : []), [phone, liveByKey, settled]);
  const shownRef = useRef(shownKeys);
  shownRef.current = shownKeys;
  // A row whose action words change where it stands (a re-read adds a suggestion: "Choose type" becomes "Change ·
  // File it" at the same height) puts a write word where its trigger was, and no row moved: that restarts the 400 ms
  // too. Not the row in hand, whose words change by the person's own taps.
  const wordsRef = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    if (!phone) return void wordsRef.current.clear();
    const words = new Map<string, string>();
    for (const [key, row] of liveByKey) {
      const acts = phoneActions(row, types, Date.now());
      words.set(key, `${acts.trigger ?? ""}|${acts.main?.does ?? ""}`);
    }
    const inHand = handRef.current.open?.key;
    for (const [key, w] of words) {
      const was = wordsRef.current.get(key);
      if (was !== undefined && was !== w && key !== inHand) {
        gate.moved();
        break;
      }
    }
    wordsRef.current = words;
  }, [phone, liveByKey, types, gate]);
  /** The row focus was last in, so a row that leaves the list with focus in it hands focus on. */
  const focusedRow = useRef<string | null>(null);
  // Another tab, page or width, or the sheet opening or closing, draws the list anew under the finger: nothing stays
  // open or written, and a press that begins in the next 400 ms writes nothing.
  useLayoutEffect(() => {
    view.current += 1;
    setHand(NOTHING_IN_HAND);
    setSettled([]);
  }, [tab, phone, resetKey, !!sheet]);
  // The 400 ms rule's clock starts again whenever what a finger would land on changes without the person scrolling:
  // the rows, the Inbox's place on the screen, or what lies over its write words (`inboxUnderFinger.ts`).
  const [listEl, setListEl] = useState<HTMLUListElement | null>(null);
  const underFinger = useRef<UnderFinger | null>(null);
  // Only while the phone Inbox is on the screen: hidden behind an opened page, closed, unmounted or at 701 px and up,
  // no frame callback or observer is left; shown again, it starts over, and starting counts as a move.
  const watching = phone && shown;
  useEffect(() => {
    const root = rootRef.current;
    if (!watching || !listEl || !root) return;
    const watch = watchUnderFinger(root, listEl, gate);
    underFinger.current = watch;
    return () => {
      watch.stop();
      underFinger.current = null;
    };
  }, [watching, listEl, gate]);
  // Search over the list: an open row closes in place, as Escape closes it, and the written rows stay, so the list is
  // where it was when Search goes.
  useLayoutEffect(() => {
    if (covered) go({ type: "close" });
    // `go` is a fresh closure each render; only `covered` decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [covered]);
  // The open row left the list (filed elsewhere, a re-read): its choices close in place, as Escape closes them.
  const openGone = phone && hand.open !== null && !shownKeys.includes(hand.open.key);
  useLayoutEffect(() => {
    if (!openGone || !hand.open) return;
    const key = hand.open.key;
    go({ type: "close" });
    if (focusedRow.current === key && (!document.activeElement || document.activeElement === document.body)) {
      rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openGone, hand.open]);
  /**
   * A row was written: it stays where it is, drawn as done, at the height it has now; but only in the list it was
   * written from, while that list is still on screen (`settlesHere`).
   */
  const settle = (row: InboxRow, done: Done, startedIn: number) => {
    if (!phone || !settlesHere(startedIn, view.current)) return;
    const keys = shownRef.current;
    const i = keys.indexOf(row.key);
    if (i < 0) return;
    const open = handRef.current.open;
    const wasOpen = open?.key === row.key;
    const height = rootRef.current?.querySelector(`[data-key="${CSS.escape(row.key)}"]`)?.getBoundingClientRect().height ?? 0;
    setSettled((s) => [
      ...s.filter((x) => x.key !== row.key),
      { key: row.key, after: i > 0 ? keys[i - 1] : null, index: i, row, done, open: wasOpen, pick: wasOpen && open ? open.pick : null, height },
    ]);
    go({ type: "settle", key: row.key });
  };
  // Choices opened near the bottom of the list scroll into view. That scroll moves the rows too, and the person did
  // not make it, so it starts the 400 ms again (scrolling by the person starts nothing).
  const openKey = hand.open?.key ?? null;
  useEffect(() => {
    const choices = openKey && rootRef.current?.querySelector(`[data-key="${CSS.escape(openKey)}"] .web-inbox-choices`);
    if (!choices) return;
    const top = choices.getBoundingClientRect().top;
    choices.scrollIntoView({ block: "nearest" });
    if (choices.getBoundingClientRect().top !== top) gate.moved();
  }, [openKey, gate]);
  /** Escape closes an open row's choices and gives focus back to its trigger (before the sheet's own Escape). */
  const onPhoneKey = (e: KeyboardEvent) => {
    const open = handRef.current.open;
    if (e.key !== "Escape" || !open) return;
    e.preventDefault();
    go({ type: "close" });
    rootRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(open.key)}"] .web-inbox-act.is-trigger`)?.focus();
  };

  /** One write at a time. `work` is told which drawing of the list it started in (for `settle`). */
  const run = async (docId: string, work: (startedIn: number) => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(docId);
    try {
      await work(view.current);
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  const file = (item: ToSortItem, type: string) =>
    run(item.docId, async (startedIn) => {
      try {
        await api.setNoteProperty(item.docId, "type", type);
      } catch (e) {
        toast(fileErrorText(e), "error");
        return;
      }
      settle({ kind: "sort", key: `s:${item.docId}`, item }, { kind: "file", type }, startedIn);
      hideSorted(item.docId, (l) => withType(l, type));
      toast(`Filed “${rowTitle({ kind: "sort", key: "", item })}” under ${typeShown(type)}.`, "success");
      onFiled(item.docId);
    });

  const leave = (item: ToSortItem) =>
    run(item.docId, async (startedIn) => {
      try {
        await api.setInboxDismissed(item.docId, true);
      } catch (e) {
        toast(fileErrorText(e), "error");
        return;
      }
      settle({ kind: "sort", key: `s:${item.docId}`, item }, { kind: "leave" }, startedIn);
      hideSorted(item.docId);
      toast(`Left “${rowTitle({ kind: "sort", key: "", item })}” without a type.`, "success");
      reloadSort();
    });

  const approve = (item: NeedsReviewItem) =>
    run(item.docId, async (startedIn) => {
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
      settle({ kind: "review", key: `r:${item.docId}`, item }, { kind: "published" }, startedIn);
      removeFromFeed(item.docId);
      toast(`Approved and published “${rowTitle({ kind: "review", key: "", item })}”.`, "success");
      onApproved(item.docId);
      reloadFeed();
    });

  const check = (item: NeedsReviewItem, action: { action: "still_accurate" } | { action: "snooze"; days: number }) =>
    run(item.docId, async (startedIn) => {
      try {
        await api.reviewNote(item.docId, action);
      } catch (e) {
        toast(reviewErrorText(e), "error");
        return;
      }
      settle({ kind: "review", key: `r:${item.docId}`, item }, action.action === "snooze" ? { kind: "snooze", days: action.days } : { kind: "still_accurate" }, startedIn);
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
  // The quiet row's main action is sapphire. Off the quiet column every button is main's.
  const isMain = quiet ? " is-main" : "";
  // A row's menus are main's `MenuButton`; off the quiet column, main's call exactly (no `wrapClassName`, which
  // only the quiet column's hover overlay uses, and no "⋯").
  const rowMenu = (menu: RowMenuProps) => (
    <MenuButton {...menu} wrapClassName={quiet ? menu.wrapClassName : undefined} menuClassName="web-inbox-menu" />
  );
  const more = (label: string, items: readonly MenuEntry[]) =>
    quiet && rowMenu({ label, wrapClassName: "is-more", className: "web-btn web-inbox-btn web-inbox-more", content: ICON.more, items });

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
            className: `web-btn web-inbox-btn${words ? "" : isMain}`,
            wrapClassName: words ? secondary : "",
            content: words ? "Change" : "Choose type",
            items: menu,
          })}
          {words && (
            <button type="button" className={`web-btn primary-soft web-inbox-btn${isMain}`} disabled={off} onClick={() => void file(item, item.suggestion!.type)}>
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
              <button type="button" className={`web-btn primary-soft web-inbox-btn${isMain}`} disabled={off} autoFocus onKeyDown={ignoreHeldEnter} onClick={() => void approve(item)}>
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
              <button type="button" className={`web-btn primary-soft web-inbox-btn${isMain}`} disabled={off} onClick={() => void check(item, { action: "still_accurate" })}>
                Still accurate
              </button>
            ) : (
              <button type="button" className={`web-btn primary-soft web-inbox-btn${isMain}`} disabled={off} onClick={() => setConfirming(item.docId)}>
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
          <button type="button" className={`web-btn primary-soft web-inbox-btn${isMain}`} disabled={off} onClick={() => void check(item, { action: "still_accurate" })}>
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

  /**
   * A phone row (Serenity, 700 px and under; row actions option A, "opens inside the row"): name and time, one
   * reason line, then the action line: the trigger first (it never moves), the write beside it. The trigger opens
   * the row's choices as chips under the line; a chip only selects, and the write is the confirm that then appears
   * beside the trigger. A written row stays, done, at its height.
   */
  const phoneRow = (key: string) => {
    const done = settledByKey.get(key) ?? null;
    const r = done?.row ?? liveByKey.get(key);
    if (!r) return null;
    const id = rowDocId(r);
    const acts = phoneActions(r, types, now);
    const open = done ? done.open : hand.open?.key === key;
    const pick = done ? done.pick : open ? (hand.open?.pick ?? null) : null;
    const on = selectedDocId === id;
    const off = busy !== null;
    // Drawn as the next tap will find it: grey while another row is open, or just after one closed.
    const muted = !rowWrites(hand, key);
    const asking = !done && confirming === id;
    const choicesId = `${panelId}-${id}-choices`;
    // As the phone board draws a row sent for approval: who sent it, not what they said.
    const reason = done ? doneReason(done.done) : open ? [{ text: acts.heading }] : quietReason(r, now, { said: false });
    const writeBtn = (label: string, onWrite: () => void, extra: { autoFocus?: boolean; onKeyDown?: (e: KeyboardEvent) => void } = {}) => (
      <button
        type="button"
        className={`web-inbox-act is-main${muted ? " is-muted" : ""}`}
        disabled={off}
        aria-disabled={muted || undefined}
        {...extra}
        onClick={(e) => {
          if (writes(key, e.nativeEvent)) onWrite();
        }}
      >
        {label}
      </button>
    );
    const main = acts.main;
    const doMain = () => {
      if (!main) return;
      if (main.does === "ask_publish") setConfirming(id);
      else if (main.does === "file" && r.kind === "sort" && r.item.suggestion) void file(r.item, r.item.suggestion.type);
      else if (r.kind === "review") void check(r.item, { action: "still_accurate" });
    };
    const doPick = () => {
      const w = pick ? pickedWrite(pick) : null;
      if (!w) return;
      if (w.kind === "snooze" && r.kind === "review") void check(r.item, { action: "snooze", days: w.days });
      else if (w.kind === "file" && r.kind === "sort") void file(r.item, w.type);
      else if (w.kind === "leave" && r.kind === "sort") void leave(r.item);
    };
    const slot = done ? (
      <span className="web-inbox-done">
        {ICON.check}
        {doneWord(done.done)}
      </span>
    ) : open ? (
      pick && writeBtn(confirmLabel(pick), doPick)
    ) : (
      main && writeBtn(main.label, doMain)
    );
    return (
      <li
        key={key}
        data-key={key}
        data-kind={r.kind}
        className={`web-inbox-row${on ? " is-selected" : ""}${open ? " is-open" : ""}${done ? " is-done" : ""}${busy === id ? " is-busy" : ""}`}
        aria-busy={busy === id || undefined}
        // A written row keeps the height it had when its write landed, so nothing under the finger moves then.
        style={done ? { minHeight: done.height } : undefined}
      >
        <button type="button" className="web-inbox-open" aria-current={on ? "true" : undefined} title={quietRowTitle(r, now)} onClick={() => onOpen(r.item)}>
          <span className="web-inbox-top">
            <span className="web-inbox-name">{rowTitle(r)}</span>
            <span className="web-inbox-when">{rowWhen(r, now)}</span>
          </span>
          <span className="web-inbox-reason">
            {reason.map((p, i) => (p.strong ? <strong key={i}>{p.text}</strong> : p.struck ? <s key={i}>{p.text}</s> : <span key={i}>{p.text}</span>))}
          </span>
        </button>
        {(acts.trigger || acts.main) && (
          // A written row's words are done; a row whose write is on its way takes no tap until it lands.
          <div className="web-inbox-hand" inert={done || busy === id ? true : undefined}>
            <div className="web-inbox-acts">
              {asking ? (
                <>
                  <span className="web-inbox-ask">Publish this version?</span>
                  <span className="web-inbox-ask-btns">
                    <button type="button" className="web-inbox-act" disabled={off} onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                    {writeBtn("Publish", () => r.kind === "review" && void approve(r.item), { autoFocus: true, onKeyDown: ignoreHeldEnter })}
                  </span>
                </>
              ) : (
                <>
                  {acts.trigger && (
                    <button
                      type="button"
                      className={`web-inbox-act is-trigger${acts.main ? "" : " is-main"}`}
                      aria-expanded={open}
                      aria-controls={open ? choicesId : undefined}
                      onClick={() => {
                        setConfirming(null);
                        go({ type: "toggle", key });
                      }}
                    >
                      {acts.trigger}
                      <span className="web-inbox-caret">{ICON.caret}</span>
                    </button>
                  )}
                  {slot}
                </>
              )}
            </div>
            {open && (
              <div id={choicesId} className="web-inbox-choices" role="group" aria-label={acts.heading.replace("…", "")}>
                {acts.choices.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    className={`web-inbox-choice${c.quiet ? " is-quiet" : ""}`}
                    aria-pressed={pick === c.value}
                    disabled={off}
                    onClick={() => go({ type: "pick", key, value: c.value })}
                  >
                    <span>{c.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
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
  ) : (phone ? shownKeys : rows).length === 0 ? (
    <p className="web-list-quiet" role={loadError ? "alert" : undefined}>
      {loadError ?? emptyText(tab, counts)}
    </p>
  ) : (
    <ul ref={phone ? setListEl : undefined} className="web-list web-inbox-rows">
      {phone ? shownKeys.map(phoneRow) : rows.map(row)}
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
  const tabs = quiet || phone ? (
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

  // On a phone over an open page (picked option 3, "Peek sheet"): a modal bottom sheet. Focus starts on its
  // chosen tab, Tab and Shift+Tab go round inside it (the drawer's trap), Escape closes it wherever focus is
  // (an open row takes its own Escape first), and focus goes back after.
  const sheetOpen = !!sheet;
  const closeSheet = useRef<(() => void) | null>(null);
  closeSheet.current = sheet?.onClose ?? null;
  useEffect(() => {
    if (!sheetOpen) return;
    const back = document.activeElement as HTMLElement | null;
    rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      const root = rootRef.current;
      if (!root || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        closeSheet.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      // Tab goes round the sheet and, while a toast shows over it, that toast's Dismiss after the sheet's last stop:
      // the one thing outside the sheet a keyboard may need while it is open (review round 4).
      const toasts = document.querySelector<HTMLElement>(".toast-viewport");
      const items = [...tabStops(root), ...(toasts ? tabStops(toasts) : [])];
      const target = cycleTabTarget(items.indexOf(document.activeElement as HTMLElement), items.length, e.shiftKey);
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
      ref={rootRef}
      className={`web-list-col web-inbox-col${phone ? " is-phone" : ""}${sheet ? " is-sheet" : ""}`}
      aria-label="Inbox"
      {...(sheet ? { role: "dialog", "aria-modal": true } : {})}
      // The 400 ms rule's inputs: when a pointer press begins (after one more look at what is under it), and that a
      // key or a finished click leaves none under way.
      onPointerDownCapture={
        phone
          ? (e) => {
              underFinger.current?.flush();
              // When the press began, by its own event time: a busy page runs this handler late (review round 5).
              // What it began on counts only if that row's words could write then: a word muted by another row's
              // open choices stays unable to write for this press, whatever happens while it is held (review round 11).
              const on = buttonOf(e.target);
              const row = on?.closest<HTMLElement>(".web-inbox-row")?.dataset.key;
              gate.pressed(e.nativeEvent.timeStamp, { id: e.pointerId, button: e.button }, [e.clientX, e.clientY], row !== undefined && rowWrites(handRef.current, row) && canAct(on) ? on : null);
            }
          : undefined
      }
      // Each press ends alone (review round 7): a second pointer's cancel or click must not end the first's.
      onPointerCancelCapture={phone ? (e) => gate.ended(e.pointerId) : undefined}
      onClick={
        phone
          ? (e) => {
              const click = activationOf(e.nativeEvent);
              if (click.detail > 0) gate.ended(click.pointerId);
            }
          : undefined
      }
      onKeyDown={phone ? onPhoneKey : undefined}
      onFocusCapture={
        phone
          ? (e) => {
              focusedRow.current = (e.target as Element).closest<HTMLElement>(".web-inbox-row")?.dataset.key ?? null;
            }
          : undefined
      }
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
      {quiet || phone ? (
        <div className="web-inbox-panel" id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${tab}`}>
          {body}
        </div>
      ) : (
        body
      )}
    </section>
  );
}
