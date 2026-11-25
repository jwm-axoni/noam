// CodeMirror 6 wiki-link support:
//  1. `[[` autocomplete sourced from the note-title index.
//  2. Decoration that styles `[[target]]` occurrences as clickable links, and
//     — off the selection — shows what you MEAN rather than what you typed:
//       [[Note]]           → Note
//       [[Note|label]]     → label
//       [[Note#Heading]]   → Note › Heading
//       [[Note#H|label]]   → label
//     Put the caret on one and the raw brackets come back for editing, on the
//     same TOKEN rule as the rest of live preview (see ./reveal.ts).
//  3. Click / cmd-click on a link navigates to the target note.
//
// Kept dependency-light and origin-agnostic so Phase 1's Yjs binding can be
// layered on without touching this file.

import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { type Range, StateEffect } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { NoteTitle } from "../ipc";
import { FOLDER_PRESENTATION_KIND } from "../presentation/types";
import { focusMoved, selectionTouches } from "./reveal";

/**
 * `[[target]]`, `[[target|alias]]`, `[[target#heading]]` — a FRESH regex per
 * call. A module-level `/g` regex carries `lastIndex` between calls, so two
 * consumers (this module and livePreview.ts's "don't touch wiki-link marks"
 * scan) sharing one instance silently skip every other match. Exported so
 * livePreview.ts can ask the same question without duplicating the literal.
 */
export const wikilinkRe = (): RegExp => /\[\[([^\]\n]+)\]\]/g;

export interface WikilinkOptions {
  /** Current note titles for autocomplete (read fresh on each request). */
  getTitles: () => NoteTitle[];
  /** Navigate to a target name (resolve + open, create-on-click if dangling). */
  onNavigate: (target: string) => void;
}

// ---- Autocomplete ---------------------------------------------------------

export function wikilinkCompletions(opts: WikilinkOptions) {
  return (context: CompletionContext): CompletionResult | null => {
    if (context.state.readOnly) return null;
    // Match an open `[[` up to the cursor, without a closing `]]` yet.
    const before = context.matchBefore(/\[\[([^\]\n]*)$/);
    if (!before) return null;
    if (before.from === before.to && !context.explicit) return null;

    const typed = before.text.slice(2).toLowerCase();
    const options: Completion[] = opts
      .getTitles()
      .filter((title) => title.kind !== FOLDER_PRESENTATION_KIND)
      .filter((t) => {
        const base = t.path.split("/").pop()?.replace(/\.md$/i, "") ?? "";
        return (
          t.title.toLowerCase().includes(typed) ||
          base.toLowerCase().includes(typed)
        );
      })
      .slice(0, 50)
      .map((t) => {
        const base = t.path.split("/").pop()?.replace(/\.md$/i, "") ?? t.title;
        return {
          label: base,
          detail: t.title !== base ? t.title : undefined,
          // Insert the base name + closing brackets, cursor after `]]`.
          apply: (view, _completion, from, to) => {
            if (view.state.readOnly) return;
            view.dispatch({
              changes: { from, to, insert: `${base}]]` },
              selection: { anchor: from + base.length + 2 },
              userEvent: "input.complete",
            });
          },
        };
      });

    return {
      from: before.from + 2,
      options,
      filter: false,
    };
  };
}

// ---- Decoration + click navigation ---------------------------------------

const wikilinkMark = Decoration.mark({ class: "cm-wikilink" });
const hidden = Decoration.replace({});

/** The `›` between a note and the heading inside it. Not document text — the
 *  file still says `#`, so nothing round-trips differently. */
class HeadingSepWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-wikilink-sep";
    s.textContent = "›";
    return s;
  }
}

const headingSep = Decoration.replace({ widget: new HeadingSepWidget() });

/**
 * Does a NOTE embed's target resolve among the notes this viewer has (the
 * readable set: the web's tree, the desktop's local index)? Path, then
 * basename, then title, case-insensitively — the order links resolve in.
 * Missing and not-readable answer the same, on purpose.
 */
export function noteEmbedResolves(titles: readonly NoteTitle[], target: string): boolean {
  const t = target.trim().replace(/\.md$/i, "").toLowerCase();
  if (!t) return false;
  return titles.some((n) => {
    if (n.kind === FOLDER_PRESENTATION_KIND) return false;
    const path = n.path.replace(/\.md$/i, "").toLowerCase();
    return path === t || path.split("/").pop() === t || n.title.toLowerCase() === t;
  });
}

/** A file extension makes `![[x.pdf]]` an attachment embed, not a note embed. */
const FILE_TARGET_RE = /\.[A-Za-z0-9]{1,8}$/;

/**
 * What a note embed (`![[x]]`) the viewer cannot read shows instead of the
 * link: the same neutral line a missing note gets — never the target's title,
 * or anything else read from it.
 */
class RestrictedEmbedWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-embed-unavailable";
    s.textContent = "Embedded note unavailable";
    return s;
  }
  ignoreEvent() {
    return false;
  }
}

const restrictedEmbed = Decoration.replace({ widget: new RestrictedEmbedWidget() });

function buildDecorations(view: EditorView, getTitles?: () => NoteTitle[]): DecorationSet {
  const decos: Range<Decoration>[] = [];
  const touches = selectionTouches(view.state);
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    const re = wikilinkRe();
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const start = from + m.index;
      const end = start + m[0].length;
      const embed = start > 0 && view.state.doc.sliceString(start - 1, start) === "!";
      const target = m[1].split("|")[0].split("#")[0].trim();
      if (
        embed &&
        getTitles &&
        !FILE_TARGET_RE.test(target) &&
        !touches(start - 1, end) &&
        !noteEmbedResolves(getTitles(), target)
      ) {
        decos.push(restrictedEmbed.range(start - 1, end));
        continue;
      }
      decos.push(wikilinkMark.range(start, end));
      if (touches(start, end)) continue;

      // Inner span, i.e. everything between the brackets.
      const innerFrom = start + 2;
      const inner = m[1];
      const pipe = inner.indexOf("|");
      const hash = inner.indexOf("#");
      if (pipe >= 0) {
        // An alias speaks for the whole link: show only what follows the `|`.
        decos.push(hidden.range(start, innerFrom + pipe + 1));
        decos.push(hidden.range(end - 2, end));
      } else if (hash >= 0) {
        // `Note#Heading` → `Note › Heading`.
        decos.push(hidden.range(start, innerFrom));
        decos.push(headingSep.range(innerFrom + hash, innerFrom + hash + 1));
        decos.push(hidden.range(end - 2, end));
      } else {
        decos.push(hidden.range(start, innerFrom));
        decos.push(hidden.range(end - 2, end));
      }
    }
  }
  // `true` = sort: marks and replaces are interleaved here, and a RangeSetBuilder
  // would throw on the out-of-order pairs this emits.
  return Decoration.set(decos, true);
}

/** Extract the wiki-link target at a document position, if any. */
function targetAtPos(view: EditorView, pos: number): string | null {
  const line = view.state.doc.lineAt(pos);
  const text = line.text;
  const re = wikilinkRe();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = line.from + m.index;
    const end = start + m[0].length;
    if (pos >= start && pos <= end) {
      // Strip alias (`|`) and heading (`#`) → resolution target.
      return m[1].split("|")[0].split("#")[0].trim();
    }
  }
  return null;
}

/**
 * The host's note list changed (it loaded after first paint, a note was added
 * or shared): note embeds re-decide whether they resolve. Without it a
 * readable `![[x]]` drawn before the list arrived stayed "unavailable" until
 * the caret moved.
 */
export const noteTitlesChanged = StateEffect.define<null>();

/**
 * Tell `view` its host's note list changed. Deferred to a microtask: the list
 * often changes from inside an editor update (a listener that refreshes the
 * tree), and a view may not be dispatched to mid-update.
 */
export function refreshNoteTitles(view: EditorView): void {
  queueMicrotask(() => {
    if (!view.dom.isConnected) return; // destroyed or detached meanwhile
    view.dispatch({ effects: noteTitlesChanged.of(null) });
  });
}

export function wikilinks(opts: WikilinkOptions) {
  const decorationPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, opts.getTitles);
      }
      update(u: ViewUpdate) {
        // Selection and focus matter now that the brackets fold away off the
        // caret (they did not when this only painted a colour).
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          focusMoved(u) ||
          u.transactions.some((tr) => tr.effects.some((e) => e.is(noteTitlesChanged)))
        ) {
          this.decorations = buildDecorations(u.view, opts.getTitles);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
      eventHandlers: {
        mousedown(event, view) {
          // The syntax highlighter nests its own spans *inside* the
          // `cm-wikilink` mark, so a click usually lands on a child span that
          // doesn't carry the class — walk up to the link element (same
          // pattern as the cm-md-link handler in livePreview).
          const target = (event.target as HTMLElement).closest(
            ".cm-wikilink"
          ) as HTMLElement | null;
          if (!target) return false;
          // A link drawn inside a `::: columns` widget has no position of its
          // own (posAtDOM lands on the widget's edge), so the renderer keeps
          // its target on the element: follow that, as the table cells do.
          if (target.closest(".cm-columns") && target.dataset.target) {
            event.preventDefault();
            opts.onNavigate(target.dataset.target);
            return true;
          }
          const pos = view.posAtDOM(target);
          const name = targetAtPos(view, pos);
          if (name) {
            event.preventDefault();
            opts.onNavigate(name);
            return true;
          }
          return false;
        },
      },
    }
  );

  // Autocomplete is registered centrally (see editor/index.ts) so the wiki-link
  // and slash-command sources share one autocompletion config.
  return decorationPlugin;
}
