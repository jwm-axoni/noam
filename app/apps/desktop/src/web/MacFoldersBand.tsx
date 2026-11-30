// The Mac app's Folders section (picked option A, docs/design/mac-folders/):
// a band under Types and Filters with a "+" on its head, one line saying where
// the workspace lives on this Mac, and the folders as a tree. A click opens the
// folder's pages in the middle list, like a type or a filter; a right-click (or
// the menu key, or Shift+F10) opens New page, New folder, Rename and Reveal in
// Finder. Drawn only by the Mac app (`MacFoldersHost`); every decision is in the
// pure macFoldersModel.ts.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, CloudCheck, CloudOff, Folder, FolderOpen, FolderPlus, FolderSearch, Laptop, PencilLine, FilePlus, Plus, TriangleAlert } from "lucide-react";
import type { MacFoldersHost } from "./macFolders";
import { menuStep } from "./listViewModel";
import {
  absoluteFolderPath,
  ancestorIds,
  FOLDER_NAME_MAX,
  folderError,
  folderForest,
  folderMenuEntries,
  folderNameProblem,
  locationLine,
  parentOf,
  siblingNames,
  visibleRows,
  type FolderAction,
  type FolderRef,
  type FolderRow,
} from "./macFoldersModel";
import { BACKDROP_GRACE_MS, menuPosition } from "./rowMenuModel";
import { useDialog } from "./RowMenu";
import { ICON, MenuButton } from "./WebChrome";
import { runLocalOpen } from "./LocalFolderMenus";

const FOLD_KEY = "noam.mac.folders.fold";
const openKey = (vaultId: string) => `noam.mac.folders.open.${vaultId}`;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private window: the choice lasts this visit */
  }
}

export interface FolderTarget {
  id: string;
  path: string;
  label: string;
}

export function MacFoldersBand({
  host,
  orgId,
  vaultId,
  folders,
  activeFolderId,
  onOpen,
  onNewPage,
  onCreate,
  onRename,
  onRevealFailed,
}: {
  host: MacFoldersHost;
  orgId: string | null;
  vaultId: string;
  /** The workspace's folders; null while they load. */
  folders: readonly FolderRef[] | null;
  /** The folder whose pages fill the list now. */
  activeFolderId: string | null;
  onOpen: (f: FolderTarget) => void;
  onNewPage: (folderPath: string) => void;
  onCreate: (parentPath: string, name: string) => Promise<void>;
  onRename: (f: FolderTarget, name: string) => Promise<void>;
  /** A message to show: Finder could not show a folder, or a folder on this Mac could not open. */
  onRevealFailed: (message: string) => void;
}) {
  const location = host.useLocation(orgId);
  const revealLabel = host.revealLabel;
  const [closed, setClosed] = useState<boolean>(() => readJson<boolean>(FOLD_KEY, false) === true);
  const [open, setOpen] = useState<Set<string>>(() => new Set(readJson<string[]>(openKey(vaultId), [])));
  const [menu, setMenu] = useState<{ folder: FolderTarget; at: { x: number; y: number } } | null>(null);
  const [dialog, setDialog] = useState<{ kind: "new"; parentPath: string; inName: string | null } | { kind: "rename"; folder: FolderTarget } | null>(null);

  useEffect(() => setOpen(new Set(readJson<string[]>(openKey(vaultId), []))), [vaultId]);

  const forest = useMemo(() => folderForest(folders ?? []), [folders]);
  // The open list's folder always shows: its parents open with it.
  const activePath = useMemo(() => (folders ?? []).find((f) => f.id === activeFolderId)?.path ?? null, [folders, activeFolderId]);
  useEffect(() => {
    if (!activePath) return;
    const need = ancestorIds(forest, activePath);
    setOpen((cur) => (need.every((id) => cur.has(id)) ? cur : new Set([...cur, ...need])));
  }, [forest, activePath]);
  const rows = useMemo(() => visibleRows(forest, open), [forest, open]);

  const toggleOpen = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeJson(openKey(vaultId), [...next]);
      return next;
    });
  const fold = () =>
    setClosed((c) => {
      writeJson(FOLD_KEY, !c);
      return !c;
    });

  const line = locationLine(location);
  const onThisMac = location.state === "ready" || location.state === "linked";

  const act = (action: FolderAction, f: FolderTarget) => {
    setMenu(null);
    if (action === "new-page") onNewPage(f.path);
    else if (action === "new-folder") setDialog({ kind: "new", parentPath: f.path, inName: f.label });
    else if (action === "rename") setDialog({ kind: "rename", folder: f });
    else if (action === "reveal") {
      const abs = absoluteFolderPath(location, f.path);
      if (abs) host.reveal(abs).catch(() => onRevealFailed(`Couldn't show ${f.label} in Finder. It may not be on this Mac yet.`));
    }
  };

  const rowMenu = (e: ReactMouseEvent, row: FolderRow) => {
    e.preventDefault();
    setMenu({ folder: { id: row.id, path: row.path, label: row.label }, at: { x: e.clientX, y: e.clientY } });
  };
  const rowKey = (e: ReactKeyboardEvent<HTMLElement>, row: FolderRow) => {
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      setMenu({ folder: { id: row.id, path: row.path, label: row.label }, at: { x: r.left + 24, y: r.bottom } });
    } else if (e.key === "ArrowRight" && row.hasChildren && !row.open) {
      e.preventDefault();
      toggleOpen(row.id);
    } else if (e.key === "ArrowLeft" && row.open) {
      e.preventDefault();
      toggleOpen(row.id);
    }
  };

  return (
    <div className="web-sec web-sec-folders">
      <div className="web-sec-headrow">
        <button type="button" className="web-sec-head" aria-expanded={!closed} aria-controls="web-sec-folders" onClick={fold}>
          <span className={`web-sec-caret${closed ? "" : " is-open"}`}>{ICON.chevron}</span>
          Folders
        </button>
        {host.local ? (
          <MenuButton
            label="Add a folder"
            tip="Add a folder"
            className={`web-sec-add${dialog?.kind === "new" && dialog.parentPath === "" ? " is-on" : ""}`}
            wrapClassName="web-sec-add-wrap"
            content={<Plus aria-hidden="true" />}
            menuClassName="web-folders-add-menu"
            align="start"
            fixed
            items={[
              {
                key: "new",
                label: "New folder",
                sub: "In this workspace, synced",
                icon: <FolderPlus aria-hidden="true" />,
                onSelect: () => setDialog({ kind: "new", parentPath: "", inName: null }),
              },
              {
                key: "open",
                label: "Open a folder on this Mac…",
                sub: "Stays on this Mac, nothing is uploaded",
                icon: <FolderOpen aria-hidden="true" />,
                onSelect: () => runLocalOpen(host.local!.pick(), onRevealFailed),
              },
            ]}
          />
        ) : (
          <button
            type="button"
            className={`web-sec-add${dialog?.kind === "new" && dialog.parentPath === "" ? " is-on" : ""}`}
            aria-label="New folder"
            data-tip="New folder"
            onClick={() => setDialog({ kind: "new", parentPath: "", inName: null })}
          >
            <Plus aria-hidden="true" />
          </button>
        )}
      </div>
      {!closed && (
        <div id="web-sec-folders" className="web-sec-body">
          {line && (
            <p className={`web-folders-loc is-${line.tone}`} title={line.title}>
              {line.tone === "ok" ? (
                <CloudCheck aria-hidden="true" />
              ) : line.tone === "error" ? (
                <TriangleAlert aria-hidden="true" />
              ) : (
                <CloudOff aria-hidden="true" />
              )}
              <span>{line.text}</span>
            </p>
          )}
          {folders === null ? null : rows.length === 0 ? (
            <p className="web-folders-empty">No folders yet.</p>
          ) : (
            <ul aria-label="Folders" className="web-folders-tree">
              {rows.map((row) => {
                const active = row.id === activeFolderId;
                return (
                  <li
                    key={row.id}
                    data-depth={row.depth + 1}
                    className={`web-folder-row${active ? " is-active" : ""}${menu?.folder.id === row.id ? " is-menu" : ""}`}
                    style={{ ["--folder-depth" as string]: row.depth }}
                    onContextMenu={(e) => rowMenu(e, row)}
                  >
                    {row.hasChildren ? (
                      <button
                        type="button"
                        className={`web-folder-caret${row.open ? " is-open" : ""}`}
                        aria-label={row.open ? `Close ${row.label}` : `Open ${row.label}`}
                        aria-expanded={row.open}
                        tabIndex={-1}
                        onClick={() => toggleOpen(row.id)}
                      >
                        <ChevronRight aria-hidden="true" />
                      </button>
                    ) : (
                      <span className="web-folder-caret is-leaf" aria-hidden="true" />
                    )}
                    <button
                      type="button"
                      className="web-folder-open"
                      aria-current={active ? "true" : undefined}
                      data-rail-tip={row.label}
                      onClick={() => onOpen({ id: row.id, path: row.path, label: row.label })}
                      onKeyDown={(e) => rowKey(e, row)}
                    >
                      {row.open ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />}
                      <span className="web-sec-label">{row.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {!closed && host.local && <OnThisMac local={host.local} onMessage={onRevealFailed} />}
      {menu && (
        <FolderMenu
          folder={menu.folder}
          at={menu.at}
          revealLabel={revealLabel}
          onThisMac={onThisMac}
          onAction={(a) => act(a, menu.folder)}
          onClose={() => setMenu(null)}
        />
      )}
      {dialog?.kind === "new" && (
        <FolderNameDialog
          title={dialog.inName ? `New folder in ${dialog.inName}` : "New folder"}
          initial=""
          submitLabel="Make folder"
          busyLabel="Making…"
          check={(name) => folderNameProblem(name, siblingNames(folders ?? [], dialog.parentPath))}
          onSubmit={async (name) => {
            try {
              await onCreate(dialog.parentPath, name);
            } catch (e) {
              throw new Error(folderError("create", e));
            }
            if (dialog.parentPath) {
              const parent = (folders ?? []).find((f) => f.path.toLowerCase() === dialog.parentPath.toLowerCase());
              if (parent && !open.has(parent.id)) toggleOpen(parent.id);
            }
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === "rename" && (
        <FolderNameDialog
          title="Rename folder"
          initial={dialog.folder.label}
          submitLabel="Rename"
          busyLabel="Renaming…"
          check={(name) => folderNameProblem(name, siblingNames(folders ?? [], parentOf(dialog.folder.path)), dialog.folder.label)}
          unchanged={(name) => name.trim() === dialog.folder.label}
          onSubmit={async (name) => {
            try {
              await onRename(dialog.folder, name);
            } catch (e) {
              throw new Error(folderError("rename", e));
            }
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

const MENU_ICONS: Record<FolderAction, ReactNode> = {
  "new-page": <FilePlus aria-hidden="true" />,
  "new-folder": <FolderPlus aria-hidden="true" />,
  rename: <PencilLine aria-hidden="true" />,
  reveal: <FolderSearch aria-hidden="true" />,
};

function FolderMenu({
  folder,
  at,
  revealLabel,
  onThisMac,
  onAction,
  onClose,
}: {
  folder: FolderTarget;
  at: { x: number; y: number };
  revealLabel: string;
  onThisMac: boolean;
  onAction: (a: FolderAction) => void;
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
    setPos(menuPosition(at.x, at.y, { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [at.x, at.y]);
  const placed = pos !== null;
  useEffect(() => {
    if (placed) ref.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [placed]);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const away = () => closeRef.current();
    window.addEventListener("resize", away);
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
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = step === "first" ? 0 : step === "last" ? items.length - 1 : (i + step + items.length) % items.length;
    items[next]?.focus();
  };

  const entries = folderMenuEntries(revealLabel, onThisMac);
  return createPortal(
    <div
      className="web-rowmenu-backdrop"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
      onContextMenu={(e) => {
        e.preventDefault();
        if (e.target === e.currentTarget && performance.now() - openedAt.current > BACKDROP_GRACE_MS) onClose();
      }}
    >
      <div
        ref={ref}
        className="web-rowmenu web-folder-menu"
        role="menu"
        aria-label={`Actions for ${folder.label}`}
        style={pos ? { left: pos.left, top: pos.top } : { left: at.x, top: at.y, visibility: "hidden" }}
        onKeyDown={onKey}
      >
        {entries.map((entry, i) => (
          <div key={entry.action}>
            {i === entries.length - 1 && <div className="web-menu-sep" role="separator" />}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="web-rowmenu-item"
              disabled={entry.disabled}
              title={entry.note}
              onClick={() => onAction(entry.action)}
            >
              {MENU_ICONS[entry.action]}
              <span>{entry.label}</span>
            </button>
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function FolderNameDialog({
  title,
  initial,
  submitLabel,
  busyLabel,
  check,
  unchanged,
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  submitLabel: string;
  busyLabel: string;
  check: (name: string) => string | null;
  unchanged?: (name: string) => boolean;
  /** Throws an Error whose message is shown. */
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useDialog(onClose, inputRef);
  useEffect(() => inputRef.current?.select(), []);

  const save = async () => {
    if (busy) return;
    if (unchanged?.(name)) return onClose();
    const problem = check(name);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await onSubmit(name.trim());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Try again.");
      setBusy(false);
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="web-move"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-folder-dialog-title"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="web-folder-dialog-title">{title}</h2>
        <input
          ref={inputRef}
          className="web-rowmenu-input"
          type="text"
          value={name}
          maxLength={FOLDER_NAME_MAX}
          placeholder="Folder name"
          aria-label="Folder name"
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button type="button" className="web-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="web-btn primary-soft" disabled={busy}>
            {busy ? busyLabel : submitLabel}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

/** The band's "On this Mac" list (option A): the folders opened before, to jump back. */
function OnThisMac({ local, onMessage }: { local: NonNullable<MacFoldersHost["local"]>; onMessage: (m: string) => void }) {
  const recents = local.useRecents();
  if (recents.length === 0) return null;
  return (
    <div className="web-folders-local">
      <p className="web-folders-local-head" id="web-folders-local-head">
        On this Mac
      </p>
      <ul aria-labelledby="web-folders-local-head" className="web-folders-tree">
        {recents.map((r) => (
          <li key={r.path} className="web-folder-row" style={{ ["--folder-depth" as string]: 0 }}>
            <button
              type="button"
              className="web-folder-open"
              title={r.where}
              data-rail-tip={r.name}
              onClick={() => runLocalOpen(local.open(r.path), onMessage)}
            >
              <Laptop aria-hidden="true" className="web-localfolder-icon" />
              <span className="web-sec-label">{r.name}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
