import { describe, expect, it } from "vitest";
import { decideDesktopShell, isSavedServer } from "../desktopShell";

const mac = { stored: null, build: undefined, mobile: false, hasServer: true };

describe("which screens the Mac app draws", () => {
  it("is the web screens on a Mac with a server saved, unless someone picks the classic app", () => {
    expect(decideDesktopShell(mac)).toBe("web");
  });

  it("is the classic app, which runs locally, on a Mac that never saved a server", () => {
    expect(decideDesktopShell({ ...mac, hasServer: false })).toBe("classic");
  });

  it("a choice beats the saved server either way", () => {
    expect(decideDesktopShell({ ...mac, hasServer: false, stored: "web" })).toBe("web");
    expect(decideDesktopShell({ ...mac, hasServer: false, build: "web" })).toBe("web");
    expect(decideDesktopShell({ ...mac, hasServer: true, stored: "classic" })).toBe("classic");
  });

  it("a build can pick either, and a saved choice beats the build", () => {
    expect(decideDesktopShell({ ...mac, build: "classic" })).toBe("classic");
    expect(decideDesktopShell({ ...mac, stored: "web", build: "classic" })).toBe("web");
    expect(decideDesktopShell({ ...mac, stored: "classic" })).toBe("classic");
  });

  it("an unknown value counts as no choice", () => {
    expect(decideDesktopShell({ ...mac, stored: "Web", build: "web" })).toBe("web");
    expect(decideDesktopShell({ ...mac, stored: "yes", build: "maybe" })).toBe("web");
    expect(decideDesktopShell({ ...mac, stored: "yes", build: "maybe", hasServer: false })).toBe("classic");
  });

  it("iPhone and iPad always keep the classic app's phone shell", () => {
    expect(decideDesktopShell({ ...mac, stored: "web", build: "web", mobile: true })).toBe("classic");
  });

  it("only a non-blank address is a saved server", () => {
    expect(isSavedServer(null)).toBe(false);
    expect(isSavedServer(undefined)).toBe(false);
    expect(isSavedServer("  ")).toBe(false);
    expect(isSavedServer("http://localhost:3010")).toBe(true);
  });
});
