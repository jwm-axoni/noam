import { describe, expect, it } from "vitest";
import { decideDesktopShell } from "../desktopShell";

describe("which screens the Mac app draws", () => {
  it("is the classic app unless someone opts in", () => {
    expect(decideDesktopShell({ stored: null, build: undefined, mobile: false })).toBe("classic");
  });

  it("a build can opt in, and a saved choice beats the build", () => {
    expect(decideDesktopShell({ stored: null, build: "web", mobile: false })).toBe("web");
    expect(decideDesktopShell({ stored: "classic", build: "web", mobile: false })).toBe("classic");
    expect(decideDesktopShell({ stored: "web", build: undefined, mobile: false })).toBe("web");
  });

  it("an unknown value counts as no choice", () => {
    expect(decideDesktopShell({ stored: "Web", build: "web", mobile: false })).toBe("web");
    expect(decideDesktopShell({ stored: "yes", build: "maybe", mobile: false })).toBe("classic");
  });

  it("iPhone and iPad always keep the classic app's phone shell", () => {
    expect(decideDesktopShell({ stored: "web", build: "web", mobile: true })).toBe("classic");
  });
});
