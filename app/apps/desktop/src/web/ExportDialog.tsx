// "Export…" in the note's ⋯ menu (picked option B: one small window). Pick a
// format, this page or its whole folder, and what comes along, then the
// browser downloads what the server built. The server decides what the
// person may export; a refusal is shown in place.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApiClient } from "../lib/api";
import {
  DEFAULT_CHOICE,
  FORMATS,
  downloadLabel,
  exportError,
  exportPath,
  filenameFrom,
  folderLabel,
  imagesHint,
  type ExportChoice,
} from "./exportModel";

function readerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function saveBlob(data: Blob, filename: string): void {
  const url = URL.createObjectURL(data);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Give the browser a moment to start the download before the URL goes.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function ExportDialog({
  api,
  vaultId,
  note,
  folder,
  onDone,
  onClose,
}: {
  api: ApiClient;
  vaultId: string;
  note: { docId: string; label: string };
  folder: { id: string; label: string } | null;
  onDone: (filename: string) => void;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<ExportChoice>(DEFAULT_CHOICE);
  const [pages, setPages] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const firstRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    firstRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      back?.focus?.();
    };
  }, []);

  const folderId = folder?.id ?? null;
  useEffect(() => {
    if (!folderId) return;
    let live = true;
    api
      .exportSummary(vaultId, folderId)
      .then((s) => live && setPages(s.pages))
      .catch(() => live && setPages(null));
    return () => {
      live = false;
    };
  }, [api, vaultId, folderId]);

  const set = (patch: Partial<ExportChoice>) => {
    setError(null);
    setChoice((c) => ({ ...c, ...patch }));
  };

  const download = async () => {
    setBusy(true);
    setError(null);
    try {
      const path = exportPath(choice, { docId: note.docId, vaultId, folderId: folder?.id ?? null }, readerTimeZone());
      const { data, disposition } = await api.downloadExport(path);
      const fallback = choice.scope === "folder" && folder ? `${folder.label}.zip` : `${note.label}.${choice.format}`;
      const name = filenameFrom(disposition, fallback);
      saveBlob(data, name);
      onDone(name);
    } catch (e) {
      setError(exportError(e));
      setBusy(false);
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="web-export" role="dialog" aria-modal="true" aria-labelledby="web-export-title">
        <h2 id="web-export-title">Export page</h2>
        <p className="web-export-sub">{note.label}</p>

        <div className="web-export-formats" role="radiogroup" aria-label="Format">
          {FORMATS.map((f, i) => (
            <button
              key={f.id}
              ref={i === 0 ? firstRef : undefined}
              type="button"
              role="radio"
              aria-checked={choice.format === f.id}
              className={`web-export-format${choice.format === f.id ? " is-on" : ""}`}
              onClick={() => set({ format: f.id })}
            >
              <span className="web-export-format-name">{f.name}</span>
              <span className="web-export-format-blurb">{f.blurb}</span>
            </button>
          ))}
        </div>

        {folder && (
          <>
            <div className="web-export-label" id="web-export-scope">
              What to export
            </div>
            <div className="web-export-seg" role="radiogroup" aria-labelledby="web-export-scope">
              <button
                type="button"
                role="radio"
                aria-checked={choice.scope === "page"}
                className={choice.scope === "page" ? "is-on" : ""}
                onClick={() => set({ scope: "page" })}
              >
                This page
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={choice.scope === "folder"}
                className={choice.scope === "folder" ? "is-on" : ""}
                onClick={() => set({ scope: "folder" })}
              >
                {folderLabel(folder.label, pages)}
              </button>
            </div>
          </>
        )}

        <div className="web-export-label">Include</div>
        <label className="web-export-check">
          <input type="checkbox" checked={choice.images} onChange={(e) => set({ images: e.target.checked })} />
          <span>
            Images and attachments
            <small>{imagesHint(choice.format)}</small>
          </span>
        </label>
        <label className="web-export-check">
          <input type="checkbox" checked={choice.stamp} onChange={(e) => set({ stamp: e.target.checked })} />
          <span>
            Verification stamp
            <small>Says whether it's approved or needs review, plus today's date and your name.</small>
          </span>
        </label>

        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-export-actions">
          <button type="button" className="web-btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="web-btn primary-dark" onClick={() => void download()} disabled={busy}>
            {busy ? "Exporting…" : downloadLabel(choice)}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
