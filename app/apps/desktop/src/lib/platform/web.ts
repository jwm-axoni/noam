// Browser backend. There is no disk, SQLite index or native shell behind a
// browser tab, so every command rejects with `PlatformUnsupportedError` until
// a web implementation lands. Events never fire, so `listen` resolves to a
// no-op unsubscribe rather than failing the subscriber.

import { PlatformUnsupportedError, type PlatformBackend, type PlatformChannel } from "./backend";

class WebChannel<T> implements PlatformChannel<T> {
  onmessage: (message: T) => void = () => {};
}

export const webBackend: PlatformBackend = {
  kind: "web",
  invoke: (cmd) => Promise.reject(new PlatformUnsupportedError(cmd)),
  listen: () => Promise.resolve(() => {}),
  createChannel: <T>() => new WebChannel<T>(),
  openUrl: async (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  openPath: () => Promise.reject(new PlatformUnsupportedError("open_path")),
  revealItemInDir: () => Promise.reject(new PlatformUnsupportedError("reveal_item_in_dir")),
};
