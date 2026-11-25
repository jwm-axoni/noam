// Slash-command block menu. Type `/` at the start of a line to open a menu of
// blocks grouped Basic / Layout / Media / Noam (the list itself, with the exact
// Markdown each one writes, is the pure `slashItems.ts`) plus the vault's own
// workflows under Noam. The highlighted item gets a preview pane beside the
// list (`slashPreview.ts`, dropped below 700 px). It reuses CodeMirror's autocomplete surface, so it
// looks and keys like the `[[wiki-link]]` menu. A block option replaces the
// `/query` it was triggered from with the block's markdown and parks the caret
// where you'd start typing; a workflow option removes the `/query` and hands
// off to the shared run flow.
//
// The workflows arrive through an INJECTED source rather than an import of the
// command service. This file has to stay testable in plain Node — and the run
// flow is React — so the only thing it knows is a list, a runner and "which
// note is open".

import type {
  Completion,
  CompletionContext,
  CompletionResult,
} from "@codemirror/autocomplete";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { applyInsert } from "./pageEditor";
import { blockPadding, filterSlashItems, SLASH_ITEMS, type SlashGroupId, type SlashItem, slashGroup } from "./slashItems";
import { buildSlashPreview, type SlashPreviewInput, slashPreviewFits } from "./slashPreview";

/** Build an `apply` that replaces the trigger with `insert`, caret at `caret`
 *  (offset from the insert start) or selecting [selFrom, selTo). */
function applyBlock(
  insert: string,
  caret: number,
  selTo?: number,
  ownBlock = false,
): (view: EditorView, c: Completion, from: number, to: number) => void {
  return (view, _c, from, to) => {
    // A completion can be accepted with the pointer after the editor became
    // read-only. Enter is guarded by CodeMirror, custom apply callbacks are not.
    if (view.state.readOnly) return;
    // Padding is per accept (it depends on the neighbours), never folded back
    // into the captured insert.
    let lead = "";
    let trail = "";
    if (ownBlock) {
      const doc = view.state.doc;
      const before = doc.sliceString(Math.max(0, from - 2), from);
      const line = doc.lineAt(to);
      const afterEnd = line.number < doc.lines ? doc.line(line.number + 1).to : line.to;
      ({ lead, trail } = blockPadding(before, doc.sliceString(to, afterEnd), from <= 2));
    }
    const at = from + lead.length;
    view.dispatch({
      changes: { from, to, insert: lead + insert + trail },
      selection:
        selTo != null
          ? EditorSelection.range(at + caret, at + selTo)
          : EditorSelection.cursor(at + caret),
      scrollIntoView: true,
      userEvent: "input.complete",
    });
  };
}

/** One workflow, as the slash menu needs to see it. */
export interface SlashWorkflowItem {
  id: string;
  name: string;
  description?: string;
  /** `slash: false` keeps a workflow out of this menu. Default true. */
  slash?: boolean;
  /** A workflow with an error-severity issue is never offered here. */
  runnable: boolean;
}

/** Editor context a workflow run starts from. */
export interface SlashRunContext {
  currentPath?: string;
  selection?: string;
}

export interface SlashWorkflowSource {
  /** Every registered workflow; this module applies the `slash`/runnable rule. */
  list(): readonly SlashWorkflowItem[];
  /** Start the shared run flow (the prompt dialog). */
  run(id: string, ctx: SlashRunContext): void;
  /** Vault-relative path of the note being edited, or null. */
  currentPath(): string | null;
}

let workflowSource: SlashWorkflowSource | null = null;

/**
 * Wire the vault's workflows into the slash menu. Called once when the command
 * service is built, and with `null` on vault teardown.
 */
export function setSlashWorkflowSource(source: SlashWorkflowSource | null): void {
  workflowSource = source;
}

/** The workflows this menu may offer, in the order the service listed them. */
export function slashWorkflows(): SlashWorkflowItem[] {
  return (workflowSource?.list() ?? []).filter((w) => w.runnable && w.slash !== false);
}

/**
 * Remove the `/query` and start the run. The selection is read BEFORE the
 * delete, and a selection that is only the trigger text is no selection at all.
 */
function applyWorkflow(
  item: SlashWorkflowItem,
): (view: EditorView, c: Completion, from: number, to: number) => void {
  return (view, _c, from, to) => {
    if (view.state.readOnly) return;
    const range = view.state.selection.main;
    const selection =
      range.empty || (range.from >= from && range.to <= to)
        ? ""
        : view.state.sliceDoc(range.from, range.to);
    view.dispatch({
      changes: { from, to, insert: "" },
      selection: EditorSelection.cursor(from),
      scrollIntoView: true,
      userEvent: "input.complete",
    });
    const path = workflowSource?.currentPath() ?? null;
    workflowSource?.run(item.id, {
      ...(path ? { currentPath: path } : {}),
      ...(selection ? { selection } : {}),
    });
  };
}

/**
 * Marks the completions this menu made, so `slashOptionClass` can style them
 * (icon tile, two-line label) without touching the `[[link]]` or `#tag` menus
 * that share the same tooltip.
 */
const SLASH_OPTIONS = new WeakSet<Completion>();

/** `autocompletion({ optionClass })`: the class every "/" option carries. */
export function slashOptionClass(c: Completion): string {
  return SLASH_OPTIONS.has(c) ? "cm-slash-option" : "";
}

function section(group: SlashGroupId) {
  const g = slashGroup(group);
  return { name: g.name, rank: g.rank };
}

/** The preview pane, or nothing on a phone-width viewport. */
function infoFor(item: SlashPreviewInput["item"]): Completion["info"] {
  return () => (slashPreviewFits() ? buildSlashPreview({ item }) : null);
}

function applyItem(item: SlashItem): (view: EditorView, c: Completion, from: number, to: number) => void {
  if (item.action.type === "kind") {
    const kind = item.action.kind;
    return (view, _c, from, to) => applyInsert(view, kind, from, to);
  }
  const t = item.action.text;
  return applyBlock(t.insert, t.caret, t.selectTo, t.ownBlock);
}

/** One completion per item, built once: the list is static. */
const ITEM_COMPLETIONS = new Map<string, Completion>(
  SLASH_ITEMS.map((item) => {
    const c: Completion = {
      label: `/${item.label}`,
      displayLabel: item.label,
      detail: item.description,
      type: `noam-insert-${item.icon}`,
      section: section(item.group),
      info: infoFor(item),
      apply: applyItem(item),
    };
    SLASH_OPTIONS.add(c);
    return [item.id, c];
  }),
);

/** The completion for one item id. Exported for tests. */
export function slashCompletionFor(id: string): Completion | undefined {
  return ITEM_COMPLETIONS.get(id);
}

/** Completion source: only fires for a `/…` that begins a line. */
export function slashCompletions(context: CompletionContext): CompletionResult | null {
  if (context.state.readOnly) return null;
  const before = context.matchBefore(/\/\w*/);
  if (!before) return null;
  // The `/` must be the first non-space char on the line (a block trigger),
  // not a slash mid-sentence (dates, paths, "and/or").
  const line = context.state.doc.lineAt(before.from);
  if (before.from !== line.from + (/^\s*/.exec(line.text)?.[0].length ?? 0)) {
    return null;
  }
  if (before.from === before.to && !context.explicit) return null;

  const typed = before.text.slice(1).toLowerCase();
  const options: Completion[] = filterSlashItems(typed).map((item) => ITEM_COMPLETIONS.get(item.id)!);

  // Workflows are built per call: the registry re-scans whenever a `.md`
  // changes, so a cached list would offer a command the vault no longer has.
  for (const item of slashWorkflows()) {
    const name = item.name.toLowerCase();
    if (typed && !name.includes(typed) && !item.id.toLowerCase().includes(typed)) continue;
    const c: Completion = {
      label: `/${item.name}`,
      displayLabel: item.name,
      detail: item.description ?? "Run this workflow.",
      type: "noam-insert-workflow",
      section: section("noam"),
      info: infoFor({
        id: `workflow:${item.id}`,
        label: item.name,
        preview: "workflow",
        previewText: "Runs the workflow. It asks for anything it needs first.",
        savedAs: "",
      }),
      apply: applyWorkflow(item),
    };
    SLASH_OPTIONS.add(c);
    options.push(c);
  }

  return { from: before.from, to: before.to, options, filter: false };
}
