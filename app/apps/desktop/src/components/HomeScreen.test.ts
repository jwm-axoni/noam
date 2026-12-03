// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const watcher = vi.hoisted(() => ({ emit: null as null | ((c: { path: string; kind: string }[]) => void) }));

vi.mock("../lib/ipc", () => ({
  listRecentNotes: vi.fn(),
  isVaultMismatch: () => false,
  onFilesChanged: vi.fn(async (cb: (c: { path: string; kind: string }[]) => void) => {
    watcher.emit = cb;
    return () => {
      watcher.emit = null;
    };
  }),
}));

import * as ipc from "../lib/ipc";
import { useStore } from "../store";
import { HomeScreen } from "./HomeScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type State = ReturnType<typeof useStore.getState>;
const nowSec = () => Math.floor(Date.now() / 1000);

describe("HomeScreen", () => {
  let container: HTMLDivElement;
  let root: Root;
  const initial = useStore.getState();
  const onSearch = vi.fn();
  const onRunWorkflow = vi.fn();
  const onAsk = vi.fn();
  const createNoteIn = vi.fn(async () => null);
  const openNoteByPath = vi.fn(async () => {});

  async function render() {
    await act(async () => {
      root.render(createElement(HomeScreen, { onSearch, onRunWorkflow, onAsk }));
    });
  }

  beforeEach(() => {
    // "2h ago" is only that between 02:00 and midnight: pin the clock to midday.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15, 12, 0) });
    vi.mocked(ipc.listRecentNotes).mockResolvedValue([
      { id: "1", path: "Product/Launch plan.md", title: "Launch plan", mtime: nowSec() - 300 },
      { id: "2", path: "Product/_noam-folder.md", title: "x", mtime: nowSec() - 310, kind: "folder-presentation" },
      { id: "3", path: "Release notes.md", title: "Release notes", mtime: nowSec() - 7200 },
    ]);
    useStore.setState({
      vault: { path: "/v/Team", name: "Team", epoch: 7 } as State["vault"],
      session: null,
      organizations: [],
      syncEnabled: false,
      switchingVault: null,
      titles: [],
      vaultPresence: [],
      docIdByPath: {},
      createNoteIn,
      openNoteByPath,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useStore.setState(initial, true);
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("names the vault and lists recent notes by filename, newest first", async () => {
    await render();
    expect(container.querySelector("h1")?.textContent).toBe("Team");
    expect(ipc.listRecentNotes).toHaveBeenCalledWith(expect.any(Number), 7);
    const rows = [...container.querySelectorAll(".home-row")].map((r) => [
      r.querySelector(".home-row-name")?.textContent,
      r.querySelector(".home-row-meta")?.textContent,
    ]);
    expect(rows).toEqual([
      ["Launch plan", "Product · 5 min ago"],
      ["Release notes", "2h ago"],
    ]);
  });

  it("opens a recent note on click", async () => {
    await render();
    act(() => (container.querySelector(".home-row") as HTMLButtonElement).click());
    expect(openNoteByPath).toHaveBeenCalledWith("Product/Launch plan.md");
  });

  it("wires the quick actions to the shared create, search, workflow and Ask paths", async () => {
    await render();
    const actions = [...container.querySelectorAll<HTMLButtonElement>(".home-action")];
    expect(actions.map((a) => a.querySelector("span")?.textContent)).toEqual([
      "New note",
      "Search notes",
      "Run a workflow",
      "Ask about this workspace",
    ]);
    for (const a of actions) act(() => a.click());
    expect(createNoteIn).toHaveBeenCalledWith("");
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onRunWorkflow).toHaveBeenCalledTimes(1);
    expect(onAsk).toHaveBeenCalledTimes(1);
  });

  it("shows an empty state for a vault with no notes", async () => {
    vi.mocked(ipc.listRecentNotes).mockResolvedValue([]);
    await render();
    expect(container.querySelector(".home-empty")?.textContent).toMatch(/No notes yet/);
  });

  it("re-reads recents when the vault's notes change", async () => {
    await render();
    expect(ipc.listRecentNotes).toHaveBeenCalledTimes(1);
    await act(async () => {
      useStore.setState({ titles: [{ id: "9", path: "New.md", title: "New" }] });
    });
    expect(ipc.listRecentNotes).toHaveBeenCalledTimes(2);
  });

  it("hides the old vault's recents as soon as the vault changes", async () => {
    await render();
    expect(container.querySelectorAll(".home-row")).toHaveLength(2);
    // The new vault's read never resolves: nothing from the old vault may show.
    vi.mocked(ipc.listRecentNotes).mockReturnValue(new Promise(() => {}));
    await act(async () => {
      useStore.setState({ vault: { path: "/v/Other", name: "Other", epoch: 8 } as State["vault"] });
    });
    expect(container.querySelector(".home-recent")).toBeNull();
  });

  it("re-reads recents after a content-only save to a note", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await render();
      expect(ipc.listRecentNotes).toHaveBeenCalledTimes(1);
      // A non-note file is ignored; a burst of note saves is one re-read.
      act(() => watcher.emit!([{ path: "attachments/a.png", kind: "modified" }]));
      act(() => watcher.emit!([{ path: "Release notes.md", kind: "modified" }]));
      act(() => watcher.emit!([{ path: "Release notes.md", kind: "modified" }]));
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(ipc.listRecentNotes).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a card for every note teammates are in", async () => {
    const peer = (userId: string, name: string, docId: string) =>
      ({ userId, docId, name, color: "#2981fb", status: "online", lastSeenAt: 0, stale: false }) as State["vaultPresence"][number];
    useStore.setState({
      syncEnabled: true,
      docIdByPath: { "A.md": "d-a", "B.md": "d-b", "C.md": "d-c" },
      vaultPresence: [peer("1", "Ann", "d-a"), peer("2", "Bo", "d-b"), peer("3", "Cy", "d-c")],
    });
    await render();
    expect(container.querySelectorAll(".home-live-card")).toHaveLength(3);
  });

  it("shows teammates live in a note only while synced", async () => {
    useStore.setState({
      docIdByPath: { "Product/Launch plan.md": "doc-plan" },
      vaultPresence: [
        { userId: "m", docId: "doc-plan", name: "Maya", color: "#2981fb", status: "online", lastSeenAt: 0, stale: false },
      ] as State["vaultPresence"],
    });
    await render();
    expect(container.querySelector(".home-live")).toBeNull();

    await act(async () => useStore.setState({ syncEnabled: true }));
    const card = container.querySelector<HTMLButtonElement>(".home-live-card");
    expect(card?.textContent).toBe("Maya is in Launch plan now");
    act(() => card!.click());
    expect(openNoteByPath).toHaveBeenCalledWith("Product/Launch plan.md");
  });
});
