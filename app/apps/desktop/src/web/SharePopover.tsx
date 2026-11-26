// The note's Share control (picked option B): "who can see this" avatars and
// a share button labelled by the access summary, opening a popover with People
// and Publish tabs (portalled to <body>; a bottom sheet below 700 px). Every
// decision is in the pure shareModel.ts; this file wires it to the API.

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, type ApiClient, type NoteSharing } from "../lib/api";
import { ICON } from "./WebChrome";
import {
  addCandidates,
  addPlaceholder,
  avatarList,
  countHeading,
  folderRowConfirm,
  managedNotice,
  MANAGED_PUBLISH_OFF,
  PERM_TEXT,
  peopleRows,
  privateText,
  publishView,
  rowOptions,
  shareErrorText,
  shareTabs,
  summaryLabel,
  type Candidate,
  type Face,
  type Perm,
  type ShareRow,
} from "./shareModel";

export type SharingState =
  | { status: "loading" }
  | { status: "ready"; sharing: NoteSharing }
  /** The server's manage gate said no: this person can't see who has access. */
  | { status: "hidden" }
  | { status: "error"; message: string };

/** Who can open a note, re-read when `docId` changes or `reload` is called. */
export function useNoteSharing(api: ApiClient, docId: string | null): { state: SharingState; reload: () => void } {
  const [state, setState] = useState<{ docId: string | null; value: SharingState }>({ docId: null, value: { status: "loading" } });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!docId) return;
    let cancelled = false;
    api.noteSharing(docId).then(
      (sharing) => !cancelled && setState({ docId, value: { status: "ready", sharing } }),
      (e) =>
        !cancelled &&
        setState({
          docId,
          value: e instanceof ApiError && e.status === 403 ? { status: "hidden" } : { status: "error", message: shareErrorText(e) },
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, docId, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { state: state.docId === docId ? state.value : { status: "loading" }, reload };
}

const LOCK_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5.5" y="10.5" width="13" height="9.5" rx="1.5" />
    <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
  </svg>
);
const MANAGED_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.5 7a1 1 0 0 1 1-1h4.2l2 2h8.8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />
    <rect x="10" y="12.5" width="5" height="4" rx="0.8" />
    <path d="M11 12.5v-1a1.5 1.5 0 0 1 3 0v1" />
  </svg>
);

function FaceDot({ face, className = "" }: { face: Face; className?: string }) {
  return (
    <span className={`web-share-face ${className}`.trim()} style={{ background: face.color }} title={face.name} aria-hidden="true">
      {face.initials}
    </span>
  );
}

/** The top bar's right side: avatars, then the share button. */
export function ShareButton({
  state,
  selfId,
  open,
  onToggle,
  buttonRef,
}: {
  state: SharingState;
  selfId: string;
  open: boolean;
  onToggle: () => void;
  buttonRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const sharing = state.status === "ready" ? state.sharing : null;
  const { faces, more } = avatarList(sharing);
  const label = state.status === "loading" ? "Share" : summaryLabel(sharing, selfId);
  return (
    <>
      {faces.length > 0 && (
        <span className="web-share-faces" aria-label={`${faces.length + more} people can open this`} role="img">
          {faces.map((f) => (
            <FaceDot key={f.userId} face={f} />
          ))}
          {more > 0 && <span className="web-share-more">+{more}</span>}
        </span>
      )}
      <button
        ref={buttonRef}
        type="button"
        className={`web-share-btn${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label === "Share" ? "Share" : `Share: ${label}`}
        title="Share"
        onClick={onToggle}
      >
        {LOCK_ICON}
        <span>{label}</span>
      </button>
    </>
  );
}

type LinkState = { status: "loading" } | { status: "error"; error: unknown } | { status: "ready"; url: string | null; createdAt: string | null };

export function SharePopover({
  api,
  docId,
  state,
  reload,
  selfId,
  noteUrl,
  anchor,
  enabledFeatures,
  onClose,
}: {
  api: ApiClient;
  docId: string;
  state: SharingState;
  reload: () => void;
  selfId: string;
  /** The app URL of the note, for Copy link. */
  noteUrl: string;
  /** `features/me` for this vault (null until known): decides whether Publish shows. */
  enabledFeatures: readonly string[] | null;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const tabs = shareTabs(enabledFeatures);
  const [picked, setTab] = useState<"people" | "publish">("people");
  const tab = tabs.includes(picked) ? picked : "people";
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const sharing = state.status === "ready" ? state.sharing : null;
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const place = () => {
      const r = anchor?.getBoundingClientRect();
      if (r) setPos({ top: Math.round(r.bottom + 8), right: Math.max(12, Math.round(window.innerWidth - r.right)) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      back?.focus?.();
    };
  }, []);

  const [copied, setCopied] = useState(false);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return createPortal(
    <div className="web-share-layer">
      <div className="web-share-scrim" onPointerDown={onClose} aria-hidden="true" />
      <div
        className="web-share"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={panelRef}
        style={pos ? { top: pos.top, right: pos.right } : undefined}
      >
        <span className="web-share-grab" aria-hidden="true" />
        <h2 id={titleId} className="web-sr-only">
          Share
        </h2>
        <div className="web-share-head">
          <div className="web-share-tabs" role="tablist" aria-label="Share">
            {tabs.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                className={tab === t ? "is-active" : undefined}
                data-autofocus={t === "people" ? "" : undefined}
                onClick={() => setTab(t)}
              >
                {t === "people" ? "People" : "Publish"}
              </button>
            ))}
          </div>
          <button type="button" className="web-icon-btn web-share-x" aria-label="Close" onClick={onClose}>
            {ICON.close}
          </button>
        </div>
        {tab === "people" ? (
          <PeopleTab api={api} docId={docId} state={state} reload={reload} selfId={selfId} />
        ) : (
          <PublishTab api={api} docId={docId} sharing={sharing} />
        )}
        <footer className="web-share-foot">
          {sharing?.managed ? (
            <span className="web-share-foot-note">
              {ICON.globe}
              {MANAGED_PUBLISH_OFF}
            </span>
          ) : (
            <span />
          )}
          <button type="button" className="web-btn primary-dark" onClick={() => void copy(noteUrl)}>
            {ICON.link}
            {copied ? "Copied" : "Copy link"}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}

function PeopleTab({
  api,
  docId,
  state,
  reload,
  selfId,
}: {
  api: ApiClient;
  docId: string;
  state: SharingState;
  reload: () => void;
  selfId: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (state.status === "loading")
    return (
      <div className="web-share-body">
        <p className="web-share-quiet">Loading who can open this…</p>
      </div>
    );
  if (state.status === "hidden") {
    return (
      <div className="web-share-body">
        <p className="web-share-quiet">
          Only this note's owner, workspace owners and admins, and the stewards of a department it's shared with can see and change
          who has access. Copy link gives the note's address; it opens only for people who already have access.
        </p>
      </div>
    );
  }
  if (state.status === "error")
    return (
      <div className="web-share-body">
        <p className="web-share-error" role="alert">
          {state.message}
        </p>
      </div>
    );
  const s = state.sharing;
  const notice = managedNotice(s);
  const rows = peopleRows(s, selfId);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      reload();
    } catch (e) {
      setError(shareErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  const add = (c: Candidate) =>
    run(() => api.createShare({ resourceType: "file", resourceId: docId, principalType: c.principalType, principalId: c.principalId, permission: "view" }));
  const change = (row: ShareRow, next: Perm | "remove") => {
    const g = row.grant!;
    if (next === g.permission) return;
    const ask = folderRowConfirm(g, next);
    if (ask && !window.confirm(ask)) {
      reload(); // put the select back on the stored level
      return;
    }
    if (next === "remove") return run(() => api.revokeShare(g.id));
    return run(() =>
      api.createShare({
        resourceType: g.resourceType as "folder" | "file",
        resourceId: g.resourceId,
        principalType: g.principalType,
        principalId: g.principalType === "org" ? undefined : g.principalId,
        permission: next,
      }),
    );
  };

  return (
    <div className="web-share-body">
      {notice && (
        <div className="web-share-notice" role="note">
          {MANAGED_ICON}
          <span>
            In <b>{notice.space}</b>, a managed space.{" "}
            {notice.dept ? (
              <>
                Only <b>{notice.dept}</b> can be added, and it can't be published.
              </>
            ) : (
              <>It can't be published.</>
            )}
          </span>
        </div>
      )}
      <AddField sharing={s} disabled={busy} onPick={(c) => void add(c)} />
      {privateText(s) && <p className="web-share-quiet web-share-private">{privateText(s)}</p>}
      {error && (
        <p className="web-share-error" role="alert">
          {error}
        </p>
      )}
      <h3 className="web-share-count">{countHeading(s)}</h3>
      <ul className="web-share-rows">
        {rows.map((r) => (
          <li key={r.key} className="web-share-row">
            {r.face ? <FaceDot face={r.face} className="is-lg" /> : <span className={`web-share-chip is-${r.kind}`}>{r.initial}</span>}
            <span className="web-share-who">
              <span className="web-share-name">
                {r.title}
                {r.you && <span className="web-share-you"> (you)</span>}
              </span>
              {/* Ellipsized when narrow (the 390 px sheet): the tooltip carries the whole line. */}
              <span className="web-share-sub" title={r.sub}>
                {r.sub}
              </span>
            </span>
            {r.grant ? (
              <select
                className="web-share-perm"
                aria-label={`Access for ${r.title}`}
                value={r.value ?? "view"}
                disabled={busy}
                onChange={(e) => void change(r, e.target.value as Perm | "remove")}
              >
                {rowOptions(s, r).map((p) => (
                  <option key={p} value={p}>
                    {PERM_TEXT[p]}
                  </option>
                ))}
                {r.removable && <option value="remove">Remove</option>}
              </select>
            ) : (
              <span className="web-share-perm-text">{r.right}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function AddField({ sharing, disabled, onPick }: { sharing: NoteSharing; disabled: boolean; onPick: (c: Candidate) => void }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const options = open ? addCandidates(sharing, q) : [];
  const pick = (c: Candidate | undefined) => {
    if (!c) return;
    setQ("");
    setOpen(false);
    onPick(c);
  };
  return (
    <div className="web-share-add">
      <input
        value={q}
        placeholder={addPlaceholder(sharing)}
        aria-label={addPlaceholder(sharing)}
        role="combobox"
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-activedescendant={options[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        disabled={disabled}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (options.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
          } else if (e.key === "Enter") {
            e.preventDefault();
            pick(options[active]);
          } else if (e.key === "Escape" && open && options.length) {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      />
      {options.length > 0 && (
        <ul id={listId} role="listbox" className="web-share-options" aria-label="People and groups">
          {options.map((c, i) => (
            <li
              key={c.key}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? "is-active" : undefined}
              onPointerDown={(e) => e.preventDefault()}
              onPointerMove={() => setActive(i)}
              onClick={() => pick(c)}
            >
              <span className="web-share-name">{c.label}</span>
              {c.sub && (
                <span className="web-share-sub" title={c.sub}>
                  {c.sub}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PublishTab({ api, docId, sharing }: { api: ApiClient; docId: string; sharing: NoteSharing | null }) {
  const [link, setLink] = useState<LinkState>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const managed = !!sharing?.managed;
  useEffect(() => {
    if (managed) return;
    let cancelled = false;
    api.getPublicLink(docId).then(
      (l) => !cancelled && setLink({ status: "ready", url: l?.url ?? null, createdAt: l?.createdAt ?? null }),
      (error) => !cancelled && setLink({ status: "error", error }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, docId, managed]);
  const view = publishView(sharing, link);
  const act = async (work: () => Promise<LinkState>) => {
    setBusy(true);
    setActionError(null);
    try {
      setLink(await work());
    } catch (e) {
      setActionError(shareErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="web-share-body web-share-publish">
      <h3 className="web-share-title">
        {ICON.globe}
        Publish to web
      </h3>
      {view.kind === "managed" && <p className="web-share-quiet">{view.text}</p>}
      {view.kind === "loading" && <p className="web-share-quiet">Checking for a public link…</p>}
      {view.kind === "refused" && <p className="web-share-quiet">{view.text}</p>}
      {view.kind === "off" && (
        <>
          <p className="web-share-quiet">Not published. A public link lets anyone with it read this note, without signing in.</p>
          <button
            type="button"
            className="web-btn primary-dark"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const l = await api.createPublicLink(docId);
                return { status: "ready", url: l.url, createdAt: l.createdAt };
              })
            }
          >
            {ICON.globe}
            Publish to web
          </button>
        </>
      )}
      {view.kind === "on" && (
        <>
          <p className="web-share-quiet">Published. Anyone with this link can read the note, without signing in.</p>
          <div className="web-share-linkrow">
            <input className="web-share-link" readOnly value={view.url} aria-label="Public link" onFocus={(e) => e.currentTarget.select()} />
            <button
              type="button"
              className="web-btn"
              onClick={() =>
                void navigator.clipboard.writeText(view.url).then(
                  () => setCopied(true),
                  () => setCopied(false),
                )
              }
            >
              {ICON.copy}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <button
            type="button"
            className="web-btn web-share-stop"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await api.revokePublicLink(docId);
                return { status: "ready", url: null, createdAt: null };
              })
            }
          >
            Stop publishing
          </button>
        </>
      )}
      {actionError && (
        <p className="web-share-error" role="alert">
          {actionError}
        </p>
      )}
    </div>
  );
}
