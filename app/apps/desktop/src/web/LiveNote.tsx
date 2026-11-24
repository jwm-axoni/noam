import { useEffect, useRef, useState } from "react";
import { Compartment } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import * as Y from "yjs";
import type { ApiClient } from "../lib/api";
import { createEditorState, editableExtensions, readOnlyGuardedKeymap } from "../lib/editor";
import { remoteCursors } from "../lib/editor/remoteCursors";
import { editorMeasureStyle } from "../lib/editorMeasure";
import { EDITOR_MEASURE_DEFAULT } from "../lib/prefs";
import { presenceUser, withParticipantIdentity, type ParticipantIdentity } from "../lib/presence/color";
import { resolveRemoteIdentity, type Participant } from "../lib/presence/participants";
import type { DocSync } from "../lib/sync/syncManager";
import { EditorSkeleton } from "../components/EditorPlaceholders";
import "../components/editor.css";
import { DocCacheBinding, docCacheKey, type DocCacheBackend } from "./docCache";
import { decideMarkdownLink, noteTitles, resolveWikilink } from "./links";
import { createWebDocSync, liveLoadState, nextGrant, type WebGrant } from "./liveNote";
import type { NoteLoadState } from "./noteLoad";
import type { WebTreeNote } from "./tree";

interface OpenSession {
  doc: Y.Doc;
  text: Y.Text;
  sync: DocSync;
  undo: Y.UndoManager;
}

/**
 * One note, live, in the browser.
 *
 * The Y.Doc is painted from the IndexedDB cache first (`./docCache`), then
 * synced by the desktop's own `DocSync` over same-origin `/sync`. With an edit
 * grant the CodeMirror view is bound to the Y.Text exactly as the desktop
 * editor is (`yCollab` + Yjs undo + the animated remote carets with registry
 * names and colours). Until the grant is known, and for a view-only grant, the
 * view is W2's read-only one: unbound from the Y.Doc, its text replaced from
 * the Y.Text on every change, so it can never produce a CRDT edit. A share
 * downgrade mid-session reaches here as `DocSync`'s in-band-kick reconnect with
 * a fresh token: `read-only` rebuilds the view unbound, `no-access` removes it
 * and drops the cached copy.
 */
export function LiveNote({
  api,
  cache,
  userId,
  userName,
  identity,
  participants,
  vaultId,
  docId,
  title,
  path,
  notes,
  onOpenNote,
}: {
  api: ApiClient;
  cache: DocCacheBackend;
  userId: string;
  userName: string;
  /** This user's registry row in the vault's org, once known. */
  identity: ParticipantIdentity | null;
  /** The org's participant registry, which remote carets resolve against. */
  participants: readonly Participant[];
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
  const [grant, setGrant] = useState<WebGrant>("unknown");
  const [session, setSession] = useState<OpenSession | null>(null);
  // Read through refs: views are built per grant, while the tree, the router
  // callback and the registry may change identity on any render.
  const context = useRef({ path, notes, onOpenNote, participants });
  context.current = { path, notes, onOpenNote, participants };

  // The doc, its cache entry and its provider: once per note.
  useEffect(() => {
    let disposed = false;
    let binding: DocCacheBinding | null = null;
    let sync: DocSync | null = null;
    const doc = new Y.Doc();
    const text = doc.getText("content");
    // yCollab adds its own sync origin to the tracked set; nothing else
    // (cache, server) is undoable.
    const undo = new Y.UndoManager(text, { trackedOrigins: new Set() });
    setState("loading");
    setGrant("unknown");
    setSession(null);

    void DocCacheBinding.open(cache, docCacheKey(userId, vaultId, docId), doc).then(({ binding: b, hadCache }) => {
      if (disposed) {
        void b.destroy();
        return;
      }
      binding = b;
      let g: WebGrant = "unknown";
      let everSynced = false;
      const onStatus = (status: Parameters<typeof nextGrant>[1]) => {
        if (disposed) return;
        if (status === "synced" || status === "read-only") everSynced = true;
        g = nextGrant(g, status, sync?.readOnly ?? false);
        setGrant(g);
        setState(liveLoadState(status, hadCache || everSynced || text.length > 0));
        // The server says this person may not read the note: keep no copy.
        if (g === "none") void binding?.discard();
      };
      sync = createWebDocSync({ api, doc, vaultId, docId, onStatus });
      onStatus(sync.status);
      setSession({ doc, text, sync, undo });
    });

    return () => {
      disposed = true;
      sync?.destroy();
      // `destroy` encodes the final state synchronously before awaiting the write.
      void binding?.destroy();
      undo.destroy();
      doc.destroy();
    };
  }, [api, cache, userId, vaultId, docId]);

  // Publish who we are on this note (cursor name + registry colour).
  useEffect(() => {
    if (!session) return;
    session.sync.awareness.setLocalStateField(
      "user",
      withParticipantIdentity(presenceUser(userId, userName), identity),
    );
  }, [session, userId, userName, identity]);

  // The view: bound and editable for an edit grant, W2's unbound reading view
  // otherwise. Rebuilt when the grant flips.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !session || grant === "none") return;
    const { text, sync, undo } = session;
    const links = {
      getTitles: () => noteTitles(context.current.notes),
      onNavigate: (target: string) => {
        const hit = resolveWikilink(context.current.notes, target);
        if (hit) context.current.onOpenNote(hit.docId);
      },
      onOpenLink: (href: string) => {
        const { notes: list, path: from, onOpenNote: open } = context.current;
        const action = decideMarkdownLink(list, from, href);
        if (action.kind === "external") window.open(action.url, "_blank", "noopener,noreferrer");
        else if (action.kind === "note") open(action.docId);
      },
    };

    if (grant === "edit") {
      const awareness = sync.awareness;
      const view = new EditorView({
        state: createEditorState({
          doc: text.toString(),
          collab: true,
          ...links,
          viewMode: { mode: "live", compartment: new Compartment() },
          extraExtensions: [
            yCollab(text, awareness, { undoManager: undo }),
            remoteCursors(text, awareness, (u) => resolveRemoteIdentity(context.current.participants, u)),
            keymap.of(readOnlyGuardedKeymap(yUndoManagerKeymap)),
            editableExtensions(false),
            EditorView.updateListener.of((u) => {
              if (!u.selectionSet && !u.docChanged && !u.focusChanged) return;
              const line = u.state.doc.lineAt(u.state.selection.main.head).number;
              awareness.setLocalStateField("activity", { line, at: Date.now() });
            }),
          ],
        }),
        parent: host,
      });
      return () => {
        view.destroy();
        // No caret left behind for peers once this view is gone (a downgrade).
        awareness.setLocalStateField("cursor", null);
      };
    }

    const view = new EditorView({
      state: createEditorState({
        doc: text.toString(),
        collab: false,
        ...links,
        viewMode: { mode: "reading", compartment: new Compartment() },
      }),
      parent: host,
    });
    const render = () => {
      const next = text.toString();
      if (next === view.state.doc.toString()) return;
      // A programmatic replace of the VIEW's text. The view is read-only to the
      // person and unbound from the Y.Doc, so this never becomes a CRDT edit.
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
    };
    text.observe(render);
    return () => {
      text.unobserve(render);
      view.destroy();
    };
  }, [session, grant]);

  return (
    <div
      className="editor-column web-note"
      style={editorMeasureStyle(EDITOR_MEASURE_DEFAULT)}
      data-readonly={grant === "edit" ? undefined : "true"}
    >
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
