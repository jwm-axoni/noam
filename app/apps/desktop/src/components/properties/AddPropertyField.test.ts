// @vitest-environment jsdom
import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditorState } from "../../lib/editor";
import { AddPropertyField } from "./PropertiesPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AddPropertyField (phone Add property)", () => {
  let root: Root;
  let host: HTMLDivElement;
  let view: EditorView;

  beforeEach(async () => {
    view = new EditorView({
      state: createEditorState({
        doc: "---\nstatus: draft\n---\n\nBody.",
        getTitles: () => [],
        onNavigate: () => {},
        header: {
          vaultId: "vault-a",
          docId: "doc-1",
          path: "Notes/My Note.md",
          mode: "visible",
          modeCompartment: new Compartment(),
          renameTo: async () => null,
          noteExists: async () => false,
        },
      }),
      parent: document.body.appendChild(document.createElement("div")),
    });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () =>
      root.render(createElement(AddPropertyField, { view, className: "prop-add", placeholder: "+ Add property" })),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    view.destroy();
    host.remove();
  });

  const field = () => host.querySelector<HTMLInputElement>("input.add-property-field");
  const type = async (input: HTMLInputElement, text: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const enter = async (input: HTMLInputElement) => {
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  };

  it("rests as a button, so no text field sits under the title until tapped", () => {
    expect(field()).toBeNull();
    expect(host.querySelector("button.prop-add")?.textContent).toBe("+ Add property");
  });

  it("opens a focused name field inside the tap and adds the typed name", async () => {
    await act(async () => host.querySelector<HTMLButtonElement>("button.prop-add")!.click());
    const input = field()!;
    expect(document.activeElement).toBe(input);
    await type(input, "tag");
    await enter(input);
    expect(view.state.doc.toString()).toContain("tag:");
    expect(field()).toBeNull();
  });

  it("flags a name the note already has, and clears the flag when it closes", async () => {
    await act(async () => host.querySelector<HTMLButtonElement>("button.prop-add")!.click());
    const input = field()!;
    await type(input, "status");
    await enter(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(host.querySelector(".add-property-warning")).not.toBeNull();
    await act(async () => input.blur());
    expect(host.querySelector(".add-property-warning")).toBeNull();
    expect(field()).toBeNull();
  });
});
