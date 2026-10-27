// Editor theme + markdown syntax highlighting. This gives the "live-preview
// feel" (heading sizes, bold/italic, links) via CodeMirror's syntax highlighter
// while keeping the buffer as raw markdown — no serialization, files round-trip
// losslessly (spec 01 §1).
//
// Rebuilt on the Atomize design tokens (src/styles/tokens.css). Every value is a
// `var(--…)` so the single theme adapts to light AND dark automatically when the
// theme toggle stamps `data-theme` on the root — no `dark: true` flavor needed.

import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { hashtagTag, highlightTag } from "./ofm/tags";

// Exported as a plain object so tests can assert WHERE a value sits (jsdom does
// no layout, so a computed-px assertion is impossible — see
// `__tests__/editorGeometry.test.ts`).
export const editorThemeSpec: Record<string, Record<string, string>> = {
  "&": {
    height: "100%",
    color: "var(--text-primary)",
    backgroundColor: "var(--bg-surface)",
    fontFamily: "var(--font-body)",
    fontSize: "var(--type-document-size)",
    // List geometry shared by the bullet box and the guides/hanging indent
    // (./indentGuides): the box covers `- `, the guide drops from the dot.
    "--list-marker-width": "1.1em",
    "--list-guide-offset": "0.4em",
  },
  // The prose column: a calm sheet, generous padding, comfortable measure.
  ".cm-scroller": {
    fontFamily: "var(--font-body)",
    lineHeight: "var(--type-leading-document)",
    overflowX: "hidden",
  },
  // Vertical padding only. The horizontal inset lives on `.cm-line` (see
  // --editor-pad-x in tokens.css): drawSelection() computes its rects from the
  // first `.cm-line`'s padding and is blind to padding on the content element,
  // so a centring pad here made every full-line selection rect start ~58px left
  // of the text and overrun its right edge. `.cm-content` stays FULL WIDTH so a
  // click *anywhere* in the sheet still lands on it and places the caret
  // (CodeMirror only maps clicks that hit the content element — a centred column
  // via `margin:auto` leaves the side margins as dead `.cm-scroller` zones);
  // the tall bottom pad keeps somewhere to click below the last line.
  // `caretColor` is not set here: drawSelection injects a `Prec.highest`
  // `caret-color: transparent !important` rule, so it would be dead. The visible
  // caret is `.cm-cursor` below.
  ".cm-content": {
    padding: "var(--sp-8) 0 40vh",
    minHeight: "100%",
  },
  // The prose column. Padding, not margin: drawSelection reads padding — and it
  // reads it off the FIRST line only, so this must stay uniform across every
  // line class (that is why `.cm-frontmatter` sets no horizontal padding, and
  // why `.cm-blockquote`'s extra indent skews multi-line rects by its 16px).
  ".cm-line": {
    paddingInline: "var(--editor-pad-x)",
    // The positioning context for line-level flair that must sit at the prose
    // column's edge rather than the window's: the code fence's copy button, and
    // (Stage 1) the blockquote bar and horizontal rule, which already relied on
    // their own line classes being relative. `position: relative` with
    // `z-index: auto` creates no stacking context, so the blockquote bar's
    // `z-index: -1` still paints behind the text.
    position: "relative",
  },
  "&.cm-focused": { outline: "none" },

  // No line-number gutter for a writing surface; keep it invisible if present.
  ".cm-gutters": {
    backgroundColor: "transparent",
    border: "none",
    color: "var(--text-faint)",
  },

  // No active-line highlight — only the accent caret blinks where you click.
  ".cm-activeLineGutter": { backgroundColor: "transparent" },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  // Reading mode keeps remote-cursor layers visible, but removes the local
  // editing affordances. The active-line clauses are defensive: the editor
  // currently does not install an active-line fill, and this keeps that true
  // if one is added to the shared extension set later.
  "&.cm-reading .cm-cursor, &.cm-reading .cm-dropCursor": {
    display: "none",
  },
  "&.cm-reading .cm-activeLine, &.cm-reading .cm-activeLineGutter": {
    backgroundColor: "transparent",
  },
  // Source is literal Markdown. Keep its heading ink on the ordinary text
  // tier even when Live Preview and Reading use the themed heading palette.
  "&.cm-source": {
    "--heading-1-color": "var(--text-primary)",
    "--heading-2-color": "var(--text-primary)",
    "--heading-3-color": "var(--text-primary)",
    "--heading-4-color": "var(--text-primary)",
    "--heading-5-color": "var(--text-primary)",
    "--heading-6-color": "var(--text-primary)",
  },

  // Selection: a clearly visible accent wash on the drawSelection() layer.
  // `--accent-soft` was too faint to read as a selection on the white sheet.
  // (No `::selection` clause: drawSelection blanks the native one with a
  // `Prec.highest` rule of its own, so styling it here would be dead CSS.)
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
    backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent)",
  },
  // drawSelection() paints in a layer BEHIND the content, so opaque line and
  // span backgrounds (the .cm-codeblock well, inline-code chips, rendered
  // tables) swallow the wash and a selection looks like it skips them. Lift the
  // layer ABOVE the content instead and paint it as a plain translucent wash:
  // every pixel in the range — text, chips, markers, widgets — gets the same
  // tint, and 28% accent over dark text still reads. (A `multiply` blend was
  // tried first: it kept text crisper but barely tinted grey chips, so a
  // selection across inline code looked incomplete.)
  ".cm-selectionLayer": {
    zIndex: "1",
    pointerEvents: "none",
  },

  // Search / highlight matches in soft warning.
  ".cm-searchMatch": {
    backgroundColor: "var(--warning-soft)",
    borderRadius: "var(--radius-sm)",
  },
  ".cm-searchMatch-selected": {
    backgroundColor: "var(--warning-soft)",
    outline: "1px solid var(--warning)",
  },
  ".cm-selectionMatch": { backgroundColor: "var(--accent-soft)" },

  // Matching-bracket emphasis, kept subtle.
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--accent-soft)",
    outline: "none",
  },

  // [[wiki-links]]: accent text that grows a soft rounded chip on hover.
  ".cm-wikilink": {
    color: "var(--accent)",
    cursor: "pointer",
    borderRadius: "var(--radius-sm)",
    padding: "0 2px",
    margin: "0 -2px",
    transition: "background-color var(--t-fast) var(--ease)",
  },
  ".cm-wikilink:hover": {
    backgroundColor: "var(--accent-soft)",
    textDecoration: "none",
  },

  // Live-preview decorations (added by ./livePreview).
  // The • that replaces a `-`/`*`/`+` list marker.
  // The BulletWidget stands in for a `ListMark`, so it belongs to the faint
  // marker tier, not the accent.
  //
  // A fixed-width box covering the `-` AND the space after it, so a list line's
  // prefix has a known width and ./indentGuides can hang its wrapped rows under
  // the text (`--list-marker-width`). The dot is drawn, not a `•` glyph: the
  // glyph's size depends on the font and came out a speck in Radio Canada Big.
  ".cm-bullet": {
    display: "inline-block",
    width: "var(--list-marker-width)",
    color: "var(--text-muted)",
  },
  ".cm-bullet-dot": {
    display: "inline-block",
    width: "0.36em",
    height: "0.36em",
    marginLeft: "calc(var(--list-guide-offset) - 0.18em)",
    borderRadius: "50%",
    backgroundColor: "currentColor",
    verticalAlign: "middle",
  },
  // Markdown links: the visible text, underlined + clickable (URL is hidden).
  ".cm-md-link": {
    color: "var(--link)",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  // Embedded HTML rendered inline (rendered, never run) — flows with the prose
  // rather than sitting in a box, so a note reads as one document.
  // (The inline inset comes from the shared `.cm-block-inset` class below —
  // `paddingBlock` only, so the two do not fight.)
  // Block widget: vertical spacing as PADDING (see `.cm-note-title`).
  ".cm-md-html": {
    paddingBlock: "var(--sp-3)",
  },
  ".cm-md-html img": {
    maxWidth: "100%",
    height: "auto",
    borderRadius: "var(--radius-sm)",
  },
  // Markdown `![alt](src)` images rendered inline.
  ".cm-md-img": {
    maxWidth: "100%",
    height: "auto",
    borderRadius: "var(--radius-sm)",
    verticalAlign: "bottom",
  },
  // Markdown `![alt](src.pdf)` embeds rendered as an inline preview block.
  ".cm-md-pdf": {
    display: "block",
    margin: "var(--sp-3) 0",
    height: "480px",
    maxWidth: "100%",
    borderRadius: "var(--radius-sm)",
    border: "1px solid var(--border)",
    overflow: "hidden",
    background: "var(--bg-subtle)",
  },
  ".cm-md-html :first-child": { marginTop: "0" },
  ".cm-md-html :last-child": { marginBottom: "0" },
  // A `<!DOCTYPE>`/comment-only block sanitizes to nothing — don't leave a gap.
  ".cm-md-html:empty": { display: "none" },

  // Clickable task checkboxes (added by ./tasks) for `- [ ]` items.
  ".cm-task-checkbox": {
    cursor: "pointer",
    // The prose size, not the form-control default (13.33px in Chromium,
    // something else in WebKit), so the box's width in `em` is the width the
    // hanging indent in ./indentGuides counts on.
    fontSize: "inherit",
    width: "0.9em",
    height: "0.9em",
    margin: "0 0.4em 0 0",
    verticalAlign: "-0.1em",
    accentColor: "var(--accent)",
  },

  // GFM tables rendered off the active line (added by ./livePreview).
  ".cm-md-table": {
    paddingBlock: "var(--sp-3)", // padding, not margin — measured height
    overflowX: "auto",
    // Without inline-size containment the table's natural width propagates
    // into `.cm-content`'s intrinsic size (it's a flex item that sizes from
    // its contents), widening the WHOLE sheet past the window — the prose
    // shifts and clips instead of just this wrapper scrolling. Containment
    // keeps the overflow here, where the scrollbar is.
    contain: "inline-size",
  },
  ".cm-md-table table": {
    borderCollapse: "collapse",
    // Natural column widths, uncapped: a wide table overflows into the
    // wrapper's horizontal scroll instead of squeezing its columns to fit.
    // (An earlier `max-width: 100%` here compressed every column toward its
    // minimum before overflowing — the exact crushing this exists to avoid.)
    width: "max-content",
    fontSize: "var(--type-ui-size)",
  },
  // The block inside each cell (see TableWidget). Its max-width is what bounds
  // a column's natural size: long prose wraps at a readable measure, short
  // columns stay as wide as their content — nothing is squeezed below it.
  // `display: block` is load-bearing twice over: `max-width` does nothing on an
  // inline box, and an empty cell needs a box to give a height to.
  ".cm-md-table .cm-md-cell": {
    display: "block",
    maxWidth: "42ch",
    minHeight: "1.6em",
  },
  // A just-added row or column is all empty cells. Without a line box they
  // collapse to a few pixels and the new row looks like a hairline until you
  // click it, so an empty cell carries a zero-width space.
  ".cm-md-table .cm-md-cell-content:empty::before": {
    content: '"\\200B"',
  },
  // A visible (non-overlay) scrollbar, so a table that CAN scroll shows it.
  ".cm-md-table::-webkit-scrollbar": {
    height: "8px",
  },
  ".cm-md-table::-webkit-scrollbar-thumb": {
    backgroundColor: "var(--border)",
    borderRadius: "4px",
  },
  ".cm-md-table::-webkit-scrollbar-track": {
    background: "transparent",
  },
  ".cm-md-table th, .cm-md-table td": {
    border: "1px solid var(--border)",
    padding: "var(--sp-1) var(--sp-3)",
    textAlign: "left",
    // A cell is a click target for editing, and the anchor its column's hover
    // `+` is positioned against.
    position: "relative",
    cursor: "text",
    // Undo the editor's inherited `.cm-lineWrapping` (overflow-wrap: anywhere,
    // word-break: break-word, white-space: break-spaces): those shrink a
    // cell's min-content width to a single character, which is what let the
    // layout crush columns and stack headers letter-by-letter.
    whiteSpace: "normal",
    overflowWrap: "normal",
    wordBreak: "normal",
  },
  ".cm-md-table th": {
    backgroundColor: "var(--bg-subtle)",
    fontWeight: "var(--type-weight-bold)",
  },

  // ---- The editable table (./table/TableWidget) ----
  // The widget's own container inside the scrolling `.cm-md-table` host: the
  // table and its column bar in one row, the row bar underneath.
  //
  // `user-select: none` is what makes a document selection ACROSS the table
  // read as one thing. Without it the browser paints its own native
  // `::selection` blue inside every cell, on top of CodeMirror's accent wash —
  // two highlights in two colours over one block. The wash itself still covers
  // the table: `.cm-selectionLayer` sits at `z-index: 1` and nothing here
  // raises the table above it (position: relative with `z-index: auto` paints
  // below it, and `contain: inline-size` on the host is not a stacking
  // context). The cell input opts back in — you must be able to select text you
  // are editing.
  ".cm-md-table-wrap": {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    width: "max-content",
    minWidth: "100%",
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  ".cm-md-table-row": {
    display: "flex",
    alignItems: "stretch",
  },
  // The open cell: a quiet ring drawn INSIDE the cell, so the table's own grid
  // lines never move by a pixel when a cell is being edited.
  ".cm-md-table .cm-md-cell-open": {
    backgroundColor: "var(--bg-subtle)",
    boxShadow: "inset 0 0 0 2px var(--accent)",
  },
  // The input has to read as the cell's text, not as a form control: same font,
  // no chrome, no background. The ring above is the only focus signal.
  ".cm-md-table .cm-md-cell-input": {
    display: "block",
    width: "100%",
    minWidth: "8ch",
    boxSizing: "border-box",
    margin: "0",
    padding: "0",
    border: "none",
    outline: "none",
    background: "transparent",
    color: "var(--text-primary)",
    font: "inherit",
    textAlign: "inherit",
    userSelect: "text",
    WebkitUserSelect: "text",
  },
  ".cm-md-table .cm-md-cell-content code": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--type-code-relative)",
    padding: "0.1em 0.3em",
    borderRadius: "var(--radius-sm)",
    backgroundColor: "var(--bg-subtle)",
  },
  ".cm-md-table .cm-md-cell-content .cm-md-link, .cm-md-table .cm-md-cell-content .cm-wikilink":
    {
      cursor: "pointer",
    },
  // The two add bars: one down the RIGHT edge of the table (a new column, the
  // table's exact height), one UNDER it (a new row, the table's exact width —
  // `100%` of the wrap minus the column bar, not the width of the editor). Both
  // are in flow, so they take their own space; a margin here would be invisible
  // to CM6, which measures a block widget with getBoundingClientRect.
  ".cm-md-table .cm-md-add-col, .cm-md-table .cm-md-add-row": {
    padding: "0",
    border: "none",
    borderRadius: "var(--radius-sm)",
    background: "transparent",
    color: "var(--text-tertiary)",
    fontSize: "var(--type-ui-size)",
    lineHeight: "1",
    cursor: "pointer",
    opacity: "0",
    transition: "opacity var(--t-fast) var(--ease), background var(--t-fast) var(--ease)",
  },
  ".cm-md-table .cm-md-add-col": {
    width: "22px",
    flex: "0 0 22px",
  },
  ".cm-md-table .cm-md-add-row": {
    height: "22px",
    width: "calc(100% - 22px)",
  },
  // Faint until the pointer is over the table (or the bar itself has focus),
  // then plainly there.
  ".cm-md-table-wrap:hover .cm-md-add-col, .cm-md-table-wrap:hover .cm-md-add-row, .cm-md-table .cm-md-add-col:focus-visible, .cm-md-table .cm-md-add-row:focus-visible":
    {
      opacity: "1",
    },
  ".cm-md-table .cm-md-add-col:hover, .cm-md-table .cm-md-add-row:hover": {
    opacity: "1",
    color: "var(--accent)",
    backgroundColor: "var(--accent-soft)",
  },

  // "Changed by someone else while you were typing." — the same hint the
  // Properties panel shows, in the same voice.
  ".cm-md-table .cm-md-table-note": {
    margin: "var(--sp-1) 0 0",
    fontSize: "var(--type-label-size)",
    color: "var(--text-tertiary)",
  },

  // Block replace widgets (tables, embedded HTML) are direct children of
  // `.cm-content`, siblings of `.cm-line`, so they never get the line inset.
  // This hands them the same one. `margin`, not `padding`: the table wrapper is
  // its own scroll container and padding would scroll away with the content
  // instead of holding the column. See BLOCK_INSET_CLASS in livePreview.ts.
  ".cm-block-inset": {
    marginInline: "var(--editor-pad-x)",
  },

  // Block-level markdown decorations (added by ./blocks): blockquote bar,
  // fenced-code well, horizontal rule. All three are LINE classes, and a line
  // box now spans the full sheet — so a border or a background on the line
  // itself would reach the window edges. Each is re-cut to paint inside the
  // prose column only.
  ".cm-blockquote": {
    position: "relative",
    // The base inset plus the quote's own indent.
    paddingLeft: "calc(var(--editor-pad-x) + var(--sp-4))",
    color: "var(--text-secondary)",
  },
  // The bar, drawn at the prose left edge. `border-left` would sit at the window
  // edge now that the line box is full width. `z-index: -1` keeps it under the
  // text and the selection layer; `.cm-scroller` is the stacking context, so it
  // cannot escape the sheet.
  ".cm-blockquote::before": {
    content: '""',
    position: "absolute",
    zIndex: "-1",
    top: "0",
    bottom: "0",
    left: "var(--editor-pad-x)",
    width: "3px",
    backgroundColor: "var(--accent-soft-hover)",
  },
  // A fenced (or indented) code block: mono type on EVERY line, whatever
  // parsed it. The font has to live on the line class: a recognised language
  // (```yaml, ```ts) is a nested parse, and @lezer/highlight drops the outer
  // CodeText's `t.monospace` class for it, so the body used to fall back to
  // the prose font.
  //
  // The inner inset is a TRANSPARENT BORDER, not padding: drawSelection reads
  // the first `.cm-line`'s paddingLeft for every full-line selection rect, and
  // a code line at the top of the viewport would otherwise shift the whole
  // document's selection geometry by it. A border moves the text and is
  // invisible to that measurement, so a whole-line selection still spans the
  // well edge to edge.
  ".cm-codeblock": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--type-code-relative)",
    lineHeight: "1.5",
    borderInline: "1em solid transparent",
  },
  // The well itself, drawn at the prose column's edges (the line box is full
  // width) and pulled back over the inset border. A pseudo-element rather than
  // a clipped line background, because a content-box clip loses the corner
  // radii: its inner radius is the radius minus the --editor-pad-x padding,
  // i.e. zero. `::after`, since a code block inside a quote also carries
  // `.cm-blockquote`, whose bar is the `::before`. `z-index: -1` keeps it under
  // the text, like the quote bar.
  ".cm-codeblock::after": {
    content: '""',
    position: "absolute",
    zIndex: "-1",
    top: "0",
    bottom: "0",
    left: "calc(var(--editor-pad-x) - 1em)",
    right: "calc(var(--editor-pad-x) - 1em)",
    backgroundColor: "var(--bg-subtle)",
  },
  ".cm-codeblock-open::after": {
    borderTopLeftRadius: "var(--radius-md)",
    borderTopRightRadius: "var(--radius-md)",
  },
  ".cm-codeblock-close::after": {
    borderBottomLeftRadius: "var(--radius-md)",
    borderBottomRightRadius: "var(--radius-md)",
  },
  // An unrecognised fence's body is `t.monospace`, which also styles INLINE
  // code as a chip. Inside the well that chip would shrink the text a second
  // time and pad every line; the well is the chip. Plain highlight spans only
  // (their generated classes carry no `cm-` prefix), so search matches and
  // remote-cursor labels keep their own styling.
  '.cm-codeblock span:not([class*="cm-"])': {
    fontFamily: "inherit",
    fontSize: "inherit",
    padding: "0",
    borderRadius: "0",
    background: "transparent",
  },
  ".cm-hr": { position: "relative" },
  // The hairline, inset to the prose column (an `inset` box-shadow would follow
  // the full-width line box).
  ".cm-hr::after": {
    content: '""',
    position: "absolute",
    left: "var(--editor-pad-x)",
    right: "var(--editor-pad-x)",
    bottom: "0",
    height: "1px",
    backgroundColor: "var(--border)",
  },

  // ---- Code fences (see lib/editor/codeFence.ts) --------------------------
  //
  // Pinned to the right edge of the prose column, on the opening fence line
  // (inside the well's inset border, so it sits 1em in from the well's edge).
  // The language label is always there, faint; the copy button is invisible
  // until you go near the block, so a note full of code does not read as a
  // page full of buttons.
  ".cm-fence-flair": {
    position: "absolute",
    right: "var(--editor-pad-x)",
    top: "0",
    display: "flex",
    alignItems: "center",
    gap: "var(--sp-2)",
    userSelect: "none",
    WebkitUserSelect: "none",
  },
  ".cm-fence-lang": {
    fontFamily: "var(--font-body)",
    fontSize: "var(--type-chrome-size)",
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: "var(--text-faint)",
  },
  ".cm-fence-copy": {
    border: "0",
    borderRadius: "var(--radius-sm)",
    background: "var(--bg-surface)",
    padding: "0 var(--sp-2)",
    cursor: "pointer",
    fontFamily: "var(--font-body)",
    fontSize: "var(--type-chrome-size)",
    color: "var(--text-tertiary)",
    opacity: "0",
    transition: "opacity var(--t-fast) var(--ease)",
  },
  ".cm-codeblock:hover .cm-fence-copy, .cm-fence-copy:focus-visible": {
    opacity: "1",
  },
  ".cm-fence-copy:hover": { color: "var(--text-primary)" },

  // ---- Callouts (see lib/editor/ofm/callout.ts) ---------------------------
  //
  // A callout IS a blockquote, so it inherits `.cm-blockquote`'s indent and its
  // `::before` bar and only re-colours them. `--callout-color` is set per family
  // by the attribute selectors below — one variable, so a new family is one
  // line and can never drift away from the theme's semantic tokens.
  ".cm-blockquote.cm-callout": {
    "--callout-color": "var(--accent)",
    color: "var(--text-primary)",
    background:
      "color-mix(in srgb, var(--callout-color) var(--callout-tint), transparent)",
    backgroundClip: "content-box",
  },
  ".cm-callout::before": { backgroundColor: "var(--callout-color)" },
  '.cm-callout[data-callout="tip"]': { "--callout-color": "var(--success)" },
  '.cm-callout[data-callout="warning"]': { "--callout-color": "var(--warning)" },
  '.cm-callout[data-callout="danger"]': { "--callout-color": "var(--danger)" },
  '.cm-callout[data-callout="quote"]': { "--callout-color": "var(--text-secondary)" },
  // The title line reads as a heading for the block.
  ".cm-callout-title": { fontWeight: "var(--type-weight-semibold)" },
  ".cm-callout-icon": {
    display: "inline-flex",
    alignItems: "center",
    gap: "var(--sp-2)",
    marginRight: "var(--sp-2)",
    color: "var(--callout-color)",
    verticalAlign: "-0.2em",
  },
  ".cm-callout-label": {
    fontWeight: "var(--type-weight-semibold)",
    color: "var(--callout-color)",
  },

  // ---- #tags (see lib/editor/ofm/hashtag.ts) ------------------------------
  //
  // Always a pill, never folded away: a tag is a thing you read and (soon)
  // click, not a marker that gets out of the way.
  ".cm-hashtag": {
    backgroundColor: "var(--accent-soft)",
    borderRadius: "var(--radius-pill)",
    padding: "0.05em 0.45em",
    // Negative margin so the pill's padding does not push the prose apart.
    margin: "0 -0.1em",
  },

  // ---- @mentions (see lib/editor/ofm/mention.ts) --------------------------
  //
  // The decoded name in place of an imported `<@person:n=…>` token. Same pill
  // as a #tag so the two read as one family; the accent text marks it a person.
  ".cm-mention": {
    color: "var(--accent)",
    backgroundColor: "var(--accent-soft)",
    borderRadius: "var(--radius-pill)",
    padding: "0.05em 0.45em",
    fontWeight: "var(--type-weight-medium, 500)",
    whiteSpace: "nowrap",
  },

  // ---- Folding (see lib/editor/folding.ts) ----
  //
  // The chevron is pulled OUT of the prose column with a transform rather than
  // given a gutter, so the text never shifts sideways when a note gains or
  // loses a foldable heading. `.cm-line` is already `position: relative`, which
  // makes each line its own positioning context.
  ".cm-foldChevron": {
    position: "absolute",
    transform: "translateX(calc(-1 * var(--editor-fold-gutter)))",
    width: "var(--editor-fold-gutter)",
    height: "1.2em",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--text-faint)",
    opacity: "0",
    cursor: "pointer",
    userSelect: "none",
    transition: "opacity var(--t-fast) var(--ease)",
  },
  ".cm-foldChevron svg": { width: "13px", height: "13px" },
  // Only on hover — until something IS folded, when the chevron is the only
  // sign of what is missing and must stay visible.
  ".cm-line:hover .cm-foldChevron, .cm-foldChevron[data-folded='true']": {
    opacity: "1",
  },
  ".cm-foldChevron:hover": { color: "var(--text-secondary)" },
  ".cm-foldPlaceholder": {
    background: "var(--accent-soft)",
    color: "var(--text-secondary)",
    border: "none",
    borderRadius: "var(--radius-pill)",
    padding: "0 0.55em",
    margin: "0 0.25em",
    fontSize: "var(--type-caption-relative)",
    cursor: "pointer",
  },

  // ---- Indentation guides (see lib/editor/indentGuides.ts) ----
  //
  // One gradient per line, `--indent-depth` steps wide, inset by the same
  // `--editor-pad-x` the text uses. `--indent-guide-step` is measured at
  // runtime by the probe in that module — the editor is set in a proportional
  // font, so no static unit (`ch` least of all) matches a rendered space.
  ".cm-indent-guides::before": {
    content: '""',
    position: "absolute",
    top: "0",
    bottom: "0",
    left: "var(--editor-pad-x)",
    width: "calc(var(--indent-depth, 0) * var(--indent-guide-step, 0px))",
    backgroundImage:
      "repeating-linear-gradient(to right, var(--indent-guide) 0 1px, transparent 1px var(--indent-guide-step, 1px))",
    pointerEvents: "none",
  },
  // Inside a list, one guide per PARENT ITEM, dropped from the centre of that
  // item's marker — not one per indent unit, which drew two rules for every
  // four-space or tab indent. The x positions arrive as `--guide-pos`.
  ".cm-list-guides::before": {
    content: '""',
    position: "absolute",
    top: "0",
    bottom: "0",
    left: "var(--editor-pad-x)",
    right: "0",
    backgroundImage: "var(--guide-img)",
    backgroundPosition: "var(--guide-pos)",
    backgroundSize: "1px 100%",
    backgroundRepeat: "no-repeat",
    pointerEvents: "none",
  },
  // Hanging indent: a wrapped list item's later rows start under its text, not
  // back at the margin. `text-indent` pulls the first row back by what the
  // padding adds; drawSelection reads `paddingLeft + min(0, textIndent)`, so
  // selection rects still line up with the prose column.
  ".cm-line.cm-hang": {
    paddingLeft: "calc(var(--editor-pad-x) + var(--hang))",
    textIndent: "calc(-1 * var(--hang))",
  },
  // text-indent inherits, and an inline-block (the bullet box, an image host)
  // would apply it again inside itself and slide its content off to the left.
  ".cm-list-tab": {
    display: "inline-block",
  },
  ".cm-line.cm-hang *": {
    textIndent: "0",
  },
  // An ordered marker stays editable text, in a box at least as wide as its
  // digits can be (`--list-number-width`, set per marker by livePreview), so
  // the hanging indent knows where the text starts whatever the font.
  ".cm-list-number": {
    display: "inline-block",
    minWidth: "var(--list-number-width)",
    color: "var(--text-muted)",
  },
  // The highlighter's faint marker span sits inside the box; lift it too.
  ".cm-list-number *": {
    color: "inherit",
  },


  // The `›` a `[[Note#Heading]]` shows in place of its `#`.
  ".cm-wikilink-sep": {
    color: "var(--text-faint)",
    padding: "0 0.15em",
  },

  // ---- YAML frontmatter (see lib/editor/frontmatter.ts) ----
  //
  // Rendered as compact dimmed source. The descendant selector is load-bearing:
  // with no frontmatter parser, lezer still reads `key: v\n---` as a
  // SetextHeading2, so the syntax highlighter puts a heading class on the spans
  // inside. `.cm-frontmatter span` is one class more specific than a
  // HighlightStyle rule, so it wins deterministically rather than by module
  // order.
  //
  // NOTE: no horizontal padding here, ever. drawSelection derives every
  // selection rect from the FIRST `.cm-line`'s padding, so a line class that
  // changes it shifts the whole document's selection geometry.
  ".cm-frontmatter": {
    backgroundColor: "var(--bg-subtle)",
    backgroundClip: "content-box",
    lineHeight: "1.5",
  },
  ".cm-frontmatter span": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--type-code-size)",
    fontWeight: "var(--type-weight-regular)",
    color: "var(--text-secondary)",
  },
  ".cm-frontmatter-fence span": {
    color: "var(--text-tertiary)",
  },

  // ---- The note header: inline title + Properties panel -------------------
  //
  // Both are block widgets inside `.cm-content`, so they are siblings of
  // `.cm-line` and get the prose column's left edge from `cm-block-inset`
  // (see noteHeader.ts). The title's left edge being pixel-identical to the
  // body's is the single most visible way to get this feature wrong.
  // PADDING, never margin, on every block widget host: CodeMirror measures a
  // block's height with getBoundingClientRect(), which excludes margins, so a
  // margin here left the height map 16px short of the real layout and every
  // click below the title landed one line too low (a same-line drag then
  // "selected" into the next line as well).
  ".cm-note-title": {
    paddingBottom: "var(--inline-title-gap)",
  },
  // Mirrors the selection wash onto the title while a selection reaches the
  // start of the document (see `titleSelectionMirror` in noteHeader.ts). Same
  // colour as `.cm-selectionBackground` above.
  ".cm-note-title.is-selected": {
    backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent)",
    borderRadius: "var(--radius-sm)",
  },
  ".inline-title-wrap": {
    display: "flex",
    flexDirection: "column",
    gap: "var(--sp-1)",
  },
  // A real <input>, not a contenteditable: typing into one emits no
  // MutationRecord, so CodeMirror's DOMObserver never flushes the widget out
  // from under the caret. Styled to be indistinguishable from an H1.
  ".inline-title-input": {
    width: "100%",
    border: "0",
    outline: "none",
    padding: "0",
    background: "transparent",
    fontFamily: "var(--inline-title-family)",
    fontSize: "var(--inline-title-size)",
    fontWeight: "var(--inline-title-weight)",
    lineHeight: "var(--type-leading-tight)",
    color: "var(--inline-title-color)",
  },
  ".inline-title-input::placeholder": {
    color: "var(--inline-title-placeholder)",
  },
  ".inline-title-warning": {
    margin: "0",
    fontSize: "var(--type-chrome-size)",
    color: "var(--danger)",
  },
  ".inline-title-add": {
    alignSelf: "flex-start",
    border: "0",
    background: "transparent",
    padding: "0",
    cursor: "pointer",
    fontSize: "var(--type-chrome-size)",
    color: "var(--text-tertiary)",
    opacity: "0",
    transition: "opacity 120ms ease",
  },
  // A note with no properties shows no chrome until you reach for it.
  ".cm-note-title:hover .inline-title-add, .inline-title-add:focus-visible": {
    opacity: "1",
  },

  // Same rule as `.cm-note-title`: padding only, no vertical margin. The gap
  // between the rule and the body comes from the first body line's own box.
  ".cm-note-properties": {
    paddingBottom: "var(--sp-3)",
    borderBottom: "1px solid var(--border)",
  },

  // YAML we refuse to rewrite: a banner, and the source left editable beneath.
  // A block widget host, so the gap below it is a transparent border (counted
  // by getBoundingClientRect), not a margin (which is not — see `.cm-note-title`).
  ".cm-fm-banner": {
    borderBottom: "var(--sp-2) solid transparent",
    backgroundClip: "padding-box",
    padding: "var(--sp-3) var(--sp-4)",
    borderRadius: "var(--radius-md)",
    // A warning, not a well: amber hairline + wash, like the other
    // "Noam won't touch this" notices. The border-bottom above stays the gap.
    boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--warning) 35%, transparent)",
    backgroundColor: "color-mix(in srgb, var(--warning) 7%, var(--bg-surface))",
    fontSize: "var(--type-chrome-size)",
    lineHeight: "1.55",
    color: "var(--text-primary)",
  },
  ".cm-fm-banner strong": {
    fontWeight: "var(--type-weight-semibold)",
  },
  ".cm-fm-invalid": {
    backgroundColor: "var(--bg-subtle)",
    backgroundClip: "content-box",
  },

  // Autocomplete: a floating surface card with an accent-soft active row.
  ".cm-tooltip": {
    border: "none",
    backgroundColor: "transparent",
  },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor: "var(--bg-surface)",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius-md)",
    boxShadow: "var(--shadow-lg)",
    overflow: "hidden",
    padding: "var(--sp-1)",
  },
  ".cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-body)",
    fontSize: "var(--type-ui-size)",
    maxHeight: "18em",
  },
  ".cm-tooltip-autocomplete > ul > li": {
    padding: "var(--sp-1) var(--sp-3)",
    borderRadius: "var(--radius-sm)",
    color: "var(--text-primary)",
    lineHeight: "1.8",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent-soft)",
    color: "var(--text-primary)",
  },
  ".cm-completionLabel": { color: "inherit" },
  ".cm-completionDetail": {
    color: "var(--text-tertiary)",
    fontStyle: "normal",
    marginLeft: "var(--sp-2)",
    fontSize: "var(--type-chrome-size)",
  },
};

export const editorTheme = EditorView.theme(editorThemeSpec);

// Exported for the same reason as `editorThemeSpec`: a `HighlightStyle` does not
// expose the specs it was built from, and the absence of a `t.list` rule below is
// a regression guard worth asserting.
export const markdownHighlightSpec = [
    {
      tag: t.heading1,
      fontFamily: "var(--font-display)",
      fontSize: "var(--type-heading-1-size)",
      fontWeight: "var(--type-weight-bold)",
      lineHeight: "var(--type-leading-tight)",
      color: "var(--heading-1-color)",
    },
    {
      tag: t.heading2,
      fontFamily: "var(--font-display)",
      fontSize: "var(--type-heading-2-size)",
      fontWeight: "var(--type-weight-bold)",
      lineHeight: "var(--type-leading-tight)",
      color: "var(--heading-2-color)",
    },
    {
      tag: t.heading3,
      fontFamily: "var(--font-display)",
      fontSize: "var(--type-heading-3-size)",
      fontWeight: "var(--type-weight-semibold)",
      color: "var(--heading-3-color)",
    },
    {
      tag: t.heading4,
      fontFamily: "var(--font-display)",
      fontWeight: "var(--type-weight-semibold)",
      color: "var(--heading-4-color)",
    },
    {
      tag: t.heading5,
      fontFamily: "var(--font-display)",
      fontWeight: "var(--type-weight-semibold)",
      color: "var(--heading-5-color)",
    },
    {
      tag: t.heading6,
      fontFamily: "var(--font-display)",
      fontWeight: "var(--type-weight-semibold)",
      color: "var(--heading-6-color)",
    },
    { tag: t.strong, fontWeight: "var(--type-weight-bold)", color: "var(--text-primary)" },
    { tag: t.emphasis, fontStyle: "italic", color: "var(--text-primary)" },
    { tag: t.strikethrough, textDecoration: "line-through", color: "var(--text-tertiary)" },
    { tag: [t.link, t.url], color: "var(--link)", textDecoration: "underline", textUnderlineOffset: "2px" },
    {
      tag: t.monospace,
      fontFamily: "var(--font-mono)",
      fontSize: "var(--type-code-relative)",
      color: "var(--text-primary)",
      background: "var(--bg-subtle)",
      padding: "0.1em 0.35em",
      borderRadius: "var(--radius-sm)",
    },
    { tag: t.quote, color: "var(--text-secondary)", fontStyle: "italic" },
    // NO `t.list` rule, on purpose. @lezer/markdown maps
    // `"OrderedList/... BulletList/..."` to tags.list, and the `/...` inherits
    // the tag to every descendant — so colouring t.list paints the whole item's
    // TEXT, not its marker (that was the accent-purple list bug). Item text
    // inherits: plain text gets --text-primary, and a list inside a blockquote
    // correctly stays --text-secondary. The marker is t.processingInstruction
    // below. GFM `Task` is tags.list too, so task text inherits as well.
    //
    // ---- Code inside fenced blocks -------------------------------------
    //
    // Mapped onto the palette the rest of the app already uses, rather than a
    // new one: a note is prose with code in it, not an IDE. CodeMirror's
    // `defaultHighlightStyle` is deliberately never imported — it ships its own
    // hardcoded colours, which ignore our theme and read wrong in dark mode.
    //
    // These sit before the markdown marker tiers purely for readability: none
    // of these tags is an ancestor of `meta` / `processingInstruction` /
    // `contentSeparator` (in @lezer/highlight `processingInstruction` derives
    // from `meta`, not from `punctuation`), so the two groups cannot shadow
    // one another.
    { tag: t.keyword, color: "var(--accent)" },
    { tag: [t.string, t.special(t.string)], color: "var(--success)" },
    { tag: [t.number, t.bool, t.atom, t.null], color: "var(--warning)" },
    { tag: [t.typeName, t.className, t.namespace], color: "var(--text-primary)" },
    { tag: t.variableName, color: "var(--text-primary)" },
    { tag: t.function(t.variableName), color: "var(--link)" },
    { tag: t.operator, color: "var(--text-secondary)" },
    // Keys (YAML/JSON/TOML property names, HTML/XML attributes) in a soft
    // link-tinted ink: distinguishable from their values without shouting.
    // Values need no rule — YAML's `Literal` is `t.content`, which inherits
    // --text-primary from the line. Colouring t.content would be a bug: it is
    // also markdown's Paragraph tag, so a quote's text would lose its muted
    // tier (and `contentSeparator` derives from it).
    {
      tag: [t.propertyName, t.definition(t.propertyName), t.attributeName],
      color: "color-mix(in srgb, var(--link) 70%, var(--text-primary))",
    },
    // `:`, `,`, `-`, brackets and braces recede to the tertiary tier.
    { tag: [t.punctuation, t.separator, t.bracket], color: "var(--text-tertiary)" },

    // Markdown token characters (#, *, `, >, -, etc.) on the FAINT tier — one
    // step quieter than the secondary text, so prose reads as prose and the
    // syntax recedes until the caret lands on it.
    { tag: t.meta, color: "var(--text-faint)" },
    {
      tag: [t.processingInstruction, t.contentSeparator],
      color: "var(--text-faint)",
    },
    // A fence's language word (CodeInfo) and a link's LinkLabel.
    { tag: t.labelName, color: "var(--text-faint)" },
    // Comments — `%%obsidian ones%%` and code comments alike. Visible, faint
    // and italic: a comment you cannot see is a comment you publish by mistake.
    { tag: t.comment, color: "var(--text-faint)", fontStyle: "italic" },
    // `==highlight==` — ink on the page, not UI chrome (see --highlight-bg).
    {
      tag: highlightTag,
      background: "var(--highlight-bg)",
      borderRadius: "2px",
    },
    // `#tag` — the pill's fill and padding are `.cm-hashtag` in the theme
    // above; this is the text colour inside it.
    { tag: hashtagTag, color: "var(--accent)" },
];

export const markdownHighlight = syntaxHighlighting(
  HighlightStyle.define(markdownHighlightSpec)
);
