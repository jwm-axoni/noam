// The knowledge base page (picked mockups `docs/design/kb-page/`: the reader,
// option A "Published / Draft" for the editor, and the reviewer). Every
// on-screen decision is here, pure: which side of the switch shows, what the
// byline and the step strip say, which buttons the top bar offers, where the
// draft's change marks go, and the sidebar's page tree. The server
// (`GET /api/notes/:docId/kb`, `…/kb/review`, the approvals POST) stays the
// authority; a reader is only ever sent the published text.

import type { KbChangeOp, KbPerson, KnowledgeBaseRow, KnowledgeBaseTree, NoteKnowledgeBase } from "../lib/api";
import { noteLabel } from "../lib/notePath";
import { shortDate } from "./reviewModel";
import type { WebTreeNote } from "./tree";

const DAY = 86_400_000;

/** "today", "yesterday", or "Nov 24". */
export function dayWord(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const day = (ms: number) => Math.floor(ms / DAY);
  const diff = day(now) - day(t);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  return shortDate(iso, now);
}

export function personName(p: KbPerson | null | undefined): string {
  return p?.name?.trim() || "Someone";
}

// ---- The switch ----------------------------------------------------------------

export type KbSide = "published" | "draft";

/**
 * Which side shows. A reader only ever has the published side. Someone who
 * writes drafts lands on Published (the owner's call, 2026-11-27) unless they
 * picked Draft for this page; a page never published has only its draft.
 */
/** Said when Verify and publish is pressed on the Published side: the draft opens first. */
export const KB_SHOWING_DRAFT = "Here's the draft you're publishing. Check it, then press Verify and publish again.";

export function sideFor(kb: NoteKnowledgeBase, picked: KbSide | null): KbSide {
  if (kb.access === "published") return "published";
  if (!kb.published) return "draft";
  return picked ?? "published";
}

/** The switch is for people who can see the draft, once there is a published version to switch to. */
export function showSwitch(kb: NoteKnowledgeBase): boolean {
  return kb.access === "live" && kb.published !== null;
}

/** The small count on the Draft side: changes since published, hidden at 0. */
export function draftCount(kb: NoteKnowledgeBase): number | null {
  const n = kb.changes?.count ?? 0;
  return n > 0 ? n : null;
}

// ---- The byline ----------------------------------------------------------------

export type Byline =
  | { kind: "verified"; author: string; date: string | null }
  | { kind: "draft"; author: string; detail: string }
  | { kind: "in_review"; author: string; detail: string };

export function bylineFor(kb: NoteKnowledgeBase, side: KbSide, now: number): Byline {
  const author = personName(kb.author);
  const publishedOn = shortDate(kb.published?.publishedAt ?? null, now);
  if (side === "published" || kb.status === "verified") return { kind: "verified", author, date: publishedOn };
  if (kb.status === "in_review" && kb.inReview) {
    const when = dayWord(kb.inReview.requestedAt, now);
    return { kind: "in_review", author, detail: `${personName(kb.inReview.requestedBy)} asked${when ? ` ${when}` : ""}` };
  }
  if (!kb.published) return { kind: "draft", author, detail: "Not published yet" };
  const n = kb.changes?.count ?? 0;
  if (n === 0) return { kind: "draft", author, detail: `Same as the ${publishedOn} version` };
  return { kind: "draft", author, detail: `${n} ${n === 1 ? "change" : "changes"} since ${publishedOn}` };
}

// ---- The step strip --------------------------------------------------------------

export interface Steps {
  /** 1 Draft, 2 In review, 3 Verified: the current one. */
  current: 1 | 2 | 3;
  note: string;
}

/** Drawn on the draft side only (a reader never sees steps). */
export function stepsFor(kb: NoteKnowledgeBase, now: number): Steps {
  const publishedOn = shortDate(kb.published?.publishedAt ?? null, now);
  const readersSee = kb.published ? `Readers still see the ${publishedOn} version` : "Readers can't see this page until it's verified";
  if (kb.status === "in_review") {
    return { current: 2, note: kb.canPublish ? "Only reviewers see Verify and publish" : readersSee };
  }
  if (kb.status === "verified") return { current: 3, note: "Readers see this version" };
  return { current: 1, note: readersSee };
}

// ---- The top bar's buttons -------------------------------------------------------

export type KbAction = "submit" | "send_back" | "publish";

/**
 * Draft: "Submit for review" (anyone who may edit). In review: a reviewer gets
 * "Send back" and "Verify and publish"; the person who asked gets nothing new,
 * the strip tells them it's waiting.
 */
export function actionsFor(kb: NoteKnowledgeBase): KbAction[] {
  if (kb.access !== "live" || !kb.knowledgeBase) return [];
  if (kb.status === "in_review") return kb.canPublish ? ["send_back", "publish"] : [];
  if (kb.status === "draft" && kb.canSubmit) return ["submit"];
  return [];
}

export const ACTION_LABEL: Record<KbAction, string> = {
  submit: "Submit for review",
  send_back: "Send back",
  publish: "Verify and publish",
};

export const ACTION_BUSY: Record<KbAction, string> = {
  submit: "Submitting…",
  send_back: "Sending back…",
  publish: "Publishing…",
};

/** A refusal in plain words (the server's own text when it has one). */
export function kbErrorText(e: unknown): string {
  const body = (e as { body?: { code?: string; error?: string } } | null)?.body;
  switch (body?.code) {
    case "revision_conflict":
      return "The draft changed while you were looking. Check the new changes, then verify again.";
    case "content_not_on_server":
      return "This page hasn't finished saving yet. Try again in a moment.";
    case "not_in_review":
      return "Someone already moved this page out of review.";
    case "note_obsolete":
      return "This page was retired. Restore it before submitting it for review.";
    case "kb_not_on_draft":
      return KB_SHOWING_DRAFT;
    case "kb_draft_not_loaded":
      return "The draft hasn't finished loading. Try again in a moment.";
  }
  if (body?.error) return body.error;
  return e instanceof Error ? e.message : "Something went wrong.";
}

// ---- Change marks ----------------------------------------------------------------

export type ChangeMark =
  | { kind: "added"; from: number; to: number }
  | { kind: "removed"; at: number; text: string }
  | { kind: "who"; at: number; by: KbPerson | null };

/** The draft text the ops describe (kept + added). */
export function draftText(ops: readonly KbChangeOp[]): string {
  return ops
    .filter((o) => o.t !== "-")
    .map((o) => o.text)
    .join("");
}

/**
 * Where the marks go in the draft: added runs are highlighted in place,
 * removed text is drawn struck through where it was, and one avatar closes
 * each change (a replacement by one person gets one avatar, after the new
 * text). Whitespace between two runs of one change does not split it, and a
 * run that is only whitespace is not highlighted.
 */
/**
 * Does kept text between two edits leave them ONE change? At most two words on
 * the same line. The server's `knowledge/changes.ts joinsChanges` is the same
 * rule, so the switch's count, the avatars and the cards agree.
 */
export function joinsChanges(kept: string): boolean {
  if (kept.length === 0) return true;
  if (kept.includes("\n") || kept.length > 24) return false;
  return kept.trim().split(/\s+/).filter(Boolean).length <= 2;
}

/**
 * The changes, as ranges of ops: what the switch counts, what gets one avatar
 * and one card. A change is one person's run of edits; kept text the
 * `joinsChanges` rule allows, and edits that are only whitespace, sit inside a
 * change without splitting it and never start one. The server's
 * `countChanges` walks the ops the same way.
 */
export function changeGroups(ops: readonly KbChangeOp[]): { start: number; end: number; by: KbPerson | null }[] {
  const groups: { start: number; end: number; by: KbPerson | null }[] = [];
  let open: { start: number; end: number; by: KbPerson | null } | null = null;
  let kept = "";
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.t === "=" || !/\S/.test(op.text)) {
      if (open) {
        kept += op.text;
        if (!joinsChanges(kept)) open = null;
      }
      continue;
    }
    kept = "";
    if (open && (open.by?.id ?? null) === (op.by?.id ?? null)) {
      open.end = i + 1;
      continue;
    }
    open = { start: i, end: i + 1, by: op.by };
    groups.push(open);
  }
  return groups;
}

export function changeMarks(ops: readonly KbChangeOp[]): ChangeMark[] {
  // Where each op starts in the draft text (kept and added text advance it).
  const posAt: number[] = [];
  let pos = 0;
  for (const op of ops) {
    posAt.push(pos);
    if (op.t !== "-") pos += op.text.length;
  }
  const blank = (t: string) => !/\S/.test(t);
  const marks: ChangeMark[] = [];
  for (const g of changeGroups(ops)) {
    let end = posAt[g.start];
    for (let i = g.start; i < g.end; i++) {
      const op = ops[i];
      if (op.t === "=" || blank(op.text)) continue;
      if (op.t === "+") {
        marks.push({ kind: "added", from: posAt[i], to: posAt[i] + op.text.length });
        end = posAt[i] + op.text.length;
      } else {
        marks.push({ kind: "removed", at: posAt[i], text: op.text });
        end = posAt[i];
      }
    }
    marks.push({ kind: "who", at: end, by: g.by });
  }
  return marks;
}

// ---- Changes since published (the shared "View changes" card) -----------------------

export interface ChangeCard {
  by: KbPerson | null;
  at: string | null;
  /** The sentence around the change, as runs to draw. */
  runs: { t: "=" | "+" | "-"; text: string }[];
}

const CONTEXT = 80;

/** One card per change, with a little kept text either side so it reads as a sentence. */
export function changeCards(ops: readonly KbChangeOp[]): ChangeCard[] {
  return changeGroups(ops).map(({ start, end, by }) => {
    let at: string | null = null;
    for (let k = start; k < end; k++) {
      const op = ops[k];
      if (op.t !== "=" && op.at && (!at || op.at > at)) at = op.at;
    }
    const before = start > 0 && ops[start - 1].t === "=" ? tidyCells(lastSentence(ops[start - 1].text), "before") : "";
    const after = end < ops.length && ops[end].t === "=" ? tidyCells(firstSentence(ops[end].text), "after") : "";
    const runs: ChangeCard["runs"] = [];
    if (before) runs.push({ t: "=", text: before });
    for (let k = start; k < end; k++) runs.push({ t: ops[k].t, text: ops[k].text });
    if (after) runs.push({ t: "=", text: after });
    return { by, at, runs };
  });
}

/** A table row's pipes read as cells: "| 10% to 20% | Regional sales lead | " -> "10% to 20% · Regional sales lead · ". */
function tidyCells(s: string, side: "before" | "after"): string {
  if (!s.includes("|")) return s;
  let out = side === "before" ? s.replace(/^\s*\|\s*/, "") : s.replace(/\s*\|\s*$/, "");
  return out.replace(/\s*\|\s*/g, " · ");
}

function lastSentence(s: string): string {
  const line = s.slice(s.lastIndexOf("\n") + 1);
  const cut = Math.max(line.lastIndexOf(". "), line.lastIndexOf("? "), line.lastIndexOf("! "));
  const tail = cut >= 0 ? line.slice(cut + 2) : line;
  return tail.length > CONTEXT ? `…${tail.slice(tail.length - CONTEXT)}` : tail;
}

function firstSentence(s: string): string {
  const nl = s.indexOf("\n");
  const line = nl >= 0 ? s.slice(0, nl) : s;
  const m = /[.?!](\s|$)/.exec(line);
  const head = m ? line.slice(0, m.index + 1) : line;
  return head.length > CONTEXT ? `${head.slice(0, CONTEXT)}…` : head;
}

/** "3 changes by 2 people". */
export function changesLine(kb: NoteKnowledgeBase): string {
  const n = kb.changes?.count ?? 0;
  const people = kb.changes?.contributors.length ?? 0;
  const changes = `${n} ${n === 1 ? "change" : "changes"}`;
  return people > 0 ? `${changes} by ${people} ${people === 1 ? "person" : "people"}` : changes;
}

// ---- The sidebar's page tree ----------------------------------------------------------

export interface KbTreeNode {
  kind: "folder" | "page";
  id: string;
  label: string;
  children: KbTreeNode[];
}

/** Folders first, then pages, each by name; the knowledge base folder itself is the (unshown) root. */
export function kbTreeNodes(tree: KnowledgeBaseTree): KbTreeNode[] {
  const root = tree.knowledgeBase.folderId;
  const byParent = new Map<string, KbTreeNode[]>();
  const push = (parent: string, node: KbTreeNode) => {
    const list = byParent.get(parent) ?? [];
    list.push(node);
    byParent.set(parent, list);
  };
  for (const f of tree.folders) {
    if (f.id === root) continue;
    push(f.parentId ?? root, { kind: "folder", id: f.id, label: f.name, children: [] });
  }
  for (const p of tree.pages) push(p.folderId ?? root, { kind: "page", id: p.docId, label: noteLabel(p.relPath), children: [] });
  const build = (parent: string, seen: Set<string>): KbTreeNode[] => {
    const list = byParent.get(parent) ?? [];
    for (const n of list) {
      if (n.kind === "folder" && !seen.has(n.id)) n.children = build(n.id, new Set(seen).add(n.id));
    }
    // A reader never sees a folder that leads to no page (the server already
    // leaves those out); someone who writes drafts sees empty ones too.
    const kept = list.filter((n) => n.kind === "page" || n.children.length > 0 || tree.knowledgeBase.writes);
    return kept.sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === "folder" ? -1 : 1));
  };
  return build(root, new Set([root]));
}

/** Folders on the way to a page: opened so the page shows. */
export function foldersTo(nodes: readonly KbTreeNode[], docId: string): string[] {
  for (const n of nodes) {
    if (n.kind === "page" && n.id === docId) return [];
    if (n.kind === "folder") {
      const below = foldersTo(n.children, docId);
      if (below.length > 0 || n.children.some((c) => c.kind === "page" && c.id === docId)) return [n.id, ...below];
    }
  }
  return [];
}

/** The space's own knowledge base in this workspace: the company's, or a team's. */
export function kbForSpace(
  rows: readonly KnowledgeBaseRow[],
  vaultId: string,
  space: { kind: string; groupId?: string } | null,
): KnowledgeBaseRow | null {
  if (space?.kind === "personal") return null;
  const groupId = space?.kind === "team" ? (space.groupId ?? null) : null;
  return rows.find((r) => r.vaultId === vaultId && r.groupId === groupId) ?? null;
}

/** "Knowledge base / Pricing / Pricing approval rules": the page's place under its knowledge base. */
export function kbCrumbs(kbPath: string, relPath: string): string[] {
  const prefix = `${kbPath.toLowerCase()}/`;
  const rest = relPath.toLowerCase().startsWith(prefix) ? relPath.slice(prefix.length) : relPath;
  const parts = rest.split("/").filter(Boolean);
  const last = parts.length > 0 ? noteLabel(parts[parts.length - 1]) : "";
  return ["Knowledge base", ...parts.slice(0, -1), last].filter(Boolean);
}

/**
 * What links on a knowledge base page resolve against: the workspace's notes plus the knowledge
 * base's own pages. A reader who sees a page's published version only never gets it in the
 * ordinary listing, but can open it from the tree, so a link to it must open it too. The tree
 * gives such a page by its published name.
 */
export function linkableNotes(notes: readonly WebTreeNote[], tree: KnowledgeBaseTree | null): WebTreeNote[] {
  if (!tree) return [...notes];
  const known = new Set(notes.map((n) => n.docId));
  const extra: WebTreeNote[] = tree.pages
    .filter((p) => !known.has(p.docId))
    .map((p) => ({ kind: "note", docId: p.docId, path: p.relPath, label: noteLabel(p.relPath) }));
  return [...notes, ...extra];
}

// ---- Publish to knowledge base (a page moves in from the space's ordinary pages) ----

/**
 * Where a page outside every knowledge base can be published: the knowledge bases of its
 * workspace whose drafts this person writes, the current space's first. A page already in
 * a knowledge base, or one nobody can move in, gets no "Publish to knowledge base".
 */
export function publishTargets(
  rows: readonly KnowledgeBaseRow[],
  vaultId: string,
  spaceKb: KnowledgeBaseRow | null,
): KnowledgeBaseRow[] {
  const mine = rows.filter((r) => r.vaultId === vaultId && r.writes);
  return [...mine].sort((a, b) => {
    const first = (r: KnowledgeBaseRow) => (spaceKb && r.folderId === spaceKb.folderId ? 0 : 1);
    return first(a) - first(b) || a.path.localeCompare(b.path);
  });
}

/** A knowledge base named by its folder path: "Sales / Knowledge base". */
/**
 * Whether a page's path sits inside one of the workspace's knowledge bases in this vault. Used
 * before the page's own answer lands, so an editor is not shown the draft for a moment and then
 * moved to the Published side they land on.
 */
export function inKnowledgeBasePath(rows: readonly KnowledgeBaseRow[], vaultId: string, path: string): boolean {
  const p = path.toLowerCase();
  return rows.some((r) => r.vaultId === vaultId && p.startsWith(`${r.path.toLowerCase()}/`));
}

export function kbPlaceLabel(path: string): string {
  return path.split("/").filter(Boolean).join(" / ");
}

/** Who verifies it: owners and admins always can (people a page's review rule names can too). */
export function reviewersLine(members: readonly { role: string }[] | null): string {
  if (!members) return "Workspace owners and admins";
  const n = members.filter((m) => m.role === "owner" || m.role === "admin").length;
  return `Workspace owners and admins · ${n} ${n === 1 ? "person" : "people"}`;
}

/**
 * What readers get meanwhile. A page approved before it moved in already has a published
 * version, its last approval, and readers of the knowledge base see that until this draft is
 * verified; a page never approved stays hidden from them.
 */
export function publishReadersNote(approvedAt: string | null | undefined, now: number): string {
  if (!approvedAt) return "Readers see it once it's verified";
  return `Readers see the ${shortDate(approvedAt, now)} approved version until then`;
}
