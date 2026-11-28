/**
 * Everything above the body: the inline title, and the Properties panel.
 *
 * Both are CodeMirror block decorations living INSIDE `.cm-content`, hosting
 * React through `createRoot`. Neither is a React sibling of `.editor-host`, and
 * the scroll container is untouched — moving the scroller out to the column
 * would have cost CM6's scroll anchoring, the two absolute overlays' sizing, and
 * a scrollbar's worth of left-edge alignment between the title and the body.
 *
 * Why a widget is safe here, when "contenteditable inside CM content" is not:
 * we use real `<input>`s. Typing into one produces no MutationRecord, so CM6's
 * DOMObserver never force-flushes the widget's DOM out from under the caret —
 * that is the entire fragility of a nested contenteditable, and it does not
 * apply. CM6 stamps `contentEditable="false"` on every widget and skips the
 * subtree when reading the document; a zero-length widget contributes no text;
 * and `ignoreEvent()` defaults to true, so `eventBelongsToEditor` stops at our
 * host and NO editor keymap, mousedown, paste or input handler fires while the
 * focus is inside. The editor keymap is inert while typing a title by
 * construction, not by guessing.
 *
 * Ordering is guaranteed by CM6's sort, not by luck: a block widget with
 * `side: -1` sorts above a block replace starting at the same position. Title,
 * then panel, then body.
 *
 * The React-in-a-widget lifecycle itself (`flushSync` first paint, `updateDOM`
 * returning true, deferred unmount) is `./reactWidget.ts`, shared with the
 * editable table widget.
 *
 * The `eq()` contract is load-bearing. The title widget compares only
 * `{path, readOnly, hasFrontmatter, mode}` — never document content — so typing
 * in the body reuses the exact same DOM node and the input keeps its focus and
 * caret with no special handling. The panel's `eq()` does depend on the source
 * (it has to), and pays for it in `updateDOM` returning TRUE: CM6 keeps the host
 * node and React reconciles into it, which is what makes a teammate editing a
 * different property survivable.
 */

import {
  type Compartment,
  type EditorState,
  type Extension,
  Prec,
  type Range,
  StateEffect,
  type StateEffectType,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { createElement, type ReactNode } from "react";
import { InlineTitle } from "../../components/InlineTitle";
import {
  addPropertyToNote,
  PropertiesPanel,
  type HideEntry,
} from "../../components/properties/PropertiesPanel";
import { bodyStart, getHeaderFocus } from "./headerFocus";
import { ReactWidget } from "./reactWidget";
import {
  readPropertiesCollapsed,
  readPropertiesExpanded,
  writePropertiesCollapsed,
  writePropertiesExpanded,
} from "../prefs";
import {
  findFrontmatter,
  frontmatterField,
  frontmatterView,
  propertiesMode,
  type PropertiesMode,
} from "./frontmatter";
import { viewMode as editorViewMode } from "./viewMode";
import { parseFrontmatter } from "../frontmatter/parse";
import {
  DEFAULT_PRESENTATION,
  presentationFromEntries,
  type NotePresentation,
} from "../presentation/types";

export type { PropertiesMode };
export { bodyStart, getHeaderFocus, registerHeaderFocus } from "./headerFocus";

/** Class shared with the block-replace widgets so the header's left edge is the
 *  body's left edge (see BLOCK_INSET_CLASS / `--editor-pad-x`). */
const INSET = "cm-block-inset";

export interface NoteHeaderOptions {
  /** Stable identity of the open vault for device-local per-note preferences. */
  vaultId: string;
  /** Stable document identity; path-only callers retain the upgrade fallback. */
  docId?: string;
  /** Vault-relative path of the open note. The title is its stem. */
  path: string;
  /**
   * Commit a typed name. Resolves to `null` on success, or a message to show
   * under the title (a collision, a failed rename). The store action behind it
   * does NOT dedup — a name a person typed is refused, not silently suffixed.
   */
  renameTo: (nextPath: string) => Promise<string | null>;
  /** Does a note already exist at this path? Case-insensitive (macOS). */
  noteExists: (path: string) => Promise<boolean>;
  /** Frontmatter keys seen elsewhere in the vault, for name suggestions. */
  getPropertyKeys?: () => string[];
  /** Values seen for one key, for value suggestions. */
  getPropertyValues?: (key: string) => string[];
  /** Initial display mode; the Compartment reconfigures it later. */
  mode?: PropertiesMode;
  /** Owned by the caller (Editor.tsx) so a settings change can reconfigure. */
  modeCompartment?: Compartment;
  /** Resolve a vault-relative presentation asset for the current note. */
  resolveAsset?: (source: string, sourceKind?: "url" | "path") => string;
  /**
   * Draw the inline title widget. Default true; the browser build draws its
   * own title above the editor and passes false (renaming is desktop-only).
   */
  title?: boolean;
  /**
   * How the Properties panel lays out: the collapsible table (default), one
   * quiet inline row, or `expandable` (the browser build): the row while
   * collapsed, which is the default, and the full table with a date picker
   * once expanded. Same component, same span edits.
   */
  propertiesLayout?: "table" | "row" | "expandable";
  /** `expandable` only: "Show as YAML" in the expanded header calls this. */
  onShowSource?: () => void;
  /**
   * Properties the panel leaves out (still in the YAML, still taken names).
   * The browser passes the page presentation keys: its cover has its own UI.
   */
  hiddenKeys?: readonly string[];
  /** Properties drawn somewhere else, by what they hold (the browser's relationships have their own panel). */
  hideEntry?: HideEntry;
}

class TitleWidget extends ReactWidget {
  constructor(
    private readonly opts: NoteHeaderOptions,
    private readonly path: string,
    private readonly readOnly: boolean,
    private readonly hasFrontmatter: boolean,
    private readonly mode: PropertiesMode,
    private readonly presentation: NotePresentation,
    private readonly presentationKey: string,
  ) {
    super();
  }

  /** Document content is deliberately absent from this comparison. */
  eq(other: TitleWidget): boolean {
    return (
      other.path === this.path &&
      other.readOnly === this.readOnly &&
      other.hasFrontmatter === this.hasFrontmatter &&
      other.mode === this.mode &&
      other.presentationKey === this.presentationKey
    );
  }

  /** With a cover the host drops the column inset so the banner can run the
   *  pane's full width; `.has-cover` hands the inset back to everything under
   *  it (presentation.css). A cover change is a new widget (`presentationKey`),
   *  so the class is always current. */
  protected hostClass(): string {
    return this.presentation.cover ? "cm-note-title has-cover" : `cm-note-title ${INSET}`;
  }

  protected render(view: EditorView): ReactNode {
    return createElement(InlineTitle, {
      view,
      docId: this.opts.docId,
      path: this.path,
      readOnly: this.readOnly,
      hasFrontmatter: this.hasFrontmatter,
      renameTo: this.opts.renameTo,
      noteExists: this.opts.noteExists,
      presentation: this.presentation,
      resolveAsset: this.opts.resolveAsset,
    });
  }

  get estimatedHeight(): number {
    return this.presentation.cover ? this.presentation.coverHeight + 96 : 72;
  }
}

class PropertiesWidget extends ReactWidget {
  constructor(
    private readonly opts: NoteHeaderOptions,
    private readonly source: string,
    private readonly readOnly: boolean,
    private readonly rows: number,
    private readonly collapsed: boolean,
    private readonly setCollapsed: StateEffectType<boolean>,
  ) {
    super();
  }

  eq(other: PropertiesWidget): boolean {
    return (
      other.source === this.source &&
      other.readOnly === this.readOnly &&
      other.collapsed === this.collapsed
    );
  }

  protected hostClass(): string {
    return `cm-note-properties ${INSET}`;
  }

  protected render(view: EditorView): ReactNode {
    return createElement(PropertiesPanel, {
      view,
      readOnly: this.readOnly,
      collapsed: this.collapsed,
      layout: this.opts.propertiesLayout ?? "table",
      onShowSource: this.opts.onShowSource,
      hiddenKeys: this.opts.hiddenKeys,
      hideEntry: this.opts.hideEntry,
      onCollapsedChange: (collapsed) => {
        if (this.opts.propertiesLayout === "expandable") writePropertiesExpanded(this.opts.docId, !collapsed);
        else writePropertiesCollapsed(this.opts.vaultId, this.opts.path, collapsed, this.opts.docId);
        view.dispatch({ effects: this.setCollapsed.of(collapsed) });
      },
      getPropertyKeys: this.opts.getPropertyKeys,
      getPropertyValues: this.opts.getPropertyValues,
    });
  }

  get estimatedHeight(): number {
    if (this.opts.propertiesLayout === "row") return 32;
    if (this.opts.propertiesLayout === "expandable") return this.collapsed ? 40 : 84 + this.rows * 44;
    return this.collapsed ? 30 : 30 + this.rows * 30;
  }
}

/** The "Invalid properties" banner over YAML we refuse to rewrite. */
class InvalidWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const host = document.createElement("div");
    host.className = `cm-fm-banner ${INSET}`;
    // No innerHTML anywhere in this file (or any widget in this app).
    const strong = document.createElement("strong");
    strong.textContent = "Properties can't be shown";
    const rest = document.createElement("span");
    rest.textContent =
      ". This note's YAML is outside what Noam edits, so it is shown as text and never rewritten.";
    host.append(strong, rest);
    return host;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// ---- The field --------------------------------------------------------------

function build(
  state: EditorState,
  opts: NoteHeaderOptions,
  collapsed: boolean,
  setCollapsed: StateEffectType<boolean>,
): DecorationSet {
  const fm = state.field(frontmatterField, false) ?? findFrontmatter(state.doc);
  const mode = state.facet(propertiesMode);
  const presentation = frontmatterView(state);
  const parsed = fm ? parseFrontmatter(state.doc, fm) : null;
  const notePresentation = parsed?.ok
    ? presentationFromEntries(parsed.entries)
    : DEFAULT_PRESENTATION;
  const presentationKey = JSON.stringify(notePresentation);
  const decos: Range<Decoration>[] = [];

  if (opts.title !== false) decos.push(
    Decoration.widget({
      widget: new TitleWidget(
        opts,
        opts.path,
        state.readOnly,
        fm !== null,
        mode,
        notePresentation,
        presentationKey,
      ),
      block: true,
      side: -1,
    }).range(0),
  );

  if (fm) {
    if (presentation === "panel") {
      const source = state.doc.sliceString(fm.from, fm.to);
      decos.push(
        Decoration.replace({
          widget: new PropertiesWidget(
            opts,
            source,
            state.readOnly,
            Math.max(1, fm.closeLine - fm.openLine - 1),
            collapsed,
            setCollapsed,
          ),
          block: true,
        }).range(fm.from, fm.to),
      );
    } else if (presentation === "collapsed") {
      // No widget: the lines collapse out of the layout entirely.
      decos.push(Decoration.replace({ block: true }).range(fm.from, fm.to));
    } else if (presentation === "invalid") {
      // Showing source though the reader asked for the panel, because the YAML
      // is outside the subset we can round-trip. Say so, and never write: no
      // replace decoration here, so the text stays editable exactly as it is.
      decos.push(
        Decoration.widget({ widget: new InvalidWidget(), block: true, side: -1 }).range(
          fm.from,
        ),
      );
      for (let n = fm.openLine; n <= fm.closeLine; n++) {
        decos.push(
          Decoration.line({ class: "cm-fm-invalid" }).range(state.doc.line(n).from),
        );
      }
    }
  }
  return Decoration.set(decos, true);
}

/**
 * The note header extension: the title widget, the Properties decoration, the
 * display-mode Compartment and the keyboard handoffs. Added only when the caller
 * has a note path — the version-preview view and the geometry tests build an
 * editor without one and keep Stage 1's dimmed frontmatter block.
 */
/**
 * The title is a zero-length widget above position 0, so drawSelection's wash
 * stops at the top of the body and a ⌘A visibly "leaves the title out". The
 * title is not document text (copying still copies the note, not the file
 * name), but a selection that reaches the very start of the document should
 * READ as whole, so mirror it: while a non-empty selection includes position 0,
 * the title host carries `is-selected` and paints the same wash.
 */
const titleSelectionMirror = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.sync(view);
    }
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged || u.focusChanged || u.viewportChanged) {
        this.sync(u.view);
      }
    }
    private sync(view: EditorView) {
      const host = view.contentDOM.querySelector(".cm-note-title");
      if (!host) return;
      const sel = view.state.selection.main;
      const on = !sel.empty && sel.from === 0;
      host.classList.toggle("is-selected", on);
    }
  },
);

export function noteHeader(opts: NoteHeaderOptions): Extension {
  const modeExt = propertiesMode.of(opts.mode ?? "visible");
  const setCollapsed = StateEffect.define<boolean>();
  type HeaderState = { collapsed: boolean; decorations: DecorationSet };
  const field = StateField.define<HeaderState>({
    create: (state) => {
      const collapsed = opts.propertiesLayout === "expandable"
        ? !readPropertiesExpanded(opts.docId)
        : readPropertiesCollapsed(opts.vaultId, opts.path, opts.docId);
      return {
        collapsed,
        decorations: build(state, opts, collapsed, setCollapsed),
      };
    },
    update: (value, tr) => {
      let collapsed = value.collapsed;
      for (const effect of tr.effects) {
        if (effect.is(setCollapsed)) collapsed = effect.value;
      }
      const changed = collapsed !== value.collapsed;
      return changed ||
        tr.docChanged ||
        tr.selection ||
        tr.startState.readOnly !== tr.state.readOnly ||
        tr.startState.facet(propertiesMode) !== tr.state.facet(propertiesMode) ||
        tr.startState.facet(editorViewMode) !== tr.state.facet(editorViewMode)
        ? {
            collapsed,
            decorations: build(tr.state, opts, collapsed, setCollapsed),
          }
        : value;
    },
    provide: (f) => EditorView.decorations.from(f, (value) => value.decorations),
  });

  return [
    frontmatterField,
    opts.modeCompartment ? opts.modeCompartment.of(modeExt) : modeExt,
    field,
    titleSelectionMirror,
    // `Prec.high` so these beat defaultKeymap's own arrow handling.
    Prec.high(
      keymap.of([
        {
          key: "ArrowUp",
          run: (view) => {
            const { state } = view;
            if (!state.selection.main.empty) return false;
            const fm = state.field(frontmatterField, false) ?? null;
            const start = bodyStart(fm, state.doc.length);
            const head = state.selection.main.head;
            // Only from the FIRST body line, or this steals every ArrowUp.
            if (state.doc.lineAt(head).number !== state.doc.lineAt(start).number) {
              return false;
            }
            const focus = getHeaderFocus(view);
            return focus.focusLastProperty?.() || focus.focusTitle?.(true) || false;
          },
        },
        { key: "Mod-;", run: (view) => addPropertyToNote(view) },
      ]),
    ),
  ];
}
