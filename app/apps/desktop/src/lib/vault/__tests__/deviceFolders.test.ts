import { describe, expect, it } from "vitest";
import {
  answerDeviceFolder,
  chooseDeviceFolder,
  useDeviceFolderRequest,
} from "../deviceFolders";

describe("chooseDeviceFolder", () => {
  it("resolves with the folder the sheet answers, then closes", async () => {
    const pick = chooseDeviceFolder();
    expect(useDeviceFolderRequest.getState().resolve).not.toBeNull();
    answerDeviceFolder("/docs/Noam Vaults/Work");
    await expect(pick).resolves.toBe("/docs/Noam Vaults/Work");
    expect(useDeviceFolderRequest.getState().resolve).toBeNull();
  });

  it("answers an earlier request with null when a new one opens", async () => {
    const first = chooseDeviceFolder();
    const second = chooseDeviceFolder();
    await expect(first).resolves.toBeNull();
    answerDeviceFolder(null);
    await expect(second).resolves.toBeNull();
  });
});
