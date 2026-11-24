import { afterEach, describe, expect, it, vi } from "vitest";
import * as ipc from "../ipc";
import type { PlatformBackend, PlatformEvent } from "../platform/backend";
import { setPlatformForTests } from "../platform/current";

afterEach(() => setPlatformForTests(null));

function fakeBackend() {
  const handlers = new Map<string, (e: PlatformEvent<unknown>) => void>();
  const unlisten = vi.fn();
  const backend: PlatformBackend = {
    kind: "desktop",
    invoke: vi.fn(async (cmd: string) => (cmd === "read_note" ? "# hello" : undefined)) as PlatformBackend["invoke"],
    listen: vi.fn(async (event: string, handler: (e: PlatformEvent<unknown>) => void) => {
      handlers.set(event, handler);
      return unlisten;
    }) as PlatformBackend["listen"],
    createChannel: () => ({ onmessage: () => {} }),
    openUrl: vi.fn(async () => {}),
    openPath: vi.fn(async () => {}),
    revealItemInDir: vi.fn(async () => {}),
  };
  return { backend, handlers, unlisten };
}

describe("ipc.ts routes through the injected platform backend", () => {
  it("sends a read command to the backend's invoke with the same args", async () => {
    const { backend } = fakeBackend();
    setPlatformForTests(backend);
    await expect(ipc.readNote("Notes/a.md")).resolves.toBe("# hello");
    expect(backend.invoke).toHaveBeenCalledWith("read_note", { path: "Notes/a.md", expectedEpoch: null });
  });

  it("subscribes to an event through the backend's listen and unwraps the payload", async () => {
    const { backend, handlers, unlisten } = fakeBackend();
    setPlatformForTests(backend);
    const seen: unknown[] = [];
    const stop = await ipc.onFilesChanged((changes) => seen.push(changes));
    expect(backend.listen).toHaveBeenCalledWith("files-changed", expect.any(Function));
    handlers.get("files-changed")!({ event: "files-changed", payload: { changes: [{ path: "a.md", kind: "modified" }] } });
    expect(seen).toEqual([[{ path: "a.md", kind: "modified" }]]);
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("routes the opener through the backend and reports its kind", async () => {
    const { backend } = fakeBackend();
    setPlatformForTests(backend);
    await ipc.openExternal("https://example.com");
    expect(backend.openUrl).toHaveBeenCalledWith("https://example.com");
    expect(ipc.platformKind()).toBe("desktop");
  });

  it("surfaces the web backend's typed rejection to ipc callers", async () => {
    setPlatformForTests(null);
    expect(ipc.platformKind()).toBe("web");
    const err = await ipc.getLastVault().catch((e: unknown) => e);
    expect(ipc.isPlatformUnsupported(err)).toBe(true);
    expect(err).toBeInstanceOf(ipc.PlatformUnsupportedError);
  });
});
