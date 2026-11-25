import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "../../lib/api";
import type { VaultPeer } from "../../lib/presence/roster";
import type { WebSocketLike } from "../../lib/sync/vaultSyncEngine";
import { startWebVaultPresence, type WebVaultPresence } from "../vaultPresence";

// The browser's vault presence (W5b): the desktop's VaultSyncEngine asking for
// presence only, folded into the desktop's PresenceRoster, and paused offline.

class FakeWs implements WebSocketLike {
  binaryType = "";
  readonly sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    if (typeof data === "string") this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

class FakeWindow {
  navigator = { onLine: true };
  private listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type: "online" | "offline"): void {
    this.navigator.onLine = type === "online";
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function tokenApi(): { api: ApiClient; mints: () => number } {
  let n = 0;
  const impl = (async () => {
    n++;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ token: "vault-tok", vaultId: "v1" }),
    };
  }) as unknown as typeof fetch;
  return { api: new ApiClient({ baseUrl: "https://notes.example.com", cookieSession: true, fetchImpl: impl }), mints: () => n };
}

const last = <T,>(xs: T[]): T => xs[xs.length - 1];
const tick = () => new Promise((r) => setTimeout(r, 0));
async function untilHello(ws: FakeWs): Promise<void> {
  for (let i = 0; i < 40 && !ws.frames().some((f) => f.t === "hello"); i++) await tick();
}

const presenceFrame = (userId: string, docId: string | null, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ t: "presence", userId, connId: `c-${userId}`, docId, name: `Name ${userId}`, color: "#6366f1", status: "online", ...extra });

let running: WebVaultPresence | null = null;
afterEach(() => {
  running?.stop();
  running = null;
});

function start(win: FakeWindow | null = new FakeWindow()) {
  const sockets: FakeWs[] = [];
  const peers: VaultPeer[][] = [];
  const { api, mints } = tokenApi();
  running = startWebVaultPresence({
    api,
    vaultId: "v1",
    selfUserId: "me",
    name: "Sample Writer",
    color: "#123456",
    onPeers: (p) => peers.push(p),
    wsFactory: (url) => {
      const ws = new FakeWs();
      (ws as unknown as { url: string }).url = url;
      sockets.push(ws);
      return ws;
    },
    window: win,
  });
  return { sockets, peers, mints, presence: running, win };
}

describe("startWebVaultPresence", () => {
  it("opens /vault-sync on this origin asking for presence only, with an empty manifest", async () => {
    const { sockets } = start();
    expect(sockets).toHaveLength(1);
    expect((sockets[0] as unknown as { url: string }).url).toBe("wss://notes.example.com/vault-sync");
    sockets[0].onopen?.(null);
    await untilHello(sockets[0]);
    const hello = sockets[0].frames().find((f) => f.t === "hello")!;
    expect(hello.caps).toEqual(["presence-only"]);
    expect(hello.manifest).toEqual({});
    expect(hello.priority).toEqual([]);
  });

  it("announces the note this tab is viewing, and a change of note", async () => {
    const { sockets, presence } = start();
    presence.setViewing("doc-1");
    sockets[0].onopen?.(null);
    await untilHello(sockets[0]);
    presence.setViewing("doc-2");
    const docs = sockets[0].frames().filter((f) => f.t === "presence").map((f) => f.docId);
    expect(docs).toEqual(["doc-1", "doc-2"]);
  });

  it("folds teammates' frames into the roster, never lists this person, and drops a `gone` peer", async () => {
    const { sockets, peers } = start();
    sockets[0].onopen?.(null);
    await untilHello(sockets[0]);
    sockets[0].onmessage?.({ data: presenceFrame("writer", "doc-1") });
    sockets[0].onmessage?.({ data: presenceFrame("me", "doc-1") });
    await tick();
    expect(last(peers).map((p) => [p.userId, p.docId])).toEqual([["writer", "doc-1"]]);
    sockets[0].onmessage?.({ data: presenceFrame("writer", null, { gone: true }) });
    await tick();
    expect(last(peers)).toEqual([]);
  });

  it("offline: stops the channel and clears the roster; online: a fresh channel re-announces", async () => {
    const win = new FakeWindow();
    const { sockets, peers, presence, mints } = start(win);
    presence.setViewing("doc-1");
    sockets[0].onopen?.(null);
    await untilHello(sockets[0]);
    sockets[0].onmessage?.({ data: presenceFrame("writer", "doc-1") });
    await tick();
    expect(last(peers)).toHaveLength(1);
    const mintedOnline = mints();

    win.fire("offline");
    expect(sockets[0].closed).toBe(true);
    expect(last(peers)).toEqual([]);
    await new Promise((r) => setTimeout(r, 400)); // past the engine's first backoff
    expect(sockets).toHaveLength(1);
    expect(mints()).toBe(mintedOnline); // no token requests while offline

    win.fire("online");
    expect(sockets).toHaveLength(2);
    sockets[1].onopen?.(null);
    await untilHello(sockets[1]);
    expect(sockets[1].frames().find((f) => f.t === "presence")?.docId).toBe("doc-1");
  });

  it("starts nothing while the browser is offline, and stop() removes its listeners", () => {
    const win = new FakeWindow();
    win.navigator.onLine = false;
    const { sockets, presence } = start(win);
    expect(sockets).toHaveLength(0);
    presence.stop();
    running = null;
    expect(win.count("online")).toBe(0);
    expect(win.count("offline")).toBe(0);
  });
});
