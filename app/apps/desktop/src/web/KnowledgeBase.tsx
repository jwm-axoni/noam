// The knowledge base page (picked mockups, `docs/design/kb-page/`): the
// reader's published view, the editor's "Published / Draft" switch (option A)
// with the step strip and Submit for review, the reviewer's Send back and
// Verify and publish, the draft's "what changed / who changed it" marks, the
// "On this page" outline that follows the scroll, and the sidebar's
// KNOWLEDGE BASE page tree. Every decision is in the pure `kbModel.ts`; the
// server (`GET /api/notes/:docId/kb`, `POST …/kb/review`, the approvals POST)
// decides who may see and do what. A reader is only ever sent the published text.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { ApiClient, KbPerson, KnowledgeBaseRow, KnowledgeBaseTree, NoteKnowledgeBase } from "../lib/api";
import { createEditorState } from "../lib/editor";
import { extractOutline, getEditorOutlineSnapshot, subscribeEditorOutline, type OutlineHeading } from "../lib/editor/outline";
import type { ChangeMarkSpec } from "../lib/editor/changeMarks";
import { colorForUser } from "../lib/presence/color";
import { toast } from "../lib/toast";
import { sha256Text } from "../lib/workflows/packages/bytes";
import "../components/editor.css";
import {
  ACTION_BUSY,
  ACTION_LABEL,
  actionsFor,
  bylineFor,
  changeCards,
  changeMarks,
  changesLine,
  dayWord,
  draftCount,
  draftText,
  kbErrorText,
  kbPlaceLabel,
  personName,
  publishReadersNote,
  reviewersLine,
  showSwitch,
  stepsFor,
  type KbAction,
  type KbSide,
  KB_SHOWING_DRAFT,
} from "./kbModel";
import { WebAssetIndex } from "./blobAssets";
import { coverImageSrc, readCover, textOf } from "./coverModel";
import { shownIcon } from "./iconModel";
import { PageCover, type CoverActions } from "./PageCover";
import { PageIcon } from "./PageIcon";
import { readPageFace } from "./pageFaceModel";
import { useWebHost } from "./host";
import { moveError, movedPath } from "./mySettingsModel";
import { decideMarkdownLink, noteTitles, resolveWikilink } from "./links";
import { outlineRows } from "./pageInfoModel";
import { shortDate } from "./reviewModel";
import { initials } from "./verificationModel";
import { webNoteStyle, type LiveEditHandle } from "./LiveNote";
import { usePageWidth } from "./pageWidth";
import { clearPropertiesView, setPropertiesView } from "./propertiesHandle";
import type { WebTreeNote } from "./tree";
import { ICON } from "./WebChrome";

// ---- Data -----------------------------------------------------------------------

export type KbLoad = { status: "loading" } | { status: "none"; canEdit: boolean } | { status: "ready"; value: NoteKnowledgeBase } | { status: "error"; message: string };

/**
 * The open page's knowledge base state. `none` = not in a knowledge base (and
 * not a published-only page), so the page is an ordinary one. Re-read when the
 * tab comes back, and every few seconds while the draft side is shown and the
 * editor's text has moved on from what the marks describe.
 */
export function useNoteKb(api: ApiClient, docId: string | null) {
  const [state, setState] = useState<{ docId: string; value: KbLoad } | null>(null);
  const seq = useRef(0);
  const reload = useCallback(() => {
    if (!docId) return;
    const mine = ++seq.current;
    api.noteKnowledgeBase(docId).then(
      (value) =>
        mine === seq.current &&
        setState({ docId, value: value.knowledgeBase ? { status: "ready", value } : { status: "none", canEdit: value.canEdit === true } }),
      (e: unknown) => {
        if (mine !== seq.current) return;
        const status = (e as { status?: number })?.status;
        if (status === 404 || status === 403) return setState({ docId, value: { status: "none", canEdit: false } });
        // A background re-read that fails (a blip, a timeout) keeps the answer on screen: dropping it
        // would swap someone reading Published onto the live draft.
        setState((prev) =>
          prev && prev.docId === docId && prev.value.status === "ready" ? prev : { docId, value: { status: "error", message: kbErrorText(e) } },
        );
      },
    );
  }, [api, docId]);
  useEffect(() => reload(), [reload]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisible = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reload]);
  const load: KbLoad = state && state.docId === docId ? state.value : { status: "loading" };
  return { load, reload };
}

/** Re-read the draft's changes a beat after the editor's text stops matching them. */
export function useKbChangesRefresh(
  load: KbLoad,
  side: KbSide,
  editHandle: MutableRefObject<LiveEditHandle | null>,
  reload: () => void,
) {
  // The text the answer describes: the draft its changes rebuild, or with no changes the
  // published text itself. A page never published has nothing to re-read.
  const text =
    load.status !== "ready" ? null : load.value.changes ? draftText(load.value.changes.ops) : (load.value.published?.content ?? null);
  const live = load.status === "ready" && load.value.access === "live";
  useEffect(() => {
    if (!live || side !== "published") return;
    // On the Published side there is no editor to compare with: re-read now and then, so the
    // switch's count and the steps follow a teammate's edits or a reviewer's publish.
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, 20000);
    return () => window.clearInterval(timer);
  }, [live, side, reload]);
  useEffect(() => {
    if (!live || side !== "draft") return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const h = editHandle.current;
      if (!h) return;
      const now = h.text();
      if (text !== null && now !== text) reload();
    }, 6000);
    return () => window.clearInterval(timer);
  }, [live, side, text, editHandle, reload]);
}

/** The colour a person's initials sit on: their registry colour (the same hash the server uses). */
export function personColor(p: KbPerson | null): string {
  return p ? colorForUser(p.id) : "var(--text-faint)";
}

/** The draft's marks, for LiveNote. */
export function markSpecs(kb: NoteKnowledgeBase): { forText: string; marks: ChangeMarkSpec[] } | null {
  if (!kb.changes) return null;
  return {
    forText: draftText(kb.changes.ops),
    marks: changeMarks(kb.changes.ops).map((m) =>
      m.kind === "who"
        ? { kind: "who", at: m.at, name: personName(m.by), initials: initials(personName(m.by)), color: personColor(m.by) }
        : m,
    ),
  };
}

// ---- Top bar: the switch and the review buttons ------------------------------------

export function KbSwitch({ kb, side, onSide }: { kb: NoteKnowledgeBase; side: KbSide; onSide: (s: KbSide) => void }) {
  if (!showSwitch(kb)) return null;
  const count = draftCount(kb);
  return (
    <div className="web-kb-switch" role="group" aria-label="Which version">
      <button type="button" className={side === "published" ? "is-on" : ""} aria-pressed={side === "published"} onClick={() => onSide("published")}>
        {ICON.shield}
        <span>Published</span>
      </button>
      <button type="button" className={side === "draft" ? "is-on" : ""} aria-pressed={side === "draft"} onClick={() => onSide("draft")}>
        {ICON.pencil}
        <span>Draft</span>
        {count !== null && (
          <span className="web-kb-switch-count" aria-label={`${count} ${count === 1 ? "change" : "changes"}`}>
            {count}
          </span>
        )}
      </button>
    </div>
  );
}

export function KbActions({
  api,
  docId,
  kb,
  side,
  editHandle,
  onDone,
  onShowDraft,
}: {
  api: ApiClient;
  docId: string;
  kb: NoteKnowledgeBase;
  /** The side on screen: publishing is only from the draft the reviewer is looking at. */
  side: KbSide;
  editHandle: MutableRefObject<LiveEditHandle | null>;
  onDone: () => void;
  /** Verify and publish on the Published side opens the draft first, so the reviewer sees what goes out. */
  onShowDraft?: () => void;
}) {
  const [busy, setBusy] = useState<KbAction | null>(null);
  const actions = actionsFor(kb);
  if (actions.length === 0) return null;
  const run = async (a: KbAction) => {
    if (busy) return;
    if (a === "publish" && side !== "draft" && onShowDraft) {
      onShowDraft();
      toast(KB_SHOWING_DRAFT);
      return;
    }
    setBusy(a);
    try {
      if (a === "publish") {
        // Publish exactly the draft on screen: the editor's text, hashed here. The server refuses
        // it if the draft moved on, so an edit the reviewer never saw is never published.
        if (side !== "draft") throw Object.assign(new Error(""), { body: { code: "kb_not_on_draft" } });
        const h = editHandle.current;
        if (!h || h.docId !== docId) throw Object.assign(new Error(""), { body: { code: "kb_draft_not_loaded" } });
        await api.approveNote(docId, await sha256Text(h.text()));
        toast("Verified and published. Readers now see this version.");
      } else if (a === "submit") {
        await api.knowledgeBaseReview(docId, "submit");
        toast("Submitted for review.");
      } else {
        await api.knowledgeBaseReview(docId, "send_back");
        toast("Sent back to Draft.");
      }
    } catch (e) {
      toast(kbErrorText(e), "error");
    } finally {
      setBusy(null);
      onDone();
    }
  };
  return (
    <div className="web-kb-actions">
      {actions.map((a) => (
        <button
          key={a}
          type="button"
          className={`web-btn${a === "send_back" ? "" : " primary-dark"}`}
          disabled={busy !== null}
          onClick={() => void run(a)}
        >
          {busy === a ? ACTION_BUSY[a] : ACTION_LABEL[a]}
        </button>
      ))}
    </div>
  );
}

// ---- Under the title: the byline and the steps ---------------------------------------

const CLOCK = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="1.8" />
    <path d="M12 8v4.5l3 2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
);
const CHECK_CIRCLE = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
    <path d="m8.5 12.2 2.4 2.4 4.6-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function KbPersonDot({ person, size = 26 }: { person: KbPerson | null; size?: number }) {
  const name = personName(person);
  return (
    <span className="web-kb-dot" style={{ background: personColor(person), width: size, height: size, fontSize: size * 0.4 } as CSSProperties} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

export function KbByline({ kb, side, onChanges }: { kb: NoteKnowledgeBase; side: KbSide; onChanges?: () => void }) {
  const b = bylineFor(kb, side, Date.now());
  return (
    <div className="web-note-byline web-kb-byline">
      <KbPersonDot person={kb.author} />
      <span className="web-kb-by">By {b.author}</span>
      {b.kind === "verified" ? (
        <>
          <span className="web-kb-state is-verified">
            {CHECK_CIRCLE}
            Verified
          </span>
          {b.date && <span className="web-kb-detail">· {b.date}</span>}
        </>
      ) : b.kind === "in_review" ? (
        <>
          <span className="web-kb-state is-review">
            {CLOCK}
            In review
          </span>
          <span className="web-kb-detail">· {b.detail}</span>
        </>
      ) : (
        <>
          <span className="web-kb-state is-draft">
            {ICON.pencil}
            Draft
          </span>
          {kb.changes && kb.changes.count > 0 && onChanges ? (
            <button type="button" className="web-kb-detail web-kb-link" onClick={onChanges} title="See every change since it was published">
              · {b.detail}
            </button>
          ) : (
            <span className="web-kb-detail">· {b.detail}</span>
          )}
        </>
      )}
    </div>
  );
}

export function KbSteps({ kb }: { kb: NoteKnowledgeBase }) {
  const s = stepsFor(kb, Date.now());
  const step = (n: 1 | 2 | 3, label: string) => {
    const state = n < s.current ? "done" : n === s.current ? "current" : "todo";
    return (
      <li className={`web-kb-step is-${state}`} aria-current={state === "current" ? "step" : undefined}>
        <span className="web-kb-step-n">{state === "done" ? ICON.check : n}</span>
        <span>{label}</span>
      </li>
    );
  };
  return (
    <div className="web-kb-steps">
      <ol aria-label="Steps to publish">
        {step(1, "Draft")}
        <li className="web-kb-step-arrow" aria-hidden="true">→</li>
        {step(2, "In review")}
        <li className="web-kb-step-arrow" aria-hidden="true">→</li>
        {step(3, "Verified")}
      </ol>
      <span className="web-kb-steps-note">{s.note}</span>
    </div>
  );
}

// ---- The published text, read-only ------------------------------------------------

export interface OutlineSource {
  headings: () => readonly OutlineHeading[];
  /** Where a heading sits on screen now (px from the viewport top), or null. */
  topOf: (from: number) => number | null;
  navigate: (from: number) => void;
}

function outlineSourceFor(view: EditorView): OutlineSource {
  return {
    headings: () => extractOutline(view.state),
    topOf: (from) => {
      const pos = Math.max(0, Math.min(from, view.state.doc.length));
      return view.lineBlockAt(pos).top + view.contentDOM.getBoundingClientRect().top + view.documentPadding.top;
    },
    navigate: (from) => {
      const anchor = Math.max(0, Math.min(from, view.state.doc.length));
      view.dispatch({ effects: EditorView.scrollIntoView(anchor, { y: "start", yMargin: 24 }) });
    },
  };
}

/**
 * The published text drawn by the editor's own reading mode in a throwaway
 * read-only view (never bound to a doc, so nothing here can become an edit),
 * with the page's title and byline above it like the live editor's.
 */
export function KbPublishedDoc({
  api,
  vaultId,
  path,
  title,
  content,
  notes,
  onOpenNote,
  byline,
  onOutline,
}: {
  api: ApiClient;
  vaultId: string;
  /** The page's path, which its relative image links resolve against. */
  path: string;
  title: string;
  content: string;
  notes: readonly WebTreeNote[];
  onOpenNote: (docId: string) => void;
  byline: ReactNode;
  onOutline: (source: OutlineSource | null) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  // Images resolve through the workspace's blob store, as in the live editor.
  const [assets, setAssets] = useState<WebAssetIndex | null>(null);
  const [assetsVersion, setAssetsVersion] = useState(0);
  useEffect(() => {
    const index = new WebAssetIndex({ list: () => api.listVaultBlobs(vaultId), onChange: () => setAssetsVersion((v) => v + 1) });
    setAssets(index);
    void index.load();
    return () => index.destroy();
  }, [api, vaultId]);
  const resolveAsset = (src: string) => (assets ? assets.resolve(path, src) : "");
  const attachmentPath = (src: string) => (assets ? assets.attachmentPath(path, src) : null);
  const webHost = useWebHost();
  const ctx = useRef({ notes, path, onOpenNote, resolveAsset, attachmentPath, onOutline });
  ctx.current = { notes, path, onOpenNote, resolveAsset, attachmentPath, onOutline };
  useEffect(() => {
    if (!host.current) return;
    const view = new EditorView({
      state: createEditorState({
        doc: stripFrontmatter(content),
        collab: false,
        getTitles: () => noteTitles(ctx.current.notes),
        onNavigate: (target: string) => {
          const hit = resolveWikilink(ctx.current.notes, target);
          if (hit) ctx.current.onOpenNote(hit.docId);
        },
        resolveAsset: (src: string) => ctx.current.resolveAsset(src),
        // Ordinary Markdown links, as in the live editor: an attachment opens its blob, a web
        // link a new tab, a relative link the note it names.
        onOpenLink: (href: string) => {
          const attachment = ctx.current.attachmentPath(href);
          if (attachment) {
            webHost.openPathInNew(attachment);
            return;
          }
          const action = decideMarkdownLink(ctx.current.notes, ctx.current.path, href);
          if (action.kind === "external") webHost.openExternal(action.url);
          else if (action.kind === "note") ctx.current.onOpenNote(action.docId);
        },
        viewMode: { mode: "reading", compartment: new Compartment() },
      }),
      parent: host.current,
    });
    const source = outlineSourceFor(view);
    ctx.current.onOutline(source);
    return () => {
      ctx.current.onOutline(null);
      view.destroy();
    };
  }, [content, assets, assetsVersion]);
  // The Properties side panel reads a page's properties off an editor. The drawn view holds
  // the body only, so the published properties go in a second view that is never drawn,
  // never bound and never editable: the panel shows them and offers no change.
  useEffect(() => {
    const properties = new EditorView({
      state: EditorState.create({ doc: content, extensions: [EditorState.readOnly.of(true), EditorView.editable.of(false)] }),
    });
    setPropertiesView(properties);
    return () => {
      clearPropertiesView(properties);
      properties.destroy();
    };
  }, [content]);
  // The cover and icon the PUBLISHED text asks for, drawn like the draft's (never editable here).
  const head = useMemo(() => textOf(content.slice(0, PUBLISHED_HEAD_CHARS)), [content]);
  const cover = useMemo(() => readCover(head), [head]);
  const face = useMemo(() => readPageFace(head), [head]);
  const coverActions: CoverActions = {
    set: () => READ_ONLY_COVER,
    position: () => READ_ONLY_COVER,
    remove: () => READ_ONLY_COVER,
    upload: () => Promise.reject(new Error(READ_ONLY_COVER)),
    importLink: () => Promise.reject(new Error(READ_ONLY_COVER)),
    recent: async () => [],
    imageUrl: (p) => (assets ? assets.resolve(path, coverImageSrc(p)) : ""),
  };
  const pageWidth = usePageWidth();
  return (
    <div className="editor-column web-note web-kb-published" style={webNoteStyle(pageWidth)} data-width={pageWidth} data-readonly="true">
      <PageCover slot="banner" cover={cover} editable={false} actions={coverActions} />
      <div className="web-note-head">
        <div className="web-note-titleline">
          <span className="web-note-icon">
            <PageIcon icon={shownIcon(face.icon, face.type)} />
          </span>
          <h1 className="web-note-title">{title}</h1>
        </div>
        {byline}
      </div>
      <div className="editor-host-wrap">
        <div className="editor-host" ref={host} />
      </div>
    </div>
  );
}

/** How much of the published text the cover and icon are read from (as LiveNote's scan). */
const PUBLISHED_HEAD_CHARS = 64 * 1024;
const READ_ONLY_COVER = "The published version can't be changed here.";

/** A reader sees the page, not its properties: the YAML block is left out of the published view. */
export function stripFrontmatter(md: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(md);
  return m ? md.slice(m[0].length).replace(/^\s*\n/, "") : md;
}

// ---- On this page --------------------------------------------------------------

/** The open editor's outline as an {@link OutlineSource}, and a revision that moves on every doc change. */
export function useEditorOutlineSource(): { source: OutlineSource | null; revision: number } {
  const snap = useSyncExternalStore(subscribeEditorOutline, getEditorOutlineSnapshot, getEditorOutlineSnapshot);
  const handle = snap.handle;
  const source = useMemo<OutlineSource | null>(
    () =>
      handle
        ? {
            headings: () => handle.getHeadings(),
            topOf: (from) => handle.topOf?.(from) ?? null,
            navigate: (from) => handle.navigate(from),
          }
        : null,
    [handle],
  );
  return { source, revision: snap.revision };
}

/**
 * The right-hand outline (picked mockup): the page's headings, the one the
 * reader is in marked, following the scroll. Wide screens only (CSS).
 */
export function KbOutline({ source, revision }: { source: OutlineSource | null; revision: number }) {
  const [active, setActive] = useState<number | null>(null);
  const rows = useMemo(() => (source ? outlineRows(source.headings()) : []), [source, revision]);
  useEffect(() => {
    if (!source || rows.length === 0) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      // The last heading whose top has passed under the bar is the one being read.
      let hit: number | null = rows[0].from;
      for (const r of rows) {
        const top = source.topOf(r.from);
        if (top !== null && top <= 140) hit = r.from;
      }
      setActive(hit);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [source, rows]);
  if (!source || rows.length === 0) return null;
  return (
    <nav className="web-kb-outline" aria-label="On this page">
      <h2>On this page</h2>
      <ol>
        {rows.map((r) => (
          <li key={`${r.from}:${r.level}`}>
            <button
              type="button"
              className={active === r.from ? "is-active" : ""}
              aria-current={active === r.from ? "location" : undefined}
              style={{ "--kb-depth": r.depth } as CSSProperties}
              onClick={() => source.navigate(r.from)}
              title={r.text}
            >
              {r.text}
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

// ---- Changes since published (the shared "View changes" card) ------------------------

export function KbChangesDialog({
  kb,
  title,
  onClose,
  actions,
}: {
  kb: NoteKnowledgeBase;
  title: string;
  onClose: () => void;
  actions: ReactNode;
}) {
  const cards = useMemo(() => (kb.changes ? changeCards(kb.changes.ops) : []), [kb]);
  const now = Date.now();
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const publishedOn = shortDate(kb.published?.publishedAt ?? null, now);
  return (
    <div className="web-modal-scrim" onClick={onClose}>
      <div className="web-kb-changes" role="dialog" aria-modal="true" aria-labelledby="web-kb-changes-title" onClick={(e) => e.stopPropagation()}>
        <div className="web-kb-changes-head">
          <h2 id="web-kb-changes-title">Changes since published</h2>
          <button ref={closeRef} type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            {ICON.close}
          </button>
        </div>
        <p className="web-kb-changes-sub">
          {title}
          {publishedOn ? ` · published ${publishedOn}` : ""}
          {kb.published?.publishedBy ? ` by ${personName(kb.published.publishedBy)}` : ""} · {changesLine(kb)}
        </p>
        <div className="web-kb-changes-list">
          {cards.map((c, i) => (
            <article key={i} className="web-kb-change">
              <header>
                <KbPersonDot person={c.by} size={24} />
                <strong>{personName(c.by)}</strong>
                {c.at && <span className="web-kb-detail">· {dayWord(c.at, now)}</span>}
              </header>
              <p>
                {c.runs.map((r, k) =>
                  r.t === "+" ? (
                    <ins key={k}>{r.text}</ins>
                  ) : r.t === "-" ? (
                    <del key={k}>{r.text}</del>
                  ) : (
                    <span key={k}>{r.text}</span>
                  ),
                )}
              </p>
            </article>
          ))}
        </div>
        <footer className="web-kb-changes-foot">
          <span>Readers and agents keep the {publishedOn} version until this is verified.</span>
          {actions}
        </footer>
      </div>
    </div>
  );
}

// ---- The sidebar's KNOWLEDGE BASE section ---------------------------------------------

export function useKnowledgeBases(api: ApiClient, orgId: string | null, refreshKey = 0) {
  const [rows, setRows] = useState<{ orgId: string; rows: KnowledgeBaseRow[] } | null>(null);
  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    api.listKnowledgeBases(orgId).then(
      (r) => !cancelled && setRows({ orgId, rows: r }),
      () => !cancelled && setRows({ orgId, rows: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, refreshKey]);
  return rows && rows.orgId === orgId ? rows.rows : null;
}

/** The knowledge base's tree as this person reads it, and whether the read has answered (a failed read answers with no tree). */
export function useKbTreeState(
  api: ApiClient,
  kb: KnowledgeBaseRow | null,
  refreshKey: string,
): { tree: KnowledgeBaseTree | null; settled: boolean } {
  const [tree, setTree] = useState<{ key: string; tree: KnowledgeBaseTree | null } | null>(null);
  const key = kb ? `${kb.vaultId}:${kb.folderId}` : "";
  useEffect(() => {
    if (!kb) return;
    let cancelled = false;
    api.knowledgeBaseTree(kb.vaultId, kb.folderId).then(
      (t) => !cancelled && setTree({ key, tree: t }),
      () => !cancelled && setTree({ key, tree: null }),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key, refreshKey]);
  return tree && tree.key === key ? { tree: tree.tree, settled: true } : { tree: null, settled: false };
}

/** Verify and publish from the changes view needs the same revision as the top bar's. */
export async function revisionOfText(text: string): Promise<string> {
  return sha256Text(text);
}

// ---- Publish to knowledge base ----------------------------------------------------

/**
 * Moves an ordinary page into a knowledge base and submits it for review (the shared
 * mockup's right half). It's the same page: the move keeps its doc id, so links and history
 * come along. Readers see nothing of it until a reviewer verifies it, or, for a page approved
 * before the move, that approved version meanwhile. The move is the
 * ordinary note PATCH (the server decides who may write there); if the move lands and the
 * submit is refused, the page sits in the knowledge base as a Draft and the person is told.
 */
export function PublishToKbDialog({
  api,
  orgId,
  note,
  targets,
  onDone,
  onClose,
}: {
  api: ApiClient;
  orgId: string;
  note: { docId: string; path: string; label: string };
  targets: readonly KnowledgeBaseRow[];
  /** `refused`: the submit's refusal in plain words, when the move landed but the submit did not. */
  onDone: (refused: string | null) => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState(targets[0]?.folderId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [members, setMembers] = useState<{ role: string }[] | null>(null);
  // undefined while loading or when it could not be read (the line is then left out); null = never approved.
  const [approvedAt, setApprovedAt] = useState<string | null | undefined>(undefined);
  const firstRef = useRef<HTMLSelectElement | HTMLButtonElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useEffect(() => {
    let cancelled = false;
    api.listMembers(orgId).then(
      (ms) => !cancelled && setMembers(ms),
      () => undefined,
    );
    api.getNoteApproval(note.docId).then(
      (a) => !cancelled && setApprovedAt(a.approvedAt),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, note.docId]);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    firstRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busyRef.current) closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      back?.focus?.();
    };
  }, []);

  const chosen = targets.find((t) => t.folderId === target) ?? null;
  const send = async () => {
    if (!chosen || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.updateNote(note.docId, { relPath: movedPath(note.path, chosen.path), folderId: chosen.folderId });
    } catch (e) {
      setError(moveError(e));
      setBusy(false);
      return;
    }
    try {
      await api.knowledgeBaseReview(note.docId, "submit");
      onDone(null);
    } catch (e) {
      // Moved but not submitted: it waits in the knowledge base as a Draft.
      onDone(kbErrorText(e));
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="web-move web-kb-publish" role="dialog" aria-modal="true" aria-labelledby="web-kb-publish-title">
        <h2 id="web-kb-publish-title">Publish to knowledge base</h2>
        <p className="web-features-muted">
          The page moves from the space's pages into the knowledge base. It's the same page, so links and history come
          along.
        </p>
        {targets.length > 1 ? (
          <label className="web-kb-publish-label" htmlFor="web-kb-publish-to">
            Goes to
          </label>
        ) : (
          <span className="web-kb-publish-label">Goes to</span>
        )}
        {targets.length > 1 ? (
          <div className="web-kb-publish-field">
            {ICON.shield}
            <select
              id="web-kb-publish-to"
              ref={(el) => {
                firstRef.current = el;
              }}
              value={target}
              disabled={busy}
              onChange={(e) => setTarget(e.target.value)}
            >
              {targets.map((t) => (
                <option key={t.folderId} value={t.folderId}>
                  {kbPlaceLabel(t.path)}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="web-kb-publish-field">
            {ICON.shield}
            <span>{chosen ? kbPlaceLabel(chosen.path) : ""}</span>
          </div>
        )}
        <span className="web-kb-publish-label">Approved by</span>
        <div className="web-kb-publish-field is-static">{reviewersLine(members)}</div>
        <div className="web-kb-steps web-kb-publish-steps">
          <ol aria-label="Steps to publish">
            <li className="web-kb-step is-current">
              <span>Draft</span>
            </li>
            <li className="web-kb-step-arrow" aria-hidden="true">
              →
            </li>
            <li className="web-kb-step">
              <span>In review</span>
            </li>
            <li className="web-kb-step-arrow" aria-hidden="true">
              →
            </li>
            <li className="web-kb-step">
              <span>Verified</span>
            </li>
          </ol>
          {approvedAt !== undefined && <span className="web-kb-steps-note">{publishReadersNote(approvedAt, Date.now())}</span>}
        </div>
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button type="button" className="web-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="web-btn primary-dark"
            ref={
              targets.length > 1
                ? undefined
                : (el) => {
                    firstRef.current = el;
                  }
            }
            disabled={busy || !chosen}
            onClick={() => void send()}
          >
            {busy ? "Submitting…" : "Submit for review"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
