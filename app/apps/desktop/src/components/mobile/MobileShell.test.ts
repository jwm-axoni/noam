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

// The real account menu talks to IPC and auth; the shell only has to mount it.
vi.mock("../AccountMenu", () => ({
  AccountMenu: () => createElement("div", { "data-account-menu": "yes" }),
}));

import { setActiveNote } from "../../lib/editor/activeView";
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
  it("starts on Home with the document, and no tab bar or duplicate vault name", async () => {
    await render("phone-compact");
    expect(host.querySelector("[data-document]")).not.toBeNull();
    // Home's own title and the side panel's vault button name the vault; the
    // shell's top bar and the panel's head do not repeat it.
    expect(host.querySelector(".mobile-drawer-title")).toBeNull();
    expect(host.querySelector(".mobile-bar")?.textContent).not.toContain("Noam Team");
    expect(host.querySelector(".mobile-drawer-head")?.textContent).not.toContain("Noam Team");
    expect(host.querySelector(".mobile-tabbar")).toBeNull();
    expect(mounted()).toEqual([]);
  });

  it("opens the profile sheet from the side panel, with Vaults one tap further", async () => {
    await render("phone-compact");
    await click("Open sidebar");
    const profileButton = host.querySelector<HTMLButtonElement>(".mobile-vault-button")!;
    expect(profileButton.textContent).toContain("Noam Team");
    await act(async () => profileButton.click());
    const profile = document.body.querySelector('[role="dialog"][aria-label="Profile"]');
    expect(profile).not.toBeNull();
    // The first page is short: account, current vault, Vaults.
    expect(profile!.textContent).toContain("Current workspace");
    expect(profile!.textContent).toContain("Noam Team");
    expect(profile!.textContent).not.toContain("Create a workspace");
    const vaultsRow = [...profile!.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.startsWith("Workspaces"),
    )!;
    await act(async () => vaultsRow.click());
    const vaults = document.body.querySelector('[role="dialog"][aria-label="Workspaces"]');
    expect(vaults).not.toBeNull();
    // Every way in: new, an existing folder, a GitHub repo, and Settings.
    expect(vaults!.textContent).toContain("Create a workspace");
    expect(vaults!.textContent).toContain("Open a folder");
    expect(vaults!.textContent).toContain("Clone from GitHub");
    expect(vaults!.textContent).toContain("Manage workspaces");
    await act(async () => vaults!.querySelector<HTMLButtonElement>('[aria-label="Back to profile"]')!.click());
    expect(document.body.querySelector('[role="dialog"][aria-label="Profile"]')).not.toBeNull();
    await act(async () => document.body.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label="Close"]')!.click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("opens Files in a side panel from the top-left button, with Search beside it", async () => {
    await render("phone-compact");
    const drawer = host.querySelector(".mobile-drawer")!;
    expect(drawer.classList.contains("open")).toBe(false);
    await click("Open sidebar");
    expect(drawer.classList.contains("open")).toBe(true);
    expect(mounted()).toEqual(["files"]);
    expect(host.querySelector("[data-document]")).not.toBeNull();
    await click("Search");
    expect(mounted()).toEqual(["search"]);
    await click("Close sidebar");
    expect(drawer.classList.contains("open")).toBe(false);
    expect(mounted()).toEqual([]);
  });

  it("closes the side panel when a note opens from it", async () => {
    await render("phone-compact");
    await click("Open sidebar");
    await act(async () => useStore.setState({ openNote: { path: "Q4.md", id: null, title: "Q4" } as never }));
    expect(host.querySelector(".mobile-drawer")!.classList.contains("open")).toBe(false);
  });

  it("keeps the vault switcher and Settings in the side panel", async () => {
    await render("phone-compact");
    const drawer = host.querySelector(".mobile-drawer")!;
    // Mounted even while closed: AccountMenu owns the Settings dialog.
    expect(drawer.querySelector("[data-account-menu]")).not.toBeNull();
    const opened = vi.fn();
    window.addEventListener("noam:open-settings", opened);
    await act(async () => (drawer.querySelector('[aria-label="Settings"]') as HTMLButtonElement).click());
    window.removeEventListener("noam:open-settings", opened);
    expect(opened).toHaveBeenCalledTimes(1);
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

  it("lists every full-screen view and Settings under ⋯, and opens one", async () => {
    await render("phone-compact");
    await click("More");
    for (const label of ["Search", "Graph", "Workflows", "Tasks", "Calendar", "Settings"]) button(label);
    await click("Graph");
    expect(mounted()).toEqual(["graph"]);
    // A view keeps the side-panel button, so Graph → Calendar needs no detour.
    await click("Open sidebar");
    await click("Calendar");
    expect(mounted()).toEqual(["calendar"]);
    await click("Home");
    expect(host.querySelector("[data-document]")).not.toBeNull();
  });

  it("offers Note info under ⋯ only while a note is open", async () => {
    await render("phone-compact");
    await click("More");
    expect(() => button("Note info")).toThrow();
    await click("Close");
    await act(async () => useStore.setState({ openNote: { path: "Q4.md", id: null, title: "Q4" } as never }));
    await click("More");
    await click("Note info");
    expect(mounted()).toEqual(["properties"]);
    await click("Backlinks");
    expect(mounted()).toEqual(["backlinks"]);
  });

  it("focuses the note's end on a tap below a short note, not on one in its text", async () => {
    const focusEnd = vi.fn(() => true);
    setActiveNote({ path: "A.md", editorView: null, editable: () => true, insert: () => true,
      revealLine: () => true, setPresentation: () => true, focusEnd });
    await act(async () => {
      root.render(
        createElement(MobileShell, {
          mode: "phone-compact",
          vaultKey: "/vaults/team",
          vaultEpoch: 1,
          document: createElement("div", { className: "editor-wrap" },
            createElement("div", { className: "editor-column" },
              createElement("div", { className: "cm-editor" },
                createElement("div", { className: "cm-content", contentEditable: true }, "One line")))),
        }),
      );
    });
    await act(async () => host.querySelector<HTMLElement>(".cm-content")!.click());
    expect(focusEnd).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLElement>(".editor-column")!.click());
    expect(focusEnd).toHaveBeenCalledOnce();
    setActiveNote(null);
  });

  it("routes requestMobilePanel to the panel's home", async () => {
    await render("phone-compact");
    await act(async () => requestMobilePanel("search"));
    expect(host.querySelector(".mobile-drawer")!.classList.contains("open")).toBe(true);
    expect(mounted()).toEqual(["search"]);
    await act(async () => requestMobilePanel("history"));
    expect(host.querySelector(".mobile-drawer")!.classList.contains("open")).toBe(false);
    expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Note info");
    expect(mounted()).toContain("history");
  });
  it("loads the open note's version history when History opens", async () => {
    const openVersionPanel = vi.fn(async () => {});
    const closeVersionPanel = vi.fn();
    useStore.setState({
      openNote: { path: "Q4.md", id: null, title: "Q4" } as never,
      syncEnabled: true,
      docIdByPath: { "Q4.md": "doc-q4" },
      openVersionPanel,
      closeVersionPanel,
    } as never);
    await render("phone-compact");
    await act(async () => requestMobilePanel("history"));
    expect(mounted()).toContain("history");
    expect(openVersionPanel).toHaveBeenCalledWith("doc-q4");
    await click("Close");
    expect(closeVersionPanel).toHaveBeenCalled();
  });
});

describe("MobileShell, regular (unfolded Duo)", () => {
  it("shows the sidebar with Files beside the document, and the vault switcher under it", async () => {
    await render("phone-regular");
    expect(host.querySelector("[data-document]")).not.toBeNull();
    expect(mounted()).toEqual(["files"]);
    expect(host.querySelector(".mobile-sidebar [data-account-menu]")).not.toBeNull();
    button("Settings");
  });

  it("opens Ask in a right-hand column next to the note", async () => {
    await render("phone-regular");
    await click("Ask");
    expect(mounted()).toEqual(["files", "ask"]);
    expect(host.querySelector("[data-document]")).not.toBeNull();
  });

  it("switches the right-hand column between panels in one tap", async () => {
    useStore.setState({ openNote: { path: "Q4.md", id: null, title: "Q4" } as never });
    await render("phone-regular");
    await click("Note info");
    expect(mounted()).toEqual(["files", "backlinks"]);
    await click("Ask");
    expect(mounted()).toEqual(["files", "ask"]);
    await click("Ask");
    expect(mounted()).toEqual(["files"]);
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
