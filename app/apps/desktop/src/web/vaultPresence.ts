// Who is online in the open vault, for the browser build (W5b).
//
// The desktop learns this from its always-on vault channel (`/vault-sync`),
// which also carries every doc's CRDT backfill and live updates for its disk
// copy. The browser keeps no vault-wide copy (each open note syncs over its own
// `/sync` socket), so it opens the SAME channel with the desktop's own
// `VaultSyncEngine`, asking for presence only (`CAP_PRESENCE_ONLY`: no
// backfill, no live updates), and folds the frames into the desktop's own
// `PresenceRoster` (10 s heartbeat, 30 s stale, 90 s removal, `gone` frames).
// It also announces which note this tab is viewing, so teammates (desktop or
// web) see this person in their People panel and sidebar.

import type { ApiClient } from "../lib/api";
import { hasEvents, PresenceRoster, type RosterEvents, type VaultPeer } from "../lib/presence/roster";
import { CAP_PRESENCE_ONLY } from "../lib/sync/vaultProtocol";
import {
  VaultSyncEngine,
  type DocUpdateSink,
  type VaultSyncStatus,
  type WebSocketLike,
} from "../lib/sync/vaultSyncEngine";

/** Same cadence as the desktop's roster decay tick (`docSession.ts`). */
export const WEB_ROSTER_TICK_MS = 5_000;

/** A presence-only client holds no docs and is sent none. */
const NO_DOCS_SINK: DocUpdateSink = {
  knownDocs: () => [],
  stateVector: async () => null,
  recentDocs: () => [],
  applyUpdate: async () => {},
  drop: () => {},
};

/** The slice of `window` used: online/offline events and `navigator.onLine`. */
export interface PresenceWindow {
  addEventListener(type: "online" | "offline", listener: () => void): void;
  removeEventListener(type: "online" | "offline", listener: () => void): void;
  navigator?: { onLine: boolean };
}

export interface WebVaultPresenceOptions {
  api: ApiClient;
  vaultId: string;
  /** This person: never shown on their own roster. */
  selfUserId: string;
  /** Account name and colour; the server re-stamps both from the registry. */
  name: string;
  color: string;
  /** The decayed roster, after every change. `events` is absent on a clear. */
  onPeers: (peers: VaultPeer[], events?: RosterEvents) => void;
  onStatus?: (status: VaultSyncStatus) => void;
  /** A note's inline comments changed (only notes this person can read). */
  onComments?: (docId: string) => void;
  /** Tests. */
  wsFactory?: (url: string) => WebSocketLike;
  now?: () => number;
  tickMs?: number;
  /** Online/offline events and `navigator.onLine`; `null` for none (tests). */
  window?: PresenceWindow | null;
}

export interface WebVaultPresence {
  /** The note this tab is viewing now (null: none). Re-sent on every reconnect. */
  setViewing(docId: string | null): void;
  stop(): void;
}

export function startWebVaultPresence(opts: WebVaultPresenceOptions): WebVaultPresence {
  const now = opts.now ?? Date.now;
  const roster = new PresenceRoster();
  let ticker: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const syncTick = () => {
    if (roster.size > 0 && !ticker && !stopped) {
      ticker = setInterval(() => {
        const events = roster.tick(now());
        syncTick();
        if (hasEvents(events)) opts.onPeers(roster.list(), events);
      }, opts.tickMs ?? WEB_ROSTER_TICK_MS);
    } else if ((roster.size === 0 || stopped) && ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  };
  const clear = () => {
    if (roster.size === 0) return;
    roster.clear();
    syncTick();
    opts.onPeers([]);
  };

  const makeEngine = () =>
    new VaultSyncEngine({
      api: opts.api,
      vaultId: opts.vaultId,
      sink: NO_DOCS_SINK,
      caps: [CAP_PRESENCE_ONLY],
      ...(opts.wsFactory ? { wsFactory: opts.wsFactory } : {}),
      onStatus: (status) => {
        // A dropped channel hears no `gone` frames: drop the roster rather than
        // leave dots that may already be wrong (the desktop does the same).
        if (status === "error" || status === "no-access" || status === "idle") clear();
        opts.onStatus?.(status);
      },
      onComments: (docId) => opts.onComments?.(docId),
      onPresence: (frame) => {
        if (frame.userId === opts.selfUserId) return;
        const events = roster.apply(frame, now());
        syncTick();
        opts.onPeers(roster.list(), events);
      },
    });

  // Offline, presence means nothing and every reconnect attempt is a failed
  // token request: the channel is stopped while the browser says it is
  // offline, and a fresh one (re-announcing this tab's note) starts when it is
  // back. The open note's own sync is untouched by this.
  const win: PresenceWindow | null =
    opts.window === undefined ? (typeof window === "undefined" ? null : window) : opts.window;
  const isOnline = () => (win?.navigator ? win.navigator.onLine !== false : true);
  let engine: VaultSyncEngine | null = null;
  let viewing: string | null = null;
  const announce = () =>
    engine?.setPresence({ docId: viewing, name: opts.name, color: opts.color, status: "online" });
  const connect = () => {
    if (stopped || engine || !isOnline()) return;
    engine = makeEngine();
    announce();
    engine.start();
  };
  const disconnect = () => {
    engine?.stop();
    engine = null;
    clear();
  };
  const onOffline = () => disconnect();
  const onOnline = () => connect();
  win?.addEventListener("offline", onOffline);
  win?.addEventListener("online", onOnline);
  connect();

  return {
    setViewing(docId) {
      viewing = docId;
      announce();
    },
    stop() {
      stopped = true;
      win?.removeEventListener("offline", onOffline);
      win?.removeEventListener("online", onOnline);
      disconnect();
      syncTick();
    },
  };
}
