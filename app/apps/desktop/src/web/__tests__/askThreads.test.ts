import { describe, expect, it } from "vitest";
import type { AskTurn } from "../askModel";
import { askThreadsReducer, threadBusy, threadKey, type AskThreads } from "../askThreads";

const turn = (id: number, state: AskTurn["state"] = "asking"): AskTurn => ({ id, question: `q${id}`, state });

describe("the shared Ask conversations", () => {
  it("keeps one thread per (vault, page), and one for the vault with no page", () => {
    expect(threadKey("v1", "d1")).toBe("v1:d1");
    expect(threadKey("v1", null)).toBe("v1:");
    expect(threadKey("v1", "d1")).not.toBe(threadKey("v2", "d1"));
  });

  it("is ONE thread for the card and the panel: a turn started in one is patched and read in the other", () => {
    const k = threadKey("v", "d");
    let s: AskThreads = {};
    // The card asks …
    s = askThreadsReducer(s, { type: "start", key: k, turn: { ...turn(1), label: "Summarize this page" } });
    expect(threadBusy(s[k])).toBe(true);
    // … the answer lands while the panel is the one open …
    s = askThreadsReducer(s, { type: "patch", key: k, id: 1, patch: { state: "answered", reply: { answer: "A", model: "m", citations: [] } } });
    // … and the panel's follow-up joins the same thread.
    s = askThreadsReducer(s, { type: "start", key: k, turn: turn(2) });
    expect(s[k].map((t) => [t.id, t.state, t.label])).toEqual([
      [1, "answered", "Summarize this page"],
      [2, "asking", undefined],
    ]);
    expect(s[threadKey("v", "other")]).toBeUndefined();
  });

  it("an answer for a cleared thread lands nowhere", () => {
    const k = threadKey("v", "d");
    let s = askThreadsReducer({}, { type: "start", key: k, turn: turn(1) });
    s = askThreadsReducer(s, { type: "clear", key: k });
    expect(s[k]).toBeUndefined();
    const after = askThreadsReducer(s, { type: "patch", key: k, id: 1, patch: { state: "answered" } });
    expect(after).toBe(s);
    // Clearing an unknown thread changes nothing.
    expect(askThreadsReducer(s, { type: "clear", key: "nope" })).toBe(s);
  });

  it("patches touch only their own turn", () => {
    const k = threadKey("v", "d");
    let s = askThreadsReducer({}, { type: "start", key: k, turn: turn(1, "answered") });
    s = askThreadsReducer(s, { type: "start", key: k, turn: turn(2, "answered") });
    s = askThreadsReducer(s, { type: "patch", key: k, id: 2, patch: { changes: "applied" } });
    expect(s[k][0].changes).toBeUndefined();
    expect(s[k][1].changes).toBe("applied");
    expect(threadBusy(s[k])).toBe(false);
    expect(threadBusy(undefined)).toBe(false);
  });
});
