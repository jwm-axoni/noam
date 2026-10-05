// @vitest-environment jsdom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelBodyProps } from "../../layout/panelRegistry";

// Real panels pull in CodeMirror, the graph canvas and IPC; the shell only
// needs to know WHICH panel it mounted and with what props.
vi.mock("../../layout/panelRegistry", async () => {
  const actual = await vi.importActual<typeof import("../../layout/panelRegistry")>(
    "../../layout/panelRegistry",
  );
  return {
    ...actual,
    lazyPanel: (type: string) =>
      function FakePanel(props: PanelBodyProps) {
        return createElement("div", {
          "data-fake-panel": type,
          "data-instance": props.instanceId,
        });
      } as ComponentType<PanelBodyProps>,
  };
});

import { requestMobilePanel } from "../../lib/mobilePanels";
import { useStore } from "../../store";
import { MobileShell } from "./MobileShell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const vault = { path: "/vaults/team", name: "Noam Team", epoch: 1 } as never;

async function render(mode: "phone-compact" | "phone-regular") {
  await act(async () => {
    root.render(
      createElement(MobileShell, {
        mode,
        vaultKey: "/vaults/team",
        vaultEpoch: 1,
        document: createElement("div", { "data-document": "yes" }),
      }),
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...host.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`no button "${label}"`);
  return found;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

const mounted = () => [...host.querySelectorAll("[data-fake-panel]")].map((el) => el.getAttribute("data-fake-panel"));

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  useStore.setState({ vault, openNote: null });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("MobileShell, compact (iPhone, folded Duo)", () => {
  it("starts on Home with the document and the vault name", async () => {
    await render("phone-compact");
    expect(host.querySelector("[data-document]")).not.toBeNull();
    expect(host.textContent).toContain("Noam Team");
    expect(mounted()).toEqual([]);
  });

  it("shows Files and Search as tabs", async () => {
    await render("phone-compact");
    await click("Files");
    expect(mounted()).toEqual(["files"]);
    await click("Search");
    expect(mounted()).toEqual(["search"]);
    await click("Home");
    expect(host.querySelector("[data-document]")).not.toBeNull();
  });

  it("opens Ask in a sheet with Review one tap away", async () => {
    await render("phone-compact");
    await click("Ask");
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Ask");
    expect(mounted()).toEqual(["ask"]);
    await click("Review");
    expect(mounted()).toEqual(["review"]);
    await click("Close");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("lists every full-screen view in the Views sheet and opens one", async () => {
    await render("phone-compact");
    await click("Views");
    for (const label of ["Graph", "Workflows", "Tasks", "Calendar"]) button(label);
    await click("Graph");
    expect(mounted()).toEqual(["graph"]);
    expect(host.querySelector(".mobile-tabbar")).toBeNull();
    await click("Back");
    expect(host.querySelector(".mobile-tabbar")).not.toBeNull();
  });

  it("offers Note info only while a note is open", async () => {
    await render("phone-compact");
    expect(() => button("Note info")).toThrow();
    await act(async () => useStore.setState({ openNote: { path: "Q4.md", id: null, title: "Q4" } as never }));
    await click("Note info");
    expect(mounted()).toEqual(["properties"]);
    await click("Backlinks");
    expect(mounted()).toEqual(["backlinks"]);
  });

  it("routes requestMobilePanel to the panel's home", async () => {
    await render("phone-compact");
    await act(async () => requestMobilePanel("search"));
    expect(mounted()).toEqual(["search"]);
    await act(async () => requestMobilePanel("history"));
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Note info");
    expect(mounted()).toContain("history");
  });
});

describe("MobileShell, regular (unfolded Duo)", () => {
  it("shows the sidebar with Files beside the document", async () => {
    await render("phone-regular");
    expect(host.querySelector("[data-document]")).not.toBeNull();
    expect(mounted()).toEqual(["files"]);
  });

  it("opens Ask in a right-hand column next to the note", async () => {
    await render("phone-regular");
    await click("Ask");
    expect(mounted()).toEqual(["files", "ask"]);
    expect(host.querySelector("[data-document]")).not.toBeNull();
  });

  it("puts Graph in place of the note, and Home brings the note area back", async () => {
    await render("phone-regular");
    await click("Graph");
    expect(mounted()).toContain("graph");
    expect(host.querySelector("[data-document]")).toBeNull();
    await click("Home");
    expect(host.querySelector("[data-document]")).not.toBeNull();
  });
});
