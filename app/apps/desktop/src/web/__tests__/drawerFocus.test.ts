// SPDX-License-Identifier: Apache-2.0

// @vitest-environment jsdom
import { act, createElement, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteDrawer, drawerBodyHasFocus } from "../NoteDrawer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Stands in for the new-comment box: it focuses itself on mount, as CommentBox's autoFocus does. */
function AutoFocusBox() {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  return createElement("textarea", { ref, "aria-label": "Add a comment" });
}

function drawer(tab: "comments" | "info", body: ReturnType<typeof createElement> | null) {
  return createElement(NoteDrawer, {
    ready: true,
    tab,
    onClose: () => {},
    docId: "doc-1",
    notePath: "Note.md",
    vaultId: "vault-1",
    canManage: false,
    accessEntries: [],
    comments: tab === "comments" ? body : null,
    info: tab === "info" ? body : null,
  });
}

describe("the rail panel's focus on open", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    document.body.replaceChildren();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
  });

  it("keeps focus in a box the panel focused itself (Comment on a selection)", () => {
    act(() => root.render(drawer("comments", createElement(AutoFocusBox))));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Add a comment");
  });

  it("still moves focus to the heading when the panel focuses nothing", () => {
    act(() => root.render(drawer("info", createElement("p", null, "On this page"))));
    expect(document.activeElement?.classList.contains("web-drawer-title")).toBe(true);
  });

  it("moves focus to the heading when switching to a tool that focuses nothing", () => {
    act(() => root.render(drawer("comments", createElement(AutoFocusBox))));
    act(() => root.render(drawer("info", createElement("p", null, "On this page"))));
    expect(document.activeElement?.classList.contains("web-drawer-title")).toBe(true);
  });
});

describe("drawerBodyHasFocus", () => {
  it("is true only for an element inside the panel body", () => {
    document.body.innerHTML = `<aside><h2 tabindex="-1">T</h2><div id="web-drawer-panel" tabindex="-1"><textarea></textarea></div></aside><button>out</button>`;
    const aside = document.querySelector("aside")!;
    expect(drawerBodyHasFocus(aside, document.querySelector("textarea"))).toBe(true);
    expect(drawerBodyHasFocus(aside, document.querySelector("h2"))).toBe(false);
    expect(drawerBodyHasFocus(aside, document.getElementById("web-drawer-panel"))).toBe(false);
    expect(drawerBodyHasFocus(aside, document.querySelector("button"))).toBe(false);
    expect(drawerBodyHasFocus(aside, null)).toBe(false);
  });
});
