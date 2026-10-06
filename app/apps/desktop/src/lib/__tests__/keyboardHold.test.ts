// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdKeyboard, KEYBOARD_HOLD_MS, keyboardHeld, releaseKeyboard } from "../keyboardHold";

const standIns = () => document.querySelectorAll('input[aria-hidden="true"]');

describe("holdKeyboard", () => {
  afterEach(() => {
    releaseKeyboard();
    vi.useRealTimers();
  });

  it("focuses an invisible stand-in that a later field can take over from", () => {
    holdKeyboard();
    expect(keyboardHeld()).toBe(true);
    expect(standIns()).toHaveLength(1);
    expect(document.activeElement).toBe(standIns()[0]);

    const title = document.createElement("input");
    document.body.append(title);
    title.focus();
    releaseKeyboard();
    // Releasing after the real field took focus must not blur that field.
    expect(document.activeElement).toBe(title);
    expect(keyboardHeld()).toBe(false);
    expect(standIns()).toHaveLength(0);
    title.remove();
  });

  it("gives up on its own if no field ever takes over", () => {
    vi.useFakeTimers();
    holdKeyboard();
    vi.advanceTimersByTime(KEYBOARD_HOLD_MS);
    expect(keyboardHeld()).toBe(false);
    expect(standIns()).toHaveLength(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps a single stand-in across repeated taps", () => {
    holdKeyboard();
    holdKeyboard();
    expect(standIns()).toHaveLength(1);
  });
});
