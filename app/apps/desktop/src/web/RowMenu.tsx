// The right-click menu on a row of the middle list, and the three small
// windows it opens (Rename, Move to…, Delete). From the picked list header
// mockup; parity list in docs/design/row-menu/. Every decision (the rows, the
// position, the refusals' wording) is in the pure rowMenuModel.ts.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  Link2,
  PencilLine,
  Shapes,
  Star,
  StarOff,
  Trash2,
  Waypoints,
} from "lucide-react";
import type { NoteListIcon } from "../lib/sidebarTypes";
import type { ApiClient } from "../lib/api";
import { menuStep } from "./listViewModel";
import { renameNote } from "./renameReviewModel";
import { SHIELD_FILLED } from "./Verification";
import type { NoteVerification } from "../lib/verificationTypes";
import { movedPath } from "./mySettingsModel";
import {
  BACKDROP_GRACE_MS,
  deleteError,
  menuPosition,
  moveError,
  moveTargets,
  planRename,
  renameError,
  rowMenuEntries,
  type RowAction,
} from "./rowMenuModel";
import type { WebTreeNode } from "./tree";
import { ICON } from "./WebChrome";

/** The page a row stands for. */
export interface RowTarget {
  docId: string;
  path: string;
  label: string;
  /** What the row draws now, so Change icon opens on it. */
  icon?: NoteListIcon | null;
  type?: string | null;
}

const ICONS: Record<RowAction, (starred: boolean) => ReactNode> = {
  "open-tab": () => <ExternalLink aria-hidden="true" />,
  related: () => <Waypoints aria-hidden="true" />,
  star: (starred) =>
    starred ? <StarOff aria-hidden="true" /> : <Star aria-hidden="true" />,
  rename: () => <PencilLine aria-hidden="true" />,
  icon: () => <Shapes aria-hidden="true" />,
  duplicate: () => <Copy aria-hidden="true" />,
  move: () => <FolderInput aria-hidden="true" />,
  "copy-link": () => <Link2 aria-hidden="true" />,
  export: () => <Download aria-hidden="true" />,
  delete: () => <Trash2 aria-hidden="true" />,
};

export function RowMenu({
  target,
  at,
  starred,
  onAction,
  onClose,
}: {
  target: RowTarget;
  /** Where the pointer was (viewport px). Below 700 px the menu is a bottom sheet instead. */
  at: { x: number; y: number };
  starred: boolean;
  onAction: (action: RowAction) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const openedAt = useRef(performance.now());

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos(
      menuPosition(
        at.x,
        at.y,
        { width: r.width, height: r.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [at.x, at.y]);

  // Once it is placed (it is hidden until then, and a hidden row cannot take focus).
  const placed = pos !== null;
  useEffect(() => {
    if (placed)
      ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [placed]);

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    // A resize would leave the menu pointing at nothing.
    const away = () => closeRef.current();
    window.addEventListener("resize", away);
    // On the document, not the menu: a click on a rule or the menu's padding
    // drops focus to the body, and Esc must still close.
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("keydown", onDocKey, true);
    return () => {
      window.removeEventListener("resize", away);
      document.removeEventListener("keydown", onDocKey, true);
      // Back to the row. A window the menu opened takes focus right after, and
      // hands it back to the row when it closes.
      back?.focus?.();
    };
  }, []);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Tab") {
      e.preventDefault();
      onClose();
      return;
    }
    const step = menuStep(e.key);
    if (step === null) return;
    e.preventDefault();
    const rows = [
      ...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ];
    const i = rows.indexOf(document.activeElement as HTMLElement);
    const next =
      step === "first"
        ? 0
        : step === "last"
          ? rows.length - 1
          : (i + step + rows.length) % rows.length;
    rows[next]?.focus();
  };

  return createPortal(
    <div
      className="web-rowmenu-backdrop"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
      onContextMenu={(e) => {
        // A second right-click outside closes this menu instead of stacking the browser's on top.
        e.preventDefault();
        // Some phones fire their own long-press `contextmenu` after ours opened
        // the sheet; that one lands here and must not close what it just opened.
        if (
          e.target === e.currentTarget &&
          performance.now() - openedAt.current > BACKDROP_GRACE_MS
        )
          onClose();
      }}
    >
      <div
        ref={ref}
        className="web-rowmenu"
        role="menu"
        aria-label={`Actions for ${target.label}`}
        style={
          pos
            ? { left: pos.left, top: pos.top }
            : { left: at.x, top: at.y, visibility: "hidden" }
        }
        onKeyDown={onKey}
      >
        <p className="web-rowmenu-title" aria-hidden="true">
          {target.label}
        </p>
        {rowMenuEntries(starred).map((entry, i) =>
          entry === "separator" ? (
            <div key={`sep-${i}`} className="web-menu-sep" role="separator" />
          ) : (
            <button
              key={entry.action}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={`web-rowmenu-item${entry.danger ? " is-danger" : ""}`}
              onClick={() => onAction(entry.action)}
            >
              {ICONS[entry.action](starred)}
              <span>{entry.label}</span>
            </button>
          ),
        )}
      </div>
    </div>,
    document.body,
  );
}

/** Esc closes; focus starts on `first` and goes back where it was on close. */
export function useDialog(
  onClose: () => void,
  first: { current: HTMLElement | null },
) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    first.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      back?.focus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function RenamePageDialog({
  api,
  target,
  onRenamed,
  onClose,
}: {
  api: ApiClient;
  target: RowTarget;
  onRenamed: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(target.label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verification, setVerification] = useState<NoteVerification | null>(
    null,
  );
  const inputRef = useRef<HTMLInputElement | null>(null);
  useDialog(onClose, inputRef);
  useEffect(() => inputRef.current?.select(), []);
  // Say before it is sent when the new name goes to review (a page with no
  // verification, or one the read fails for, just renames).
  useEffect(() => {
    let live = true;
    api.getNoteVerification(target.docId).then(
      (v) => live && setVerification(v),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api, target.docId]);
  const note = renameNote(verification);

  const plan = planRename(target.path, name);
  const save = async () => {
    if (busy) return;
    if (!plan.ok) {
      if (plan.unchanged) onClose();
      else setError(plan.message);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.updateNote(target.docId, { relPath: plan.nextPath });
      onRenamed();
    } catch (e) {
      setError(renameError(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="web-quick-backdrop"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <form
        className="web-move"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-rename-title"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="web-rename-title">Rename page</h2>
        <input
          ref={inputRef}
          className="web-rowmenu-input"
          type="text"
          value={name}
          aria-label="Page name"
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        {note && (
          <p className="web-rename-note" role="note">
            <span className="web-rename-note-icon" aria-hidden="true">
              {SHIELD_FILLED}
            </span>
            <span>
              This page is verified. A new name goes to{" "}
              <strong>{note.reviewer}</strong> for review, and the page shows
              "Changed since verified" until then. Links to the old name stop
              working.
            </span>
          </p>
        )}
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button type="button" className="web-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="web-btn primary-dark"
            disabled={busy}
          >
            {busy ? "Renaming…" : "Rename"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

/** Above this many folders the window gets a box to narrow them. */
const MOVE_FILTER_FROM = 8;

export function MovePageDialog({
  api,
  target,
  tree,
  onMoved,
  onClose,
}: {
  api: ApiClient;
  target: RowTarget;
  tree: readonly WebTreeNode[];
  onMoved: (folderLabel: string) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const firstRef = useRef<HTMLElement | null>(null);
  useDialog(onClose, firstRef);

  const all = moveTargets(tree, target.path);
  const shown = filter.trim() ? moveTargets(tree, target.path, filter) : all;
  const filterable = all.length > MOVE_FILTER_FROM;

  const move = async (t: { id: string; path: string; label: string }) => {
    setBusy(t.id);
    setError(null);
    try {
      await api.updateNote(target.docId, {
        relPath: movedPath(target.path, t.path),
        folderId: t.id,
      });
      onMoved(t.label);
    } catch (e) {
      setError(moveError(e));
      setBusy(null);
    }
  };

  return createPortal(
    <div
      className="web-quick-backdrop"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="web-move"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-movepage-title"
      >
        <h2 id="web-movepage-title">Move "{target.label}" to…</h2>
        <p className="web-features-muted">
          Everyone who can open that folder will see the page.
        </p>
        {filterable && (
          <input
            ref={(el) => {
              firstRef.current = el;
            }}
            className="web-rowmenu-input"
            type="search"
            value={filter}
            placeholder="Find a folder…"
            aria-label="Find a folder"
            onChange={(e) => setFilter(e.target.value)}
          />
        )}
        {all.length === 0 ? (
          <p className="web-features-muted">
            There's no other folder you can see in this workspace yet.
          </p>
        ) : shown.length === 0 ? (
          <p className="web-features-muted">
            No folder matches “{filter.trim()}”.
          </p>
        ) : (
          <ul className="web-move-list">
            {shown.map((t, i) => (
              <li key={t.id}>
                <button
                  ref={
                    i === 0 && !filterable
                      ? (el) => {
                          firstRef.current = el;
                        }
                      : undefined
                  }
                  type="button"
                  className="web-move-row"
                  disabled={busy !== null}
                  onClick={() => void move(t)}
                >
                  {ICON.folder}
                  <span>{t.label}</span>
                  {busy === t.id ? (
                    <span className="web-features-muted">Moving…</span>
                  ) : (
                    t.trail && (
                      <span className="web-rowmenu-trail">{t.trail}</span>
                    )
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button type="button" className="web-btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function DeletePageDialog({
  api,
  target,
  onDeleted,
  onClose,
}: {
  api: ApiClient;
  target: RowTarget;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useDialog(onClose, cancelRef);

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteNote(target.docId);
      onDeleted();
    } catch (e) {
      setError(deleteError(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="web-quick-backdrop"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="web-move"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="web-delete-title"
        aria-describedby="web-delete-body"
      >
        <h2 id="web-delete-title">Delete "{target.label}"?</h2>
        <p id="web-delete-body" className="web-features-muted">
          It goes away for everyone who can open it, and links to it stop
          working. You can't bring it back from here.
        </p>
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button
            ref={cancelRef}
            type="button"
            className="web-btn"
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="web-btn web-admin-danger"
            disabled={busy}
            onClick={() => void remove()}
          >
            {busy ? "Deleting…" : "Delete page"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
