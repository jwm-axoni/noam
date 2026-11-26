// "Move to a team…": takes a note out of the person's private My notes folder
// and into a folder the team can see. The server decides whether this person
// may write there; a refusal is shown in place, never retried silently.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApiClient } from "../lib/api";
import { moveError, movedPath } from "./mySettingsModel";
import { ICON } from "./WebChrome";

export function MoveToTeamDialog({
  api,
  note,
  targets,
  onMoved,
  onClose,
}: {
  api: ApiClient;
  note: { docId: string; path: string; label: string };
  targets: readonly { id: string; path: string; label: string }[];
  onMoved: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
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

  const move = async (t: { id: string; path: string }) => {
    setBusy(t.id);
    setError(null);
    try {
      await api.updateNote(note.docId, { relPath: movedPath(note.path, t.path), folderId: t.id });
      onMoved();
    } catch (e) {
      setError(moveError(e));
      setBusy(null);
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="web-move" role="dialog" aria-modal="true" aria-labelledby="web-move-title">
        <h2 id="web-move-title">Move "{note.label}" to a team</h2>
        <p className="web-features-muted">Everyone who can open the folder will see it. It leaves My notes.</p>
        {targets.length === 0 ? (
          <p className="web-features-muted">There's no team folder you can see in this workspace yet.</p>
        ) : (
          <ul className="web-move-list">
            {targets.map((t, i) => (
              <li key={t.id}>
                <button
                  ref={i === 0 ? firstRef : undefined}
                  type="button"
                  className="web-move-row"
                  disabled={busy !== null}
                  onClick={() => void move(t)}
                >
                  {ICON.folder}
                  <span>{t.label}</span>
                  {busy === t.id && <span className="web-features-muted">Moving…</span>}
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
