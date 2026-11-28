// Page info (the rail's fifth tool, from the picked properties/page-info
// mockup): the open note's outline ("On this page", from the editor's own
// Markdown parse, so a `#` in a code fence is not a heading) and the notes
// that link to it ("Linked from", `GET …/notes/:docId/backlinks`, which the
// server computes over what this reader may open).

import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { ApiClient, NoteBacklink } from "../lib/api";
import { getEditorOutlineSnapshot, subscribeEditorOutline } from "../lib/editor/outline";
import { noteLabel } from "../lib/notePath";
import { backlinkFolder, outlineRows, uniqueBacklinks } from "./pageInfoModel";

type Links = { docId: string; status: "loading" } | { docId: string; status: "ready"; items: NoteBacklink[]; truncated: boolean } | { docId: string; status: "error" };

export function PageInfoPanel({
  api,
  vaultId,
  docId,
  onOpenNote,
}: {
  api: ApiClient;
  vaultId: string;
  docId: string;
  onOpenNote: (docId: string) => void;
}) {
  const snapshot = useSyncExternalStore(subscribeEditorOutline, getEditorOutlineSnapshot, getEditorOutlineSnapshot);
  const rows = outlineRows(snapshot.handle?.getHeadings() ?? []);

  return (
    <div className="web-info">
      <section aria-labelledby="web-info-outline">
        <h3 className="web-info-head" id="web-info-outline">
          On this page
        </h3>
        {rows.length === 0 ? (
          <p className="muted web-info-empty">This page has no headings.</p>
        ) : (
          <nav className="web-info-outline" aria-label="Page outline">
            {rows.map((r) => (
              <button
                key={`${r.from}:${r.level}`}
                type="button"
                className="web-info-heading"
                style={{ "--info-depth": r.depth } as CSSProperties}
                title={r.text}
                onClick={() => snapshot.handle?.navigate(r.from)}
              >
                {r.text}
              </button>
            ))}
          </nav>
        )}
      </section>
      <LinkedFrom api={api} vaultId={vaultId} docId={docId} onOpenNote={onOpenNote} />
    </div>
  );
}

/**
 * "Linked from": the pages that link to this one, over what this reader may open. Shared by
 * Page info and the Properties side panel.
 */
export function LinkedFrom({
  api,
  vaultId,
  docId,
  onOpenNote,
  icon,
}: {
  api: ApiClient;
  vaultId: string;
  docId: string;
  onOpenNote: (docId: string) => void;
  /** Drawn before the heading's words (the Properties panel's small arrow). */
  icon?: ReactNode;
}) {
  const [links, setLinks] = useState<Links | null>(null);
  useEffect(() => {
    let cancelled = false;
    setLinks({ docId, status: "loading" });
    api.noteBacklinks(vaultId, docId).then(
      (r) => !cancelled && setLinks({ docId, status: "ready", items: uniqueBacklinks(r.items, docId), truncated: r.truncated }),
      () => !cancelled && setLinks({ docId, status: "error" }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, docId]);
  const shown = links && links.docId === docId ? links : null;

  return (
    <section aria-labelledby="web-info-links">
      <h3 className="web-info-head" id="web-info-links">
        {icon}
        Linked from
        {shown?.status === "ready" && shown.items.length > 0 && (
          <span className="web-info-count">
            {shown.items.length}
            {shown.truncated ? "+" : ""} {shown.items.length === 1 ? "page" : "pages"}
          </span>
        )}
      </h3>
      {(!shown || shown.status === "loading") && <p className="muted web-info-empty">Loading…</p>}
      {shown?.status === "error" && <p className="web-info-empty">Couldn't load the pages that link here.</p>}
      {shown?.status === "ready" && shown.items.length === 0 && (
        <p className="muted web-info-empty">No other page links here yet.</p>
      )}
      {shown?.status === "ready" && shown.items.length > 0 && (
        <ul className="web-info-links">
          {shown.items.map((b) => (
            <li key={b.id}>
              <button type="button" className="web-info-link" onClick={() => onOpenNote(b.id)}>
                <span className="web-info-link-title">{noteLabel(b.path)}</span>
                {backlinkFolder(b.path) && <span className="web-info-link-folder muted">{backlinkFolder(b.path)}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
