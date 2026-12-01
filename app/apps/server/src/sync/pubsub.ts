// PubSub — the cross-process fanout seam for the vault replication channel
// (spec 05 §3.2). One topic per vault (`vault:{vaultId}`); payloads are opaque
// binary frames (encoded Yjs updates / control messages). The vault channel is a
// *stateless relay*, so nothing here ever holds a Y.Doc — we only move bytes.
//
// Two interchangeable implementations, chosen once at boot from `REDIS_URL`:
//   - InMemoryPubSub: single process, zero deps. The self-host default.
//   - RedisPubSub:    N instances share the feed, so any client can hit any
//                     instance behind a load balancer (HA + rolling deploys).
// Nothing else in the codebase knows which one is running.

import type { Redis } from "ioredis";

/** Called for each message published to a subscribed topic. */
export type PubSubHandler = (payload: Uint8Array) => void;

export interface PubSub {
  publish(topic: string, payload: Uint8Array): Promise<void>;
  /** Subscribe; returns an unsubscribe function. Multiple handlers per topic ok. */
  subscribe(topic: string, handler: PubSubHandler): Promise<() => void>;
  close(): Promise<void>;
}

/** Topic name for a vault's fanout channel. */
export function vaultTopic(vaultId: string): string {
  return `vault:${vaultId}`;
}

// ---------------------------------------------------------------------------

/** Single-process fanout: a plain in-memory handler registry. */
export class InMemoryPubSub implements PubSub {
  private readonly topics = new Map<string, Set<PubSubHandler>>();

  async publish(topic: string, payload: Uint8Array): Promise<void> {
    const handlers = this.topics.get(topic);
    if (!handlers) return;
    // Copy so a handler that (un)subscribes mid-dispatch can't mutate the set
    // we're iterating.
    for (const h of [...handlers]) h(payload);
  }

  async subscribe(topic: string, handler: PubSubHandler): Promise<() => void> {
    let set = this.topics.get(topic);
    if (!set) {
      set = new Set();
      this.topics.set(topic, set);
    }
    set.add(handler);
    return async () => {
      const s = this.topics.get(topic);
      if (!s) return;
      s.delete(handler);
      if (s.size === 0) this.topics.delete(topic);
    };
  }

  async close(): Promise<void> {
    this.topics.clear();
  }
}

// ---------------------------------------------------------------------------

/** Per-topic bookkeeping for {@link RedisPubSub}. */
interface TopicState {
  readonly handlers: Set<PubSubHandler>;
  /** Redis acknowledged SUBSCRIBE and no UNSUBSCRIBE has completed since. */
  subscribed: boolean;
  /** The transition that new subscribers share, so every concurrent caller
   *  waits for the same SUBSCRIBE acknowledgement (and all reject if it fails). */
  joining: Promise<void> | null;
  /** Tail of this topic's SUBSCRIBE/UNSUBSCRIBE transitions; never rejects. */
  tail: Promise<void>;
  /** Transitions queued or running. The state is dropped only at 0. */
  queued: number;
}

/**
 * Redis-backed fanout. Uses two connections — Redis requires a dedicated
 * connection in subscriber mode (it can't run normal commands), so publishing
 * rides a separate connection. Payloads stay binary end-to-end via the
 * `messageBuffer` event (never the string `message` event, which would corrupt
 * bytes). Channel routing is done client-side against a local handler registry,
 * so many vault topics multiplex over the one subscriber connection.
 *
 * `subscribe()` resolves only once Redis has acknowledged the topic's SUBSCRIBE,
 * for EVERY caller: the vault channel reads its ACL set right after, and an
 * event published before Redis subscribed would be lost. A topic's Redis
 * transitions run one at a time, each bringing Redis in line with whether the
 * topic has local handlers when it runs, so a subscribe racing an UNSUBSCRIBE
 * never leaves Redis unsubscribed under a live handler.
 */
export class RedisPubSub implements PubSub {
  private readonly topics = new Map<string, TopicState>();
  private closed = false;
  /** One entry per Redis command in flight, removed when it settles, so a
   *  long-lived process holds nothing per finished transition. */
  private readonly closeWaiters = new Set<() => void>();

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis,
  ) {
    // Route every inbound binary message to the topic's local handlers.
    this.sub.on("messageBuffer", (channel: Buffer, message: Buffer) => {
      const st = this.topics.get(channel.toString());
      if (!st) return;
      const payload = new Uint8Array(message);
      for (const h of [...st.handlers]) h(payload);
    });
  }

  async publish(topic: string, payload: Uint8Array): Promise<void> {
    await this.pub.publish(topic, Buffer.from(payload));
  }

  async subscribe(topic: string, handler: PubSubHandler): Promise<() => void> {
    if (this.closed) throw closedError();
    let st = this.topics.get(topic);
    if (!st) {
      st = {
        handlers: new Set(),
        subscribed: false,
        joining: null,
        tail: Promise.resolve(),
        queued: 0,
      };
      this.topics.set(topic, st);
    }
    // Added before the ack so nothing published between the ack and this
    // promise resolving is dropped.
    st.handlers.add(handler);
    let joining = st.joining;
    if (!joining) {
      const state = st;
      joining = this.reconcile(topic, state).finally(() => {
        if (state.joining === joining) state.joining = null;
      });
      state.joining = joining;
    }
    try {
      await joining;
      // A close() that landed after the transition settled still wins.
      if (this.closed) throw closedError();
    } catch (err) {
      this.release(topic, st, handler).catch((e) =>
        console.warn("[pubsub] cleanup after failed subscribe failed:", e),
      );
      throw err;
    }
    const state = st;
    let done = false;
    return () => {
      // A second call must not remove a later registration of the same handler.
      if (done) return Promise.resolve();
      done = true;
      return this.release(topic, state, handler);
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.topics.clear();
    for (const settle of this.closeWaiters) settle();
    this.closeWaiters.clear();
    this.pub.disconnect();
    this.sub.disconnect();
  }

  /** Drop one handler; the last one out queues the UNSUBSCRIBE. */
  private async release(topic: string, st: TopicState, handler: PubSubHandler): Promise<void> {
    if (!st.handlers.delete(handler) || st.handlers.size > 0 || this.closed) return;
    await this.reconcile(topic, st);
  }

  /**
   * Queue one transition for `topic`, after every earlier one: SUBSCRIBE if it
   * has handlers and Redis is not subscribed, UNSUBSCRIBE if it has none and
   * Redis is, else nothing. Deciding when it RUNS (not when it was queued) is
   * what keeps a subscribe that lands during an UNSUBSCRIBE from being undone.
   */
  private reconcile(topic: string, st: TopicState): Promise<void> {
    st.queued++;
    const run = st.tail
      .then(async () => {
        if (st.handlers.size > 0) {
          // Checked even when Redis already holds the topic: after close() no
          // subscriber may resolve, joining an existing subscription included.
          if (this.closed) throw closedError();
          if (!st.subscribed) {
            await this.command(this.sub.subscribe(topic), "reject");
            st.subscribed = true;
          }
        } else if (st.subscribed && !this.closed) {
          try {
            // A close mid-UNSUBSCRIBE ends the connection anyway: settle quietly.
            await this.command(this.sub.unsubscribe(topic), "resolve");
          } finally {
            // Even when it failed: Redis may have dropped the channel (a
            // disconnect does), and believing it still holds it would let the
            // next subscriber resolve with nothing subscribed. A SUBSCRIBE to a
            // channel Redis still holds is harmless; a missing one is not.
            st.subscribed = false;
          }
        }
      })
      .finally(() => {
        st.queued--;
        const idle = st.queued === 0 && st.handlers.size === 0 && !st.subscribed;
        if (idle && this.topics.get(topic) === st) this.topics.delete(topic);
      });
    st.tail = run.catch(() => {});
    return run;
  }

  /** Await one Redis command, or settle early (`onClose`) once close() runs. */
  private command(cmd: Promise<unknown>, onClose: "reject" | "resolve"): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter = () => (onClose === "reject" ? reject(closedError()) : resolve());
      this.closeWaiters.add(waiter);
      cmd.then(
        () => {
          this.closeWaiters.delete(waiter);
          resolve();
        },
        (err: unknown) => {
          this.closeWaiters.delete(waiter);
          reject(err);
        },
      );
    });
  }
}

function closedError(): Error {
  return new Error("PubSub closed");
}

/**
 * Build the PubSub for this process. `redisUrl` unset ⇒ in-memory (single
 * instance). Set ⇒ Redis (multi-instance). `ioredis` is imported lazily so the
 * dependency is only touched when Redis is actually configured — self-hosters
 * who never set REDIS_URL don't pay for it at boot.
 */
export async function createPubSub(redisUrl: string | undefined): Promise<PubSub> {
  if (!redisUrl) return new InMemoryPubSub();
  const { Redis } = await import("ioredis");
  const pub = new Redis(redisUrl, { lazyConnect: false });
  const sub = new Redis(redisUrl, { lazyConnect: false });
  return new RedisPubSub(pub, sub);
}
