// The note's Verification (picked option A): a "Verified · <date>" badge in the
// byline, and one setup window the badge or the rail's shield opens. Below
// 700 px the window is a bottom sheet (web.css). Every decision is in the pure
// verificationModel.ts; this file only wires it to the API and the DOM.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ApiClient } from "../lib/api";
import type { NoteApprovalStatus } from "../lib/approval/approvalCard";
import type { OrgGroup } from "../lib/featureTypes";
import type {
  LifecycleAction,
  NoteVerification,
} from "../lib/verificationTypes";
import { sha256Text } from "../lib/workflows/packages/bytes";
import type { LiveEditHandle } from "./LiveNote";
import { colorForUser, textOn } from "../lib/presence/color";
import { ICON } from "./WebChrome";
import { renamedBar } from "./renameReviewModel";
import {
  badgeFor,
  bylineAuthor,
  editConfirmText,
  verifiedTooltip,
  type LockUi,
  bannerFor,
  canNameVerifiers,
  confirmKind,
  inheritedVerifiersText,
  initialDraft,
  initials,
  lifecycleActions,
  MODE_HINT,
  MODE_LABEL,
  nextDueText,
  pickOptions,
  planSave,
  primaryLabel,
  reviewedLabel,
  ruleLockReason,
  verificationErrorText,
  PAGE_NOT_LOADED,
  verifierKey,
  verifierLockReason,
  verifierName,
  type Draft,
} from "./verificationModel";

/** A shield with a tick: "verified". (The rail's plain shield is Access.) */
export const SHIELD_CHECK = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />
    <path d="M9 12l2 2 4-4" />
  </svg>
);
const CYCLE = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M20 11a8 8 0 0 0-14.5-4.5L4 8" />
    <path d="M4 4v4h4" />
    <path d="M4 13a8 8 0 0 0 14.5 4.5L20 16" />
    <path d="M20 20v-4h-4" />
  </svg>
);
const CHECKBOX = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="4" y="4" width="16" height="16" rx="3" />
    <path d="M8.5 12l2.5 2.5 4.5-5" />
  </svg>
);
const INHERIT = (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M6 4v9a3 3 0 0 0 3 3h9" />
    <path d="M15 13l3 3-3 3" />
  </svg>
);

export type VerificationState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      view: NoteVerification;
      approval: NoteApprovalStatus | null;
    };

/** The open note's verification and approval, re-read on `reload` (only the newest answer lands). */
export function useNoteVerification(api: ApiClient, docId: string | null) {
  const [state, setState] = useState<{
    docId: string;
    value: VerificationState;
  } | null>(null);
  const seq = useRef(0);
  // True from `refresh()` until its answer lands: the setup window waits for it, while the byline
  // keeps showing the last answer.
  const [refreshing, setRefreshing] = useState(false);
  const reload = useCallback(() => {
    if (!docId) return;
    const mine = ++seq.current;
    const land = (value: VerificationState) => {
      if (mine !== seq.current) return;
      setState({ docId, value });
      setRefreshing(false);
    };
    Promise.all([
      api.getNoteVerification(docId),
      api.getNoteApproval(docId).catch(() => null),
    ]).then(
      ([view, approval]) => land({ status: "ready", view, approval }),
      (e) => land({ status: "error", message: verificationErrorText(e) }),
    );
  }, [api, docId]);
  const refresh = useCallback(() => {
    if (!docId) return;
    setRefreshing(true);
    reload();
  }, [docId, reload]);
  useEffect(() => reload(), [reload]);
  // Someone else may request a review, approve or retire the note while it stays open here:
  // re-read whenever the tab comes back into view (opening the window re-reads too).
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisible = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [reload]);
  const value: VerificationState =
    state && state.docId === docId ? state.value : { status: "loading" };
  const set = useCallback(
    (view: NoteVerification) => {
      if (!docId) return;
      setState((s) => ({
        docId,
        value: {
          status: "ready",
          view,
          approval:
            s?.docId === docId && s.value.status === "ready"
              ? s.value.approval
              : null,
        },
      }));
    },
    [docId],
  );
  return { state: value, reload, refresh, refreshing, set };
}

/** A filled shield with a tick: the byline's blue "Verified" (picked option A, docs/design/verified-lock/). */
export const SHIELD_FILLED = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M12 2.5l7.5 3.2v6c0 4.8-3.2 8.2-7.5 9.8-4.3-1.6-7.5-5-7.5-9.8v-6z"
      fill="currentColor"
    />
    <path
      d="M8.6 12.1l2.3 2.3 4.6-4.7"
      fill="none"
      stroke="var(--bg-surface, #fff)"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * The byline under the title: the author (initials on their registry colour,
 * "By <name>"), then the page's state. Verified is a blue shield and the word,
 * no box, with a tooltip (when, by whom, next check); any other state is a
 * soft tinted chip. Either opens the setup window. Nothing when no rule applies.
 */
export function VerificationByline({
  state,
  onOpen,
}: {
  state: VerificationState;
  onOpen: () => void;
}) {
  const tipId = useId();
  if (state.status !== "ready") return null;
  const now = Date.now();
  const badge = badgeFor(state.view, state.approval, now);
  if (!badge) return null;
  const author = bylineAuthor(state.view);
  const tip =
    badge.tone === "verified"
      ? verifiedTooltip(state.view, state.approval, now)
      : null;
  const renamed = renamedBar(state.view.lifecycle);
  return (
    <>
      <div className="web-note-byline web-verify-byline">
        {author && (
          <>
            <span
              className="web-verify-avatar"
              style={{
                background: colorForUser(author.id),
                color: textOn(colorForUser(author.id)),
              }}
              aria-hidden="true"
            >
              {author.initials}
            </span>
            <span className="web-verify-by">By {author.name}</span>
            <span className="web-verify-sep" aria-hidden="true">
              ·
            </span>
          </>
        )}
        {badge.tone === "verified" ? (
          <span className="web-verify-mark-wrap">
            <button
              type="button"
              className="web-verify-mark"
              onClick={onOpen}
              aria-haspopup="dialog"
              aria-describedby={tip ? tipId : undefined}
            >
              {SHIELD_FILLED}
              <span>Verified</span>
            </button>
            {tip && (
              <span className="web-verify-tip" role="tooltip" id={tipId}>
                <strong>{tip.title}</strong>
                {tip.detail && <span>{tip.detail}</span>}
                <span>{tip.hint}</span>
              </span>
            )}
          </span>
        ) : (
          <button
            type="button"
            className={`web-verify-badge is-${badge.tone}`}
            onClick={onOpen}
            aria-haspopup="dialog"
            title="How this page stays accurate"
          >
            {SHIELD_CHECK}
            <span>{badge.label}</span>
          </button>
        )}
      </div>
      {renamed && (
        <p className="web-verify-renamed">
          <span className="web-verify-renamed-icon" aria-hidden="true">
            {ICON.pencil}
          </span>
          <span>
            Renamed from <strong>{renamed.from}</strong>
            {renamed.day ? ` on ${renamed.day}` : ""}.
          </span>
        </p>
      )}
    </>
  );
}

/**
 * The top bar's Edit / Done for a verified page (`verifiedLockUi`). Edit opens
 * a small confirm (a bottom sheet below 700 px); "Edit page" tells the server
 * (`POST …/verification/edit`) and unlocks the editor for this person. Cancel,
 * Esc or a click outside closes it and nothing changes. Done locks the view
 * again; once an edit has sent the page back to review it is not locked anyway.
 */
export function VerifiedEditControl({
  view,
  ui,
  onConfirm,
  onDone,
}: {
  view: NoteVerification | null;
  ui: LockUi;
  onConfirm: () => Promise<void>;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const close = useCallback(() => {
    setOpen(false);
    setError(null);
    buttonRef.current?.focus();
  }, []);
  useEffect(() => {
    if (ui.button !== "edit") setOpen(false);
  }, [ui.button]);
  useEffect(() => {
    if (!open) return;
    primaryRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || buttonRef.current?.contains(t)) return;
      close();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open, close]);
  if (ui.button === null) return null;
  if (ui.button === "done") {
    return (
      <button
        type="button"
        className="web-btn web-verify-done"
        onClick={onDone}
      >
        Done
      </button>
    );
  }
  const text = editConfirmText(view);
  const toggle = () => {
    if (open) return close();
    const r = buttonRef.current?.getBoundingClientRect();
    setAt(
      r
        ? { top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) }
        : null,
    );
    setError(null);
    setOpen(true);
  };
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      setOpen(false);
    } catch (e) {
      setError(verificationErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`web-btn web-verify-edit${open ? " is-open" : ""}`}
        aria-label="Edit"
        title="Edit this verified page"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggle}
      >
        {ICON.pencil}
        <span>Edit</span>
      </button>
      {open &&
        createPortal(
          <>
            <div className="web-verify-edit-scrim" aria-hidden="true" />
            <div
              ref={popRef}
              className="web-verify-edit-pop"
              role="dialog"
              aria-modal="false"
              aria-labelledby={titleId}
              aria-describedby={bodyId}
              style={at ? { top: at.top, right: at.right } : undefined}
            >
              <p className="web-verify-edit-title" id={titleId}>
                {SHIELD_FILLED}
                {text.title}
              </p>
              <p className="web-verify-edit-body" id={bodyId}>
                {text.body}
              </p>
              {error && (
                <p className="web-verify-edit-error" role="alert">
                  {error}
                </p>
              )}
              <div className="web-verify-edit-actions">
                <button
                  type="button"
                  className="web-btn"
                  onClick={close}
                  disabled={busy}
                >
                  Cancel
                </button>
                <button
                  ref={primaryRef}
                  type="button"
                  className="web-btn web-verify-edit-go"
                  onClick={() => void confirm()}
                  disabled={busy}
                >
                  {busy ? "Opening…" : "Edit page"}
                </button>
              </div>
            </div>
          </>,
          document.body,
        )}
    </>
  );
}

interface Member {
  userId: string;
  name: string;
  email: string;
}

export function VerificationDialog({
  api,
  orgId,
  docId,
  knownTypes,
  state,
  editHandle,
  onView,
  onChanged,
  onClose,
}: {
  api: ApiClient;
  orgId: string;
  docId: string;
  /** The vault's own spelling of note types ("Policies"). */
  knownTypes: readonly string[];
  state: VerificationState;
  editHandle: { current: LiveEditHandle | null };
  /** A fresh view from a PUT or lifecycle answer. */
  onView: (view: NoteVerification) => void;
  /** Anything that may move the badge or the Needs review feed. */
  onChanged: () => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const view = state.status === "ready" ? state.view : null;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  const [people, setPeople] = useState<{
    members: Member[];
    groups: OrgGroup[];
  } | null>(null);
  const naming = !!view && canNameVerifiers(view);

  useEffect(() => {
    if (view && draft === null) setDraft(initialDraft(view));
  }, [view, draft]);

  useEffect(() => {
    if (!naming) return;
    let cancelled = false;
    Promise.all([
      api.listMembers(orgId),
      api.listOrgGroups(orgId).catch(() => [] as OrgGroup[]),
    ]).then(
      ([members, groups]) =>
        !cancelled &&
        setPeople({
          members: members.map((m) => ({
            userId: m.userId,
            name: m.user?.name ?? "",
            email: m.user?.email ?? "",
          })),
          groups,
        }),
      () => !cancelled && setPeople({ members: [], groups: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, naming]);

  // Escape closes (the picker first); focus starts inside and goes back on close.
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    panelRef.current
      ?.querySelector<HTMLElement>("[data-autofocus], button")
      ?.focus();
    return () => back?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (picking) setPicking(false);
      else onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const options = useMemo(
    () =>
      people && draft
        ? pickOptions(
            people.members,
            people.groups,
            draft.verifiers,
            query,
          ).slice(0, 8)
        : [],
    [people, draft, query],
  );

  const patch = (p: Partial<Draft>) => {
    setError(null);
    setDraft((d) => (d ? { ...d, ...p } : d));
  };

  const useDefault = async () => {
    if (!view) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.putNoteVerification(docId, null);
      onView(next);
      setDraft({ ...initialDraft(next), reviewed: draft?.reviewed ?? false });
      onChanged();
    } catch (e) {
      setError(verificationErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const lifecycle = async (action: LifecycleAction) => {
    setBusy(true);
    setError(null);
    try {
      onView(await api.noteLifecycle(docId, action));
      onChanged();
    } catch (e) {
      setError(verificationErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!view || !draft) return;
    const r = planSave(view, draft);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (r.plan.rule !== undefined)
        onView(await api.putNoteVerification(docId, r.plan.rule));
      if (r.plan.confirm === "approve") {
        // Approve exactly the text on screen. With no loaded view of this note there is nothing the
        // person has seen, so refuse rather than approve whatever the server holds now.
        const h = editHandle.current;
        if (!h || h.docId !== docId) throw PAGE_NOT_LOADED;
        await api.approveNote(docId, await sha256Text(h.text()));
      } else if (r.plan.confirm === "still_accurate") {
        await api.reviewNote(docId, { action: "still_accurate" });
      }
      onChanged();
      onClose();
    } catch (e) {
      setError(verificationErrorText(e));
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  let body: ReactNode;
  if (state.status === "loading" || (view && !draft))
    body = <p className="web-verify-quiet">Loading…</p>;
  else if (state.status === "error")
    body = <p className="web-verify-quiet">{state.message}</p>;
  else if (view && draft) {
    const banner = view.governed ? bannerFor(view, knownTypes) : null;
    const lock = ruleLockReason(view);
    const vLock = verifierLockReason(view);
    const confirm = confirmKind(view, draft.mode);
    const due = nextDueText(view, draft, Date.now());
    const actions = lifecycleActions(view, view.canVerify);
    body = (
      <>
        {banner && (
          <div className="web-verify-banner">
            {INHERIT}
            <span>{banner.text}</span>
            {banner.action && (
              <button
                type="button"
                className="web-link-btn"
                disabled={busy}
                onClick={() => void useDefault()}
              >
                {banner.action}
              </button>
            )}
          </div>
        )}
        {lock && <p className="web-verify-lock">{lock}</p>}
        <div
          className="web-verify-modes"
          role="radiogroup"
          aria-label="How this page stays accurate"
        >
          {(["recurring", "approval"] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={draft.mode === m}
              className={`web-verify-mode${draft.mode === m ? " is-on" : ""}`}
              disabled={busy || !!lock}
              data-autofocus={draft.mode === m ? "" : undefined}
              onClick={() =>
                patch({
                  mode: m,
                  amount:
                    m === "recurring" && draft.amount === ""
                      ? "90"
                      : draft.amount,
                })
              }
            >
              <strong>
                {m === "recurring" ? CYCLE : CHECKBOX}
                {MODE_LABEL[m]}
              </strong>
              <span>{MODE_HINT[m]}</span>
            </button>
          ))}
        </div>

        <div className="web-verify-label" id={`${titleId}-v`}>
          Verifiers
        </div>
        <ul className="web-verify-people" aria-labelledby={`${titleId}-v`}>
          {draft.verifiers.map((v) => (
            <li key={verifierKey(v)}>
              <span
                className={`web-verify-avatar is-${v.kind}`}
                aria-hidden="true"
              >
                {initials(verifierName(v))}
              </span>
              <span className="web-verify-who">
                <span>{verifierName(v)}</span>
                {v.detail && (
                  <small>
                    {v.kind === "group" && !v.detail.includes("·")
                      ? `Group · ${v.detail}`
                      : v.detail}
                  </small>
                )}
              </span>
              {naming && (
                <button
                  type="button"
                  className="web-icon-btn"
                  aria-label={`Remove ${verifierName(v)}`}
                  disabled={busy}
                  onClick={() =>
                    patch({
                      verifiers: draft.verifiers.filter(
                        (x) => verifierKey(x) !== verifierKey(v),
                      ),
                    })
                  }
                >
                  {ICON.close}
                </button>
              )}
            </li>
          ))}
          {draft.verifiers.length === 0 && (
            <li className="web-verify-inherited">
              {inheritedVerifiersText(view, people?.groups ?? [])}
            </li>
          )}
        </ul>
        {naming ? (
          <div className="web-verify-pick">
            <input
              type="text"
              role="combobox"
              aria-expanded={picking && options.length > 0}
              aria-controls={`${titleId}-pick`}
              aria-label="Add a person or group"
              placeholder="Add a person or group"
              value={query}
              disabled={busy || draft.verifiers.length >= 20}
              onFocus={() => setPicking(true)}
              onChange={(e) => {
                setQuery(e.target.value);
                setPicking(true);
              }}
            />
            <span className="web-verify-pick-caret" aria-hidden="true">
              {ICON.caret}
            </span>
            {picking && (
              <ul
                className="web-verify-options"
                id={`${titleId}-pick`}
                role="listbox"
                aria-label="People and groups"
              >
                {people === null ? (
                  <li className="web-verify-quiet">Loading…</li>
                ) : options.length === 0 ? (
                  <li className="web-verify-quiet">
                    {query ? "No one matches." : "Everyone is already listed."}
                  </li>
                ) : (
                  options.map((o) => (
                    <li
                      key={verifierKey(o.verifier)}
                      role="option"
                      aria-selected={false}
                    >
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          patch({
                            verifiers: [...draft.verifiers, o.verifier],
                          });
                          setQuery("");
                          setPicking(false);
                        }}
                      >
                        <span
                          className={`web-verify-avatar is-${o.verifier.kind}`}
                          aria-hidden="true"
                        >
                          {initials(o.label)}
                        </span>
                        <span className="web-verify-who">
                          <span>{o.label}</span>
                          <small>{o.detail}</small>
                        </span>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            )}
          </div>
        ) : (
          vLock && <p className="web-verify-note">{vLock}</p>
        )}

        <div className="web-verify-label">Check every</div>
        <div className="web-verify-every">
          <input
            type="text"
            inputMode="numeric"
            aria-label="Check every"
            value={draft.amount}
            placeholder={draft.mode === "approval" ? "–" : ""}
            disabled={busy || !!lock}
            onChange={(e) => patch({ amount: e.target.value })}
          />
          <select
            aria-label="Unit"
            value={draft.unit}
            disabled={busy || !!lock}
            onChange={(e) => patch({ unit: e.target.value as Draft["unit"] })}
          >
            <option value="days">days</option>
            <option value="months">months</option>
          </select>
          {due && <span className="web-verify-due">{due}</span>}
        </div>

        <label
          className={`web-verify-confirm${confirm === null ? " is-off" : ""}`}
        >
          <input
            type="checkbox"
            checked={draft.reviewed}
            disabled={busy || confirm === null}
            onChange={(e) => patch({ reviewed: e.target.checked })}
          />
          <span>{reviewedLabel(view, draft.mode)}</span>
        </label>
        {confirm === null && (
          <p className="web-verify-note">
            You can read this page but can't confirm it. Ask someone who can
            edit it.
          </p>
        )}
        {error && (
          <p className="web-verify-error" role="alert">
            {error}
          </p>
        )}
        <footer className="web-verify-foot">
          <span className="web-verify-life">
            {actions.map((a) => (
              <button
                key={a.action}
                type="button"
                className="web-link-btn"
                disabled={busy}
                onClick={() => void lifecycle(a.action)}
              >
                {a.label}
              </button>
            ))}
          </span>
          <button
            type="button"
            className="web-btn web-verify-cancel"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="web-btn primary-dark"
            disabled={busy || !view.governed}
            onClick={() => void save()}
          >
            {busy ? "Saving…" : primaryLabel(draft)}
          </button>
        </footer>
      </>
    );
  }

  // Portalled to <body>: the note column clips fixed children.
  return createPortal(
    <div className="web-verify-layer">
      <div className="web-verify-scrim" onClick={onClose} aria-hidden="true" />
      <div
        className="web-verify"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={panelRef}
      >
        <span className="web-verify-grab" aria-hidden="true" />
        <header className="web-verify-head">
          <h2 id={titleId}>
            {SHIELD_CHECK}
            Verification
          </h2>
          <button
            type="button"
            className="web-icon-btn"
            aria-label="Close"
            onClick={onClose}
          >
            {ICON.close}
          </button>
          <p>Choose how this page stays accurate.</p>
        </header>
        <div className="web-verify-body">{body}</div>
      </div>
    </div>,
    document.body,
  );
}
