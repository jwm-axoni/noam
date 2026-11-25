// The "/" menu's preview pane: a small drawing of the highlighted block, one
// line on what it does, and "Saved as" — the exact Markdown it writes.
//
// Built with `createElement` + `textContent` only, never `innerHTML`: a
// workflow's name and description come out of the vault, and a vault is
// untrusted text.

import type { SlashItem, SlashPreviewKind } from "./slashItems";

/** Below this viewport width the pane is not drawn at all (CSS hides it too). */
export const SLASH_PREVIEW_MIN_WIDTH = 700;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The drawing of one block kind. */
function visual(kind: SlashPreviewKind, item: Pick<SlashItem, "columns" | "label">): HTMLElement {
  const box = el("div", `cm-slash-visual cm-slash-visual-${kind}`);
  switch (kind) {
    case "text":
      box.appendChild(el("p", "cm-slash-v-text", "Just start typing. A blank line starts the next paragraph."));
      break;
    case "heading1":
    case "heading2":
    case "heading3": {
      const level = kind.slice(-1);
      box.appendChild(el("div", `cm-slash-v-h cm-slash-v-h${level}`, `Heading ${level}`));
      box.appendChild(el("div", "cm-slash-v-bar"));
      break;
    }
    case "bullet":
    case "numbered":
    case "task": {
      const marks = kind === "bullet" ? ["•", "•"] : kind === "numbered" ? ["1.", "2."] : ["", ""];
      ["First item", "Second item"].forEach((t, i) => {
        const row = el("div", "cm-slash-v-item");
        if (kind === "task") {
          const check = el("span", `cm-slash-v-check${i === 0 ? " is-done" : ""}`);
          check.setAttribute("aria-hidden", "true");
          row.appendChild(check);
        } else {
          row.appendChild(el("span", "cm-slash-v-mark", marks[i]));
        }
        row.appendChild(el("span", i === 0 && kind === "task" ? "cm-slash-v-done" : "", t));
        box.appendChild(row);
      });
      break;
    }
    case "quote":
      box.appendChild(el("blockquote", "cm-slash-v-quote", "A passage worth keeping."));
      break;
    case "divider":
      box.appendChild(el("div", "cm-slash-v-bar"));
      box.appendChild(el("hr", "cm-slash-v-hr"));
      box.appendChild(el("div", "cm-slash-v-bar"));
      break;
    case "table": {
      const grid = el("div", "cm-slash-v-table");
      for (const t of ["Column", "Column", "", ""]) grid.appendChild(el("span", "", t));
      box.appendChild(grid);
      break;
    }
    case "code":
      box.appendChild(el("pre", "cm-slash-v-code", "const answer = 42;"));
      break;
    case "toggle": {
      const head = el("div", "cm-slash-v-toggle");
      head.appendChild(el("span", "cm-slash-v-chevron", "›"));
      head.appendChild(el("span", "", "Title"));
      box.appendChild(head);
      box.appendChild(el("div", "cm-slash-v-hidden", "Content stays hidden until opened"));
      break;
    }
    case "callout": {
      const c = el("div", "cm-slash-v-callout");
      c.appendChild(el("div", "cm-slash-v-callout-title", "Title"));
      c.appendChild(el("div", "", "Text"));
      box.appendChild(c);
      break;
    }
    case "columns": {
      const n = item.columns ?? 2;
      const row = el("div", "cm-slash-v-columns");
      row.style.setProperty("--slash-cols", String(n));
      for (let i = 0; i < n; i++) row.appendChild(el("div", "cm-slash-v-col", n > 3 ? String(i + 1) : `Column ${i + 1}`));
      box.appendChild(row);
      break;
    }
    case "image": {
      const img = el("div", "cm-slash-v-image");
      img.appendChild(el("span", "cm-completionIcon cm-completionIcon-noam-insert-image"));
      box.appendChild(img);
      break;
    }
    case "file": {
      const card = el("div", "cm-slash-v-file");
      card.appendChild(el("span", "cm-slash-v-file-ext", "PDF"));
      const meta = el("div", "cm-slash-v-file-meta");
      meta.appendChild(el("div", "cm-slash-v-file-name", "Name.pdf"));
      meta.appendChild(el("div", "cm-slash-v-file-size", "PDF · 240 KB"));
      card.appendChild(meta);
      box.appendChild(card);
      break;
    }
    case "related": {
      const grid = el("div", "cm-slash-v-table cm-slash-v-related");
      for (const t of ["Record", "Status", "Linked note", "Approved", "Linked note", "Draft"]) grid.appendChild(el("span", "", t));
      box.appendChild(grid);
      break;
    }
    case "workflow":
      box.appendChild(el("div", "cm-slash-v-workflow", item.label));
      break;
  }
  return box;
}

export interface SlashPreviewInput {
  item: Pick<SlashItem, "id" | "label" | "preview" | "previewText" | "savedAs" | "columns" | "example">;
}

/** The preview pane's DOM for one item. */
export function buildSlashPreview({ item }: SlashPreviewInput): HTMLElement {
  const pane = el("div", "cm-slash-preview");
  pane.dataset.slashId = item.id;
  pane.appendChild(el("div", "cm-slash-preview-label", "Preview"));
  pane.appendChild(visual(item.preview, item));
  pane.appendChild(el("p", "cm-slash-preview-desc", item.previewText));
  if (item.preview !== "workflow") {
    pane.appendChild(el("div", "cm-slash-preview-label", "Saved as"));
    const shown = item.example ?? item.savedAs;
    pane.appendChild(
      el("pre", `cm-slash-preview-md${shown === "" ? " is-empty" : ""}`, shown === "" ? "Plain text, no markup" : shown),
    );
  }
  return pane;
}

/** Is the viewport wide enough for the pane? False outside a browser. */
export function slashPreviewFits(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return !window.matchMedia(`(max-width: ${SLASH_PREVIEW_MIN_WIDTH - 0.02}px)`).matches;
}
