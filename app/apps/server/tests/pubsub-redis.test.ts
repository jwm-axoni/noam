import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { RedisPubSub, vaultTopic } from "../src/sync/pubsub.js";

// Pure unit test, no Redis. A fake subscriber connection holds every SUBSCRIBE
// and UNSUBSCRIBE until the test settles it, so each interleaving is exact.
// The fake applies a command to its "server" state only when it is acked, and
// delivers a message only on a channel the server holds.

interface Pending {
  op: "subscribe" | "unsubscribe";
  topic: string;
  ack(): void;
  fail(err: Error): void;
}

class FakeSub extends EventEmitter {
  readonly pending: Pending[] = [];
  readonly log: string[] = [];
  readonly server = new Set<string>();

  subscribe(topic: string): Promise<number> {
    return this.command("subscribe", topic);
  }

  unsubscribe(topic: string): Promise<number> {
    return this.command("unsubscribe", topic);
  }

  disconnect(): void {}

  /** Settle the oldest pending command. */
  ack(): void {
    const p = this.pending.shift();
    if (!p) throw new Error("no pending command");
    p.ack();
  }

  fail(err: Error): void {
    const p = this.pending.shift();
    if (!p) throw new Error("no pending command");
    p.fail(err);
  }

  deliver(topic: string, bytes: number[]): void {
    if (this.server.has(topic)) this.emit("messageBuffer", Buffer.from(topic), Buffer.from(bytes));
  }

  private command(op: Pending["op"], topic: string): Promise<number> {
    this.log.push(`${op} ${topic}`);
    return new Promise((resolve, reject) => {
      this.pending.push({
        op,
        topic,
        ack: () => {
          if (op === "subscribe") this.server.add(topic);
          else this.server.delete(topic);
          resolve(this.server.size);
        },
        fail: reject,
      });
    });
  }
}

class FakePub {
  async publish(): Promise<number> {
    return 0;
  }
  disconnect(): void {}
}

function setup() {
  const sub = new FakeSub();
  const ps = new RedisPubSub(new FakePub() as unknown as Redis, sub as unknown as Redis);
  return { sub, ps };
}

/** Let every queued promise reaction run. */
function flush(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

/** Track whether a promise has settled, without awaiting it. */
function track<T>(p: Promise<T>) {
  const t = { done: false, failed: false, error: undefined as unknown, promise: p };
  p.then(
    () => {
      t.done = true;
    },
    (err) => {
      t.done = true;
      t.failed = true;
      t.error = err;
    },
  );
  return t;
}

const T = vaultTopic("v1");

/** What the instance still holds between transitions. Read through the private
 *  fields on purpose: the bug these pin is retention, which no public call shows. */
function held(ps: RedisPubSub) {
  const inner = ps as unknown as { topics: Map<string, unknown>; closeWaiters: Set<unknown> };
  return { topics: inner.topics.size, closeWaiters: inner.closeWaiters.size };
}

describe("RedisPubSub concurrent subscribe (issue #227)", () => {
  it("a second concurrent subscriber waits for the pending SUBSCRIBE ack", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    const b = track(ps.subscribe(T, () => {}));
    await flush();

    expect(sub.log).toEqual([`subscribe ${T}`]);
    expect(a.done).toBe(false);
    expect(b.done).toBe(false);

    sub.ack();
    await flush();
    expect(a.done && !a.failed).toBe(true);
    expect(b.done && !b.failed).toBe(true);
    expect(sub.log).toEqual([`subscribe ${T}`]);
  });

  it("the first subscriber leaving keeps the topic subscribed for the second", async () => {
    const { sub, ps } = setup();
    const gotA: number[] = [];
    const gotB: number[] = [];
    const a = track(ps.subscribe(T, (p) => gotA.push(p[0])));
    const b = track(ps.subscribe(T, (p) => gotB.push(p[0])));
    await flush();
    expect(b.done).toBe(false); // still waiting on the SUBSCRIBE

    sub.ack();
    const offA = await a.promise;
    await b.promise;
    await offA();
    await flush();

    expect(sub.log).toEqual([`subscribe ${T}`]); // no stray UNSUBSCRIBE
    sub.deliver(T, [7]);
    expect(gotA).toEqual([]);
    expect(gotB).toEqual([7]);
  });

  it("every subscriber leaving sends exactly one UNSUBSCRIBE", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    const b = track(ps.subscribe(T, () => {}));
    await flush();
    expect(b.done).toBe(false);
    sub.ack();
    const [offA, offB] = await Promise.all([a.promise, b.promise]);

    const leaving = Promise.all([offA(), offB()]);
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`]);
    sub.ack();
    await leaving;
    expect(sub.server.has(T)).toBe(false);

    // The topic starts over cleanly for the next subscriber.
    const c = track(ps.subscribe(T, () => {}));
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`, `subscribe ${T}`]);
    expect(c.done).toBe(false);
    sub.ack();
    await c.promise;
    expect(sub.server.has(T)).toBe(true);
  });

  it("a failed SUBSCRIBE rejects every waiter and does not wedge the topic", async () => {
    const { sub, ps } = setup();
    const got: number[] = [];
    const a = track(ps.subscribe(T, (p) => got.push(p[0])));
    const b = track(ps.subscribe(T, (p) => got.push(p[0])));
    await flush();

    sub.fail(new Error("boom"));
    await flush();
    expect(a.failed).toBe(true);
    expect(b.failed).toBe(true);
    expect((a.error as Error).message).toBe("boom");
    expect((b.error as Error).message).toBe("boom");
    expect(sub.log).toEqual([`subscribe ${T}`]); // nothing to UNSUBSCRIBE

    // A later subscriber issues a fresh SUBSCRIBE instead of trusting the
    // failed one, and only it receives messages.
    const c = track(ps.subscribe(T, (p) => got.push(p[0] * 10)));
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `subscribe ${T}`]);
    expect(c.done).toBe(false);
    sub.ack();
    await c.promise;
    sub.deliver(T, [2]);
    expect(got).toEqual([20]);
  });

  it("a subscribe during an in-flight UNSUBSCRIBE waits for it, then re-subscribes", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    await flush();
    sub.ack();
    const offA = await a.promise;

    const leaving = track(offA());
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`]);

    const got: number[] = [];
    const b = track(ps.subscribe(T, (p) => got.push(p[0])));
    const c = track(ps.subscribe(T, () => {}));
    await flush();
    // Nothing is sent until the UNSUBSCRIBE settles, so its ack can never land
    // after the new SUBSCRIBE's and leave B on an unsubscribed topic.
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`]);
    expect(b.done).toBe(false);

    sub.ack(); // UNSUBSCRIBE
    await flush();
    expect(leaving.done && !leaving.failed).toBe(true);
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`, `subscribe ${T}`]);
    expect(b.done).toBe(false);
    expect(c.done).toBe(false);

    sub.ack(); // SUBSCRIBE
    await flush();
    expect(b.done && !b.failed).toBe(true);
    expect(c.done && !c.failed).toBe(true);
    expect(sub.server.has(T)).toBe(true);
    sub.deliver(T, [3]);
    expect(got).toEqual([3]);
  });

  it("close() rejects a subscribe whose SUBSCRIBE is still pending", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    const b = track(ps.subscribe(T, () => {}));
    await flush();

    await ps.close();
    await flush();
    expect(a.failed).toBe(true);
    expect(b.failed).toBe(true);
    expect((a.error as Error).message).toBe("PubSub closed");

    // The fake's command settling late changes nothing and throws nowhere.
    sub.fail(new Error("Connection is closed."));
    await flush();
    await expect(ps.subscribe(T, () => {})).rejects.toThrow("PubSub closed");
    expect(sub.log).toEqual([`subscribe ${T}`]);
  });

  it("close() settles an unsubscribe whose UNSUBSCRIBE is still pending", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    await flush();
    sub.ack();
    const offA = await a.promise;

    const leaving = track(offA());
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`]);
    await ps.close();
    await flush();
    expect(leaving.done && !leaving.failed).toBe(true);
  });

  it("holds nothing per finished transition (no close waiter outlives its command)", async () => {
    const { sub, ps } = setup();
    for (let i = 0; i < 200; i++) {
      const a = track(ps.subscribe(T, () => {}));
      await flush();
      expect(held(ps).closeWaiters).toBe(1); // the SUBSCRIBE in flight
      sub.ack();
      const off = await a.promise;
      const leaving = off();
      await flush();
      sub.ack();
      await leaving;
      expect(held(ps)).toEqual({ topics: 0, closeWaiters: 0 });
    }
  });

  it("a failed UNSUBSCRIBE does not let a queued subscriber skip its SUBSCRIBE", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    await flush();
    sub.ack();
    const offA = await a.promise;

    const leaving = track(offA());
    await flush();
    const got: number[] = [];
    const b = track(ps.subscribe(T, (p) => got.push(p[0])));
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`]);

    sub.server.delete(T); // the disconnect that failed the UNSUBSCRIBE dropped it too
    sub.fail(new Error("Connection is closed."));
    await flush();
    expect(leaving.failed).toBe(true);
    // B must not trust the old subscription: a fresh SUBSCRIBE, and B waits for it.
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`, `subscribe ${T}`]);
    expect(b.done).toBe(false);

    sub.ack();
    await b.promise;
    sub.deliver(T, [5]);
    expect(got).toEqual([5]);
  });

  it("a failed UNSUBSCRIBE with nobody waiting leaves no topic behind", async () => {
    const { sub, ps } = setup();
    const a = track(ps.subscribe(T, () => {}));
    await flush();
    sub.ack();
    const offA = await a.promise;

    const leaving = track(offA());
    await flush();
    sub.fail(new Error("Connection is closed."));
    await flush();
    expect(leaving.failed).toBe(true);
    expect(held(ps)).toEqual({ topics: 0, closeWaiters: 0 });

    const c = track(ps.subscribe(T, () => {}));
    await flush();
    expect(sub.log).toEqual([`subscribe ${T}`, `unsubscribe ${T}`, `subscribe ${T}`]);
    expect(c.done).toBe(false);
    sub.ack();
    await c.promise;
  });

  it("calling an old unsubscribe again never removes a later registration", async () => {
    const { sub, ps } = setup();
    const keep = track(ps.subscribe(T, () => {})); // keeps the topic subscribed throughout
    await flush();
    sub.ack();
    await keep.promise;

    const got: number[] = [];
    const fn = (p: Uint8Array) => got.push(p[0]);
    const off1 = await ps.subscribe(T, fn);
    await off1();
    await ps.subscribe(T, fn);
    await off1(); // stale: must be a no-op

    sub.deliver(T, [9]);
    expect(got).toEqual([9]);
    expect(sub.log).toEqual([`subscribe ${T}`]);
  });

  it("close() rejects a subscribe queued on a topic Redis already holds", async () => {
    const { sub, ps } = setup();
    const first = track(ps.subscribe(T, () => {}));
    await flush();
    sub.ack();
    await first.promise;

    const second = track(ps.subscribe(T, () => {}));
    await ps.close();
    await flush();
    expect(second.failed).toBe(true);
    expect((second.error as Error).message).toBe("PubSub closed");
    expect(sub.log).toEqual([`subscribe ${T}`]);
  });
});
