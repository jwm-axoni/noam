// Which backend this page runs on. Tauri injects `__TAURI_INTERNALS__` into the
// webview before any page script runs, so its presence is the desktop signal.

import type { PlatformBackend, PlatformKind } from "./backend";
import { tauriBackend } from "./tauri";
import { webBackend } from "./web";

export function detectPlatformKind(scope: unknown = globalThis): PlatformKind {
  const w = (scope as { window?: unknown } | undefined)?.window ?? scope;
  return w && typeof w === "object" && "__TAURI_INTERNALS__" in w ? "desktop" : "web";
}

let override: PlatformBackend | null = null;
let detected: PlatformBackend | null = null;

export function currentPlatform(): PlatformBackend {
  if (override) return override;
  detected ??= detectPlatformKind() === "desktop" ? tauriBackend : webBackend;
  return detected;
}

export function platformKind(): PlatformKind {
  return currentPlatform().kind;
}

/** Tests only: force a backend (or a fake), `null` to go back to detection. */
export function setPlatformForTests(backend: PlatformBackend | null): void {
  override = backend;
  detected = null;
}
