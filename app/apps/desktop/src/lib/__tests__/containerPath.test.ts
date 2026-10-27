import { describe, expect, it } from "vitest";
import { containerOf, displayVaultPath, rebaseIntoContainer, vaultPlace } from "../containerPath";

const OLD = "/var/mobile/Containers/Data/Application/00A039A1-OLD";
const NEW = "/var/mobile/Containers/Data/Application/0A01A72E-NEW";

describe("rebaseIntoContainer", () => {
  it("moves a previous install's path into the current container", () => {
    expect(rebaseIntoContainer(`${OLD}/Documents/Noam Vaults/Team`, NEW)).toBe(
      `${NEW}/Documents/Noam Vaults/Team`,
    );
  });

  it("leaves current-container and desktop paths alone", () => {
    expect(rebaseIntoContainer(`${NEW}/Documents/a`, NEW)).toBeNull();
    expect(rebaseIntoContainer("/srv/notes/Team", NEW)).toBeNull();
  });

  it("finds the container of a path inside one", () => {
    expect(containerOf(`${NEW}/Documents/x`)).toBe(NEW);
    expect(containerOf("/srv/notes")).toBeNull();
  });
});

describe("vaults picked from the Files app", () => {
  const ICLOUD = "/private/var/mobile/Library/Mobile Documents/com~apple~CloudDocs";

  it("names an iCloud Drive vault by where it sits in iCloud Drive", () => {
    expect(displayVaultPath(`${ICLOUD}/Notes/Work`)).toBe("iCloud Drive › Notes › Work");
    expect(vaultPlace(`${ICLOUD}/Notes`)).toBe("iCloud Drive");
  });

  it("names an Obsidian iCloud vault under Obsidian, like the Files app", () => {
    const obsidian = "/private/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/MyVault";
    expect(displayVaultPath(obsidian)).toBe("iCloud Drive › Obsidian › MyVault");
    expect(vaultPlace(obsidian)).toBe("iCloud Drive");
  });

  it("calls app storage and computer folders on this device, and anything else Files", () => {
    expect(vaultPlace("/var/mobile/Containers/Data/Application/ABC/Documents/Noam Vaults/v")).toBe("On this device");
    expect(vaultPlace("/srv/notes/Work")).toBe("On this device");
    expect(vaultPlace("/private/var/mobile/Containers/Shared/AppGroup/X/File Provider Storage/v")).toBe("Files");
  });
});
