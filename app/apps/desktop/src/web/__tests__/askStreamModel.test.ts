import { describe, expect, it } from "vitest";
import { historyFor, type AskCitation, type AskTurn } from "../askModel";
import { askLine, draftText, streamDone, streamFailed, streamStarted, streamWrote } from "../askStreamModel";
import { threadBusy } from "../askThreads";

const cite = (docId: string, name = docId): AskCitation => ({ docId, title: `Title ${docId}`, relPath: `HR/${name}.md`, revision: "r", approved: false });
const asking = (extra: Partial<AskTurn> = {}): AskTurn => ({ id: 1, question: "Can I work abroad?", state: "asking", ...extra });

describe("a streamed Ask turn (option B, a quiet status line)", () => {
  it("before the sources arrive: no status yet, but Stop is offered", () => {
    expect(askLine(asking())).toEqual({ status: null, title: null, stop: true });
  });

  it("once sources arrive, before the first word: 'reading N pages', the OTHER pages, their names in the tooltip", () => {
    const t = asking({ stream: streamStarted([cite("open", "Remote work"), cite("a", "Working from home"), cite("b", "Travel policy")], "open") });
    expect(askLine(t)).toEqual({ status: "reading 2 pages", title: "Working from home, Travel policy", stop: true });
    expect(askLine(asking({ stream: streamStarted([cite("a", "Leave")], "open") }))).toMatchObject({ status: "reading 1 page" });
    // Only the open page was read.
    expect(askLine(asking({ stream: streamStarted([cite("open", "Remote work")], "open") }))).toEqual({ status: "reading this page", title: null, stop: true });
    // Home: no open page, every page counts.
    expect(askLine(asking({ stream: streamStarted([cite("a"), cite("b"), cite("c")], null) }))).toMatchObject({ status: "reading 3 pages" });
    expect(askLine(asking({ stream: streamStarted([], null) }))).toEqual({ status: "reading", title: null, stop: true });
  });

  it("while text arrives: 'writing' with Stop, the text so far kept", () => {
    let p = streamStarted([cite("a")], null);
    p = streamWrote(p, "You can work ");
    p = streamWrote(p, "abroad");
    expect(p.text).toBe("You can work abroad");
    expect(askLine(asking({ stream: p }))).toEqual({ status: "writing", title: "a", stop: true });
  });

  it("done is today's turn exactly: the reply, no stream left, no status line", () => {
    const reply = { answer: "You can.", model: "m", citations: [cite("a")], suggestions: [] };
    const t: AskTurn = { ...asking({ stream: streamWrote(streamStarted([cite("a")], null), "You c") }), ...streamDone(reply) };
    expect(t.state).toBe("answered");
    expect(t.reply).toBe(reply);
    expect(t.stream).toBeUndefined();
    expect(askLine(t)).toBeNull();
  });

  it("an error event or a broken stream discards the text and fails with today's words", () => {
    const base = asking({ stream: streamWrote(streamStarted([], null), "half an ans") });
    const failed = { ...base, ...streamFailed({ stopped: false, status: 200, code: "ask_provider_error" }) };
    expect(failed).toMatchObject({ state: "failed", error: "Claude couldn't be reached. Try again in a moment." });
    expect(failed.stream).toBeUndefined();
    expect({ ...base, ...streamFailed({ stopped: false, status: 0 }) }).toMatchObject({
      state: "failed",
      error: "Couldn't reach the server. Check your connection.",
    });
    expect(askLine(failed)).toBeNull();
  });

  it("Stop keeps what was written, marked stopped: no chips, no changes, never sent as history", () => {
    const base = asking({ stream: streamWrote(streamStarted([cite("a")], null), "You can work abr") });
    const stopped = { ...base, ...streamFailed({ stopped: true, status: 0 }) };
    expect(stopped.state).toBe("stopped");
    expect(stopped.stream?.text).toBe("You can work abr");
    expect(stopped.reply).toBeUndefined();
    expect(askLine(stopped)).toBeNull();
    expect(threadBusy([stopped])).toBe(false);
    const answered: AskTurn = { id: 0, question: "First?", state: "answered", reply: { answer: "Yes.", model: "m", citations: [] } };
    expect(historyFor([answered, stopped])).toEqual([
      { role: "user", content: "First?" },
      { role: "assistant", content: "Yes." },
    ]);
  });

  it("draws an unfinished [[link or **bold at the end of the draft as nothing until it closes", () => {
    expect(draftText("see [[Working fr")).toBe("see ");
    expect(draftText("see [[Working from home]] and")).toBe("see [[Working from home]] and");
    expect(draftText("up to **20 work")).toBe("up to 20 work");
    expect(draftText("up to **20** days")).toBe("up to **20** days");
    expect(draftText("a [[x]] b **c** d **e")).toBe("a [[x]] b **c** d e");
    expect(draftText("trailing *")).toBe("trailing ");
    expect(draftText("up to **20**")).toBe("up to **20**");
    expect(draftText("up to **20*")).toBe("up to 20");
    expect(draftText("trailing [")).toBe("trailing ");
  });
});
