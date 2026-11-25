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
  onAuthenticationFailed?: (p: { reason?: string }) => void;
};

const fake = vi.hoisted(() => ({
  handlers: null as Handlers | null,
  connects: 0,
  disconnectListener: null as (() => void) | null,
  /** WebSocket.readyState the fake reports: 1 = OPEN (an in-band kick), 3 = CLOSED (network loss). */
  readyState: 1,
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
        get webSocket() {
          return { readyState: fake.readyState, OPEN: 1 };
        },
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
import { DocCacheBinding, docCacheKey, memoryBackend } from "../docCache";
import {
  applyGrantToCache,
  createWebDocSync,
  grantBound,
  grantEditable,
  grantOnRecheck,
  liveLoadState,
  nextGrant,
  type WebGrant,
} from "../liveNoteModel";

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
    onAccessRecheck: () => {
      grant = grantOnRecheck(grant);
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
  fake.readyState = 1;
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
    // Locked at once, before the re-mint answers: no keystroke lands in the gap.
    expect(s.grant()).toBe("rechecking");
    expect(grantEditable(s.grant())).toBe(false);
    fake.handlers!.onStatus!({ status: "connecting" });
    expect(s.grant()).toBe("rechecking");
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

describe("after a kick the editor is locked until the re-mint answers; a network loss is not a kick", () => {
  it("a kick whose re-mint still grants edit unlocks once the new connection syncs", async () => {
    const s = open([edit, edit]);
    await fake.handlers!.token();
    fake.handlers!.onSynced!();
    fake.handlers!.onClose!({ event: { code: 1000 } });
    expect(s.grant()).toBe("rechecking");
    await fake.handlers!.token();
    expect(s.grant()).toBe("rechecking"); // a minted token is not yet a synced connection
    fake.handlers!.onStatus!({ status: "connecting" });
    fake.handlers!.onSynced!();
    expect(s.grant()).toBe("edit");
  });

  it("a refused token is a recheck too", async () => {
    const s = open([edit]);
    await fake.handlers!.token();
    fake.handlers!.onSynced!();
    fake.handlers!.onAuthenticationFailed!({ reason: "permission-denied" });
    expect(s.grant()).toBe("rechecking");
  });

  it("refreshAccess (an ACL announcement) is a recheck too", async () => {
    const s = open([edit]);
    await fake.handlers!.token();
    fake.handlers!.onSynced!();
    s.sync.refreshAccess();
    expect(s.grant()).toBe("rechecking");
  });

  it("a plain network loss keeps the editor editable (offline editing)", async () => {
    const s = open([edit]);
    await fake.handlers!.token();
    fake.handlers!.onSynced!();
    // The socket itself went away: closed, not an in-band Close message.
    fake.readyState = 3;
    fake.handlers!.onClose!({ event: { code: 1006 } });
    fake.handlers!.onStatus!({ status: "disconnected" });
    fake.handlers!.onStatus!({ status: "connecting" });
    fake.handlers!.onStatus!({ status: "disconnected" });
    expect(s.statuses).toContain("offline");
    expect(s.grant()).toBe("edit");
    expect(grantEditable(s.grant())).toBe(true);
    expect(fake.connects).toBe(0); // the provider's own backoff reconnects, not a re-mint
  });

  it("only edit is editable; edit and rechecking keep the bound view", () => {
    expect((["unknown", "edit", "view", "rechecking", "none"] as const).filter(grantEditable)).toEqual(["edit"]);
    expect((["unknown", "edit", "view", "rechecking", "none"] as const).filter(grantBound)).toEqual([
      "edit",
      "rechecking",
    ]);
    expect(grantOnRecheck("view")).toBe("view");
    expect(grantOnRecheck("unknown")).toBe("unknown");
    expect(grantOnRecheck("none")).toBe("none");
  });
});

describe("applyGrantToCache (the no-access path)", () => {
  it("a none grant deletes that doc's cache entry and stops writing it", async () => {
    const backend = memoryBackend();
    const key = docCacheKey("user-a", "vault-1", "doc-1");
    const other = docCacheKey("user-a", "vault-1", "doc-2");
    backend.entries.set(other, new Uint8Array([0, 0]));
    const doc = new Y.Doc();
    const { binding } = await DocCacheBinding.open(backend, key, doc, 5, null);
    doc.getText("content").insert(0, "private text");
    await binding.flush();
    expect(backend.entries.has(key)).toBe(true);

    expect(await applyGrantToCache("none", binding)).toBe("dropped");
    expect(backend.entries.has(key)).toBe(false);
    expect(backend.entries.has(other)).toBe(true);
    doc.getText("content").insert(0, "more ");
    await new Promise((r) => setTimeout(r, 20));
    expect(backend.entries.has(key)).toBe(false);
  });

  it("any other grant keeps the entry", async () => {
    const backend = memoryBackend();
    const key = docCacheKey("user-a", "vault-1", "doc-1");
    const doc = new Y.Doc();
    const { binding } = await DocCacheBinding.open(backend, key, doc, 5, null);
    doc.getText("content").insert(0, "kept");
    await binding.flush();
    for (const g of ["unknown", "edit", "view", "rechecking"] as const) {
      expect(await applyGrantToCache(g, binding)).toBe("kept");
    }
    expect(backend.entries.has(key)).toBe(true);
    await binding.destroy();
  });
});
