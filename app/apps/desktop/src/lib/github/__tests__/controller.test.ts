import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkState } from "../engine";

const ipc = vi.hoisted(() => ({
  keychainGet: vi.fn(async () => "token"),
  keychainDelete: vi.fn(async () => {}),
  githubSetLink: vi.fn(async (_link: string | null, _epoch: number) => {}),
}));
vi.mock("../../ipc", () => ipc);
vi.mock("../../../store", () => ({
  useStore: { getState: () => ({ vault: { epoch: 1, name: "Notes", path: "/v" } }) },
}));
const engine = vi.hoisted(() => ({ sync: vi.fn() }));
vi.mock("../engine", async (actual) => ({ ...(await actual<typeof import("../engine")>()), ...engine }));

import { syncNow, unlink, useGithub } from "../controller";
import { emptySummary } from "../engine";

const link: LinkState = {
  version: 1,
  owner: "me",
  repo: "notes",
  branch: "main",
  htmlUrl: "https://github.com/me/notes",
  base: { commit: null, files: {} },
};

describe("GitHub controller", () => {
  beforeEach(() => {
    ipc.githubSetLink.mockClear();
    useGithub.setState({ link, status: "idle", error: null });
  });

  it("a pass that finishes after Unlink does not link the repo again", async () => {
    let finish!: () => void;
    engine.sync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ link: { ...link, lastSyncAt: 1 }, summary: emptySummary() });
        }),
    );
    const pass = syncNow();
    await vi.waitFor(() => expect(engine.sync).toHaveBeenCalled());
    await unlink();
    finish();
    await expect(pass).resolves.toBeNull();

    expect(ipc.githubSetLink.mock.calls).toEqual([[null, 1]]);
    expect(useGithub.getState()).toMatchObject({ link: null, status: "off" });
  });

  it("saves the result of a pass nobody interrupted", async () => {
    const done = { ...link, lastSyncAt: 2 };
    engine.sync.mockResolvedValueOnce({ link: done, summary: emptySummary() });
    await syncNow();
    expect(ipc.githubSetLink.mock.calls).toEqual([[JSON.stringify(done), 1]]);
    expect(useGithub.getState().link).toEqual(done);
  });
});
