// Related records view (S2b). A fenced block in the note,
//
//     ```noam-related
//     relation: governs
//     columns: owner
//     ```
//
// renders in live preview as a compact table of the notes THIS note points at
// through that relationship — the knowledge model's typed relationships
// (`noam_relationships: [governs:<noam_document_id>, …]` in the frontmatter,
// the Properties panel's Relationships section): title, one or two
// properties, last update and approval status.
//
// Rows are resolved per viewer at render time by the host (`RelatedSource`):
// the web asks the server's gated `GET /api/vaults/:id/notes/:docId/related`,
// the desktop its own index (only the notes on this device, which are the ones
// this person may read) plus the approval API. NOTHING is written back into the
// `.md`. A record the viewer cannot read is simply absent: no row, no lock, and
// the count is the count of rows shown. The rows refresh when the note's own
// relationships change, when the host's note list changes, and on window
// focus (see `refreshRelatedRecords`); nothing pushes them, so the view does
// not claim to be live.

import { type EditorView, WidgetType } from "@codemirror/view";

export interface RelatedQuery {
  relation: string;
  /** Frontmatter keys to show as columns (at most two). */
  columns: string[];
}

export type ApprovalState = "approved" | "draft" | "none";

export interface RelatedRecord {
  docId: string;
  title: string;
  path: string;
  /** Column values by key ("" when the record has none). */
  properties: Record<string, string>;
  /** ISO time of the last change, when known. */
  updatedAt: string | null;
  /** null: unknown here (no server); never a stand-in for "not readable". */
  approval: ApprovalState | null;
}

/** The host's per-viewer resolver. Rejects → the view shows "unavailable". */
export type RelatedSource = (query: RelatedQuery) => Promise<RelatedRecord[]>;

export const RELATED_MAX_COLUMNS = 2;
export const RELATED_DEFAULT_COLUMNS = ["owner"];

/** Parse the fence body. A missing relation is null (the view says how to set one). */
export function parseRelatedBlock(body: string): RelatedQuery | null {
  let relation: string | null = null;
  let columns: string[] | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]+)\s*:\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "relation" && m[2]) relation = m[2].toLowerCase();
    if (key === "columns" || key === "properties") {
      columns = m[2]
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
        .slice(0, RELATED_MAX_COLUMNS);
    }
  }
  if (!relation || !/^[a-z][a-z0-9_-]{0,63}$/.test(relation)) return null;
  return { relation, columns: columns ?? RELATED_DEFAULT_COLUMNS };
}

/** One outgoing relationship edge, as an index reports it. */
export interface RelatedEdge {
  relationshipId: string;
  /** The target note's id on THIS viewer's side, or null when unresolved. */
  targetDocId: string | null;
}

/**
 * The resolver core every host applies: edges of `relation`, in order, each
 * target looked up through `lookup` — which returns null for a note this
 * viewer cannot read (or that does not exist; the two look the same). Such a
 * target produces NO row. Duplicates collapse to the first.
 */
export async function resolveRelatedRecords(
  edges: readonly RelatedEdge[],
  relation: string,
  lookup: (docId: string) => Promise<RelatedRecord | null>,
): Promise<RelatedRecord[]> {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const e of edges) {
    if (e.relationshipId !== relation || !e.targetDocId || seen.has(e.targetDocId)) continue;
    seen.add(e.targetDocId);
    ids.push(e.targetDocId);
  }
  const rows = await Promise.all(ids.map((id) => lookup(id).catch(() => null)));
  return rows.filter((r): r is RelatedRecord => r !== null);
}

/** The status chip's text: `draft` = approved once, edited since; `none` = never approved. */
export function approvalLabel(state: ApprovalState): string {
  return state === "approved" ? "Approved" : state === "draft" ? "Draft" : "Not approved";
}

/** "governs" → "Governs", "owned_by" → "Owned by". */
export function relationLabel(relation: string): string {
  const words = relation.replace(/[_-]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : relation;
}

export function relatedCountLabel(n: number): string {
  return `${n} related record${n === 1 ? "" : "s"}`;
}

/** "today", "yesterday", "3 days ago", "last week", "2 weeks ago", else a date. */
export function relativeTime(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day(now) - day(t)) / 86_400_000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 14) return "last week";
  if (days < 35) return `${Math.floor(days / 7)} weeks ago`;
  return t.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

const RELATED_SVG =
  '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><rect x="2.5" y="2.5" width="6" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="11.5" y="11.5" width="6" height="6" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 8.5v3.5a2 2 0 0 0 2 2h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

// ── keeping mounted views fresh ─────────────────────────────────────────────
//
// An equal widget keeps its DOM, so rows fetched once would never change. Every
// mounted view registers a loader here; `refreshRelatedRecords` refetches them
// (in place, keeping the rows until new ones arrive). Hosts call it when their
// note list changes; a window focus refreshes them all; and a view that was
// (re)built refetches once more after `RELATED_SETTLE_MS`, because the index it
// reads (the server's, debounced 2 s; the desktop's, after the file write)
// catches up with an edit a moment later.

interface Mounted {
  view: EditorView | null;
  load: () => void;
  settle: ReturnType<typeof setTimeout> | null;
}

const mounted = new Map<HTMLElement, Mounted>();
let focusHooked = false;

export const RELATED_SETTLE_MS = 3000;

/**
 * Refetch the rows of every mounted related-records view (of `view`, when
 * given). Returns how many were asked to reload.
 */
export function refreshRelatedRecords(view?: EditorView): number {
  let n = 0;
  for (const [el, m] of mounted) {
    if (!el.isConnected) {
      if (m.settle) clearTimeout(m.settle);
      mounted.delete(el);
      continue;
    }
    if (view && m.view !== view) continue;
    m.load();
    n++;
  }
  return n;
}

function hookFocus() {
  if (focusHooked || typeof window === "undefined") return;
  focusHooked = true;
  window.addEventListener("focus", () => refreshRelatedRecords());
}

/** The rendered view. A block widget (it replaces the whole fence). */
export class RelatedRecordsWidget extends WidgetType {
  constructor(
    readonly body: string,
    readonly source: RelatedSource | undefined,
    readonly onOpen: ((path: string) => void) | undefined,
    readonly insetClass: string,
    /**
     * This note's own relationship entries (`relationsKey`): editing them in
     * the frontmatter makes the widget unequal, so the table is rebuilt.
     */
    readonly relationsKey = "",
  ) {
    super();
  }
  eq(other: RelatedRecordsWidget) {
    return (
      other.body === this.body &&
      other.source === this.source &&
      other.onOpen === this.onOpen &&
      other.relationsKey === this.relationsKey
    );
  }
  destroy(dom: HTMLElement) {
    const m = mounted.get(dom);
    if (m?.settle) clearTimeout(m.settle);
    mounted.delete(dom);
  }
  toDOM(view?: EditorView) {
    const el = document.createElement("div");
    el.className = `cm-related ${this.insetClass}`;
    const query = parseRelatedBlock(this.body);
    const head = document.createElement("div");
    head.className = "cm-related-head";
    head.innerHTML = `<span class="cm-related-icon">${RELATED_SVG}</span>`;
    const name = document.createElement("strong");
    name.className = "cm-related-name";
    name.textContent = query ? relationLabel(query.relation) : "Related records";
    const count = document.createElement("span");
    count.className = "cm-related-count";
    head.append(name, count);
    el.append(head);
    const bodyEl = document.createElement("div");
    bodyEl.className = "cm-related-body";
    el.append(bodyEl);
    const message = (text: string) => {
      bodyEl.replaceChildren();
      const p = document.createElement("p");
      p.className = "cm-related-empty";
      p.textContent = text;
      bodyEl.append(p);
    };
    if (!query) {
      message("Name a relationship to list its records, e.g. relation: governs");
      return el;
    }
    if (!this.source) {
      message("Related records show here when this note is open in Noam.");
      return el;
    }
    message("Loading…");
    el.setAttribute("aria-busy", "true");
    const source = this.source;
    let seq = 0;
    let loaded = false;
    const load = () => {
      const mine = ++seq;
      source(query).then(
        (rows) => {
          if (mine !== seq) return; // a newer load is on its way
          loaded = true;
          el.removeAttribute("aria-busy");
          el.dataset.count = String(rows.length);
          count.textContent = `· ${relatedCountLabel(rows.length)}`;
          if (rows.length === 0) {
            message("No related records.");
            return;
          }
          bodyEl.replaceChildren(this.table(rows, query));
        },
        () => {
          if (mine !== seq) return;
          el.removeAttribute("aria-busy");
          // A failed refresh keeps the rows already shown.
          if (!loaded) message("Related records are unavailable right now.");
        },
      );
    };
    const entry: Mounted = { view: view ?? null, load, settle: null };
    entry.settle = setTimeout(() => {
      entry.settle = null;
      if (el.isConnected) load();
    }, RELATED_SETTLE_MS);
    mounted.set(el, entry);
    hookFocus();
    load();
    return el;
  }

  private table(rows: RelatedRecord[], query: RelatedQuery): HTMLTableElement {
    const table = document.createElement("table");
    table.className = "cm-related-table";
    const thead = table.createTHead().insertRow();
    const th = (text: string, cls = "") => {
      const c = document.createElement("th");
      c.textContent = text;
      if (cls) c.className = cls;
      thead.append(c);
    };
    th("Record");
    for (const col of query.columns) th(relationLabel(col), "cm-related-col");
    th("Updated", "cm-related-col");
    th("Status");
    const tbody = table.createTBody();
    for (const r of rows) {
      const tr = tbody.insertRow();
      tr.dataset.docId = r.docId;
      const title = tr.insertCell();
      const link = document.createElement("a");
      link.className = "cm-related-link";
      link.textContent = r.title;
      link.href = "#";
      const onOpen = this.onOpen;
      // As on the file card: mousedown keeps the selection, click (mouse or
      // keyboard Enter) opens.
      link.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      link.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen?.(r.path.replace(/\.md$/i, ""));
      });
      title.append(link);
      for (const col of query.columns) {
        const c = tr.insertCell();
        c.className = "cm-related-col";
        c.textContent = r.properties[col] ?? "";
      }
      const upd = tr.insertCell();
      upd.className = "cm-related-col cm-related-updated";
      upd.textContent = relativeTime(r.updatedAt);
      const st = tr.insertCell();
      if (r.approval) {
        const chip = document.createElement("span");
        chip.className = `cm-related-status cm-related-status-${r.approval}`;
        chip.textContent = approvalLabel(r.approval);
        st.append(chip);
      }
    }
    return table;
  }

  ignoreEvent(e: Event) {
    return (e.target as HTMLElement | null)?.closest?.(".cm-related-link") != null;
  }
}

/** A frontmatter value as display text, from the desktop index's frontmatter JSON. */
export function propertyText(frontmatterJson: string | null, key: string): string {
  if (!frontmatterJson) return "";
  let value: unknown;
  try {
    value = (JSON.parse(frontmatterJson) as Record<string, unknown> | null)?.[key];
  } catch {
    return "";
  }
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.filter((v) => v !== null && typeof v !== "object").map(String).join(", ");
  return typeof value === "object" ? "" : String(value);
}

/** What the desktop's local related source reads through. Injected for tests. */
export interface LocalRelatedDeps {
  /** Outgoing relationship edges of the open note (the local knowledge index). */
  relationships(relation: string): Promise<Array<{ relationshipId: string; targetNoteId: string | null; targetPath: string | null }>>;
  /** A local note's index row, or null when it is not on this device. */
  noteMeta(path: string): Promise<{ id: string; path: string; mtime: number; frontmatter: string | null } | null>;
  /** The server's approval status, or null when there is no server answer (signed out, local vault). */
  approval(docId: string): Promise<ApprovalState | null>;
}

/**
 * The desktop's related source. The local index only holds notes that are on
 * this device, and a synced vault only materializes notes this person may
 * read, so "resolved locally" IS the readable set; a target with no local row
 * is simply not a row.
 */
export function createLocalRelatedSource(deps: LocalRelatedDeps): RelatedSource {
  return async (query) => {
    const edges = await deps.relationships(query.relation);
    const paths = new Map<string, string>();
    for (const e of edges) if (e.targetNoteId && e.targetPath) paths.set(e.targetNoteId, e.targetPath);
    return resolveRelatedRecords(
      edges.map((e) => ({ relationshipId: e.relationshipId, targetDocId: e.targetPath ? e.targetNoteId : null })),
      query.relation,
      async (id) => {
        const meta = await deps.noteMeta(paths.get(id)!);
        if (!meta || meta.id !== id) return null;
        const properties: Record<string, string> = {};
        for (const col of query.columns) properties[col] = propertyText(meta.frontmatter, col);
        return {
          docId: id,
          title: meta.path.replace(/^.*\//, "").replace(/\.[^.]+$/, ""),
          path: meta.path,
          properties,
          updatedAt: meta.mtime ? new Date(meta.mtime * 1000).toISOString() : null,
          approval: await deps.approval(id).catch(() => null),
        };
      },
    );
  };
}
