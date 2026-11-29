import { describe, expect, it } from "vitest";
import { decideDesktopShell } from "../desktopShell";

describe("which screens the Mac app draws", () => {
  it("is the web screens unless someone picks the classic app", () => {
    expect(decideDesktopShell({ stored: null, build: undefined, mobile: false })).toBe("web");
  });

  it("a build can pick either, and a saved choice beats the build", () => {
    expect(decideDesktopShell({ stored: null, build: "classic", mobile: false })).toBe("classic");
    expect(decideDesktopShell({ stored: "web", build: "classic", mobile: false })).toBe("web");
    expect(decideDesktopShell({ stored: "classic", build: undefined, mobile: false })).toBe("classic");
  });

  it("an unknown value counts as no choice", () => {
    expect(decideDesktopShell({ stored: "Web", build: "web", mobile: false })).toBe("web");
    expect(decideDesktopShell({ stored: "yes", build: "maybe", mobile: false })).toBe("web");
  });

  it("iPhone and iPad always keep the classic app's phone shell", () => {
    expect(decideDesktopShell({ stored: "web", build: "web", mobile: true })).toBe("classic");
  });
});
