// A folder on this Mac opened in the new screens (picked options A + C, mockups
// + parity list in docs/design/open-folder/). The Mac app swaps the workspace
// screens for this one while the folder is open: a sidebar with the folder's
// tree (a row's tag names its type), a name filter and the count of files Noam
// can't show, and the file on the right. Markdown pages edit straight into
// their `.md` file through the classic editor (the classic store has this
// folder open, sync off); PDFs, images, audio, video and text preview read
// only; Office files and Google shortcuts get a card that opens them in their
// own app. Noam never changes, moves or deletes a file that is not a page.
// Every decision is in the pure localFolderModel.ts.

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Eye,
  File as FileIcon,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderOpen,
  FolderSearch,
  Laptop,
  Plus,
  Presentation,
  Search,
} from "lucide-react";
import { useStore } from "../store";
import * as ipc from "../lib/ipc";
import { bridgeManager } from "../lib/bridge";
import { FilePreview } from "../components/FilePreview";
import { Avatar } from "../components/Avatar";
import type { MacLocalFolders } from "./macFolders";
import { localFolderEntries } from "./LocalFolderMenus";
import { MenuButton } from "./WebChrome";
import {
  externalText,
  folderName,
  hiddenLine,
  localFileKind,
  localRows,
  mergeHidden,
  openInLabel,
  previewOpenLabel,
  shownDirs,
  tildePath,
  type LocalFileKind,
  type LocalRow,
} from "./localFolderModel";

const Editor = lazy(() => import("../components/Editor").then((m) => ({ default: m.Editor })));

function rowIcon(row: LocalRow) {
  if (row.isDir) return row.open ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />;
  const e = row.name.slice(row.name.lastIndexOf(".") + 1).toLowerCase();
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "bmp", "tif", "tiff"].includes(e)) return <FileImage aria-hidden="true" className="is-image" />;
  if (["xls", "xlsx", "ods", "csv", "gsheet"].includes(e)) return <FileSpreadsheet aria-hidden="true" className="is-sheet" />;
  if (["ppt", "pptx", "odp", "gslides"].includes(e)) return <Presentation aria-hidden="true" className="is-slides" />;
  if (e === "pdf") return <FileText aria-hidden="true" className="is-pdf" />;
  if (row.kind === "page" || ["doc", "docx", "odt", "gdoc", "txt"].includes(e)) return <FileText aria-hidden="true" className="is-doc" />;
  return <FileIcon aria-hidden="true" />;
}

export function LocalFolderApp({
  path,
  local,
  userName,
  onBack,
  backLabel,
  onMessage,
}: {
  /** The folder's absolute path. */
  path: string;
  local: MacLocalFolders;
  /** Who is signed in, for the foot (none when signed out). */
  userName: string | null;
  onBack: () => void;
  backLabel: string;
  onMessage: (message: string) => void;
}) {
  const vault = useStore((s) => s.vault);
  const tree = useStore((s) => s.tree);
  const openNote = useStore((s) => s.openNote);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<{ path: string; name: string; kind: LocalFileKind } | null>(null);
  const [hidden, setHidden] = useState<Record<string, ipc.HiddenFiles>>({});
  const recents = local.useRecents();
  const name = folderName(path);
  const ready = vault != null && vault.path.replace(/\/+$/, "") === path.replace(/\/+$/, "");

  const rows = useMemo(() => localRows(tree, open, filter), [tree, open, filter]);
  const dirs = useMemo(() => shownDirs(tree, open), [tree, open]);
  const dirsKey = dirs.join("\n");

  // The hidden-file counts for every folder on screen, re-read when the tree changes.
  const [hiddenTick, setHiddenTick] = useState(0);
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const epoch = vault?.epoch;
    void Promise.all(
      dirsKey.split("\n").map((d) =>
        ipc.listHiddenFiles(d, epoch).then(
          (h) => [d, h] as const,
          () => [d, null] as const,
        ),
      ),
    ).then((pairs) => {
      if (cancelled) return;
      const next: Record<string, ipc.HiddenFiles> = {};
      for (const [d, h] of pairs) if (h) next[d] = h;
      setHidden(next);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, dirsKey, hiddenTick, vault?.epoch]);

  // Finder, an editor or a sync tool changing the folder: redraw the tree and the counts.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (!ready) return;
    let un: (() => void) | null = null;
    let gone = false;
    void ipc
      .onFilesChanged((changes) => {
        // The workspace's listener is gone (detached before the folder opened, and never
        // attached after a reload), so an outside edit of the open page reaches its bridge
        // here, as `App.tsx` routes it: the bridge drops its own echo and merges the rest.
        for (const e of changes) if (e.kind === "modified") bridgeManager.handleFileChanged(e.path);
        if (refreshTimer.current) clearTimeout(refreshTimer.current);
        refreshTimer.current = setTimeout(() => {
          // The root too: a targeted refresh re-lists only the folders it is given.
          void useStore.getState().refreshTree(new Set(["", ...openRef.current]));
          setHiddenTick((t) => t + 1);
        }, 300);
      })
      .then((u) => (gone ? u() : (un = u)));
    return () => {
      gone = true;
      un?.();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [ready]);

  const toggle = useCallback(async (row: LocalRow) => {
    const isOpen = openRef.current.has(row.path);
    if (!isOpen) {
      const node = findNode(useStore.getState().tree, row.path);
      if (node && !node.childrenLoaded) {
        try {
          await useStore.getState().loadChildren(row.path);
        } catch {
          onMessage(`Couldn't open ${row.label}.`);
          return;
        }
      }
    }
    setOpen((cur) => {
      const next = new Set(cur);
      if (isOpen) next.delete(row.path);
      else next.add(row.path);
      return next;
    });
  }, [onMessage]);

  const pick = (row: LocalRow) => {
    if (row.isDir) return void toggle(row);
    const kind = row.kind ?? localFileKind(row.path);
    if (!kind) return;
    setPicked({ path: row.path, name: row.name, kind });
    if (kind === "page") void useStore.getState().openNoteByPath(row.path);
    else useStore.getState().closeNote();
  };

  // A page the editor opened by itself (a new page, a link) is the one picked.
  useEffect(() => {
    if (openNote && openNote.path !== picked?.path) {
      setPicked({ path: openNote.path, name: openNote.path.split("/").pop() ?? openNote.path, kind: "page" });
    }
  }, [openNote?.path]);

  const abs = (rel: string) => `${path.replace(/\/+$/, "")}/${rel}`;
  const reveal = (rel: string | null) =>
    ipc.revealInFileManager(rel ? abs(rel) : path).catch(() => onMessage("Finder couldn't show it."));
  const openExternally = (rel: string) => ipc.openFileExternally(abs(rel)).catch(() => onMessage("No app on this Mac opens that file."));

  const hiddenText = hiddenLine(mergeHidden(dirs.map((d) => hidden[d])));
  const menuItems = [
    { key: "back", label: backLabel, icon: <Laptop aria-hidden="true" />, onSelect: onBack },
    "separator" as const,
    ...localFolderEntries(local, recents, onMessage, path),
  ];

  return (
    <div className="web-workspace web-localfolder">
      <aside className="web-sidebar sidebar web-localfolder-side" aria-label={`${name} on this Mac`}>
        <div className="web-localfolder-top">
          <span className="web-localfolder-mono" aria-hidden="true">
            <Laptop />
          </span>
          <span className="web-localfolder-title">
            <strong title={tildePath(path)}>{name}</strong>
            <span>On this Mac</span>
          </span>
          <MenuButton
            label="Folders on this Mac"
            className="icon-btn web-side-icon"
            content={<ChevronDown aria-hidden="true" />}
            align="end"
            menuClassName="web-localfolder-menu"
            items={menuItems}
          />
          <button
            type="button"
            className="icon-btn web-side-icon"
            aria-label="New page"
            title="New page"
            disabled={!ready}
            onClick={() => void useStore.getState().createNoteIn("").catch(() => onMessage("Couldn't make a page here."))}
          >
            <Plus aria-hidden="true" />
          </button>
        </div>
        <label className="web-localfolder-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            placeholder="Search this folder"
            aria-label="Search this folder by name"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        <div className="web-localfolder-scroll">
          {!ready ? (
            <p className="web-localfolder-note">Opening {name}…</p>
          ) : rows.length === 0 ? (
            <p className="web-localfolder-note">{filter ? "No file names match." : "Nothing here Noam can show yet."}</p>
          ) : (
            <ul className="web-localfolder-tree" aria-label={`Files in ${name}`}>
              {rows.map((row) => {
                const active = !row.isDir && row.path === picked?.path;
                return (
                  <li key={row.path} style={{ ["--folder-depth" as string]: row.depth }}>
                    <button
                      type="button"
                      className={`web-localfolder-row${active ? " is-active" : ""}${row.isDir ? " is-dir" : ""}`}
                      aria-current={active ? "true" : undefined}
                      aria-expanded={row.isDir ? row.open : undefined}
                      title={row.name}
                      onClick={() => pick(row)}
                    >
                      {row.isDir && (
                        <span className={`web-localfolder-caret${row.open ? " is-open" : ""}`} aria-hidden="true">
                          <ChevronRight />
                        </span>
                      )}
                      {rowIcon(row)}
                      <span className="web-localfolder-label">{row.label}</span>
                      {row.ext && <span className="web-localfolder-ext">{row.ext}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {ready && hiddenText && <p className="web-localfolder-hidden">{hiddenText}</p>}
        </div>
        <div className="web-side-foot">
          <div className="web-side-me web-localfolder-foot">
            {userName ? <Avatar label={userName} /> : null}
            <span className="web-side-me-name">{userName ?? "Not signed in"}</span>
          </div>
        </div>
      </aside>
      <main className="web-localfolder-main">
        {!picked ? (
          <div className="web-localfolder-empty">
            <p>Pick a page or file on the left.</p>
            <p className="web-localfolder-muted">
              Pages save straight to their file in {tildePath(path)}. Nothing here is uploaded.
            </p>
            <button type="button" className="web-btn" onClick={() => void reveal(null)}>
              <FolderSearch aria-hidden="true" /> Reveal in Finder
            </button>
          </div>
        ) : picked.kind === "page" ? (
          <div className="web-localfolder-page">
            <div className="web-localfolder-bar">
              <strong>{picked.name}</strong>
              <span className="web-localfolder-muted">Saves to this file</span>
              <span className="web-localfolder-bar-end">
                <button type="button" className="web-btn" onClick={() => void reveal(picked.path)}>
                  Reveal in Finder
                </button>
              </span>
            </div>
            <div className="editor-wrap">
              {openNote?.path === picked.path ? (
                <Suspense fallback={null}>
                  <Editor />
                </Suspense>
              ) : null}
            </div>
          </div>
        ) : picked.kind === "preview" ? (
          <div className="web-localfolder-page">
            <div className="web-localfolder-bar">
              <strong>{picked.name}</strong>
              <span className="web-localfolder-chip">
                <Eye aria-hidden="true" /> Read only
              </span>
              <span className="web-localfolder-bar-end">
                <button type="button" className="web-btn" onClick={() => void openExternally(picked.path)}>
                  <ExternalLink aria-hidden="true" /> {previewOpenLabel(picked.name)}
                </button>
                <button type="button" className="web-btn" onClick={() => void reveal(picked.path)}>
                  Reveal in Finder
                </button>
              </span>
            </div>
            <div className="web-localfolder-preview">
              <FilePreview path={picked.path} />
            </div>
          </div>
        ) : (
          <div className="web-localfolder-empty">
            <div className="web-localfolder-card" role="group" aria-label={picked.name}>
              <h2>
                <FileText aria-hidden="true" /> {picked.name}
              </h2>
              <p>{externalText(picked.name)}</p>
              <div className="web-localfolder-actions">
                <button type="button" className="web-btn primary-soft" onClick={() => void openExternally(picked.path)}>
                  {openInLabel(picked.name)}
                </button>
                <button type="button" className="web-btn" onClick={() => void reveal(picked.path)}>
                  Reveal in Finder
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

function findNode(tree: ipc.TreeNode | null, path: string): ipc.TreeNode | null {
  if (!tree) return null;
  const stack = [...(tree.children ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.path === path) return n;
    if (n.children) stack.push(...n.children);
  }
  return null;
}
