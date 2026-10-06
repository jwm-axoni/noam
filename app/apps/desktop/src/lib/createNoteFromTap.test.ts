// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ mobile: false }));
vi.mock("./shellMode", () => ({ onMobileDevice: () => mocks.mobile }));

import { useStore } from "../store";
import { createNoteFromTap } from "./createNoteFromTap";
import { keyboardHeld, releaseKeyboard } from "./keyboardHold";

afterEach(() => {
  releaseKeyboard();
  vi.restoreAllMocks();
});

describe("createNoteFromTap", () => {
  it("holds the keyboard on an iPhone or iPad so the new title can take it", async () => {
    mocks.mobile = true;
    const create = vi.fn(async () => "Untitled.md");
    useStore.setState({ createNoteIn: create });
    createNoteFromTap("Projects");
    expect(keyboardHeld()).toBe(true);
    await Promise.resolve();
    expect(create).toHaveBeenCalledWith("Projects");
    expect(keyboardHeld()).toBe(true);
  });

  it("lets the keyboard go when the create fails", async () => {
    mocks.mobile = true;
    useStore.setState({ createNoteIn: vi.fn(async () => null) });
    createNoteFromTap("");
    await Promise.resolve();
    await Promise.resolve();
    expect(keyboardHeld()).toBe(false);
  });

  it("does not hold a keyboard on the desktop", async () => {
    mocks.mobile = false;
    useStore.setState({ createNoteIn: vi.fn(async () => "Untitled.md") });
    createNoteFromTap("");
    expect(keyboardHeld()).toBe(false);
  });
});
