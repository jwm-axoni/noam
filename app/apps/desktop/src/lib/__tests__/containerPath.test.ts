import { describe, expect, it } from "vitest";
import { containerOf, rebaseIntoContainer } from "../containerPath";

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
