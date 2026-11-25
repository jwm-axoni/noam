// @vitest-environment jsdom
//
// A `![[note]]` embed decides "unavailable" from the host's note list. That
// list can arrive after first paint (the web's tree, the desktop's titles):
// the embed must re-decide when it does, not wait for the caret to move.

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import type { NoteTitle } from "../ipc";
import { noteTitlesChanged, refreshNoteTitles, wikilinks } from "./wikilinks";

describe("restricted embed placeholder", () => {
  it("clears once the note list arrives and names the embedded note", () => {
    let titles: NoteTitle[] = [];
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      state: EditorState.create({
        doc: "Welcome.\n\n![[Handoff to Delivery]]\n",
        extensions: [wikilinks({ getTitles: () => titles, onNavigate: () => {} })],
      }),
      parent,
    });
    const placeholders = () => view.contentDOM.querySelectorAll(".cm-embed-unavailable").length;
    expect(placeholders()).toBe(1);

    titles = [{ id: "handoff", path: "SOPs/Handoff to Delivery.md", title: "Handoff to Delivery" }];
    view.dispatch({ effects: noteTitlesChanged.of(null) });
    expect(placeholders()).toBe(0);
    view.destroy();
  });

  it("refreshNoteTitles is safe to call from inside an editor update", async () => {
    let titles: NoteTitle[] = [];
    const parent = document.createElement("div");
    document.body.append(parent);
    const view: EditorView = new EditorView({
      state: EditorState.create({
        doc: "![[Handoff to Delivery]]\n",
        extensions: [
          wikilinks({ getTitles: () => titles, onNavigate: () => {} }),
          // A host whose note list changes from an update listener.
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return;
            titles = [{ id: "h", path: "Handoff to Delivery.md", title: "Handoff to Delivery" }];
            refreshNoteTitles(u.view);
          }),
        ],
      }),
      parent,
    });
    expect(view.contentDOM.querySelectorAll(".cm-embed-unavailable").length).toBe(1);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "More.\n" } });
    await Promise.resolve();
    expect(view.contentDOM.querySelectorAll(".cm-embed-unavailable").length).toBe(0);
    view.destroy();
  });
});
