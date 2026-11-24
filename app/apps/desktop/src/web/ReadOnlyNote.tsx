import { useEffect, useRef, useState } from "react";
import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import type { ApiClient } from "../lib/api";
import { createEditorState } from "../lib/editor";
import { editorMeasureStyle } from "../lib/editorMeasure";
import { EDITOR_MEASURE_DEFAULT } from "../lib/prefs";
import { deriveWsUrl } from "../lib/sync/syncManager";
import { EditorSkeleton } from "../components/EditorPlaceholders";
import "../components/editor.css";

export type NoteLoadState = "loading" | "ready" | "no-access" | "error";

/**
 * One note, READ-ONLY, straight from the server's Y.Doc.
 *
 * The doc comes from Hocuspocus at same-origin `/sync`, exactly the doc name
 * and per-doc token the desktop uses (`vault:<vaultId>/note:<docId>`, minted by
 * `POST /api/sync-token` with the session cookie). Nothing here ever writes to
 * that doc: the CodeMirror view is NOT bound to it (no `yCollab`), it is a
 * Reading-mode view whose text is replaced from the Y.Text on every change. So
 * the provider has nothing local to send: the only doc message it emits is the
 * handshake's empty diff. Live editing in the browser is the next unit (W3).
 */
export function ReadOnlyNote({
  api,
  vaultId,
  docId,
  title,
}: {
  api: ApiClient;
  vaultId: string;
  docId: string;
  title: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<NoteLoadState>("loading");

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setState("loading");
    let disposed = false;

    const view = new EditorView({
      state: createEditorState({
        doc: "",
        collab: false,
        getTitles: () => [],
        onNavigate: () => {},
        viewMode: { mode: "reading", compartment: new Compartment() },
      }),
      parent: host,
    });

    const doc = new Y.Doc();
    const text = doc.getText("content");
    const render = () => {
      const next = text.toString();
      if (next === view.state.doc.toString()) return;
      // A programmatic replace of the VIEW's text. The view is read-only to the
      // person and unbound from the Y.Doc, so this never becomes a CRDT edit.
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
    };
    text.observe(render);

    const provider = new HocuspocusProvider({
      url: deriveWsUrl(api.getBaseUrl()),
      name: `vault:${vaultId}/note:${docId}`,
      document: doc,
      token: async () => {
        try {
          return (await api.syncToken(docId)).token;
        } catch (e) {
          if (!disposed) {
            const status = (e as { status?: number }).status;
            setState(status === 403 || status === 404 ? "no-access" : "error");
          }
          return "";
        }
      },
      onSynced: () => {
        if (disposed) return;
        render();
        setState("ready");
      },
      onAuthenticationFailed: () => {
        if (!disposed) setState("no-access");
      },
    });

    return () => {
      disposed = true;
      text.unobserve(render);
      provider.destroy();
      doc.destroy();
      view.destroy();
    };
  }, [api, vaultId, docId]);

  return (
    <div className="editor-column web-note" style={editorMeasureStyle(EDITOR_MEASURE_DEFAULT)} data-readonly="true">
      <div className="web-note-head">
        <h1 className="web-note-title">{title}</h1>
      </div>
      <div className="editor-host-wrap">
        <div className="editor-host" ref={hostRef} aria-busy={state === "loading" || undefined} />
      </div>
      {state === "loading" && <EditorSkeleton />}
      {state === "no-access" && (
        <p className="web-note-message" role="status">
          You don't have access to this note.
        </p>
      )}
      {state === "error" && (
        <p className="web-note-message" role="status">
          Couldn't load this note. Check your connection and reload.
        </p>
      )}
    </div>
  );
}
