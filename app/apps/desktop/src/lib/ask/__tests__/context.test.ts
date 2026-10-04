import { beforeEach, describe, expect, it, vi } from "vitest";
import { AskVaultChangedError } from "../backend";

const h = vi.hoisted(() => ({
  epoch: 1,
  readNote: vi.fn(),
  searchNotes: vi.fn(),
}));

vi.mock("../../ipc", () => ({ readNote: h.readNote, searchNotes: h.searchNotes, keychainGet: vi.fn() }));
vi.mock("../../editor/activeView", () => ({ getActiveNote: () => null }));
vi.mock("../../../store", () => ({
  useStore: { getState: () => ({ vault: { epoch: h.epoch }, backlinks: [{ path: "a.md" }, { path: "b.md" }], openNote: null }) },
}));

const { gatherAskContext } = await import("../context");

beforeEach(() => {
  h.epoch = 1;
  h.readNote.mockReset();
  h.searchNotes.mockReset();
  h.searchNotes.mockResolvedValue([]);
});

describe("gatherAskContext", () => {
  it("pins every read to the vault the question was asked in", async () => {
    h.readNote.mockImplementation(async (path: string) => `body of ${path}`);
    const ctx = await gatherAskContext("pricing");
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
