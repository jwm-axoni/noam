import { beforeEach, describe, expect, it, vi } from "vitest";
import { AskVaultChangedError } from "../backend";

const h = vi.hoisted(() => ({
  epoch: 1,
  readNote: vi.fn(),
  searchNotes: vi.fn(),
  getBacklinks: vi.fn(),
  listeners: [] as ((s: unknown) => void)[],
}));

const view = {
  state: {
    doc: { toString: () => "Open note body" },
    selection: { main: { empty: true, from: 0, to: 0, head: 0 } },
    sliceDoc: (from: number, to: number) => "Open note body".slice(from, to),
  },
};

vi.mock("../../ipc", () => ({
  readNote: h.readNote,
  searchNotes: h.searchNotes,
  getBacklinks: h.getBacklinks,
  keychainGet: vi.fn(),
}));
const active = { path: "open.md", editorView: view, vaultEpoch: 1 as number | null | undefined };
vi.mock("../../editor/activeView", () => ({ getActiveNote: () => active }));
vi.mock("../../../store", () => ({
  useStore: {
    getState: () => ({
      vault: { epoch: h.epoch },
      // A stale cache from the previously open note: must never be used.
      backlinks: [{ path: "stale.md" }],
      openNote: { id: "doc-open", path: "open.md" },
    }),
    subscribe: (fn: (s: unknown) => void) => h.listeners.push(fn),
  },
}));

const { gatherAskContext, liveEditorNote, watchVaultForAsk } = await import("../context");

beforeEach(() => {
  h.epoch = 1;
  h.readNote.mockReset();
  h.searchNotes.mockReset();
  h.searchNotes.mockResolvedValue([]);
  h.getBacklinks.mockReset();
  h.getBacklinks.mockResolvedValue([{ path: "a.md" }, { path: "b.md" }]);
});

describe("gatherAskContext", () => {
  it("reads backlinks for the live note, not the store's cache, and pins reads to the vault", async () => {
    h.readNote.mockImplementation(async (path: string) => `body of ${path}`);
    const ctx = await gatherAskContext("pricing");
    expect(h.getBacklinks).toHaveBeenCalledWith("doc-open");
    expect(ctx.note).toEqual({ path: "open.md", text: "Open note body" });
    expect(ctx.related.map((n) => n.path)).toEqual(["a.md", "b.md"]);
    for (const call of h.readNote.mock.calls) expect(call[1]).toBe(1);
  });

  it("abandons the request when the vault changes mid-gather instead of mixing vaults", async () => {
    h.readNote.mockImplementation(async (path: string) => {
      h.epoch = 2; // another vault opened while this read was in flight
      return `body of ${path}`;
    });
    await expect(gatherAskContext("pricing")).rejects.toBeInstanceOf(AskVaultChangedError);
    expect(h.readNote).toHaveBeenCalledTimes(1);
  });

  it("also checks after the searches", async () => {
    h.searchNotes.mockImplementation(async () => {
      h.epoch = 2;
      return [];
    });
    await expect(gatherAskContext("pricing questions")).rejects.toBeInstanceOf(AskVaultChangedError);
    expect(h.readNote).not.toHaveBeenCalled();
  });
});

describe("liveEditorNote", () => {
  it("puts the caret where the cursor is, even for a backward selection", () => {
    view.state.selection.main = { empty: false, from: 5, to: 9, head: 5 }; // dragged right-to-left
    expect(liveEditorNote()).toMatchObject({ selection: "note", caret: 5 });
    view.state.selection.main = { empty: true, from: 0, to: 0, head: 0 };
  });
});

describe("liveEditorNote vault binding", () => {
  it("refuses an editor mounted under another vault, or one with no vault tag", () => {
    expect(liveEditorNote()).not.toBeNull();
    active.vaultEpoch = 0; // the previous vault's editor, not yet torn down
    expect(liveEditorNote()).toBeNull();
    active.vaultEpoch = undefined;
    expect(liveEditorNote()).toBeNull();
    active.vaultEpoch = 1;
  });
});

describe("watchVaultForAsk", () => {
  it("fires when the vault epoch changes, not on other store updates", () => {
    const onChange = vi.fn();
    watchVaultForAsk(onChange);
    watchVaultForAsk(onChange); // idempotent
    expect(h.listeners).toHaveLength(1);
    h.listeners[0]({ vault: { epoch: 1 } });
    expect(onChange).not.toHaveBeenCalled();
    h.listeners[0]({ vault: { epoch: 2 } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
