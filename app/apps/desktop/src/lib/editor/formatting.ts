// Inline formatting shortcuts — the muscle-memory keys every markdown editor
// has. Each command wraps/unwraps the selection with markdown markers as an
// idempotent toggle, and works across multiple selections. Changes are plain
// CodeMirror transactions, so the Yjs binding (yCollab) picks them up and syncs
// them exactly like typed text.
//
//   Mod-b        **bold**
//   Mod-i        *italic*
//   Mod-Shift-x  ~~strikethrough~~
//   Mod-Shift-h  ==highlight==
//   Mod-k        [text](url)  — selection becomes the link text; caret lands
//                in the empty () so you can type/paste the URL immediately.
//                A selected URL goes the other way round: `[](url)`, caret in
//                the empty label.
//   Mod-Alt-1…6  heading level (pressing the level a line already has clears it)
//   Shift-Enter  a markdown hard break ("  \n"), not a new paragraph
//
// Two conveniences that make the toggles feel hand-made rather than mechanical:
// a selection that swept up a trailing space wraps only the WORDS (`**word **`
// renders as literal asterisks in markdown, so the naive version silently
// produces nothing), and an empty selection wraps the word under the caret
// instead of leaving two markers and an empty middle.

import { EditorSelection, type EditorState, type SelectionRange } from "@codemirror/state";
import { type Command, EditorView, keymap } from "@codemirror/view";

/**
 * Narrow a range to what should actually be wrapped: whitespace at either end
 * is left outside, and an empty range grows to the word under the caret. Both
 * fall back to the original range when there is nothing better to say (a caret
 * in open space still gets the two markers and a cursor between them).
 */
function wrapTarget(state: EditorState, range: SelectionRange): { from: number; to: number } {
  if (range.empty) {
    const word = state.wordAt(range.head);
    return word ? { from: word.from, to: word.to } : { from: range.from, to: range.to };
  }
  const text = state.sliceDoc(range.from, range.to);
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  // All whitespace — nothing to wrap; keep the caret behaviour.
  if (lead + trail >= text.length) return { from: range.from, to: range.to };
  return { from: range.from + lead, to: range.to - trail };
}

/** Toggle a symmetric inline marker (`**`, `*`, `` ` ``, `~~`, `==`). */
export function toggleInline(marker: string): Command {
  const len = marker.length;
  return (view: EditorView) => {
    if (view.state.readOnly) return false;
    const tr = view.state.changeByRange((range) => {
      // A bare caret that sits right before the marker closing the span it is
      // in steps OUT of the span instead of unwrapping it. This is the second
      // press of "Mod-b, type a word, Mod-b, keep typing": unwrapping there
      // used to leave the word selected, so the next keystroke replaced it.
      if (range.empty && closesSpanAt(view.state, range.head, marker)) {
        return { range: EditorSelection.cursor(range.head + len) };
      }
      const { from, to } = wrapTarget(view.state, range);
      const before = view.state.sliceDoc(Math.max(0, from - len), from);
      const after = view.state.sliceDoc(to, to + len);
      const inside = view.state.sliceDoc(from, to);
      // A bare caret that grew to the word under it stays a bare caret, at the
      // same spot in the word: handing back the whole word selected meant the
      // next keystroke typed over it.
      const caret = (shift: number) =>
        range.empty && from !== to ? EditorSelection.cursor(range.head + shift) : null;

      // Markers sit just outside the selection → strip them (unwrap).
      if (before === marker && after === marker) {
        return {
          changes: [
            { from: from - len, to: from },
            { from: to, to: to + len },
          ],
          range: caret(-len) ?? EditorSelection.range(from - len, to - len),
        };
      }
      // Selection already brackets itself with the markers → strip them.
      if (
        inside.length >= len * 2 &&
        inside.startsWith(marker) &&
        inside.endsWith(marker)
      ) {
        return {
          changes: [
            { from, to: from + len },
            { from: to - len, to },
          ],
          range: EditorSelection.range(from, to - len * 2),
        };
      }
      // Otherwise wrap. Empty target → caret lands between the markers; a caret
      // in a word stays where it was in that word, now inside the markers.
      return {
        changes: [
          { from, insert: marker },
          { from: to, insert: marker },
        ],
        range:
          from === to
            ? EditorSelection.cursor(from + len)
            : (caret(len) ?? EditorSelection.range(from + len, to + len)),
      };
    });
    view.dispatch(tr, { scrollIntoView: true, userEvent: "input.format" });
    return true;
  };
}

/**
 * True when `pos` is a caret just inside the closing `marker` of an open span
 * on its line: the marker follows the caret, an odd number of markers precede
 * it on the line, and the caret is not at an empty `**|**` pair (that one is
 * unwrapped). For a one-character marker, a neighbouring copy of the same
 * character means we are at a longer run (`*` inside `**`), which is left to
 * the ordinary toggle.
 */
function closesSpanAt(state: EditorState, pos: number, marker: string): boolean {
  const len = marker.length;
  if (state.sliceDoc(pos, pos + len) !== marker) return false;
  if (state.sliceDoc(pos - len, pos) === marker) return false;
  const ch = marker[0];
  if (state.sliceDoc(pos + len, pos + len + 1) === ch) return false;
  if (len === 1 && state.sliceDoc(pos - 1, pos) === ch) return false;
  const line = state.doc.lineAt(pos);
  const before = state.sliceDoc(line.from, pos);
  let count = 0;
  for (let i = before.indexOf(marker); i !== -1; i = before.indexOf(marker, i + len)) {
    // A one-character marker counts only where it stands alone.
    if (len === 1 && (before[i - 1] === ch || before[i + 1] === ch)) continue;
    count++;
  }
  return count % 2 === 1;
}

/** Anything that looks like a destination rather than like prose. */
const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)\S+$/i;

/**
 * `[selection](url)` with the caret dropped inside the empty URL parens — or,
 * when what you selected IS a URL (the overwhelmingly common case: paste a link,
 * select it, hit ⌘K), `[](url)` with the caret in the empty label, because the
 * one thing still missing is the words.
 */
export const insertLink: Command = (view) => {
  if (view.state.readOnly) return false;
  const tr = view.state.changeByRange((range) => {
    const target = wrapTarget(view.state, range);
    const text = view.state.sliceDoc(target.from, target.to);
    if (URL_RE.test(text)) {
      return {
        changes: { from: target.from, to: target.to, insert: `[](${text})` },
        // Caret between the brackets: after `[`.
        range: EditorSelection.cursor(target.from + 1),
      };
    }
    const insert = `[${text}]()`;
    // Caret between the parens: after `[text](`.
    return {
      changes: { from: target.from, to: target.to, insert },
      range: EditorSelection.cursor(target.from + text.length + 3),
    };
  });
  view.dispatch(tr, { scrollIntoView: true, userEvent: "input.format" });
  return true;
};

/** A markdown hard break: two spaces then the newline. */
const hardBreak: Command = (view) => {
  if (view.state.readOnly) return false;
  view.dispatch(view.state.replaceSelection("  \n"), {
    scrollIntoView: true,
    userEvent: "input.hardbreak",
  });
  return true;
};

const HEADING_RE = /^#{1,6}[ \t]+/;

/**
 * Set every selected line to heading level `level`; a line that is already at
 * that level drops back to body text, so the same chord toggles.
 */
export function setHeading(level: number): Command {
  const hashes = "#".repeat(level);
  return (view: EditorView) => {
    if (view.state.readOnly) return false;
    const { state } = view;
    const seen = new Set<number>();
    const changes: { from: number; to: number; insert: string }[] = [];
    for (const range of state.selection.ranges) {
      const first = state.doc.lineAt(range.from).number;
      const last = state.doc.lineAt(range.to).number;
      for (let n = first; n <= last; n++) {
        if (seen.has(n)) continue;
        seen.add(n);
        const line = state.doc.line(n);
        // Replace only the marker run, so the line's text is kept verbatim.
        const existing = HEADING_RE.exec(line.text)?.[0] ?? "";
        const same = existing.trimEnd() === hashes;
        changes.push({
          from: line.from,
          to: line.from + existing.length,
          insert: same ? "" : `${hashes} `,
        });
      }
    }
    if (!changes.length) return false;
    view.dispatch({ changes, userEvent: "input.format" });
    return true;
  };
}

/** Body text: strip the heading marker from every selected line. */
export const clearHeading: Command = (view) => {
  if (view.state.readOnly) return false;
  const { state } = view;
  const seen = new Set<number>();
  const changes: { from: number; to: number }[] = [];
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let n = first; n <= last; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      const line = state.doc.line(n);
      const existing = HEADING_RE.exec(line.text)?.[0];
      if (existing) changes.push({ from: line.from, to: line.from + existing.length });
    }
  }
  if (!changes.length) return false;
  view.dispatch({ changes, userEvent: "input.format" });
  return true;
};

export function formattingKeymap() {
  return keymap.of([
    { key: "Mod-b", run: toggleInline("**"), preventDefault: true },
    { key: "Mod-i", run: toggleInline("*"), preventDefault: true },
    { key: "Mod-Shift-x", run: toggleInline("~~"), preventDefault: true },
    // Keep the long-standing portable `==text==` shortcut. The colored-mark
    // toolbar uses the richer transaction planner for the fixed HTML palette.
    { key: "Mod-Shift-h", run: toggleInline("=="), preventDefault: true },
    // No `preventDefault: true` here: insertLink returns true (and CodeMirror then prevents the
    // default) whenever it inserts a link, but a read-only page returns false and lets the press
    // reach the web app, where Ctrl/⌘ + K opens Search.
    { key: "Mod-k", run: insertLink },
    // Shift-Enter is a distinct key name from Enter, so lang-markdown's
    // `Prec.high` Enter binding (list continuation) never sees it — but the
    // default keymap DOES bind Enter's `shift` slot, which is why this must be
    // registered ahead of `keymap.of(defaultKeymap)` in `lib/editor/index.ts`.
    { key: "Shift-Enter", run: hardBreak, preventDefault: true },
    ...[1, 2, 3, 4, 5, 6].map((n) => ({
      key: `Mod-Alt-${n}`,
      run: setHeading(n),
      preventDefault: true,
    })),
  ]);
}
