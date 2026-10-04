// @vitest-environment jsdom
// The suggestion path end to end against a real EditorView bound to a Y.Text
// through y-codemirror, the same wiring the note editor uses: a proposal is
// drawn but writes nothing, and an accept is one editor transaction that
// reaches Yjs, merges with a teammate's concurrent edit and syncs to a peer.

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { yCollab } from "y-codemirror.next";
import * as Y from "yjs";
import { aiSuggestions, setAiProposals } from "../../editor/aiSuggestions";
import { ACCEPT_USER_EVENT, applyProposalTo, editorBinding } from "../apply";
import { resolveProposal, type AskProposal } from "../proposals";
import { useAskStore } from "../store";

const NOTE = "The beta opens to fifty teams who already self-host the server.\n- Pricing\n";

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.replaceChildren();
});

function setup({ readOnly = false } = {}) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText("content");
  ytext.insert(0, NOTE);
  // A teammate's replica, kept in sync both ways.
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  ydoc.on("update", (u: Uint8Array, origin: unknown) => origin !== "peer" && Y.applyUpdate(peer, u, "local"));
  peer.on("update", (u: Uint8Array, origin: unknown) => origin !== "local" && Y.applyUpdate(ydoc, u, "peer"));

  const handlers = { accept: vi.fn(), reject: vi.fn(), review: vi.fn() };
  const transactions: string[] = [];
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        yCollab(ytext, null),
        aiSuggestions(handlers),
        EditorState.readOnly.of(readOnly),
        EditorView.updateListener.of((u) => {
          for (const tr of u.transactions) {
            if (tr.isUserEvent(ACCEPT_USER_EVENT)) transactions.push(ACCEPT_USER_EVENT);
          }
        }),
      ],
    }),
  });
  views.push(view);
  return { ydoc, ytext, peer, view, handlers, transactions };
}

function propose(doc: string, input: Parameters<typeof resolveProposal>[2]): AskProposal {
  const p = resolveProposal(doc, "doc-1", input);
  if (typeof p === "string") throw new Error(p);
  return p;
}

describe("drawing a proposal", () => {
  it("decorates the note without writing it", () => {
    const { ytext, view } = setup();
    const p = propose(NOTE, { title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" });
    view.dispatch({ effects: setAiProposals.of([p]) });
    expect(view.dom.querySelector(".cm-ai-del")?.textContent).toBe("fifty");
    expect(view.dom.querySelector(".cm-ai-ins")?.textContent).toContain("twenty");
    expect(view.dom.querySelector(".cm-ai-pill")).not.toBeNull();
    expect(ytext.toString()).toBe(NOTE);
    expect(view.state.doc.toString()).toBe(NOTE);
  });

  it("renders model text as text, never markup", () => {
    const { view } = setup();
    const p = propose(NOTE, { title: "x", anchor: "fifty", replacement: '<img src=x onerror="alert(1)">', mode: "replace" });
    view.dispatch({ effects: setAiProposals.of([p]) });
    const ins = view.dom.querySelector(".cm-ai-ins")!;
    expect(ins.querySelector("img")).toBeNull();
    expect(ins.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("the pill's buttons call the handlers; a read-only note offers only Review", () => {
    const { view, handlers } = setup();
    const p = propose(NOTE, { title: "x", anchor: "fifty", replacement: "twenty", mode: "replace" });
    view.dispatch({ effects: setAiProposals.of([p]) });
    const buttons = [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-ai-pill-btn")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Accept suggestion", "Reject suggestion", "Open in Review"]);
    buttons.forEach((b) => b.click());
    expect(handlers.accept).toHaveBeenCalledWith(p.id);
    expect(handlers.reject).toHaveBeenCalledWith(p.id);
    expect(handlers.review).toHaveBeenCalledWith(p.id);

    const ro = setup({ readOnly: true });
    ro.view.dispatch({ effects: setAiProposals.of([p]) });
    expect([...ro.view.dom.querySelectorAll(".cm-ai-pill-btn")].map((b) => b.getAttribute("aria-label"))).toEqual(["Open in Review"]);
  });

  it("follows its text as people type and disappears when the text goes", () => {
    const { view } = setup();
    const p = propose(NOTE, { title: "x", anchor: "fifty", replacement: "twenty", mode: "replace" });
    view.dispatch({ effects: setAiProposals.of([p]) });
    view.dispatch({ changes: { from: 0, insert: "Intro.\n" } });
    expect(view.dom.querySelector(".cm-ai-del")?.textContent).toBe("fifty");
    const at = view.state.doc.toString().indexOf("fifty");
    view.dispatch({ changes: { from: at, to: at + 5, insert: "forty" } });
    expect(view.dom.querySelector(".cm-ai-del")).toBeNull();
    expect(view.dom.querySelector(".cm-ai-pill")).toBeNull();
  });
});

describe("accepting a proposal", () => {
  it("keeps the reviewed order when several inserts follow one anchor", () => {
    const { ytext, view } = setup();
    const b = propose(NOTE, { title: "B", anchor: "- Pricing", replacement: "\n- Comms", mode: "insert_after" });
    const c = propose(NOTE, { title: "C", anchor: "- Pricing", replacement: "\n- Launch date", mode: "insert_after" });
    const store = useAskStore.getState();
    store.reset();
    store.bindEditor(editorBinding(view, "doc-1"));
    store.addProposals([b, c]);
    expect(useAskStore.getState().accept(b.id)).toBe("applied");
    expect(useAskStore.getState().accept(c.id)).toBe("applied");
    expect(ytext.toString()).toBe(NOTE.replace("- Pricing", "- Pricing\n- Comms\n- Launch date"));
    store.reset();
    store.bindEditor(null);
  });

  it("is one tagged editor transaction that lands in Y.Text and reaches a teammate", () => {
    const { ytext, peer, view, transactions } = setup();
    const p = propose(NOTE, { title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" });
    expect(applyProposalTo(view, "doc-1", p)).toBe("applied");
    const expected = NOTE.replace("fifty", "twenty");
    expect(view.state.doc.toString()).toBe(expected);
    expect(ytext.toString()).toBe(expected);
    expect(peer.getText("content").toString()).toBe(expected);
    expect(transactions).toEqual([ACCEPT_USER_EVENT]);
  });

  it("merges with a teammate's concurrent edit instead of overwriting it", () => {
    const { ytext, peer, view } = setup();
    const p = propose(NOTE, { title: "Add item", anchor: "- Pricing", replacement: "\n- Rollout comms", mode: "insert_after" });
    // The teammate edits the first sentence before the accept lands.
    peer.getText("content").insert(0, "Update: ");
    expect(view.state.doc.toString().startsWith("Update: ")).toBe(true);
    expect(applyProposalTo(view, "doc-1", p)).toBe("applied");
    const expected = `Update: ${NOTE.replace("- Pricing", "- Pricing\n- Rollout comms")}`;
    expect(ytext.toString()).toBe(expected);
    expect(peer.getText("content").toString()).toBe(expected);
  });

  it("refuses a stale proposal and leaves the note alone", () => {
    const { ytext, view } = setup();
    const p = propose(NOTE, { title: "x", anchor: "fifty", replacement: "twenty", mode: "replace" });
    const at = NOTE.indexOf("fifty");
    view.dispatch({ changes: { from: at, to: at + 5, insert: "forty" } });
    const before = ytext.toString();
    expect(applyProposalTo(view, "doc-1", p)).toBe("stale");
    expect(ytext.toString()).toBe(before);
  });

  it("is unavailable for another note or a read-only one", () => {
    const { view } = setup();
    const p = propose(NOTE, { title: "x", anchor: "fifty", replacement: "twenty", mode: "replace" });
    expect(applyProposalTo(view, "some-other-doc", p)).toBe("unavailable");
    const ro = setup({ readOnly: true });
    expect(applyProposalTo(ro.view, "doc-1", p)).toBe("unavailable");
    expect(ro.view.state.doc.toString()).toBe(NOTE);
  });

  it("the binding reveals only proposals for its own note", () => {
    const { view } = setup();
    const binding = editorBinding(view, "doc-1");
    const p = propose(NOTE, { title: "x", anchor: "fifty", replacement: "twenty", mode: "replace" });
    expect(binding.revealer({ ...p, docId: "elsewhere" })).toBe(false);
    expect(binding.revealer(p)).toBe(true);
    expect(view.state.selection.main.head).toBe(NOTE.indexOf("fifty") + 5);
  });
});
