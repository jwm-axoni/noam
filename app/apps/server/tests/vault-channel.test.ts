import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  SETUP_ACL_REREADS,
  VaultChannel,
  WS_CLOSE_RETRY,
  type VaultChannelDeps,
} from "../src/sync/vault-channel.js";
import { InMemoryPubSub } from "../src/sync/pubsub.js";
import {
  decodeWsUpdate,
  decodeVoiceFrame,
  encodeVoiceFrame,
  type VoiceFrame,
  type VoiceHeader,
} from "../src/sync/vault-protocol.js";
import type { DocDiff } from "../src/yjs/persistence.js";

// Exercises the relay logic (backfill -> ready -> live fanout -> acl drop) with a
// fake socket + injected deps and the real in-memory pub/sub. No DB, no network.

type Sent = { kind: "text"; value: unknown } | { kind: "binary"; bytes: Uint8Array };

class FakeWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Sent[] = [];
  /** The close code the server sent, when it closed us. */
  closeCode: number | undefined;
  send(data: unknown, opts?: { binary?: boolean }): void {
    if (opts?.binary) this.sent.push({ kind: "binary", bytes: data as Uint8Array });
    else this.sent.push({ kind: "text", value: JSON.parse(data as string) });
  }
  close(code?: number): void {
    if (this.readyState === 3) return;
    this.closeCode = code;
    this.readyState = 3;
    this.emit("close");
  }
  hello(
    token: string,
    manifest: Record<string, string> = {},
    priority?: string[],
    caps?: string[],
  ): void {
    this.emit(
      "message",
      Buffer.from(JSON.stringify({ t: "hello", token, manifest, priority, caps })),
      false,
    );
  }
  /** Emit a push-to-talk chunk from this client (binary frame). */
  voice(header: VoiceHeader, audio: Uint8Array): void {
    this.emit("message", Buffer.from(encodeVoiceFrame(header, audio)), true);
  }
  /** Voice frames this client RECEIVED. */
  voices(): VoiceFrame[] {
    return this.sent
      .filter((s) => s.kind === "binary")
      .map((s) => decodeVoiceFrame((s as { bytes: Uint8Array }).bytes))
      .filter((f): f is VoiceFrame => f !== null);
  }
  presence(docId: string | null, name = "Ada", color = "#6366f1", status = "online"): void {
    this.emit(
      "message",
      Buffer.from(JSON.stringify({ t: "presence", docId, name, color, status })),
      false,
    );
  }
  controls(): Array<Record<string, unknown>> {
    return this.sent.filter((s) => s.kind === "text").map((s) => (s as { value: Record<string, unknown> }).value);
  }
  updates(): Array<{ docId: string; update: Uint8Array }> {
    return this.sent
      .filter((s) => s.kind === "binary")
      .map((s) => decodeWsUpdate((s as { bytes: Uint8Array }).bytes)!)
      .filter(Boolean);
  }
}

function diffFor(docId: string): DocDiff {
  return {
    update: new Uint8Array([docId.charCodeAt(0)]),
    serverStateVector: new Uint8Array(),
    upToDate: false,
    clientAhead: false,
  };
}

async function waitFor(fn: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const pubsubs: InMemoryPubSub[] = [];

/** In-memory pub/sub that counts live subscriptions and can hold a subscribe. */
class CountingPubSub extends InMemoryPubSub {
  live = 0;
  beforeSubscribe: (() => Promise<void>) | null = null;
  override async subscribe(topic: string, handler: (p: Uint8Array) => void): Promise<() => void> {
    if (this.beforeSubscribe) await this.beforeSubscribe();
    const off = await super.subscribe(topic, handler);
    this.live++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.live--;
      void off();
    };
  }
}

/** No-op empty-doc probe. Stubbed by default because the real one queries
 *  Postgres and these are socket-free unit tests; the `ready.empty` suite below
 *  injects its own. */
const noEmpty = async () => ({ empty: [] as string[], truncated: false });

/** Every user has a live participant row named "Ada". Presence is only
 *  published for users with a row (migration 027), and the real resolver
 *  queries Postgres; `presence-identity.test.ts` covers the no-row cases. */
const registryRow: VaultChannelDeps["resolvePresenceIdentity"] = async (userId) => ({
  participantId: `p-${userId}`,
  name: "Ada",
  color: "#6366f1",
});

function channelWith(
  readable: () => Set<string>,
  listEmpty: VaultChannelDeps["listEmpty"] = noEmpty,
  loadDiff: (docId: string) => Promise<DocDiff | null> = async (docId) => diffFor(docId),
): { channel: VaultChannel; pubsub: InMemoryPubSub } {
  const pubsub = new InMemoryPubSub();
  pubsubs.push(pubsub);
  const channel = new VaultChannel({
    pubsub,
    verifyToken: async (token: string) => {
      if (token !== "good") throw new Error("bad token");
      return { userId: "u1", vaultId: "v1" };
    },
    listReadableDocs: async () => readable(),
    loadDiff: loadDiff as VaultChannelDeps["loadDiff"],
    listEmpty,
    resolvePresenceIdentity: registryRow,
    backfillConcurrency: 4,
  });
  return { channel, pubsub };
}

afterEach(async () => {
  await Promise.all(pubsubs.splice(0).map((p) => p.close()));
});

describe("VaultChannel relay (spec 05 §3.1)", () => {
  it("backfills the readable set then signals ready", async () => {
    const { channel } = channelWith(() => new Set(["A", "B"]));
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");

    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    expect(ws.updates().map((u) => u.docId).sort()).toEqual(["A", "B"]);
  });

  it("closes with an error on a bad token", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("bad");

    await waitFor(() => ws.controls().some((c) => c.t === "err"));
    expect(ws.updates()).toHaveLength(0);
  });

  it("forwards a live update only for docs in the readable set", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    const before = ws.updates().length;

    await channel.publishDocUpdate("v1", "A", new Uint8Array([1]));
    await channel.publishDocUpdate("v1", "Z", new Uint8Array([2])); // not readable
    await waitFor(() => ws.updates().length > before);

    const live = ws.updates().slice(before);
    expect(live.map((u) => u.docId)).toEqual(["A"]);
  });

  it("tells the client to re-pull on a registry change", async () => {
    let set = new Set(["A"]);
    const { channel } = channelWith(() => set);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));

    // A teammate created a note "B" — the readable set grew AND a registry frame
    // is sent so the client re-pulls its tree; the new doc also backfills.
    set = new Set(["A", "B"]);
    await channel.publishRegistryChanged("v1");
    await waitFor(() => ws.controls().some((c) => c.t === "registry"));

    expect(ws.controls().filter((c) => c.t === "registry")).toEqual([{ t: "registry" }]);
    // Newly-readable "B" is backfilled off the same signal.
    await waitFor(() => ws.updates().some((u) => u.docId === "B"));
  });

  it("forwards a member-joined announcement to every subscriber (not doc-scoped)", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));

    await channel.publishMemberJoined("v1", "Ada");
    await waitFor(() => ws.controls().some((c) => c.t === "member"));

    expect(ws.controls().filter((c) => c.t === "member")).toEqual([
      { t: "member", name: "Ada" },
    ]);
  });

  it("tells only readers of a note that its comments changed", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));

    await channel.publishCommentsChanged("v1", "Z"); // not readable
    await channel.publishCommentsChanged("v1", "A");
    await waitFor(() => ws.controls().some((c) => c.t === "comments"));
    expect(ws.controls().filter((c) => c.t === "comments")).toEqual([{ t: "comments", docId: "A" }]);
  });

  it("forwards a teammate's presence to subscribers that can read the doc (gone always passes)", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const a = new FakeWs();
    const b = new FakeWs();
    channel.handleConnection(a as never);
    channel.handleConnection(b as never);
    a.hello("good");
    b.hello("good");
    await waitFor(() => a.controls().some((c) => c.t === "ready"));
    await waitFor(() => b.controls().some((c) => c.t === "ready"));

    // A is viewing note "A" (readable by B) → B sees it.
    a.presence("A");
    await waitFor(() => b.controls().some((c) => c.t === "presence" && c.docId === "A"));
    const seen = b.controls().find((c) => c.t === "presence" && c.docId === "A");
    expect(seen).toEqual({
      t: "presence",
      userId: "u1",
      participantId: "p-u1",
      connId: expect.any(String),
      docId: "A",
      name: "Ada",
      color: "#6366f1",
      status: "online",
    });

    // A moves to note "Z" (NOT in B's readable set) → B never sees "Z".
    a.presence("Z");
    // A closes the note (docId null = gone) → always forwarded so B can clear.
    a.presence(null);
    await waitFor(() => b.controls().some((c) => c.t === "presence" && c.docId === null));
    expect(b.controls().some((c) => c.t === "presence" && c.docId === "Z")).toBe(false);
  });

  it("stamps a per-connection id, so one device's gone cannot hide the user's other device", async () => {
    // Every socket here authenticates as u1: `laptop` and `desk` are one user's
    // two devices, `watcher` is a teammate's view of them.
    const { channel } = channelWith(() => new Set(["A"]));
    const laptop = new FakeWs();
    const desk = new FakeWs();
    const watcher = new FakeWs();
    for (const ws of [laptop, desk, watcher]) {
      channel.handleConnection(ws as never);
      ws.hello("good");
      await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    }
    laptop.presence("A");
    desk.presence(null);
    await waitFor(() => watcher.controls().filter((c) => c.t === "presence" && !c.gone).length >= 2);
    const seen = watcher.controls().filter((c) => c.t === "presence" && !c.gone);
    const ids = new Set(seen.map((c) => c.connId));
    expect(ids.size).toBe(2);
    expect([...ids].every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    const laptopId = seen.find((c) => c.docId === "A")!.connId;
    const deskId = seen.find((c) => c.docId === null)!.connId;

    // The desktop closes: exactly one gone frame, naming the desktop's connection.
    desk.close();
    await waitFor(() => watcher.controls().some((c) => c.t === "presence" && c.gone === true));
    const gone = watcher.controls().filter((c) => c.t === "presence" && c.gone === true);
    expect(gone).toEqual([expect.objectContaining({ userId: "u1", connId: deskId, docId: null })]);
    expect(gone.some((c) => c.connId === laptopId)).toBe(false);

    // The laptop keeps its id across re-announces (a heartbeat, a newcomer's query).
    laptop.presence("A");
    await waitFor(
      () => watcher.controls().filter((c) => c.t === "presence" && c.connId === laptopId).length >= 2,
    );
  });

  it("re-announces presence so a newcomer learns who's already viewing what", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const a = new FakeWs();
    channel.handleConnection(a as never);
    a.hello("good");
    await waitFor(() => a.controls().some((c) => c.t === "ready"));
    a.presence("A"); // A is already here before B joins

    // B joins afterward and announces itself; its first announce triggers a
    // presence-query, prompting A to re-announce so B learns A is on "A".
    const b = new FakeWs();
    channel.handleConnection(b as never);
    b.hello("good");
    await waitFor(() => b.controls().some((c) => c.t === "ready"));
    b.presence(null);

    await waitFor(() => b.controls().some((c) => c.t === "presence" && c.docId === "A"));
  });

  it("parks a presence frame that races the hello auth and replays it once subscribed", async () => {
    const { channel } = channelWith(() => new Set(["A", "B"]));
    const a = new FakeWs();
    const b = new FakeWs();
    channel.handleConnection(b as never);
    b.hello("good");
    await waitFor(() => b.controls().some((c) => c.t === "ready"));
    b.presence("B"); // B is already here before A joins

    // Clients announce right behind hello (they don't wait for ready), so this
    // presence frame lands while A's token verify / ACL resolve is still in
    // flight. It must be parked and replayed — not dropped — or A stays
    // invisible until its whole backfill drains.
    channel.handleConnection(a as never);
    a.hello("good");
    a.presence("A");

    await waitFor(() => b.controls().some((c) => c.t === "presence" && c.docId === "A"));
    // The replayed announce still counts as A's first: it triggers the roster
    // query round, so A learns B is on "B" without waiting for its own ready.
    await waitFor(() => a.controls().some((c) => c.t === "presence" && c.docId === "B"));
  });

  it("drops a doc when an acl change removes it from the readable set", async () => {
    let set = new Set(["A", "B"]);
    const { channel } = channelWith(() => set);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));

    set = new Set(["A"]); // B revoked
    await channel.publishAclChanged("v1");
    await waitFor(() => ws.controls().some((c) => c.t === "drop"));

    const drops = ws.controls().filter((c) => c.t === "drop");
    expect(drops).toEqual([{ t: "drop", docId: "B" }]);
  });

  for (const window of ["subscribe", "acl read", "identity lookup"] as const) {
    it(`releases the pubsub subscription when the socket dies during the handshake's ${window}`, async () => {
      // A socket that closes inside one of the handshake's awaits has already had
      // its `close` handler run (ws emits it once), so the connection must notice
      // and release the subscription itself — otherwise the handler stays in the
      // topic forever with no owner, and every later vault event re-runs the ACL
      // query for a dead client.
      const pubsub = new CountingPubSub();
      pubsubs.push(pubsub);
      const gate = deferred();
      let parked = false;
      const hold = async () => {
        parked = true;
        await gate.promise;
      };
      if (window === "subscribe") pubsub.beforeSubscribe = hold;
      let aclCalls = 0;
      const channel = new VaultChannel({
        pubsub,
        verifyToken: async () => ({ userId: "u1", vaultId: "v1" }),
        listReadableDocs: async () => {
          aclCalls += 1;
          if (window === "acl read") await hold();
          return new Set(["A"]);
        },
        resolvePresenceIdentity: async (userId) => {
          if (window === "identity lookup") await hold();
          return { participantId: `p-${userId}`, name: "Ada", color: "#6366f1" };
        },
        loadDiff: async (docId: string) => diffFor(docId),
        listEmpty: noEmpty,
        backfillConcurrency: 4,
      });

      const ws = new FakeWs();
      channel.handleConnection(ws as never);
      ws.hello("good");
      await waitFor(() => parked); // the handshake is parked inside the window

      ws.close(); // cleanup() runs here, mid-handshake
      gate.resolve(); // the handshake resumes
      await new Promise((r) => setTimeout(r, 20));
      expect(pubsub.live).toBe(0);

      const callsAtClose = aclCalls;
      await channel.publishAclChanged("v1");
      await new Promise((r) => setTimeout(r, 20));
      expect(aclCalls).toBe(callsAtClose);
      expect(ws.controls().some((c) => c.t === "ready")).toBe(false);
    });
  }
});

// ---- push-to-talk voice broadcast ----------------------------------------

/** Like `channelWith`, but the token IS the user id, so a test can put two
 *  distinct speakers on one vault. */
function voiceChannel(): { channel: VaultChannel; pubsub: InMemoryPubSub } {
  const pubsub = new InMemoryPubSub();
  pubsubs.push(pubsub);
  const channel = new VaultChannel({
    pubsub,
    verifyToken: async (token: string) => ({ userId: token, vaultId: "v1" }),
    listReadableDocs: async () => new Set<string>(),
    loadDiff: async () => null,
    listEmpty: noEmpty,
    resolvePresenceIdentity: registryRow,
    backfillConcurrency: 4,
  });
  return { channel, pubsub };
}

/** Connect one voice-capable member and wait until it's live. */
async function joinVoice(
  channel: VaultChannel,
  userId: string,
  caps: string[] = ["voice"],
): Promise<FakeWs> {
  const ws = new FakeWs();
  channel.handleConnection(ws as never);
  ws.hello(userId, {}, undefined, caps);
  await waitFor(() => ws.controls().some((c) => c.t === "ready"));
  return ws;
}

describe("VaultChannel voice broadcast", () => {
  it("fans a chunk out to every other member and never back to the speaker", async () => {
    const { channel } = voiceChannel();
    const ada = await joinVoice(channel, "ada");
    const grace = await joinVoice(channel, "grace");
    const alan = await joinVoice(channel, "alan");
    ada.presence(null, "Ada", "#6366f1");

    ada.voice({ s: "tx1", n: 0, fmt: "pcm16", sr: 16000 }, new Uint8Array([1, 2, 3, 4]));

    await waitFor(() => grace.voices().length === 1 && alan.voices().length === 1);
    expect(grace.voices()[0].audio).toEqual(new Uint8Array([1, 2, 3, 4]));
    // Speakers hear themselves live from their own mic; a loopback would be an echo.
    expect(ada.voices()).toHaveLength(0);
  });

  it("stamps the speaker from the token, ignoring any id the client claims", async () => {
    const { channel } = voiceChannel();
    const ada = await joinVoice(channel, "ada");
    const grace = await joinVoice(channel, "grace");
    ada.presence(null, "Ada", "#6366f1");

    // Ada tries to broadcast as Grace. The relay must overwrite `u`.
    ada.voice({ s: "tx1", n: 0, u: "grace", m: "Grace" }, new Uint8Array([9]));

    await waitFor(() => grace.voices().length === 1);
    const { header } = grace.voices()[0];
    expect(header.u).toBe("ada");
    expect(header.m).toBe("Ada"); // from server-held presence, not the payload
    expect(header.c).toBe("#6366f1");
  });

  it("sends the speaker's name only on the opening chunk", async () => {
    const { channel } = voiceChannel();
    const ada = await joinVoice(channel, "ada");
    const grace = await joinVoice(channel, "grace");
    ada.presence(null, "Ada", "#6366f1");

    ada.voice({ s: "tx1", n: 0 }, new Uint8Array([1]));
    ada.voice({ s: "tx1", n: 1 }, new Uint8Array([2]));
    ada.voice({ s: "tx1", n: 2, f: 1 }, new Uint8Array([3]));

    await waitFor(() => grace.voices().length === 3);
    const heard = grace.voices();
    expect(heard.map((v) => v.header.n)).toEqual([0, 1, 2]);
    expect(heard[0].header.m).toBe("Ada");
    expect(heard[1].header.m).toBeUndefined();
    expect(heard[2].header.m).toBeUndefined();
    // The release flag survives the round trip so the receiver can close the stream.
    expect(heard[2].header.f).toBe(1);
  });

  it("withholds voice from a client that did not advertise the capability", async () => {
    // Old clients push every binary frame through `decodeUpdateFrame` and would
    // apply a voice chunk as a corrupt doc update, so they must never receive one.
    const { channel } = voiceChannel();
    const ada = await joinVoice(channel, "ada");
    const legacy = await joinVoice(channel, "legacy", []);
    const grace = await joinVoice(channel, "grace");

    ada.voice({ s: "tx1", n: 0 }, new Uint8Array([1]));

    await waitFor(() => grace.voices().length === 1);
    expect(legacy.voices()).toHaveLength(0);
  });

  it("ignores a malformed or oversized chunk instead of relaying it", async () => {
    const { channel } = voiceChannel();
    const ada = await joinVoice(channel, "ada");
    const grace = await joinVoice(channel, "grace");

    // Not a voice frame at all.
    ada.emit("message", Buffer.from([0xff, 0x00, 0x01]), true);
    // Voice frame, but the header is missing the transmission id.
    ada.emit(
      "message",
      Buffer.from(encodeVoiceFrame({ n: 0 } as unknown as VoiceHeader, new Uint8Array([1]))),
      true,
    );
    // Over MAX_VOICE_CHUNK_BYTES.
    ada.voice({ s: "tx1", n: 0 }, new Uint8Array(64 * 1024 + 1));
    // A good one afterwards proves the connection still works.
    ada.voice({ s: "tx1", n: 1 }, new Uint8Array([7]));

    await waitFor(() => grace.voices().length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(grace.voices()).toHaveLength(1);
    expect(grace.voices()[0].header.n).toBe(1);
  });

  it("drops chunks from a speaker over the rate budget", async () => {
    const { channel } = voiceChannel();
    const ada = await joinVoice(channel, "ada");
    const grace = await joinVoice(channel, "grace");

    // The budget is 128 KB/s and refills with elapsed time, so blast well past
    // it in one tick: 8 x 64 KB = 512 KB with no time to refill.
    for (let n = 0; n < 8; n++) ada.voice({ s: "tx1", n }, new Uint8Array(64 * 1024));

    await waitFor(() => grace.voices().length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(grace.voices().length).toBeGreaterThan(0);
    expect(grace.voices().length).toBeLessThan(8);
  });

  it("refuses to relay audio from a socket that never said hello", async () => {
    const { channel } = voiceChannel();
    const grace = await joinVoice(channel, "grace");

    const anon = new FakeWs();
    channel.handleConnection(anon as never);
    anon.voice({ s: "tx1", n: 0 }, new Uint8Array([1, 2, 3]));

    await new Promise((r) => setTimeout(r, 30));
    expect(grace.voices()).toHaveLength(0);
  });
});

// ---- `ready.empty`: notes that hold nothing on the server -----------------
//
// The 2026-08 bulk-register incident left 613 notes registered with no content.
// Backfill sends no frame for such a doc, so the client cannot tell "the server
// has nothing" from "not backfilled yet" and the note stays blank forever. The
// `ready` frame now names them so the client seeds from its own disk.

/** The `ready` control frame this connection received. */
function readyFrame(ws: FakeWs): Record<string, unknown> | undefined {
  return ws.controls().find((c) => c.t === "ready");
}

async function connectAndWait(channel: VaultChannel): Promise<FakeWs> {
  const ws = new FakeWs();
  channel.handleConnection(ws as never);
  ws.hello("good");
  await waitFor(() => ws.controls().some((c) => c.t === "ready"));
  return ws;
}

describe("ready.empty (server-side-empty notes)", () => {
  it("names a readable doc that has no updates and no snapshot", async () => {
    // The probe is handed the readable set and answers from it; "B" is the doc
    // with nothing behind it.
    const { channel } = channelWith(
      () => new Set(["A", "B"]),
      async (docIds) => ({ empty: docIds.filter((d) => d === "B"), truncated: false }),
    );
    const ws = await connectAndWait(channel);
    expect(readyFrame(ws)).toEqual({ t: "ready", empty: ["B"] });
  });

  it("omits `empty` entirely when every readable doc has content", async () => {
    const { channel } = channelWith(() => new Set(["A", "B"]));
    const ws = await connectAndWait(channel);
    // Byte-identical to what every shipped client already parses — no new keys.
    const frame = readyFrame(ws)!;
    expect(frame).toEqual({ t: "ready" });
    expect("empty" in frame).toBe(false);
    expect("emptyTruncated" in frame).toBe(false);
  });

  it("is asked about exactly the readable set, so a doc outside it can't appear", async () => {
    let asked: string[] = [];
    const { channel } = channelWith(
      () => new Set(["A", "B"]),
      async (docIds) => {
        asked = [...docIds];
        // A hostile/buggy probe naming an unreadable doc still can't leak it,
        // because the probe is only ever given the readable set.
        return { empty: docIds, truncated: false };
      },
    );
    const ws = await connectAndWait(channel);
    expect(asked.sort()).toEqual(["A", "B"]);
    expect(readyFrame(ws)!.empty).toEqual(["A", "B"]);
    expect(readyFrame(ws)!.empty).not.toContain("C");
  });

  it("flags a truncated list", async () => {
    const { channel } = channelWith(
      () => new Set(["A", "B", "C"]),
      async () => ({ empty: ["A", "B"], truncated: true }),
    );
    const ws = await connectAndWait(channel);
    expect(readyFrame(ws)).toEqual({ t: "ready", empty: ["A", "B"], emptyTruncated: true });
  });

  it("still sends `ready` when the probe throws", async () => {
    // Withholding `ready` would leave the client stuck "connecting" forever, so
    // a failed hint must cost only the hint.
    const { channel } = channelWith(
      () => new Set(["A"]),
      async () => {
        throw new Error("probe exploded");
      },
    );
    const ws = await connectAndWait(channel);
    expect(readyFrame(ws)).toEqual({ t: "ready" });
  });

  it("names the docs the backfill found the CLIENT ahead on (`behind`), and sends them no frame", async () => {
    // "B" is a doc this device holds unpushed ops for: the server's copy is a
    // strict subset, so there is nothing to send down — but the client has to be
    // told to push, or those ops stay on one machine forever while every connect
    // re-computes an empty diff for the doc (the 40-notes-per-reload bug).
    const { channel } = channelWith(
      () => new Set(["A", "B"]),
      noEmpty,
      async (docId) =>
        docId === "B"
          ? { update: new Uint8Array(0), serverStateVector: new Uint8Array(), upToDate: true, clientAhead: true }
          : diffFor(docId),
    );
    const ws = await connectAndWait(channel);
    expect(readyFrame(ws)).toEqual({ t: "ready", behind: ["B"] });
    expect(ws.updates().map((u) => u.docId)).toEqual(["A"]);
  });

  it("omits `behind` when no client is ahead — the common frame is unchanged", async () => {
    const { channel } = channelWith(() => new Set(["A"]));
    const ws = await connectAndWait(channel);
    expect("behind" in readyFrame(ws)!).toBe(false);
  });

  it("sends `ready` after the backfill frames, never before", async () => {
    const { channel } = channelWith(
      () => new Set(["A", "B"]),
      async (docIds) => ({ empty: [...docIds], truncated: false }),
    );
    const ws = await connectAndWait(channel);
    const readyAt = ws.sent.findIndex((x) => x.kind === "text" && (x.value as { t: string }).t === "ready");
    const lastBinary = ws.sent.reduce((acc, x, i) => (x.kind === "binary" ? i : acc), -1);
    expect(readyAt).toBeGreaterThan(lastBinary);
  });
});

describe("VaultChannel presence-only clients (the browser build)", () => {
  it("sends no backfill, no live update and no empty probe, but still ready, presence and drop", async () => {
    let set = new Set(["A", "B"]);
    let probed = 0;
    const { channel } = channelWith(
      () => set,
      async () => {
        probed++;
        return { empty: ["A"], truncated: false };
      },
    );
    const web = new FakeWs();
    const peer = new FakeWs();
    channel.handleConnection(web as never);
    channel.handleConnection(peer as never);
    web.hello("good", {}, undefined, ["presence-only"]);
    peer.hello("good");
    await waitFor(() => web.controls().some((c) => c.t === "ready"));
    await waitFor(() => peer.controls().some((c) => c.t === "ready"));

    // The ordinary client still gets everything, so the cap narrows only its owner.
    expect(peer.updates().map((u) => u.docId).sort()).toEqual(["A", "B"]);
    expect(probed).toBe(1);
    expect(web.updates()).toEqual([]);
    expect(web.controls().find((c) => c.t === "ready")).toEqual({ t: "ready" });

    const before = peer.updates().length;
    await channel.publishDocUpdate("v1", "A", new Uint8Array([1]));
    await waitFor(() => peer.updates().length > before);
    expect(web.updates()).toEqual([]);

    peer.presence("A");
    await waitFor(() => web.controls().some((c) => c.t === "presence" && c.docId === "A"));

    // A newly readable doc is not backfilled to it either; a lost one still drops.
    set = new Set(["B", "C"]);
    await channel.publishAclChanged("v1");
    await waitFor(() => web.controls().some((c) => c.t === "drop"));
    await waitFor(() => peer.updates().some((u) => u.docId === "C"));
    expect(web.updates()).toEqual([]);
  });
});

// ---- revocation while a backfill read is in flight (#223) -----------------
//
// `sendDocBackfill` checks `readable` before it reads Postgres, but `loadDiff`
// is real I/O. An ACL refresh that lands inside it drops the doc and sends
// `drop`; the read that resolves afterwards must not then ship the doc's
// content or name it on `ready.behind`.

/** A `loadDiff` that parks every read of `held` until `release` is called. */
function gatedLoadDiff(held: string, answer: () => DocDiff) {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let parked = false;
  const loadDiff = async (docId: string): Promise<DocDiff | null> => {
    if (docId !== held) return diffFor(docId);
    parked = true;
    await gate;
    return answer();
  };
  return { loadDiff, release, isParked: () => parked };
}

const aheadDiff = (): DocDiff => ({
  update: new Uint8Array(0),
  serverStateVector: new Uint8Array(),
  upToDate: true,
  clientAhead: true,
});

describe("VaultChannel backfill re-checks access after the read", () => {
  for (const [label, answer] of [
    ["an update to send", () => diffFor("B")],
    ["clientAhead", aheadDiff],
  ] as const) {
    it(`sends nothing for a doc revoked while its read was in flight (${label})`, async () => {
      let set = new Set(["A", "B"]);
      const gated = gatedLoadDiff("B", answer);
      const { channel } = channelWith(() => set, noEmpty, gated.loadDiff);
      const ws = new FakeWs();
      channel.handleConnection(ws as never);
      ws.hello("good");
      await waitFor(gated.isParked);

      set = new Set(["A"]); // B revoked mid-read
      await channel.publishAclChanged("v1");
      await waitFor(() => ws.controls().some((c) => c.t === "drop" && c.docId === "B"));

      gated.release();
      await waitFor(() => ws.controls().some((c) => c.t === "ready"));

      expect(ws.updates().map((u) => u.docId)).toEqual(["A"]);
      expect(readyFrame(ws)).toEqual({ t: "ready" });
    });
  }

  it("sends nothing for a doc revoked while its ACL-added re-backfill read was in flight", async () => {
    let set = new Set(["A"]);
    const gated = gatedLoadDiff("B", () => diffFor("B"));
    const { channel } = channelWith(() => set, noEmpty, gated.loadDiff);
    const ws = await connectAndWait(channel);

    set = new Set(["A", "B"]); // B granted: refreshAcl backfills it
    await channel.publishAclChanged("v1");
    await waitFor(gated.isParked);

    set = new Set(["A"]); // ...and revoked again before the read resolves
    await channel.publishAclChanged("v1");
    await waitFor(() => ws.controls().some((c) => c.t === "drop" && c.docId === "B"));

    gated.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.updates().map((u) => u.docId)).toEqual(["A"]);
  });

  it("sends nothing when the socket closes while the read is in flight", async () => {
    const gated = gatedLoadDiff("B", () => diffFor("B"));
    const { channel } = channelWith(() => new Set(["A", "B"]), noEmpty, gated.loadDiff);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(gated.isParked);

    ws.close();
    const sentAtClose = ws.sent.length;
    gated.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sent.length).toBe(sentAtClose);
    expect(ws.updates().some((u) => u.docId === "B")).toBe(false);
  });
});

// ---- ACL ordering races around `ready` and overlapping refreshes (#225) ----

/** A promise whose resolution the test controls. */
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * A channel whose ACL reads are scripted per call: `reads[i]` answers the i-th
 * `listReadableDocs` call (the last entry answers every call past the end).
 * Each read takes its snapshot of the set when it STARTS, like a database
 * query, and may then be held on a gate before it returns it.
 */
function scriptedChannel(
  reads: Array<{ set: () => Set<string>; gate?: Promise<void> }>,
  extra: Partial<VaultChannelDeps> = {},
) {
  const pubsub = new InMemoryPubSub();
  pubsubs.push(pubsub);
  let calls = 0;
  const channel = new VaultChannel({
    pubsub,
    verifyToken: async () => ({ userId: "u1", vaultId: "v1" }),
    listReadableDocs: async () => {
      const step = reads[Math.min(calls, reads.length - 1)];
      calls++;
      const snapshot = step.set();
      if (step.gate) await step.gate;
      return new Set(snapshot);
    },
    loadDiff: (async (docId: string) => diffFor(docId)) as VaultChannelDeps["loadDiff"],
    listEmpty: noEmpty,
    resolvePresenceIdentity: registryRow,
    backfillConcurrency: 4,
    registryCoalesceMs: 0,
    ...extra,
  });
  return { channel, calls: () => calls };
}

describe("VaultChannel ready names only docs still readable", () => {
  it("leaves a doc revoked during the empty-doc probe out of `ready.empty`", async () => {
    let set = new Set(["A", "B"]);
    const probe = deferred();
    let probing = false;
    const { channel } = channelWith(
      () => set,
      async (docIds) => {
        probing = true;
        await probe.promise;
        return { empty: [...docIds], truncated: false };
      },
    );
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => probing);

    set = new Set(["A"]); // B revoked while the probe runs
    await channel.publishAclChanged("v1");
    await waitFor(() => ws.controls().some((c) => c.t === "drop" && c.docId === "B"));

    probe.resolve();
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    expect(readyFrame(ws)).toEqual({ t: "ready", empty: ["A"] });
  });

  it("leaves a doc revoked after its read finished out of `ready.behind`", async () => {
    let set = new Set(["A", "B"]);
    const probe = deferred();
    let probing = false;
    const { channel } = channelWith(
      () => set,
      async () => {
        // Every doc's read is done by now; hold `ready` here.
        probing = true;
        await probe.promise;
        return { empty: [], truncated: false };
      },
      async (docId) => (docId === "B" ? aheadDiff() : diffFor(docId)),
    );
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => probing);

    set = new Set(["A"]); // B revoked after its read named it ahead
    await channel.publishAclChanged("v1");
    await waitFor(() => ws.controls().some((c) => c.t === "drop" && c.docId === "B"));

    probe.resolve();
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    expect(readyFrame(ws)).toEqual({ t: "ready" });
  });
});

describe("VaultChannel handshake does not miss an ACL change during its first read", () => {
  it("re-reads the ACL when a revocation lands during the initial read, so the first backfill never sends it", async () => {
    let set = new Set(["A", "B"]);
    const firstRead = deferred();
    const { channel, calls } = scriptedChannel([
      { set: () => set, gate: firstRead.promise },
      { set: () => set },
    ]);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good", { A: "", B: "" });
    await waitFor(() => calls() === 1); // the first read took its snapshot {A, B}

    set = new Set(["A"]); // B revoked before that read returns
    await channel.publishAclChanged("v1");
    firstRead.resolve();

    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    expect(calls()).toBe(2);
    expect(ws.updates().map((u) => u.docId)).toEqual(["A"]);
    // The client is told B is gone, and to re-mint the open note's token.
    expect(readyFrame(ws)).toEqual({ t: "ready", revoked: ["B"] });
    expect(ws.controls().some((c) => c.t === "reauth")).toBe(true);

    // B is not in the live readable set either.
    const before = ws.updates().length;
    await channel.publishDocUpdate("v1", "B", new Uint8Array([2]));
    await channel.publishDocUpdate("v1", "A", new Uint8Array([1]));
    await waitFor(() => ws.updates().length > before);
    expect(ws.updates().slice(before).map((u) => u.docId)).toEqual(["A"]);
  });

  it("forwards nothing to a client whose initial ACL read is still running", async () => {
    const firstRead = deferred();
    const { channel, calls } = scriptedChannel([
      { set: () => new Set(["A"]), gate: firstRead.promise },
    ]);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => calls() === 1);

    await channel.publishDocUpdate("v1", "A", new Uint8Array([1]));
    await channel.publishMemberJoined("v1", "Grace");
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sent).toEqual([]);

    firstRead.resolve();
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
  });
});

describe("VaultChannel overlapping ACL refreshes apply newest-first", () => {
  it("never lets an older grant that resolves late restore a doc a newer refresh revoked", async () => {
    const olderRead = deferred();
    let set = new Set(["A"]);
    const { channel, calls } = scriptedChannel([
      { set: () => set }, // handshake
      { set: () => set, gate: olderRead.promise }, // refresh 1: sees the grant of B
      { set: () => set }, // refresh 2: sees B revoked again
    ]);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));

    set = new Set(["A", "B"]);
    await channel.publishAclChanged("v1");
    await waitFor(() => calls() === 2); // refresh 1 holds its {A, B} snapshot

    set = new Set(["A"]);
    await channel.publishAclChanged("v1"); // B revoked while that read is out
    await waitFor(() => calls() === 3);
    await new Promise((r) => setTimeout(r, 10)); // refresh 2 applies {A}

    olderRead.resolve(); // refresh 1 finally returns {A, B}
    await new Promise((r) => setTimeout(r, 20));

    expect(ws.updates().map((u) => u.docId)).toEqual(["A"]);
    const before = ws.updates().length;
    await channel.publishDocUpdate("v1", "B", new Uint8Array([2]));
    await channel.publishDocUpdate("v1", "A", new Uint8Array([1]));
    await waitFor(() => ws.updates().length > before);
    expect(ws.updates().slice(before).map((u) => u.docId)).toEqual(["A"]);
  });

  it("drops a revoked doc at once while an older read that still permits it is out", async () => {
    const olderRead = deferred();
    let set = new Set(["A", "B"]);
    const { channel, calls } = scriptedChannel([
      { set: () => set }, // handshake
      { set: () => set, gate: olderRead.promise }, // refresh 1: still permits B, slow
      { set: () => set }, // refresh 2: B revoked
    ]);
    const ws = await connectAndWait(channel);

    await channel.publishAclChanged("v1");
    await waitFor(() => calls() === 2); // refresh 1 holds its {A, B} snapshot

    set = new Set(["A"]);
    await channel.publishAclChanged("v1");
    // The revocation lands without waiting for refresh 1.
    await waitFor(() => ws.controls().some((c) => c.t === "drop" && c.docId === "B"));
    const before = ws.updates().length;
    await channel.publishDocUpdate("v1", "B", new Uint8Array([2]));
    await new Promise((r) => setTimeout(r, 10));
    expect(ws.updates().length).toBe(before);

    olderRead.resolve(); // refresh 1 finally returns {A, B}
    await new Promise((r) => setTimeout(r, 20));
    await channel.publishDocUpdate("v1", "B", new Uint8Array([3]));
    await channel.publishDocUpdate("v1", "A", new Uint8Array([1]));
    await waitFor(() => ws.updates().length > before);
    expect(ws.updates().slice(before).map((u) => u.docId)).toEqual(["A"]);
    expect(ws.controls().filter((c) => c.t === "drop")).toEqual([{ t: "drop", docId: "B" }]);
  });

  it("keeps the re-mint an older, superseded refresh owed the client", async () => {
    // An `acl-changed` (always re-mint) is overtaken by a structural change this
    // client made itself (never re-mint). Only the newer read applies, but the
    // permission change behind the older one must still reach the open note.
    const olderRead = deferred();
    const { channel, calls } = scriptedChannel([
      { set: () => new Set(["A"]) },
      { set: () => new Set(["A"]), gate: olderRead.promise },
      { set: () => new Set(["A"]) },
    ]);
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ t: "hello", token: "good", manifest: {}, origin: "me" })),
      false,
    );
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));

    await channel.publishAclChanged("v1");
    await waitFor(() => calls() === 2);
    await channel.publishRegistryChanged("v1", "me"); // during the older read
    await waitFor(() => calls() === 3);
    // The newer read applies without waiting for the older one, and owes its re-mint.
    await waitFor(() => ws.controls().some((c) => c.t === "reauth"));

    olderRead.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.controls().filter((c) => c.t === "reauth")).toHaveLength(1);
    // The self-only structural change is not announced back to its author.
    expect(ws.controls().some((c) => c.t === "registry")).toBe(false);
  });
});

describe("VaultChannel fails closed when it cannot settle access (#226 review)", () => {
  it("re-reads the ACL when a revocation lands during the identity lookup", async () => {
    let set = new Set(["A", "B"]);
    const identityGate = deferred();
    let looking = false;
    const secondRead = deferred();
    const { channel, calls } = scriptedChannel(
      [{ set: () => set }, { set: () => set, gate: secondRead.promise }],
      {
        resolvePresenceIdentity: async (userId) => {
          looking = true;
          await identityGate.promise;
          return { participantId: `p-${userId}`, name: "Ada", color: "#6366f1" };
        },
      },
    );
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => looking && calls() === 1); // the first read returned {A, B}

    set = new Set(["A"]); // B revoked while the identity lookup is out
    await channel.publishAclChanged("v1");
    identityGate.resolve();
    await waitFor(() => calls() === 2);
    await new Promise((r) => setTimeout(r, 20)); // a backfill from {A, B} would land now
    expect(ws.updates()).toEqual([]);

    secondRead.resolve();
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    expect(ws.updates().map((u) => u.docId)).toEqual(["A"]);
  });

  it("closes with 1013 instead of backfilling when access keeps changing past the re-read limit", async () => {
    let channelRef!: VaultChannel;
    let reads = 0;
    const { channel } = scriptedChannel([
      {
        set: () => {
          reads++;
          // Every read is overtaken by another access change.
          void channelRef.publishAclChanged("v1");
          return new Set(["A", "B"]);
        },
      },
    ]);
    channelRef = channel;
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");

    await waitFor(() => ws.closeCode !== undefined);
    expect(ws.closeCode).toBe(WS_CLOSE_RETRY);
    expect(reads).toBe(SETUP_ACL_REREADS + 1);
    expect(ws.updates()).toEqual([]);
    expect(ws.controls().some((c) => c.t === "ready")).toBe(false);
  });

  it("closes when the newest refresh's read fails, so an older revocation is never stranded", async () => {
    const olderRead = deferred();
    let set = new Set(["A", "B"]);
    let failNext = false;
    const { channel, calls } = scriptedChannel([
      { set: () => set }, // handshake
      { set: () => set, gate: olderRead.promise }, // refresh 1: sees B revoked
      {
        set: () => {
          if (failNext) throw new Error("db down");
          return set;
        },
      },
    ]);
    const ws = await connectAndWait(channel);

    set = new Set(["A"]);
    await channel.publishAclChanged("v1");
    await waitFor(() => calls() === 2); // refresh 1 holds its {A} snapshot
    failNext = true;
    await channel.publishAclChanged("v1"); // refresh 2 will fail its read

    // The newest read failed: nothing can vouch for B any more, so the socket
    // closes without waiting for the older read.
    await waitFor(() => ws.closeCode !== undefined);
    expect(ws.closeCode).toBe(WS_CLOSE_RETRY);

    olderRead.resolve();
    await new Promise((r) => setTimeout(r, 20));
    const before = ws.sent.length;
    await channel.publishDocUpdate("v1", "B", new Uint8Array([2]));
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sent.length).toBe(before);
  });

  it("keeps `emptyTruncated` when every doc the probe named was revoked before `ready`", async () => {
    let set = new Set(["A", "B", "C"]);
    const probe = deferred();
    let probing = false;
    const { channel } = channelWith(
      () => set,
      async () => {
        probing = true;
        await probe.promise;
        return { empty: ["B"], truncated: true };
      },
    );
    const ws = new FakeWs();
    channel.handleConnection(ws as never);
    ws.hello("good");
    await waitFor(() => probing);

    set = new Set(["A", "C"]);
    await channel.publishAclChanged("v1");
    await waitFor(() => ws.controls().some((c) => c.t === "drop" && c.docId === "B"));

    probe.resolve();
    await waitFor(() => ws.controls().some((c) => c.t === "ready"));
    expect(readyFrame(ws)).toEqual({ t: "ready", emptyTruncated: true });
  });
});

describe("VaultChannel survives an unsubscribe that rejects", () => {
  for (const when of ["normal close", "close during the handshake", "close during the subscribe"] as const) {
    it(`catches a rejected unsubscribe on ${when}`, async () => {
      // Redis's unsubscribe is async; a rejection left unhandled exits the server.
      class RejectingPubSub extends InMemoryPubSub {
        calls = 0;
        gate: Promise<void> | null = null;
        subscribing = false;
        override async subscribe(topic: string, handler: (p: Uint8Array) => void): Promise<() => void> {
          this.subscribing = true;
          if (this.gate) await this.gate;
          await super.subscribe(topic, handler);
          return (async () => {
            this.calls++;
            throw new Error("redis unsubscribe failed");
          }) as unknown as () => void;
        }
      }
      const pubsub = new RejectingPubSub();
      pubsubs.push(pubsub);
      const subscribeGate = deferred();
      if (when === "close during the subscribe") pubsub.gate = subscribeGate.promise;
      const unhandled: unknown[] = [];
      const onUnhandled = (err: unknown) => unhandled.push(err);
      process.on("unhandledRejection", onUnhandled);
      try {
        const aclGate = deferred();
        let reading = false;
        const channel = new VaultChannel({
          pubsub,
          verifyToken: async () => ({ userId: "u1", vaultId: "v1" }),
          listReadableDocs: async () => {
            reading = true;
            if (when === "close during the handshake") await aclGate.promise;
            return new Set(["A"]);
          },
          loadDiff: async (docId: string) => diffFor(docId),
          listEmpty: noEmpty,
          resolvePresenceIdentity: registryRow,
          backfillConcurrency: 4,
        });
        const ws = new FakeWs();
        channel.handleConnection(ws as never);
        ws.hello("good");
        if (when === "normal close") await waitFor(() => ws.controls().some((c) => c.t === "ready"));
        else if (when === "close during the handshake") await waitFor(() => reading);
        else await waitFor(() => pubsub.subscribing);

        ws.close();
        aclGate.resolve();
        subscribeGate.resolve();
        await new Promise((r) => setTimeout(r, 30));
        expect(pubsub.calls).toBe(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }
});

describe("VaultChannel survives a PubSub that closes during the handshake", () => {
  it("closes the socket with 1013 instead of letting the rejected subscribe escape", async () => {
    // RedisPubSub rejects a pending subscribe with "PubSub closed" on shutdown;
    // an unhandled rejection exits the server (`index.ts`).
    class ClosingPubSub extends InMemoryPubSub {
      subscribing = false;
      readonly gate = deferred();
      override async subscribe(): Promise<() => void> {
        this.subscribing = true;
        await this.gate.promise;
        throw new Error("PubSub closed");
      }
    }
    const pubsub = new ClosingPubSub();
    pubsubs.push(pubsub);
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      let read = false;
      const channel = new VaultChannel({
        pubsub,
        verifyToken: async () => ({ userId: "u1", vaultId: "v1" }),
        listReadableDocs: async () => {
          read = true;
          return new Set(["A"]);
        },
        loadDiff: async (docId: string) => diffFor(docId),
        listEmpty: noEmpty,
        resolvePresenceIdentity: registryRow,
        backfillConcurrency: 4,
      });
      const ws = new FakeWs();
      channel.handleConnection(ws as never);
      ws.hello("good");
      await waitFor(() => pubsub.subscribing);

      pubsub.gate.resolve();
      await waitFor(() => ws.readyState === 3);
      await new Promise((r) => setTimeout(r, 30));
      expect(ws.closeCode).toBe(WS_CLOSE_RETRY);
      expect(read).toBe(false); // never served from an unsubscribed channel
      expect(ws.controls().some((c) => c.t === "ready")).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
