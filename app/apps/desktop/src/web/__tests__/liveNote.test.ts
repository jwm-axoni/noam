import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

// The browser's live note runs on the desktop's own DocSync. These tests drive
// it through a fake HocuspocusProvider (no socket, no server) to pin what the
// web relies on: the doc name, the per-connect token function over the cookie
// session, readOnly from the grant, and the reconnect with a fresh token after
// an in-band kick (a share downgrade's `disconnectDoc`).

type Handlers = {
  name: string;
  url: string;
  token: () => Promise<string>;
  onSynced?: () => void;
  onClose?: (p: { event: { code: number } }) => void;
  onStatus?: (p: { status: string }) => void;
};

const fake = vi.hoisted(() => ({
  handlers: null as Handlers | null,
  connects: 0,
  disconnectListener: null as (() => void) | null,
}));

vi.mock("@hocuspocus/provider", () => {
  class FakeHocuspocusProvider {
    readonly awareness = { setLocalStateField() {}, destroy() {}, on() {}, off() {}, getStates: () => new Map() };
    isSynced = false;
    readonly configuration: { websocketProvider: unknown };
    constructor(config: Handlers) {
      fake.handlers = config;
      const wsp = {
        // The socket stays OPEN through an in-band kick: that is what tells it
        // apart from a real disconnect.
        status: "connected",
        webSocket: { readyState: 1, OPEN: 1 },
        connect: () => {
          fake.connects++;
        },
        disconnect() {},
        on: (event: string, fn: () => void) => {
          if (event === "disconnect") fake.disconnectListener = fn;
        },
        off() {},
      };
      this.configuration = { websocketProvider: wsp };
    }
    on() {}
    off() {}
    disconnect() {
      const fn = fake.disconnectListener;
      fake.disconnectListener = null;
      fn?.();
    }
    destroy() {}
  }
  return {
    HocuspocusProvider: FakeHocuspocusProvider,
    WebSocketStatus: { Disconnected: "disconnected", Connecting: "connecting", Connected: "connected" },
  };
});

import { ApiClient } from "../../lib/api";
import type { SyncStatus } from "../../lib/sync/syncManager";
import { createWebDocSync, decideWebSeed, liveLoadState, nextGrant, type WebGrant } from "../liveNote";

/** A cookie-session ApiClient whose sync-token mints answer from `replies`, in order. */
function cookieApi(replies: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies.shift() ?? { status: 500, body: {} };
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: () => null },
      text: async () => JSON.stringify(r.body),
    };
  }) as unknown as typeof fetch;
  return { api: new ApiClient({ baseUrl: "https://notes.example", cookieSession: true, fetchImpl: impl }), calls };
}

function open(replies: Array<{ status: number; body: unknown }>) {
  const { api, calls } = cookieApi(replies);
  const statuses: SyncStatus[] = [];
  let grant: WebGrant = "unknown";
  const sync = createWebDocSync({
    api,
    doc: new Y.Doc(),
    vaultId: "vault-1",
    docId: "doc-1",
    onStatus: (s) => {
      statuses.push(s);
      grant = nextGrant(grant, s, sync.readOnly);
    },
  });
  return { sync, calls, statuses, grant: () => grant };
}

const edit = { status: 200, body: { token: "tok-edit", readOnly: false } };
const view = { status: 200, body: { token: "tok-view", readOnly: true } };

beforeEach(() => {
  fake.handlers = null;
  fake.connects = 0;
  fake.disconnectListener = null;
});

describe("web provider setup", () => {
  it("names the doc vault:<vaultId>/note:<docId> on same-origin /sync", () => {
    open([edit]);
    expect(fake.handlers!.name).toBe("vault:vault-1/note:doc-1");
    expect(fake.handlers!.url).toBe("wss://notes.example/sync");
  });

  it("mints the token per connect with POST /api/sync-token on the cookie session", async () => {
    const { calls } = open([edit, edit]);
    expect(await fake.handlers!.token()).toBe("tok-edit");
    expect(await fake.handlers!.token()).toBe("tok-edit");
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe("https://notes.example/api/sync-token");
    expect(calls[0].init.method).toBe("POST");
    // The session rides on the same-origin HttpOnly cookie, which fetch sends
    // on its own: no bearer token is held or sent.
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ docId: "doc-1" });
  });

  it("an edit grant becomes editable only once the server has synced", async () => {
    const s = open([edit]);
    await fake.handlers!.token();
    expect(s.grant()).toBe("unknown");
    fake.handlers!.onSynced!();
    expect(s.grant()).toBe("edit");
  });

  it("a view-only grant stays read-only, before and after the sync", async () => {
    const s = open([view]);
    await fake.handlers!.token();
    expect(s.sync.readOnly).toBe(true);
    expect(s.grant()).toBe("view");
    fake.handlers!.onSynced!();
    expect(s.grant()).toBe("view");
  });

  it("a 403 at mint is no access", async () => {
    const s = open([{ status: 403, body: { error: "no access" } }]);
    await fake.handlers!.token();
    expect(s.grant()).toBe("none");
  });
});

describe("in-band kick (share downgraded mid-session)", () => {
  it("reconnects with a freshly minted token and goes read-only when the new grant is view", async () => {
    const s = open([edit, view]);
    await fake.handlers!.token();
    fake.handlers!.onSynced!();
    expect(s.grant()).toBe("edit");

    // The server's `disconnectDoc`: a Close message, the WebSocket stays open.
    fake.handlers!.onClose!({ event: { code: 1000 } });
    expect(fake.connects).toBe(1);
    // The provider asks for a token for that reconnect: a NEW mint.
    expect(await fake.handlers!.token()).toBe("tok-view");
    expect(s.calls).toHaveLength(2);
    expect(s.grant()).toBe("view");
  });

  it("shows no access when the renewed token is refused", async () => {
    const s = open([edit, { status: 403, body: { error: "no access" } }]);
    await fake.handlers!.token();
    fake.handlers!.onSynced!();
    fake.handlers!.onClose!({ event: { code: 1000 } });
    await fake.handlers!.token();
    expect(s.grant()).toBe("none");
    expect(liveLoadState(s.sync.status, true)).toBe("no-access");
  });
});

describe("nextGrant", () => {
  it("keeps the last grant through transport states, so an offline editor stays editable", () => {
    for (const s of ["connecting", "offline", "error"] as const) {
      expect(nextGrant("edit", s, false)).toBe("edit");
      expect(nextGrant("view", s, true)).toBe("view");
      expect(nextGrant("unknown", s, false)).toBe("unknown");
    }
    expect(nextGrant("edit", "deleted", false)).toBe("none");
    expect(nextGrant("view", "synced", false)).toBe("edit");
  });
});

describe("liveLoadState", () => {
  it("keeps cached or synced text on screen through a disconnect", () => {
    expect(liveLoadState("offline", true)).toBe("ready");
    expect(liveLoadState("connecting", true)).toBe("ready");
    expect(liveLoadState("connecting", false)).toBe("loading");
    expect(liveLoadState("offline", false)).toBe("error");
    expect(liveLoadState("too-large", true)).toBe("error");
    expect(liveLoadState("read-only", false)).toBe("ready");
  });
});

describe("decideWebSeed (the split-brain rule on web)", () => {
  it("waits for the server, then never seeds: the browser has no file to seed from", () => {
    expect(decideWebSeed(false, true).action).toBe("wait-for-server");
    expect(decideWebSeed(false, false).action).toBe("wait-for-server");
    expect(decideWebSeed(true, true).action).toBe("no-seed");
    expect(decideWebSeed(true, false).action).toBe("no-seed");
  });
});
