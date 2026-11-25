// The seam between the shared UI and whatever hosts it: the Tauri desktop app
// or a plain browser tab. `lib/ipc.ts` is the only consumer of `invoke`,
// `listen` and the channel; everything else asks `platformKind()`.
//
// Kept free of any `@tauri-apps/*` import so the web build and the unit tests
// can load it without a Tauri runtime.

export type PlatformKind = "desktop" | "web";

/** Tauri's `InvokeArgs`, restated so this file needs no Tauri import. */
export type InvokeArgs = Record<string, unknown> | number[] | ArrayBuffer | Uint8Array;

export type UnlistenFn = () => void;

/** The part of a Tauri event `ipc.ts` reads. */
export interface PlatformEvent<T> {
  event: string;
  payload: T;
}

/** A one-way stream from the host to the UI (Tauri's `Channel`). */
export interface PlatformChannel<T> {
  onmessage: (message: T) => void;
}

export interface PlatformBackend {
  readonly kind: PlatformKind;
  invoke<T>(cmd: string, args?: InvokeArgs): Promise<T>;
  listen<T>(event: string, handler: (event: PlatformEvent<T>) => void): Promise<UnlistenFn>;
  /** A new channel to pass as an `invoke` argument. */
  createChannel<T>(): PlatformChannel<T>;
  openUrl(url: string): Promise<void>;
  openPath(path: string): Promise<void>;
  revealItemInDir(path: string): Promise<void>;
}

/** A command the current platform has no implementation for (yet). */
export class PlatformUnsupportedError extends Error {
  readonly command: string;
  readonly platform: PlatformKind;

  constructor(command: string, platform: PlatformKind = "web") {
    super(`"${command}" is not supported on the ${platform} platform`);
    this.name = "PlatformUnsupportedError";
    this.command = command;
    this.platform = platform;
  }
}

export function isPlatformUnsupported(error: unknown): error is PlatformUnsupportedError {
  return error instanceof PlatformUnsupportedError;
}
