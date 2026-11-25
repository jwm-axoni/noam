// Desktop backend: exactly the Tauri calls `lib/ipc.ts` imported before the
// platform seam existed, so desktop behaviour is unchanged.

import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openPath, openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import type { PlatformBackend } from "./backend";

export const tauriBackend: PlatformBackend = {
  kind: "desktop",
  invoke: (cmd, args) => invoke(cmd, args),
  listen: (event, handler) => listen(event, handler),
  createChannel: <T>() => new Channel<T>(),
  openUrl: (url) => openUrl(url),
  openPath: (path) => openPath(path),
  revealItemInDir: (path) => revealItemInDir(path),
};
