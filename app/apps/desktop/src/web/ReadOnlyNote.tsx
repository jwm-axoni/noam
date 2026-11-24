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
import { decideMarkdownLink, noteTitles, resolveWikilink } from "./links";
import { authFailedState, tokenFailureState, type NoteLoadState } from "./noteLoad";
import type { WebTreeNote } from "./tree";

export type { NoteLoadState };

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
 *
 * Links: `[[wikilinks]]` and relative note links resolve against the vault's
 * loaded tree (`./links`) and open through the web router (`onOpenNote`);
 * http(s)/mailto links open in a new tab with `noopener,noreferrer`; every
 * other scheme does nothing.
 */
export function ReadOnlyNote({
  api,
  vaultId,
  docId,
  title,
  path,
  notes,
  onOpenNote,
}: {
  api: ApiClient;
  vaultId: string;
  docId: string;
  title: string;
  /** This note's vault-relative path, which relative links resolve against. */
  path: string;
  /** Every note in the loaded tree, the targets links may resolve to. */
  notes: readonly WebTreeNote[];
  onOpenNote: (docId: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<NoteLoadState>("loading");
  // Read through refs: the view is built once per note, while the tree and the
  // router callback may change identity on any render.
  const linkContext = useRef({ path, notes, onOpenNote });
  linkContext.current = { path, notes, onOpenNote };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setState("loading");
    let disposed = false;

    const view = new EditorView({
      state: createEditorState({
        doc: "",
        collab: false,
        getTitles: () => noteTitles(linkContext.current.notes),
        onNavigate: (target) => {
          const hit = resolveWikilink(linkContext.current.notes, target);
          if (hit) linkContext.current.onOpenNote(hit.docId);
        },
        onOpenLink: (href) => {
          const { notes: list, path: from, onOpenNote: open } = linkContext.current;
          const action = decideMarkdownLink(list, from, href);
          if (action.kind === "external") window.open(action.url, "_blank", "noopener,noreferrer");
          else if (action.kind === "note") open(action.docId);
        },
        viewMode: { mode: "reading", compartment: new Compartment() },
      }),
      parent: host,
    });

    // Set when minting the sync token failed, so the server's refusal of the
    // empty token that follows cannot overwrite a connection error.
    let tokenFailure: "no-access" | "error" | null = null;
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
          const minted = (await api.syncToken(docId)).token;
          tokenFailure = null;
          return minted;
        } catch (e) {
          tokenFailure = tokenFailureState(e);
          if (!disposed) setState(tokenFailure);
          return "";
        }
      },
      onSynced: () => {
        if (disposed) return;
        render();
        setState("ready");
      },
      onAuthenticationFailed: () => {
        if (!disposed) setState(authFailedState(tokenFailure));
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
