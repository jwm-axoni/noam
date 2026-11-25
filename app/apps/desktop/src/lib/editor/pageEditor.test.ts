// @vitest-environment jsdom
//
// The page editor's async and long-lived actions against a real EditorView:
// a drag that a teammate's edit lands in the middle of, and an Image / File
// insert whose document changes while the picker and the upload run.

import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, it } from "vitest";
import { insertBlockBelow, pageEditorPresentation, pageHost, type PageHost } from "./pageEditor";
import { applyInsert } from "./pageEditor";

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
});

function view(doc: string, host: PageHost = {}, extra = [pageEditorPresentation]): EditorView {
  const parent = document.createElement("div");
  document.body.append(parent);
  return new EditorView({
    state: EditorState.create({ doc, extensions: [pageHost.of(host), ...extra] }),
    parent,
  });
}

/** A remote edit: a plain transaction that is not the person's own. */
function remote(v: EditorView, from: number, to: number, insert: string) {
  v.dispatch({ changes: { from, to, insert }, userEvent: "remote" });
}

function pointer(type: string, clientY: number): PointerEvent {
  return new PointerEvent(type, { bubbles: true, pointerId: 7, clientY, button: 0 });
}

describe("dragging a block while a teammate edits", () => {
  const DOC = "A ^a\n\nB ^b\n\nC ^c\n";

  /** Hover C (layout is stubbed: posAtCoords answers C), grab its grip. */
  function grabC(v: EditorView) {
    (v as unknown as { posAtCoords: () => number }).posAtCoords = () => v.state.doc.toString().indexOf("C ^c");
    v.dom.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 0, clientY: 0 }));
    const grip = v.scrollDOM.querySelector(".cm-page-grip") as HTMLElement;
    expect((v.scrollDOM.querySelector(".cm-page-handles") as HTMLElement).hidden).toBe(false);
    grip.dispatchEvent(pointer("pointerdown", 0));
    return grip;
  }

  it("drops the block it picked up, after a teammate adds a block above it mid-drag", () => {
    const v = view(DOC);
    const grip = grabC(v);
    // Mid-drag, a teammate adds a block at the top.
    remote(v, 0, 0, "New ^n\n\n");
    // Drag to the very top (above every block) and drop.
    grip.dispatchEvent(pointer("pointermove", -1000));
    grip.dispatchEvent(pointer("pointerup", -1000));
    expect(v.state.doc.toString()).toBe("C ^c\n\nNew ^n\n\nA ^a\n\nB ^b\n");
    v.destroy();
  });

  it("cancels, never moves the new block, when an edit lands after the dragged heading's own marker", () => {
    // A trimmed edit (MCP update_note, disk ingest) keeps the shared "## ".
    const doc = "Intro\n\n## Goals\n\nText\n";
    const v = view(doc);
    (v as unknown as { posAtCoords: () => number }).posAtCoords = () => v.state.doc.toString().indexOf("## Goals");
    v.dom.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 0, clientY: 0 }));
    const grip = v.scrollDOM.querySelector(".cm-page-grip") as HTMLElement;
    grip.dispatchEvent(pointer("pointerdown", 0));
    remote(v, doc.indexOf("## Goals") + 3, doc.indexOf("## Goals") + 3, "Risks\n\n## ");
    const edited = v.state.doc.toString();
    expect(edited).toBe("Intro\n\n## Risks\n\n## Goals\n\nText\n");
    grip.dispatchEvent(pointer("pointermove", -1000));
    grip.dispatchEvent(pointer("pointerup", -1000));
    expect(v.state.doc.toString()).toBe(edited);
    v.destroy();
  });

  it("cancels the drag when a teammate deletes the dragged block", () => {
    const v = view(DOC);
    const grip = grabC(v);
    const at = DOC.indexOf("\n\nC");
    remote(v, at, DOC.length - 1, "");
    grip.dispatchEvent(pointer("pointermove", -1000));
    grip.dispatchEvent(pointer("pointerup", -1000));
    expect(v.state.doc.toString()).toBe("A ^a\n\nB ^b\n");
    v.destroy();
  });
});

/** A picker the test resolves by hand, so edits can land while it is open. */
function heldPicker(name: string, type: string) {
  let resolve!: (f: File | null) => void;
  const picked = new Promise<File | null>((r) => (resolve = r));
  return {
    pickFile: () => picked,
    pick: () => resolve(new File([new Uint8Array([1, 2, 3])], name, { type })),
  };
}

const save = async (_bytes: Uint8Array, ext: string) => `/attachments/ab12cd34.${ext}`;

describe("Image / File insert across the picker and the upload", () => {
  it("Insert below lands under the same block after a teammate adds text above it", async () => {
    const picker = heldPicker("Board.png", "image/png");
    const doc = "First ^a\n\nSecond ^b\n";
    const v = view(doc, { saveAttachment: save, pickFile: picker.pickFile }, []);
    insertBlockBelow(v, "image", "First ^a\n\nSecond ^b".length);
    remote(v, 0, 0, "Intro from a teammate.\n\n");
    picker.pick();
    await expect.poll(() => v.state.doc.toString()).toBe(
      "Intro from a teammate.\n\nFirst ^a\n\nSecond ^b\n\n![Board](/attachments/ab12cd34.png)\n",
    );
    v.destroy();
  });

  it("keeps text a teammate appended to that block inside it", async () => {
    const picker = heldPicker("Board.png", "image/png");
    const v = view("First ^a\n\nSecond\n", { saveAttachment: save, pickFile: picker.pickFile }, []);
    insertBlockBelow(v, "image", "First ^a".length);
    remote(v, "First".length, "First".length, " paragraph");
    picker.pick();
    await expect.poll(() => v.state.doc.toString()).toBe(
      "First paragraph ^a\n\n![Board](/attachments/ab12cd34.png)\n\nSecond\n",
    );
    v.destroy();
  });

  it("inserts nothing when the target block was deleted meanwhile", async () => {
    const picker = heldPicker("Sheet.pdf", "application/pdf");
    const v = view("First ^a\n\nSecond ^b\n", { saveAttachment: save, pickFile: picker.pickFile }, []);
    insertBlockBelow(v, "file", "First ^a\n\nSecond ^b".length);
    remote(v, "First ^a".length, "First ^a\n\nSecond ^b".length, "");
    picker.pick();
    await new Promise((r) => setTimeout(r, 20));
    expect(v.state.doc.toString()).toBe("First ^a\n");
    v.destroy();
  });

  it("the '/' menu inserts nothing when the document is replaced mid-upload", async () => {
    const picker = heldPicker("Sheet.pdf", "application/pdf");
    const doc = "Intro\n\n/fi\n\nOutro\n";
    const v = view(doc, { saveAttachment: save, pickFile: picker.pickFile }, []);
    const slash = doc.indexOf("/fi");
    applyInsert(v, "file", slash, slash + 3);
    // Disk ingest / a teammate replaces the whole note.
    remote(v, 0, v.state.doc.length, "A different note entirely.\n");
    picker.pick();
    await new Promise((r) => setTimeout(r, 20));
    expect(v.state.doc.toString()).toBe("A different note entirely.\n");
    v.destroy();
  });

  it("the '/' menu still inserts when only one side of the '/' was edited", async () => {
    const picker = heldPicker("Sheet.pdf", "application/pdf");
    const doc = "Intro\n\n/fi\n\nOutro\n";
    const v = view(doc, { saveAttachment: save, pickFile: picker.pickFile }, []);
    const slash = doc.indexOf("/fi");
    applyInsert(v, "file", slash, slash + 3);
    remote(v, 0, slash, ""); // a teammate deletes everything above it
    picker.pick();
    await expect.poll(() => v.state.doc.toString()).toBe("[Sheet](/attachments/ab12cd34.pdf)\n\nOutro\n");
    v.destroy();
  });

  it("the '/' menu's File lands where the '/' was, even if the caret moved meanwhile", async () => {
    const picker = heldPicker("Sheet.pdf", "application/pdf");
    const doc = "Intro\n\n/fi\n\nOutro\n";
    const v = view(doc, { saveAttachment: save, pickFile: picker.pickFile }, []);
    const slash = doc.indexOf("/fi");
    applyInsert(v, "file", slash, slash + 3);
    // The person clicks elsewhere; a teammate types above.
    v.dispatch({ selection: EditorSelection.cursor(v.state.doc.length) });
    remote(v, 0, 0, "Note: ");
    picker.pick();
    await expect.poll(() => v.state.doc.toString()).toBe(
      "Note: Intro\n\n[Sheet](/attachments/ab12cd34.pdf)\n\nOutro\n",
    );
    v.destroy();
  });
});
