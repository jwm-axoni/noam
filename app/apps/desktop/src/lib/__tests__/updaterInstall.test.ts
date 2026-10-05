import { beforeEach, describe, expect, it, vi } from "vitest";

const check = vi.fn();
const relaunch = vi.fn();
vi.mock("@tauri-apps/plugin-updater", () => ({ check: (...a: unknown[]) => check(...a) }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => relaunch() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.66" }));
vi.mock("../bridge", () => ({ bridgeManager: { currentBridge: () => null } }));
vi.mock("../ipc", () => ({ getUpdatePreferences: vi.fn() }));

import { checkForUpdate, getSnapshot, installUpdate, INSTALL_TIMEOUT_MS } from "../updater";

// "Install Update" used to look dead: the plugin's first progress event waits
// for the first downloaded chunk and the call had no timeout, so a stalled
// download left the wall unchanged forever.
describe("installUpdate", () => {
  beforeEach(() => {
    check.mockReset();
    relaunch.mockReset();
  });

  it("shows the download as started before the first chunk and bounds it", async () => {
    let seen: unknown = null;
    let opts: unknown = null;
    check.mockResolvedValue({
      version: "0.1.67",
      body: "",
      downloadAndInstall: vi.fn(async (_cb: unknown, o: unknown) => {
        seen = getSnapshot();
        opts = o;
      }),
    });
    await checkForUpdate();
    await installUpdate();
    expect(seen).toMatchObject({ phase: "downloading", version: "0.1.67" });
    expect(opts).toEqual({ timeout: INSTALL_TIMEOUT_MS });
    expect(relaunch).toHaveBeenCalledOnce();
  });

  it("lands a failed download in the error phase instead of hanging on Install", async () => {
    check.mockResolvedValue({
      version: "0.1.67",
      body: "",
      downloadAndInstall: vi.fn(async () => {
        throw new Error("operation timed out");
      }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await checkForUpdate();
    await installUpdate();
    expect(getSnapshot()).toEqual({ phase: "error", message: "operation timed out" });
  });
});
