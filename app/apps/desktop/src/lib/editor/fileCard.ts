// File preview cards (S2b). A line that is ONLY a link to an attachment —
// `[Sample pricing sheet](/attachments/ab12.pdf)`, what the insert menu's File
// writes — renders in live preview as a card in the flow: name, type, size
// when the host knows it, and an Open action. The Markdown is untouched.
//
// The card only renders when the host can resolve the attachment for THIS
// viewer (`resolveAsset`): on the web a blob the viewer cannot read resolves to
// nothing loadable, and the line stays the plain link text the Markdown
// already has. No name, size or type beyond what the line says is ever shown
// for it.

import { WidgetType } from "@codemirror/view";
import { extensionOf, fileType } from "../preview";

export interface FileCardLine {
  /** Offsets of the link within the line. */
  from: number;
  to: number;
  label: string;
  src: string;
  /** Upper-case extension for the badge ("PDF"). */
  type: string;
}

// `[label](src)` alone on its line, an optional trailing `^id` after it.
const LINK_LINE_RE = /^( {0,3})(\[([^\]\n]*)\]\(([^()\s]+)\))[ \t]*(?:\^[A-Za-z0-9-]+[ \t]*)?$/;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Is this line a file card, and of what? Only a vault attachment (no URL
 * scheme, a known non-note file type): a link to another note, a web page or
 * an image embed is never a card. Pure.
 */
export function fileCardFor(lineText: string): FileCardLine | null {
  const m = LINK_LINE_RE.exec(lineText);
  if (!m) return null;
  const src = m[4];
  if (ANY_SCHEME.test(src) || src.startsWith("#")) return null;
  // A deep link INTO a file (`data.json#row-2`, `sheet.pdf?page=3`) names a
  // place, not the file: it stays a link.
  if (/[#?]/.test(src)) return null;
  const ext = extensionOf(src);
  if (!ext || ext === "md" || ext === "markdown") return null;
  const def = fileType(src);
  if (!def || def.importRule === "note" || def.importRule === "html") return null;
  const from = m[1].length;
  return {
    from,
    to: from + m[2].length,
    label: m[3].trim() || fileNameOf(src),
    src,
    type: ext.toUpperCase(),
  };
}

/** The file name a bare link shows: percent-decoded, or as written when that is malformed. */
function fileNameOf(src: string): string {
  const raw = src.split("/").pop() || src;
  try {
    return decodeURIComponent(raw);
  } catch {
    // `%E0%A4%A` and friends: a URIError here would take the whole
    // live-preview plugin down with it.
    return raw;
  }
}

/** What a host resolves to when it has nothing this viewer may load. */
export function assetLoadable(url: string): boolean {
  return url !== "" && url !== "data:,";
}

/** "19 KB", "1.2 MB". */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const FILE_SVG =
  '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M14 3v5h5M9 13h6M9 17h4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const OPEN_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M9 2h5v5M14 2 7.5 8.5M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export class FileCardWidget extends WidgetType {
  constructor(
    readonly card: FileCardLine,
    readonly size: number | null,
    readonly onOpen: ((src: string) => void) | undefined,
  ) {
    super();
  }
  eq(other: FileCardWidget) {
    return (
      other.card.src === this.card.src &&
      other.card.label === this.card.label &&
      other.size === this.size &&
      other.onOpen === this.onOpen
    );
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-file-card";
    el.setAttribute("data-file-card", this.card.type.toLowerCase());
    const thumb = document.createElement("span");
    thumb.className = "cm-file-card-thumb";
    thumb.innerHTML = FILE_SVG;
    const body = document.createElement("span");
    body.className = "cm-file-card-body";
    const name = document.createElement("span");
    name.className = "cm-file-card-name";
    name.textContent = this.card.label;
    const badge = document.createElement("span");
    badge.className = `cm-file-card-type cm-file-card-type-${this.card.type.toLowerCase()}`;
    badge.textContent = this.card.type;
    const title = document.createElement("span");
    title.className = "cm-file-card-title";
    title.append(name, badge);
    const meta = document.createElement("span");
    meta.className = "cm-file-card-meta";
    meta.textContent = [this.size !== null ? formatBytes(this.size) : "", `${this.card.type} file`]
      .filter(Boolean)
      .join(" · ");
    body.append(title, meta);
    el.append(thumb, body);
    if (this.onOpen) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "cm-file-card-open";
      open.innerHTML = `${OPEN_SVG}<span>Open</span>`;
      const onOpen = this.onOpen;
      const src = this.card.src;
      // mousedown only keeps the editor's selection; the open runs on click,
      // which Enter and Space on a focused button also fire.
      open.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      open.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(src);
      });
      el.append(open);
    }
    return el;
  }
  ignoreEvent(e: Event) {
    // The Open button owns its click; anything else places the caret (and
    // reveals the link for editing) like a click on text.
    return (e.target as HTMLElement | null)?.closest?.(".cm-file-card-open") != null;
  }
}
