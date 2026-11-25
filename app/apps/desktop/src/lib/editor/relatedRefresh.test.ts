// @vitest-environment jsdom
//
// The related-records view keeps its rows fresh: editing the note's own
// relationships rebuilds the table, and `refreshRelatedRecords` (the hosts'
// note-list signal, window focus, the settle refetch) reloads the rows of a
// mounted view in place.

import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createEditorState } from "./index";
import { RELATED_SETTLE_MS, refreshRelatedRecords, type RelatedQuery, type RelatedRecord } from "./relatedRecords";

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
});

const views: EditorView[] = [];
afterEach(() => {
  while (views.length) views.pop()?.destroy();
  document.body.replaceChildren();
  vi.useRealTimers();
});

const row = (title: string, approval: RelatedRecord["approval"] = "approved"): RelatedRecord => ({
  docId: title.toLowerCase().replace(/\s+/g, "-"),
  title,
  path: `SOPs/${title}.md`,
  properties: { owner: "Sample Owner" },
  updatedAt: null,
  approval,
});

const NOTE = [
  "---",
  "noam_relationships:",
  "  - governs:sample-sop",
  "---",
  "Intro.",
  "",
  "```noam-related",
  "relation: governs",
  "```",
  "",
].join("\n");

function mount(doc: string, related: (q: RelatedQuery) => Promise<RelatedRecord[]>): EditorView {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: () => {}, related }),
    parent,
  });
  views.push(view);
  return view;
}

const titles = (v: EditorView) =>
  [...v.dom.querySelectorAll(".cm-related-link")].map((a) => a.textContent);
const statuses = (v: EditorView) =>
  [...v.dom.querySelectorAll(".cm-related-status")].map((s) => s.textContent);

describe("related records stay fresh", () => {
  it("rebuilds and refetches when the note's own relationship frontmatter is edited", async () => {
    let rows = [row("Opportunity Management SOP")];
    const related = vi.fn(async () => rows);
    const v = mount(NOTE, related);
    await vi.waitFor(() => expect(titles(v)).toEqual(["Opportunity Management SOP"]));
    const calls = related.mock.calls.length;

    // An edit elsewhere in the body: the same widget, no refetch.
    v.dispatch({ changes: { from: v.state.doc.toString().indexOf("Intro.") + 6, insert: " More." } });
    await Promise.resolve();
    expect(related.mock.calls.length).toBe(calls);

    // A new relationship in the frontmatter: the table is rebuilt with new rows.
    rows = [row("Opportunity Management SOP"), row("Proposal Template", "draft")];
    const at = v.state.doc.toString().indexOf("---\nIntro");
    v.dispatch({ changes: { from: at, insert: "  - governs:sample-template\n" } });
    await vi.waitFor(() => expect(titles(v)).toEqual(["Opportunity Management SOP", "Proposal Template"]));
    expect(related.mock.calls.length).toBe(calls + 1);
    expect(v.dom.querySelector(".cm-related-count")?.textContent).toBe("· 2 related records");
  });

  it("refreshRelatedRecords reloads a mounted view in place (a target's approval changed)", async () => {
    let rows = [row("Opportunity Management SOP", "approved")];
    const v = mount(NOTE, async () => rows);
    await vi.waitFor(() => expect(statuses(v)).toEqual(["Approved"]));
    const el = v.dom.querySelector(".cm-related");

    rows = [row("Opportunity Management SOP", "draft")];
    expect(refreshRelatedRecords(v)).toBe(1);
    await vi.waitFor(() => expect(statuses(v)).toEqual(["Draft"]));
    // Same element: refreshed in place, not rebuilt.
    expect(v.dom.querySelector(".cm-related")).toBe(el);
  });

  it("a window focus refreshes every mounted view; a failed refresh keeps the rows", async () => {
    let fail = false;
    let rows = [row("Opportunity Management SOP")];
    const v = mount(NOTE, async () => {
      if (fail) throw new Error("offline");
      return rows;
    });
    await vi.waitFor(() => expect(titles(v)).toEqual(["Opportunity Management SOP"]));
    rows = [row("Opportunity Management SOP"), row("Handoff to Delivery")];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(titles(v)).toHaveLength(2));
    fail = true;
    refreshRelatedRecords();
    await new Promise((r) => setTimeout(r, 10));
    expect(titles(v)).toHaveLength(2);
  });

  it("refetches once more after the index has had time to catch up", async () => {
    vi.useFakeTimers();
    let rows: RelatedRecord[] = [];
    const v = mount(NOTE, async () => rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(titles(v)).toEqual([]);
    rows = [row("Opportunity Management SOP")];
    await vi.advanceTimersByTimeAsync(RELATED_SETTLE_MS);
    expect(titles(v)).toEqual(["Opportunity Management SOP"]);
  });

  it("a destroyed view is not refreshed", async () => {
    const v = mount(NOTE, async () => [row("Opportunity Management SOP")]);
    await vi.waitFor(() => expect(titles(v)).toHaveLength(1));
    v.destroy();
    views.pop();
    expect(refreshRelatedRecords(v)).toBe(0);
  });
});
