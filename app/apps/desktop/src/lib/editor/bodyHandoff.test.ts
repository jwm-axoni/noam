// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelBodyHandoff, claimBodyHandoff, handOffToBody, holdKeyboard, releaseKeyboard } from "./bodyHandoff";

afterEach(() => {
  cancelBodyHandoff();
  vi.useRealTimers();
});

const keeper = () => document.querySelector<HTMLTextAreaElement>(".body-handoff-keeper");

describe("body handoff after a title rename", () => {
  it("is claimed once, by the editor for the new path only", () => {
    handOffToBody("Notes/Fresh.md", false);
    expect(claimBodyHandoff("Notes/Untitled.md")).toBeNull();
    expect(claimBodyHandoff("Notes/Fresh.md")).toBe("");
    expect(claimBodyHandoff("Notes/Fresh.md")).toBeNull();
  });

  it("holds focus on a phone and hands over what was typed meanwhile", () => {
    handOffToBody("Fresh.md", true);
    const el = keeper()!;
    expect(document.activeElement).toBe(el);
    el.value = "One line of text.";
    expect(claimBodyHandoff("Fresh.md")).toBe("One line of text.");
    expect(el.value).toBe("");
  });

  it("does not take focus on desktop", () => {
    const before = document.activeElement;
    handOffToBody("Fresh.md", false);
    expect(document.activeElement).toBe(before);
  });

  it("lets go of the keyboard when the rename is refused", () => {
    handOffToBody("Fresh.md", true);
    cancelBodyHandoff();
    expect(document.activeElement).not.toBe(keeper());
    expect(claimBodyHandoff("Fresh.md")).toBeNull();
  });

  it("expires, so a much later open of that note is not hijacked", () => {
    vi.useFakeTimers();
    handOffToBody("Fresh.md", false);
    vi.advanceTimersByTime(9000);
    expect(claimBodyHandoff("Fresh.md")).toBeNull();
  });

  it("holds the keyboard for a field that does not exist yet, then lets go", () => {
    holdKeyboard();
    expect(document.activeElement).toBe(keeper());
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    releaseKeyboard();
    expect(document.activeElement).toBe(field);
    field.remove();
    holdKeyboard();
    releaseKeyboard();
    expect(document.activeElement).not.toBe(keeper());
  });
});
