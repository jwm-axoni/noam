// `<@person3:n=Chris%20Jones>` — a person mention, as meeting-notes exports
// write them: `<@kind:key=value;key=value>`, where `n` is the display name
// (percent-encoded) and `c` an opaque contact id. Vault files keep the token
// exactly as imported; only the editor draws it, as a pill with the name.
//
// Parsed as an inline node rather than matched by regex over the text, so a
// token inside a code span or fence stays code.

import type { MarkdownConfig } from "@lezer/markdown";
import { syntaxTree } from "@codemirror/language";
import type { Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { focusMoved, selectionTouches, viewModeChanged } from "../reveal";

const LT = 60; /* '<' */
const AT = 64; /* '@' */

/** The whole token: `<@kind:params>`, no whitespace or angle brackets inside. */
const MENTION_RE = /^<@([A-Za-z][\w-]*):([^<>\s]*)>/;

export interface Mention {
  /** What to show: the decoded `n`, else the id, else the kind. */
  label: string;
  kind: string;
  id: string | null;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Reads one mention token, or `null` if `raw` does not start with one. */
export function parseMention(raw: string): Mention | null {
  const m = MENTION_RE.exec(raw);
  if (!m) return null;
  const params = new Map<string, string>();
  for (const part of m[2].split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) params.set(part.slice(0, eq), decode(part.slice(eq + 1)));
  }
  const name = params.get("n")?.trim() || null;
  const id = params.get("c") || null;
  return { label: name ?? id ?? m[1], kind: m[1], id };
}

export const ofmMention: MarkdownConfig = {
  defineNodes: [{ name: "Mention" }],
  parseInline: [
    {
      name: "Mention",
      parse(cx, next, pos) {
        if (next !== LT || cx.char(pos + 1) !== AT) return -1;
        const m = MENTION_RE.exec(cx.slice(pos, cx.end));
        if (!m) return -1;
        return cx.addElement(cx.elt("Mention", pos, pos + m[0].length));
      },
      // Ahead of HTMLTag, which would otherwise try `<…>` as a tag/autolink.
      before: "HTMLTag",
    },
  ],
};

// ---- The pill -------------------------------------------------------------

class MentionWidget extends WidgetType {
  constructor(readonly mention: Mention) {
    super();
  }
  eq(other: MentionWidget) {
    return other.mention.label === this.mention.label && other.mention.id === this.mention.id;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-mention";
    s.textContent = this.mention.label;
    return s;
  }
}

/**
 * TOKEN scope, like a link: the pill unfolds to its raw token only while a
 * selection touches it, so it can still be edited or deleted as text.
 */
function buildMentions(view: EditorView): DecorationSet {
  const decos: Range<Decoration>[] = [];
  const { state } = view;
  const touches = selectionTouches(state);
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name !== "Mention" || touches(node.from, node.to)) return;
        const mention = parseMention(state.doc.sliceString(node.from, node.to));
        if (!mention) return;
        decos.push(
          Decoration.replace({ widget: new MentionWidget(mention) }).range(node.from, node.to),
        );
      },
    });
  }
  return Decoration.set(decos, true);
}

export const mentionPills = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildMentions(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || focusMoved(u) || viewModeChanged(u)) {
        this.decorations = buildMentions(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
