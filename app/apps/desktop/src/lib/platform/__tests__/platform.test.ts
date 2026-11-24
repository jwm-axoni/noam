import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformUnsupportedError, isPlatformUnsupported } from "../backend";
import { currentPlatform, detectPlatformKind, platformKind, setPlatformForTests } from "../current";
import { tauriBackend } from "../tauri";
import { webBackend } from "../web";

afterEach(() => {
  setPlatformForTests(null);
  vi.unstubAllGlobals();
});

describe("currentPlatform() selection", () => {
  it("is desktop when the page has __TAURI_INTERNALS__", () => {
    expect(detectPlatformKind({ __TAURI_INTERNALS__: {} })).toBe("desktop");
    expect(detectPlatformKind({ window: { __TAURI_INTERNALS__: {} } })).toBe("desktop");
  });

  it("is web for a plain browser window or no window at all", () => {
    expect(detectPlatformKind({ window: { document: {} } })).toBe("web");
    expect(detectPlatformKind({})).toBe("web");
    expect(detectPlatformKind(undefined)).toBe("web");
  });

  it("picks the Tauri backend when the global window carries __TAURI_INTERNALS__", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    setPlatformForTests(null);
    expect(currentPlatform()).toBe(tauriBackend);
    expect(platformKind()).toBe("desktop");
  });

  it("picks the web backend under plain Node (no window)", () => {
    setPlatformForTests(null);
    expect(currentPlatform()).toBe(webBackend);
    expect(platformKind()).toBe("web");
  });

  it("can be overridden, and the override can be cleared", () => {
    const fake = { ...webBackend, kind: "desktop" as const };
    setPlatformForTests(fake);
    expect(currentPlatform()).toBe(fake);
    expect(platformKind()).toBe("desktop");
    setPlatformForTests(null);
    expect(currentPlatform()).toBe(webBackend);
  });
});

describe("web backend", () => {
  it("rejects every command with a typed PlatformUnsupportedError naming it", async () => {
    for (const cmd of ["read_note", "get_last_vault", "plugin:folder-access|pick_folder"]) {
      const err = await webBackend.invoke(cmd, { path: "a.md" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlatformUnsupportedError);
      expect(isPlatformUnsupported(err)).toBe(true);
      expect((err as PlatformUnsupportedError).command).toBe(cmd);
      expect((err as PlatformUnsupportedError).platform).toBe("web");
      expect((err as Error).name).toBe("PlatformUnsupportedError");
    }
  });

  it("rejects the native opener verbs and opens URLs with window.open", async () => {
    await expect(webBackend.openPath("/x")).rejects.toMatchObject({ command: "open_path" });
    await expect(webBackend.revealItemInDir("/x")).rejects.toMatchObject({ command: "reveal_item_in_dir" });
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    await webBackend.openUrl("https://example.com");
    expect(open).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");
  });

  it("resolves listen to a no-op unsubscribe and hands out plain channels", async () => {
    const un = await webBackend.listen("files-changed", () => {});
    expect(typeof un).toBe("function");
    expect(() => un()).not.toThrow();
    const ch = webBackend.createChannel<string>();
    const seen: string[] = [];
    ch.onmessage = (m) => seen.push(m);
    ch.onmessage("x");
    expect(seen).toEqual(["x"]);
  });

  it("is not mistaken for an unsupported error by isPlatformUnsupported", () => {
    expect(isPlatformUnsupported(new Error("read_note"))).toBe(false);
  });
});
