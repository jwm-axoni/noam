import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { ChangeSet, Compartment } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import * as Y from "yjs";
import type { ApiClient, CommentAnchor, CommentThread } from "../lib/api";
import type { NoteTitle } from "../lib/ipc";
import { createEditorState, editableExtensions, presentationExtensions, readOnlyGuardedKeymap } from "../lib/editor";
import { frontmatterField, propertiesMode as propertiesModeFacet, type PropertiesMode } from "../lib/editor/frontmatter";
import type { NoteHeaderOptions } from "../lib/editor/noteHeader";
import {
  extractOutline,
  getEditorOutlineSnapshot,
  notifyEditorOutlineChanged,
  setActiveEditorOutlineHandle,
  type EditorOutlineHandle,
} from "../lib/editor/outline";
import { sectionJump } from "../lib/editor/sectionJump";
import { commentRange, commentsExtension, DRAFT_COMMENT_ID, setCommentRanges, type CommentRange } from "../lib/editor/comments";
import {
  askBox,
  closeAskBox,
  openAskBox,
  selectionAskExtension,
  setAskTracked,
  askBoxField,
  type AskTrackedRange,
} from "../lib/editor/selectionAsk";
import { changeMarksField, setChangeMarks, type ChangeMarkSpec } from "../lib/editor/changeMarks";
import { remoteCursors } from "../lib/editor/remoteCursors";
import { refreshNoteTitles } from "../lib/editor/wikilinks";
import { editorMeasureStyle } from "../lib/editorMeasure";
import { EDITOR_MEASURE_DEFAULT } from "../lib/prefs";
import { PageTitle } from "./PageTitle";
import { pageWidthMeasure, usePageWidth, type PageWidth } from "./pageWidth";
import { DATABASE_ICON, DATABASE_PROPERTY_KEYS, readDatabase, type DatabaseConfig } from "./databaseModel";
import { presenceUser, withParticipantIdentity, type ParticipantIdentity } from "../lib/presence/color";
import { resolveRemoteIdentity, type Participant } from "../lib/presence/participants";
import type { DocSync } from "../lib/sync/syncManager";
import { EditorSkeleton } from "../components/EditorPlaceholders";
import "../components/editor.css";
import { refreshRelatedRecords, type RelatedQuery } from "../lib/editor/relatedRecords";
import { importWebImage, uploadCoverImage, uploadWebAttachment, WebAssetIndex } from "./blobAssets";
import { useWebHost } from "./host";
import {
  PRESENTATION_PROPERTY_KEYS,
  planRemoveCover,
  planSetCover,
  planSetCoverPosition,
  readCover,
  recentCoverImages,
  textOf,
  coverImageSrc,
  type Cover,
  type CoverPlan,
} from "./coverModel";
import { shownIcon } from "./iconModel";
import { PageIcon } from "./PageIcon";
import { readPageFace, type PageFace } from "./pageFaceModel";
import { clearPropertiesView, notifyPropertiesChanged, setPropertiesView } from "./propertiesHandle";
import { isRelationEntry, pageTypeOf } from "./relationsModel";
import { PageCover, type CoverActions } from "./PageCover";
import { relFor, resolveRel } from "./commentAnchors";
import { anchorAt, placeAnchor, type Placement } from "./commentsModel";
import { DocCacheBinding, docCacheKey, type DocCacheBackend } from "./docCache";
import { decideMarkdownLink, noteTitles, resolveWikilink } from "./links";
import {
  applyGrantToCache,
  createWebDocSync,
  grantBound,
  grantEditable,
  grantOnRecheck,
  liveLoadState,
  nextGrant,
  type WebGrant,
} from "./liveNoteModel";
import type { NoteLoadState } from "./noteLoad";
import {
  browserGrantStorage,
  grantToRemember,
  initialLocalGrant,
  rememberedGrant,
  rememberGrant,
  useLocalNotes,
  useLocalVault,
  type LocalNotes,
  type LocalOpenedNote,
} from "./localNotes";
import type { SyncStatus } from "../lib/sync/syncManager";
import type { WebTreeNote } from "./tree";

/**
 * The browser shell's reading column at a 15.5px body: the ~660px measure, or
 * the whole pane when the person picked Full width (`pageWidth.ts`, the top
 * bar's ↔ button). Same tokens the desktop's Content width preference sets, so
 * every inset follows.
 */
export function webNoteStyle(width: PageWidth) {
  return {
    ...editorMeasureStyle(EDITOR_MEASURE_DEFAULT),
    "--editor-measure": pageWidthMeasure(width),
    "--type-document-size": "15.5px",
  };
}

/** What a database page's own view (its tabs and rows, drawn under the text) gets from the open note. */
export interface LiveDatabaseControl {
  /** The page's text can be changed here, now. */
  editable: boolean;
  /**
   * Write one settings change to the page as ONE editor transaction (Yjs
   * undo, live sync), planned against the text right now. The refusal in
   * plain words, or null.
   */
  write: (plan: (doc: EditorView["state"]["doc"]) => CoverPlan) => string | null;
}

/** The Comments panel's side of the open note (see `lib/editor/comments.ts`). */
export interface LiveComments {
  threads: readonly CommentThread[];
  /** The thread whose card is open: its highlight is drawn darker and scrolled to. */
  active: string | null;
  /** The comment being written, highlighted like the active thread. */
  draft: CommentAnchor | null;
  /** "Comment" on a selection: the anchor for it, `rel` included. */
  onComment: (anchor: CommentAnchor) => void;
  onOpenThread: (id: string) => void;
  /** Where each thread's highlight is now (null = its text is gone), on every change. */
  onPlacements: (placements: ReadonlyMap<string, Placement>) => void;
}

/**
 * Ask on a selection (picked option B2). `offered` is read when the toolbar
 * is drawn, so Ask appears only while the page's Ask is on. On a desktop
 * width Ask opens the in-page box (`kind: "inline"`, a live
 * {@link SelectionAskSession}); below 700 px it hands the selected text to
 * the bottom sheet (`kind: "sheet"`).
 */
export interface LiveSelectionAsk {
  offered: () => boolean;
  onOpen: (open: { kind: "inline"; session: SelectionAskSession } | { kind: "sheet"; quote: string }) => void;
}

/**
 * One open Ask box under a selection, in the note's current view. Everything
 * it draws is decoration (`lib/editor/selectionAsk.ts`); only Keep writes,
 * through the note's edit handle. It closes itself when the view goes away
 * (a grant change rebuilds it, the note closes).
 */
export interface SelectionAskSession {
  id: number;
  docId: string;
  /** The selected text, exactly as it was in the editor. */
  quote: string;
  /** The editor's text over the selected range NOW (mapped through every edit since); null once closed. */
  currentQuote: () => string | null;
  /** The element the box is rendered into (a block widget under the selection's line). */
  host: HTMLElement;
  /** Draw these tracked changes (null removes them); ranges are in the editor's text now. */
  track: (ranges: readonly AskTrackedRange[] | null) => void;
  /** Open, and whether the text changed or a drawn change was touched since the last draw. */
  status: () => { open: boolean; changed: boolean; touched: boolean; drawn: boolean };
  /** Called whenever the box's state in the editor changes (and once when it closes). */
  subscribe: (cb: () => void) => () => void;
  close: () => void;
}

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
 * a fresh token: the kick locks the editor at once (`rechecking`), then
 * `read-only` rebuilds the view unbound, `synced` with edit unlocks it, and
 * `no-access` removes it and drops the cached copy.
 */
export function LiveNote({
  api,
  cache,
  orgId = null,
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
  propertiesMode = "visible",
  onShowSource,
  versionPreview,
  editHandle,
  byline,
  comments,
  selectionAsk,
  changeMarks,
  relationKeysFor,
  onChangeIcon,
  onRename,
  onTitleRefused,
  database,
  locked = false,
}: {
  /** Say why a typed title was not saved (the app's toast). */
  onTitleRefused?: (message: string) => void;
  /**
   * Rename the page to `nextPath` (same folder, same doc id). Given, the
   * heading is where an editor renames the page (`PageTitle`); resolves to why
   * it couldn't, in plain words, or null.
   */
  onRename?: (nextPath: string) => Promise<string | null>;
  /**
   * The verified lock (`verificationModel.ts verifiedLockUi`): a verified page
   * opens read-only until its reader chooses Edit. The view stays bound (live
   * edits from others still arrive); only editability flips, like a grant recheck.
   */
  locked?: boolean;
  /**
   * A database page (`databaseModel.ts`): draws its tabs and rows under the
   * page's text, from the settings read off the live text.
   */
  database?: (config: DatabaseConfig, control: LiveDatabaseControl) => ReactNode;
  /**
   * The icon beside the title was clicked (only offered while the page is
   * editable): open the picker at this point, starting from what is drawn.
   */
  onChangeIcon?: (at: { x: number; y: number }, face: PageFace) => void;
  api: ApiClient;
  cache: DocCacheBackend;
  /**
   * The open vault's organization. In the Mac app this is what finds the
   * vault's folder on this Mac (`./localNotes`); a tab ignores it.
   */
  orgId?: string | null;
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
  /**
   * How the frontmatter is drawn: `visible` is one quiet row of properties
   * under the title (the shared Properties panel in its row layout), `source`
   * the YAML itself. Reconfigured in place, never a rebuild.
   */
  propertiesMode?: PropertiesMode;
  /** The expanded Properties' "Show as YAML" (switches `propertiesMode` to source). */
  onShowSource?: () => void;
  /**
   * A past version shown OVER the live text (History tab hover), read-only and
   * unbound, as the desktop editor's version-preview overlay. Null: none.
   */
  versionPreview?: { content: string; label: string } | null;
  /**
   * Filled with this note's bound editor while there is one, so the Ask panel
   * can apply accepted suggestions as ONE ordinary editor transaction (Yjs
   * undo, live sync); set for any bound view (`editable()` reports the grant),
   * null while there is none.
   */
  editHandle?: MutableRefObject<LiveEditHandle | null>;
  /** Drawn under the title (the verification badge). */
  byline?: ReactNode;
  /** Inline comments: highlights, the selection's Comment button, click to open. */
  comments?: LiveComments;
  /** Ask on a selection: the toolbar's Ask button and the box under the text. */
  selectionAsk?: LiveSelectionAsk;
  /**
   * A knowledge base draft's "what changed" marks, for the text `forText`.
   * Pushed only while the editor holds exactly that text (otherwise the marks
   * on screen keep following the edits until a fresh set arrives); null
   * clears them.
   */
  changeMarks?: { forText: string; marks: readonly ChangeMarkSpec[] } | null;
  /**
   * The properties the page's type says hold pages (by the page's `type`). Those, and every
   * property that holds only links to pages, are relationships: the Properties side panel
   * draws them, and the row under the title leaves them out.
   */
  relationKeysFor?: (type: string | null) => readonly string[];
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  // The Mac app's folder seam (null in a tab), read through a ref: the doc
  // effect runs per note, not per render.
  const local = useLocalNotes();
  const localRef = useRef(local);
  localRef.current = local;
  // Bumped when a note opened from disk loses its bridge, to open it again.
  const [reopen, setReopen] = useState(0);
  const [state, setState] = useState<NoteLoadState>("loading");
  const [grant, setGrant] = useState<WebGrant>("unknown");
  const [session, setSession] = useState<OpenSession | null>(null);
  // Read through refs: views are built per grant, while the tree, the router
  // callback and the registry may change identity on any render.
  const context = useRef({ path, notes, onOpenNote, participants });
  context.current = { path, notes, onOpenNote, participants };
  // The bound editor and its editability compartment, so a grant change can
  // lock it SYNCHRONOUSLY from the provider callback, before React re-renders:
  // no keystroke can slip in between a server kick and the next commit.
  const editHandleRef = useRef(editHandle);
  editHandleRef.current = editHandle;
  const liveView = useRef<{ view: EditorView; editable: Compartment } | null>(null);
  const grantRef = useRef<WebGrant>("unknown");
  const lockedRef = useRef(locked);
  // Editable = the grant says edit AND the page is not verified-locked.
  const canWrite = (g: WebGrant) => grantEditable(g) && !lockedRef.current;
  const applyGrant = (g: WebGrant) => {
    grantRef.current = g;
    const live = liveView.current;
    if (live) live.view.dispatch({ effects: live.editable.reconfigure(editableExtensions(!canWrite(g))) });
    setGrant(g);
  };
  useEffect(() => {
    lockedRef.current = locked;
    const live = liveView.current;
    if (live) live.view.dispatch({ effects: live.editable.reconfigure(editableExtensions(!canWrite(grantRef.current))) });
  }, [locked]);
  const applyGrantRef = useRef(applyGrant);
  applyGrantRef.current = applyGrant;

  // The Properties display mode, one compartment per note (as Editor.tsx).
  const propsCompartment = useRef(new Compartment());
  const showSourceRef = useRef(onShowSource);
  showSourceRef.current = onShowSource;
  const propsModeRef = useRef(propertiesMode);
  propsModeRef.current = propertiesMode;
  const currentView = useRef<EditorView | null>(null);
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const relationKeysRef = useRef(relationKeysFor);
  relationKeysRef.current = relationKeysFor;
  const selectionAskRef = useRef(selectionAsk);
  selectionAskRef.current = selectionAsk;
  // Re-place every highlight in the current view (set per view below).
  const pushComments = useRef<(reveal: boolean) => void>(() => {});
  useEffect(() => {
    currentView.current?.dispatch({
      effects: propsCompartment.current.reconfigure(propertiesModeFacet.of(propertiesMode)),
    });
  }, [propertiesMode]);

  const changeMarksRef = useRef(changeMarks);
  changeMarksRef.current = changeMarks;
  const pushChangeMarks = useRef<() => void>(() => {});
  useEffect(() => pushChangeMarks.current(), [changeMarks]);

  // Threads, the open card or the draft changed: re-place, and bring the
  // open card's highlight into view.
  const commentsKey = comments ? `${comments.active ?? ""}|${comments.draft ? JSON.stringify(comments.draft) : ""}` : "";
  useEffect(() => pushComments.current(false), [comments?.threads]);
  useEffect(() => pushComments.current(true), [commentsKey]);

  // Images and attachments: embeds resolve through the vault's blob store
  // (`GET /api/blobs/:id`, see `./blobAssets`), with the desktop's own image
  // widget. When the blob list answers (or a re-list finds a just-pasted
  // image), the current view's presentation is rebuilt so its embeds redraw.
  const redrawEmbeds = useRef<() => void>(() => {});
  // Tell the open view the note list changed (a registry change: a note added,
  // moved, shared or unshared), so `![[note]]` embeds re-resolve and related
  // records refetch.
  const refreshTitles = useRef<() => void>(() => {});
  useEffect(() => refreshTitles.current(), [notes]);
  const [assets, setAssets] = useState<WebAssetIndex | null>(null);
  const webHost = useWebHost();
  // Bumped when the blob list answers, so the cover's image URL re-resolves.
  const [, setAssetsVersion] = useState(0);
  // In the Mac app, a path that is a file in the vault's folder is drawn from
  // there (offline too); the index is rebuilt once the folder is ready.
  const localReady = useLocalVault(orgId).state === "ready";
  useEffect(() => {
    const index = new WebAssetIndex({
      list: () => api.listVaultBlobs(vaultId),
      onChange: () => {
        redrawEmbeds.current();
        setAssetsVersion((v) => v + 1);
      },
      local: localReady ? (localRef.current?.attachments(vaultId) ?? null) : null,
    });
    setAssets(index);
    void index.load();
    return () => index.destroy();
  }, [api, vaultId, docId, localReady]);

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
    applyGrantRef.current("unknown");
    setSession(null);

    // The Mac app, with this vault's folder on this Mac: the note is opened
    // from its `.md` file through the desktop's own bridge (`./localNotes`),
    // so edits land on disk and it opens offline. Anything else (a tab, no
    // folder, a note not in it yet) keeps the browser path below.
    let localNote: LocalOpenedNote | null = null;
    const openBrowser = () =>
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
        applyGrantRef.current(g);
        setState(liveLoadState(status, hadCache || everSynced || text.length > 0));
        // The server says this person may not read the note: keep no copy.
        void applyGrantToCache(g, binding);
      };
      // A server kick / refused token / ACL change: stop taking keystrokes
      // until the re-mint's connection answers (see `grantOnRecheck`).
      const onAccessRecheck = () => {
        if (disposed) return;
        g = grantOnRecheck(g);
        applyGrantRef.current(g);
      };
      sync = createWebDocSync({ api, doc, vaultId, docId, onStatus, onAccessRecheck });
      onStatus(sync.status);
      setSession({ doc, text, sync, undo });
    });

    const openLocal = async (lc: LocalNotes, org: string) => {
      const grants = browserGrantStorage();
      let g: WebGrant = initialLocalGrant(rememberedGrant(grants, userId, docId));
      let opened: LocalOpenedNote | null = null;
      const onStatus = (status: SyncStatus) => {
        if (disposed || !opened) return;
        g = nextGrant(g, status, opened.sync.readOnly);
        const keep = grantToRemember(status, opened.sync.readOnly);
        if (keep) rememberGrant(grants, userId, docId, keep);
        applyGrantRef.current(g);
        // The folder's file is this Mac's copy: an empty note is empty, not unloaded.
        setState(liveLoadState(status, true));
      };
      const onAccessRecheck = () => {
        if (disposed) return;
        g = grantOnRecheck(g);
        applyGrantRef.current(g);
      };
      try {
        opened = await lc.open({ orgId: org, vaultId, docId, onStatus, onAccessRecheck, cancelled: () => disposed });
      } catch (e) {
        console.warn("[mac-folder] opening the note from disk failed; using the server copy", e);
        opened = null;
      }
      if (disposed) {
        opened?.close();
        return;
      }
      if (!opened) {
        openBrowser();
        return;
      }
      localNote = opened;
      // The bridge went away under the note (a rename, a delete, a vault
      // switch): open it again on whatever is true now.
      opened.onLost(() => {
        if (!disposed) setReopen((n) => n + 1);
      });
      undo.destroy();
      doc.destroy();
      applyGrantRef.current(g);
      onStatus(opened.sync.status);
      setSession({ doc: opened.doc, text: opened.text, sync: opened.sync, undo: opened.undo });
    };

    const lc = localRef.current;
    if (lc && orgId) void openLocal(lc, orgId);
    else openBrowser();

    return () => {
      disposed = true;
      if (localNote) {
        // The bridge owns its doc and undo; closing flushes the `.md` write.
        localNote.close();
        return;
      }
      sync?.destroy();
      // `destroy` encodes the final state synchronously before awaiting the write.
      void binding?.destroy();
      undo.destroy();
      doc.destroy();
    };
  }, [api, cache, userId, vaultId, docId, orgId, reopen]);

  // The page's cover, read from its frontmatter in the live text (so a
  // teammate's change, an agent's edit or the YAML source all redraw it).
  const [cover, setCover] = useState<Cover | null>(null);
  // Its icon and type, read the same way, for the outline icon beside the title.
  const [face, setFace] = useState<PageFace>({ icon: null, type: null });
  // A database page's settings, read the same way (null on every other page).
  const [db, setDb] = useState<DatabaseConfig | null>(null);
  useEffect(() => {
    if (!session) {
      setCover(null);
      setFace({ icon: null, type: null });
      setDb(null);
      return;
    }
    let last = "";
    let lastFace = "";
    let lastDb = "";
    const read = () => {
      // The frontmatter is at the top: a long body never needs splitting.
      const head = textOf(session.text.toString().slice(0, COVER_SCAN_CHARS));
      const nextFace = readPageFace(head);
      const faceKey = JSON.stringify(nextFace);
      if (faceKey !== lastFace) {
        lastFace = faceKey;
        setFace(nextFace);
      }
      const nextDb = readDatabase(head);
      const dbKey = JSON.stringify(nextDb);
      if (dbKey !== lastDb) {
        lastDb = dbKey;
        setDb(nextDb);
      }
      const next = readCover(head);
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      setCover(next);
    };
    read();
    session.text.observe(read);
    return () => session.text.unobserve(read);
  }, [session]);

  // Publish who we are on this note (cursor name + registry colour).
  useEffect(() => {
    if (!session) return;
    session.sync.awareness.setLocalStateField(
      "user",
      withParticipantIdentity(presenceUser(userId, userName), identity),
    );
  }, [session, userId, userName, identity]);

  // The view: bound to the Y.Text for an edit grant (editable) and while one
  // is being rechecked (locked), W2's unbound reading view otherwise. Rebuilt
  // only when that shape changes; editability alone is a compartment flip.
  const shape = grant === "none" ? "none" : grantBound(grant) ? "bound" : "reading";
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !session || !assets || shape === "none") return;
    const { text, sync, undo } = session;
    // A fresh resolver per redraw: the HTML-embed widget compares resolvers
    // (its `<img>` srcs are resolved when drawn), so a new one makes it redraw.
    const resolver = () => (src: string) => assets.resolve(context.current.path, src);
    const links = {
      resolveAsset: resolver(),
      getTitles: () => noteTitles(context.current.notes),
      onNavigate: (target: string) => {
        const hit = resolveWikilink(context.current.notes, target);
        if (hit) context.current.onOpenNote(hit.docId);
      },
      // The related-records view's rows, for THIS session (S2b): server-gated.
      related: (query: RelatedQuery) => api.relatedRecords(vaultId, docId, query),
      // A file card's size, for a blob this person may read.
      assetInfo: (src: string) => assets.info(context.current.path, src),
      onOpenLink: (href: string) => {
        const { notes: list, path: from, onOpenNote: open } = context.current;
        // An attachment (a file card's Open): its blob, in a new tab.
        const attachment = assets.attachmentPath(from, href);
        if (attachment) {
          webHost.openPathInNew(attachment);
          return;
        }
        const action = decideMarkdownLink(list, from, href);
        if (action.kind === "external") webHost.openExternal(action.url);
        else if (action.kind === "note") open(action.docId);
      },
    };

    const presentation = new Compartment();
    // Properties above the body: the shared note header without its title
    // widget (the title is the page's own heading, `PageTitle`, which renames
    // the page), the panel as one collapsed row that expands into the full
    // table (the picked properties-expanded mockup). Its edits are the panel's
    // usual span replacements, i.e. ordinary transactions on this view.
    const header: NoteHeaderOptions = {
      vaultId,
      docId,
      path: context.current.path,
      renameTo: async () => "Renaming isn't available here.",
      noteExists: async () => false,
      mode: propsModeRef.current,
      modeCompartment: propsCompartment.current,
      title: false,
      propertiesLayout: "expandable",
      // The cover has its own UI above the title and the icon its picker
      // beside it; every presentation key stays out of Properties.
      hiddenKeys: HIDDEN_PROPERTY_KEYS,
      // Relationships have their own place: the Properties side panel.
      hideEntry: (entry, all) => isRelationEntry(entry, relationKeysRef.current?.(pageTypeOf(all)) ?? []),
      onShowSource: () => showSourceRef.current?.(),
    };
    let current: EditorView | null = null;
    // Comments: placements are recomputed from the text a beat after typing
    // stops (decorations map through each edit meanwhile).
    let lastPlacements = "";
    let commentTimer: ReturnType<typeof setTimeout> | null = null;
    const placeComments = (view: EditorView, reveal: boolean) => {
      const c = commentsRef.current;
      const doc = view.state.doc.toString();
      // The view's offsets are the Y.Text's only while they hold the same text.
      const relUsable = doc === text.toString();
      const resolve = relUsable ? (rel: string) => resolveRel(text, rel) : undefined;
      const placements = new Map<string, Placement>();
      const ranges: CommentRange[] = [];
      for (const t of c?.threads ?? []) {
        const p = placeAnchor(doc, t.anchor, resolve);
        placements.set(t.id, p);
        if (p && (!t.resolved || t.id === c?.active)) ranges.push({ id: t.id, ...p });
      }
      if (c?.draft) {
        const p = placeAnchor(doc, c.draft, resolve);
        if (p) ranges.push({ id: DRAFT_COMMENT_ID, ...p });
      }
      view.dispatch({ effects: setCommentRanges.of({ ranges, active: c?.active ?? null }) });
      const key = JSON.stringify([...placements]);
      if (key !== lastPlacements) {
        lastPlacements = key;
        c?.onPlacements(placements);
      }
      const target = c?.draft ? DRAFT_COMMENT_ID : c?.active;
      const r = reveal && target ? commentRange(view.state, target) : null;
      if (r) {
        const at = view.coordsAtPos(r.from);
        if (!at || at.top < 72 || at.bottom > window.innerHeight - 48) {
          view.dispatch({ effects: EditorView.scrollIntoView(r.from, { y: "center" }) });
        }
      }
    };
    const placeChangeMarks = (view: EditorView) => {
      const c = changeMarksRef.current;
      if (!c) {
        view.dispatch({ effects: setChangeMarks.of([]) });
        return;
      }
      if (view.state.doc.toString() === c.forText) view.dispatch({ effects: setChangeMarks.of(c.marks) });
    };
    // The text can reach the server's (a sync landing, an undo) after the marks arrived.
    const changeMarksListener = EditorView.updateListener.of((u) => {
      const c = changeMarksRef.current;
      // Not from inside the update: dispatch on the next tick, if the view is still this one.
      if (u.docChanged && c && u.state.doc.length === c.forText.length) {
        setTimeout(() => {
          if (current === u.view) placeChangeMarks(u.view);
        }, 0);
      }
    });
    const commentsExt = commentsExtension(() => ({
      onComment: (from, to) => {
        const view = current;
        if (!view) return;
        const doc = view.state.doc.toString();
        const rel = doc === text.toString() ? relFor(text, from, to) : null;
        commentsRef.current?.onComment({ ...anchorAt(doc, from, to), rel });
        // The composer takes over: drop the selection (and with it the toolbar).
        view.dispatch({ selection: { anchor: to } });
      },
      onOpenThread: (id) => commentsRef.current?.onOpenThread(id),
      ...(selectionAskRef.current?.offered() ? { onAsk: (from: number, to: number, phone: boolean) => openSelectionAsk(from, to, phone) } : {}),
    }));
    // Ask on a selection: one box per view at a time, closed with the view.
    let ask: { session: SelectionAskSession; listeners: Set<() => void>; open: boolean } | null = null;
    let askSeq = 0;
    const notifyAsk = () => ask?.listeners.forEach((cb) => cb());
    const endAsk = () => {
      if (!ask) return;
      const was = ask;
      ask = null;
      was.open = false;
      was.listeners.forEach((cb) => cb());
      was.listeners.clear();
    };
    const openSelectionAsk = (from: number, to: number, phone: boolean) => {
      const view = current;
      const sa = selectionAskRef.current;
      if (!view || !sa) return;
      const quote = view.state.sliceDoc(from, to);
      if (phone) {
        // The sheet holds the quote now: collapse the selection so its toolbar does not sit over the sheet.
        view.dispatch({ selection: { anchor: to } });
        sa.onOpen({ kind: "sheet", quote });
        return;
      }
      if (ask) {
        const prev = ask;
        view.dispatch({ effects: closeAskBox.of({ id: prev.session.id }) });
        endAsk();
      }
      const id = ++askSeq;
      const host = document.createElement("div");
      host.className = "cm-ask-box-host cm-block-inset";
      const entry = { session: null as unknown as SelectionAskSession, listeners: new Set<() => void>(), open: true };
      const session: SelectionAskSession = {
        id,
        docId,
        quote,
        host,
        track: (ranges) => {
          if (!entry.open || !current) return;
          current.dispatch({ effects: setAskTracked.of({ id, tracked: ranges }) });
        },
        currentQuote: () => {
          const b = entry.open && current ? askBox(current.state) : null;
          return b && b.id === id && current ? current.state.sliceDoc(b.from, b.to) : null;
        },
        status: () => {
          const b = entry.open && current ? askBox(current.state) : null;
          if (!b || b.id !== id) return { open: false, changed: false, touched: false, drawn: false };
          return { open: true, changed: b.changed, touched: b.touched, drawn: !!b.tracked && !b.touched };
        },
        subscribe: (cb) => {
          entry.listeners.add(cb);
          return () => entry.listeners.delete(cb);
        },
        close: () => {
          if (!entry.open) return;
          if (current && askBox(current.state)?.id === id) current.dispatch({ effects: closeAskBox.of({ id }) });
          if (ask === entry) endAsk();
        },
      };
      entry.session = session;
      ask = entry;
      // The box takes over from the toolbar: the selection is drawn as a mark instead.
      view.dispatch({ selection: { anchor: to }, effects: openAskBox.of({ id, from, to, host }) });
      sa.onOpen({ kind: "inline", session });
    };
    const askListener = EditorView.updateListener.of((u) => {
      if (u.startState.field(askBoxField, false) !== u.state.field(askBoxField, false)) notifyAsk();
    });
    const askExt = [selectionAskExtension(), askListener];
    const commentsListener = EditorView.updateListener.of((u) => {
      if (!u.docChanged) return;
      if (commentTimer) clearTimeout(commentTimer);
      commentTimer = setTimeout(() => {
        commentTimer = null;
        if (current) placeComments(current, false);
      }, 300);
    });
    const stopComments = () => {
      if (commentTimer) clearTimeout(commentTimer);
      pushComments.current = () => {};
      endAsk();
      pushChangeMarks.current = () => {};
    };
    // Page info's outline reads the view on show; a doc change re-reads it.
    const outlineListener = EditorView.updateListener.of((u) => {
      if (u.docChanged) notifyEditorOutlineChanged();
      // The Properties side panel re-reads when the properties block or the view's editability changed.
      const locked = (st: typeof u.state) => st.readOnly || !st.facet(EditorView.editable);
      if (locked(u.startState) !== locked(u.state)) notifyPropertiesChanged(u.view);
      else if (u.docChanged) {
        const head = (st: typeof u.state) => {
          const fm = st.field(frontmatterField, false) ?? null;
          return fm ? st.sliceDoc(0, fm.to) : "";
        };
        if (head(u.startState) !== head(u.state)) notifyPropertiesChanged(u.view);
      }
    });
    const publishOutline = (view: EditorView): EditorOutlineHandle => {
      const handle: EditorOutlineHandle = {
        getHeadings: () => extractOutline(view.state),
        navigate: (offset) => {
          const anchor = Math.max(0, Math.min(offset, view.state.doc.length));
          view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "start", yMargin: 24 }) });
          view.focus();
        },
        topOf: (offset) => view.lineBlockAt(Math.max(0, Math.min(offset, view.state.doc.length))).top + view.contentDOM.getBoundingClientRect().top + view.documentPadding.top,
      };
      setActiveEditorOutlineHandle(handle);
      setPropertiesView(view);
      return handle;
    };
    const unpublishOutline = (handle: EditorOutlineHandle) => {
      if (getEditorOutlineSnapshot().handle === handle) setActiveEditorOutlineHandle(null);
    };
    redrawEmbeds.current = () => {
      if (!current) return;
      const mode = shape === "bound" ? "live" : "reading";
      current.dispatch({
        effects: presentation.reconfigure(presentationExtensions(mode, { ...links, resolveAsset: resolver() })),
      });
    };

    if (shape === "bound") {
      const awareness = sync.awareness;
      const editable = new Compartment();
      const view = new EditorView({
        state: createEditorState({
          doc: text.toString(),
          collab: true,
          ...links,
          header,
          // Paste / drop an image: the desktop's paste path, uploading to the
          // vault's blob store instead of writing to disk.
          saveAttachment: (bytes, ext) => uploadWebAttachment(api, vaultId, bytes, ext),
          // Web images in a pasted page: stored in the vault, not hotlinked.
          importImage: (url) => importWebImage(api, vaultId, url),
          viewMode: { mode: "live", compartment: presentation },
          extraExtensions: [
            yCollab(text, awareness, { undoManager: undo }),
            remoteCursors(text, awareness, (u) => resolveRemoteIdentity(context.current.participants, u)),
            keymap.of(readOnlyGuardedKeymap(yUndoManagerKeymap)),
            editable.of(editableExtensions(!canWrite(grantRef.current))),
            outlineListener,
            commentsExt,
            commentsListener,
            askExt,
            changeMarksField,
            changeMarksListener,
            sectionJump(docId),
            EditorView.updateListener.of((u) => {
              if (!u.selectionSet && !u.docChanged && !u.focusChanged) return;
              const line = u.state.doc.lineAt(u.state.selection.main.head).number;
              awareness.setLocalStateField("activity", { line, at: Date.now() });
            }),
          ],
        }),
        parent: host,
      });
      liveView.current = { view, editable };
      const handle: LiveEditHandle = {
        docId,
        text: () => view.state.doc.toString(),
        editable: () => canWrite(grantRef.current),
        apply: (ops) => {
          let changes = ChangeSet.empty(view.state.doc.length);
          for (const op of ops) {
            changes = changes.compose(
              // "\n" as the line separator, as the editor's state has: the
              // default splitter would drop the CR of an inserted "\r\n"
              // and shift every later op.
              ChangeSet.of({ from: op.index, to: op.index + op.deleteLength, insert: op.insert }, changes.newLength, "\n"),
            );
          }
          view.dispatch({ changes, userEvent: "input.ask" });
        },
      };
      if (editHandleRef.current) editHandleRef.current.current = handle;
      const outline = publishOutline(view);
      current = view;
      currentView.current = view;
      pushComments.current = (reveal) => placeComments(view, reveal);
      placeComments(view, true);
      pushChangeMarks.current = () => placeChangeMarks(view);
      placeChangeMarks(view);
      refreshTitles.current = () => {
        refreshNoteTitles(view);
        refreshRelatedRecords(view);
      };
      return () => {
        stopComments();
        current = null;
        currentView.current = null;
        redrawEmbeds.current = () => {};
        refreshTitles.current = () => {};
        liveView.current = null;
        if (editHandleRef.current?.current === handle) editHandleRef.current.current = null;
        unpublishOutline(outline);
        clearPropertiesView(view);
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
        header,
        viewMode: { mode: "reading", compartment: presentation },
        extraExtensions: [outlineListener, commentsExt, commentsListener, askExt, changeMarksField, sectionJump(docId)],
      }),
      parent: host,
    });
    // A read-only handle: the text on screen is what a reader approves (Verification), and
    // `editable()` false keeps every writer (the Ask's Apply) off it.
    const handle: LiveEditHandle = {
      docId,
      text: () => view.state.doc.toString(),
      editable: () => false,
      apply: () => {
        throw new Error("read-only view");
      },
    };
    if (editHandleRef.current) editHandleRef.current.current = handle;
    const outline = publishOutline(view);
    current = view;
    currentView.current = view;
    pushComments.current = (reveal) => placeComments(view, reveal);
    placeComments(view, true);
    pushChangeMarks.current = () => placeChangeMarks(view);
    placeChangeMarks(view);
    refreshTitles.current = () => {
      refreshNoteTitles(view);
      refreshRelatedRecords(view);
    };
    const render = () => {
      const next = text.toString();
      if (next === view.state.doc.toString()) return;
      // A programmatic replace of the VIEW's text. The view is read-only to the
      // person and unbound from the Y.Doc, so this never becomes a CRDT edit.
      // Only the span that differs, so what is drawn over the rest (an Ask
      // box under a selection) stays where it was.
      const prev = view.state.doc.toString();
      let start = 0;
      while (start < prev.length && start < next.length && prev.charCodeAt(start) === next.charCodeAt(start)) start++;
      let endPrev = prev.length;
      let endNext = next.length;
      while (endPrev > start && endNext > start && prev.charCodeAt(endPrev - 1) === next.charCodeAt(endNext - 1)) {
        endPrev--;
        endNext--;
      }
      view.dispatch({ changes: { from: start, to: endPrev, insert: next.slice(start, endNext) } });
      // Comment highlights are placed against the text, so re-place them over the new one now.
      placeComments(view, false);
      placeChangeMarks(view);
    };
    text.observe(render);
    return () => {
      stopComments();
      current = null;
      currentView.current = null;
      redrawEmbeds.current = () => {};
      refreshTitles.current = () => {};
      text.unobserve(render);
      if (editHandleRef.current?.current === handle) editHandleRef.current.current = null;
      unpublishOutline(outline);
      clearPropertiesView(view);
      view.destroy();
    };
  }, [session, shape, assets, api, vaultId, docId]);

  const chosenWidth = usePageWidth();
  // A database's table and board use the pane, whatever width the person reads text at.
  const pageWidth: PageWidth = db && database ? "full" : chosenWidth;
  const writable = grantEditable(grant) && !locked;
  const coverEditable = writable && shape === "bound";
  const coverActions: CoverActions = {
    set: (value) => applyCoverPlan(liveView.current?.view ?? null, (doc) => planSetCover(doc, value)),
    position: (y) => applyCoverPlan(liveView.current?.view ?? null, (doc) => planSetCoverPosition(doc, y)),
    remove: () => applyCoverPlan(liveView.current?.view ?? null, planRemoveCover),
    upload: (bytes, ext) => uploadCoverImage(api, vaultId, bytes, ext),
    importLink: (url) => importWebImage(api, vaultId, url),
    recent: async () => recentCoverImages(await api.listVaultBlobs(vaultId)),
    imageUrl: (p) => (assets ? assets.resolve(context.current.path, coverImageSrc(p)) : ""),
  };

  // A database page names its kind in a small line over the title. While its icon is still the one a new
  // database starts with, that line carries it and the title stands alone (as drawn); an icon someone
  // picked shows beside the title like on any page.
  const kickerIsIcon = !!db && !!database && face.icon?.kind === "lucide" && face.icon.id === DATABASE_ICON && !face.icon.color;
  return (
    <div
      className={`editor-column web-note${db && database ? " is-database" : ""}`}
      style={webNoteStyle(pageWidth)}
      data-width={pageWidth}
      data-readonly={writable ? undefined : "true"}
    >
      {state !== "no-access" && <PageCover slot="banner" cover={cover} editable={coverEditable} actions={coverActions} />}
      <div className="web-note-head">
        {state !== "no-access" && <PageCover slot="add" cover={cover} editable={coverEditable} actions={coverActions} />}
        {db && database && state !== "no-access" && (
          <p className="web-db-kicker">
            <PageIcon icon={{ id: DATABASE_ICON, color: "slate" }} />
            Database page
          </p>
        )}
        <div className="web-note-titleline">
          {state !== "no-access" &&
            !kickerIsIcon &&
            (coverEditable && onChangeIcon ? (
              <button
                type="button"
                className="web-note-icon is-button"
                aria-label="Change icon"
                title="Change icon"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  onChangeIcon({ x: r.left, y: r.bottom + 6 }, face);
                }}
              >
                <PageIcon icon={shownIcon(face.icon, face.type)} />
              </button>
            ) : (
              <span className="web-note-icon">
                <PageIcon icon={shownIcon(face.icon, face.type)} />
              </span>
            ))}
          <PageTitle title={title} path={path} editable={coverEditable && state !== "no-access"} onRename={onRename} onRefuse={onTitleRefused} />
        </div>
        {byline}
      </div>
      <div className="editor-host-wrap">
        <div className="editor-host" ref={hostRef} aria-busy={state === "loading" || undefined} />
        {versionPreview && assets && (
          <VersionPreview
            content={versionPreview.content}
            label={versionPreview.label}
            resolveAsset={(src) => assets.resolve(context.current.path, src)}
            getTitles={() => noteTitles(context.current.notes)}
          />
        )}
      </div>
      {db && database && state !== "no-access" && state !== "loading" && state !== "error" && (
        <div className="web-db">
          {database(db, {
            editable: coverEditable,
            write: (plan) => applyCoverPlan(liveView.current?.view ?? null, plan, "this database's settings can't change here", "input.database"),
          })}
        </div>
      )}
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

/**
 * The desktop editor's hover preview of a past version: a second, throwaway
 * CodeMirror over the live one. Read-only and never bound to the Y.Text, so
 * showing old text can never become an edit; destroyed when the hover ends.
 */
function VersionPreview({
  content,
  label,
  resolveAsset,
  getTitles,
}: {
  content: string;
  label: string;
  resolveAsset: (src: string) => string;
  getTitles: () => NoteTitle[];
}) {
  const host = useRef<HTMLDivElement>(null);
  const deps = useRef({ resolveAsset, getTitles });
  deps.current = { resolveAsset, getTitles };
  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      state: createEditorState({
        doc: content,
        collab: false,
        getTitles: () => deps.current.getTitles(),
        onNavigate: () => {},
        resolveAsset: (src: string) => deps.current.resolveAsset(src),
        viewMode: { mode: "reading", compartment: new Compartment() },
      }),
      parent: host.current,
    });
    return () => view.destroy();
  }, [content]);
  return (
    <div className="version-preview">
      <div className="version-preview-host" ref={host} />
      <span className="version-preview-pill" role="status">
        {label}
      </span>
    </div>
  );
}

/** The open note's bound editor, as the Ask panel uses it. */
export interface LiveEditHandle {
  docId: string;
  /** The editor's text now (equal to the Y.Text's). */
  text: () => string;
  editable: () => boolean;
  /** Apply sequential ops (each relative to the text after the previous) as one transaction. */
  apply: (ops: readonly { index: number; deleteLength: number; insert: string }[]) => void;
}

/**
 * Keys with their own UI, left out of the Properties row: the cover, the icon and a database's settings.
 * That includes `noam_kind` on every page (a marker the app reads, not something to edit in a table).
 */
export const HIDDEN_PROPERTY_KEYS: readonly string[] = [...PRESENTATION_PROPERTY_KEYS, ...DATABASE_PROPERTY_KEYS];

/** How much of the note's start `readCover` looks at (frontmatter longer than this has no cover here). */
const COVER_SCAN_CHARS = 64 * 1024;

/**
 * Write one cover change to the bound editor as ONE transaction (Yjs undo,
 * live sync, the `.md`), planned against the editor's text right now.
 * Returns the refusal in plain words, or null.
 */
function applyCoverPlan(
  view: EditorView | null,
  plan: (doc: EditorView["state"]["doc"]) => CoverPlan,
  what = "the cover can't change here",
  userEvent = "input.cover",
): string | null {
  if (!view || view.state.readOnly || !view.state.facet(EditorView.editable)) return "You can't edit this page right now.";
  const result = plan(view.state.doc);
  if (!result.ok) {
    return `This page's properties use YAML Noam won't rewrite, so ${what}. Edit it in the YAML source instead.`;
  }
  if (result.ops.length === 0) return null;
  let changes = ChangeSet.empty(view.state.doc.length);
  for (const op of result.ops) {
    changes = changes.compose(
      ChangeSet.of({ from: op.index, to: op.index + op.deleteLength, insert: op.insert }, changes.newLength, "\n"),
    );
  }
  view.dispatch({ changes, userEvent });
  return null;
}
