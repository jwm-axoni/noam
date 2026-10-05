import { describe, expect, it } from "vitest";
import {
  REGULAR_MIN_WIDTH,
  isMobileOS,
  parseShellOverride,
  resolveShellMode,
} from "../shellMode";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPAD_DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const MAC = IPAD_DESKTOP_UA;

describe("isMobileOS", () => {
  it("sees an iPhone, even though its UA says 'like Mac OS X'", () => {
    expect(isMobileOS(IPHONE, 5)).toBe(true);
  });

  it("sees an iPad that reports a Mac UA by its touch points", () => {
    expect(isMobileOS(IPAD_DESKTOP_UA, 5)).toBe(true);
  });

  it("leaves a Mac (no multi-touch) on the desktop", () => {
    expect(isMobileOS(MAC, 0)).toBe(false);
  });
});

describe("resolveShellMode", () => {
  it("keeps a desktop OS on the desktop shell however narrow the window", () => {
    expect(resolveShellMode({ mobileOS: false, override: null, width: 390 })).toBe("desktop");
  });

  it("puts an iPhone and the folded Duo cover screen on the compact shell", () => {
    expect(resolveShellMode({ mobileOS: true, override: null, width: 402 })).toBe("phone-compact");
    expect(resolveShellMode({ mobileOS: true, override: null, width: 466 })).toBe("phone-compact");
  });

  it("drops either half of the Duo's 50/50 Split View back to compact", () => {
    expect(resolveShellMode({ mobileOS: true, override: null, width: 445 })).toBe("phone-compact");
  });

  it("goes two-column on the unfolded Duo", () => {
    expect(resolveShellMode({ mobileOS: true, override: null, width: 890 })).toBe("phone-regular");
    expect(resolveShellMode({ mobileOS: true, override: null, width: REGULAR_MIN_WIDTH })).toBe(
      "phone-regular",
    );
    expect(resolveShellMode({ mobileOS: true, override: null, width: REGULAR_MIN_WIDTH - 1 })).toBe(
      "phone-compact",
    );
  });

  it("lets the dev override force either shell", () => {
    expect(resolveShellMode({ mobileOS: false, override: "phone", width: 402 })).toBe("phone-compact");
    expect(resolveShellMode({ mobileOS: true, override: "desktop", width: 402 })).toBe("desktop");
  });
});

describe("parseShellOverride", () => {
  it("accepts only the two known values", () => {
    expect(parseShellOverride("phone")).toBe("phone");
    expect(parseShellOverride("desktop")).toBe("desktop");
    expect(parseShellOverride("tablet")).toBeNull();
    expect(parseShellOverride(null)).toBeNull();
  });
});
