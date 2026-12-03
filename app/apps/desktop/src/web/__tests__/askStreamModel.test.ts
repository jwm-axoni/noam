import { describe, expect, it } from "vitest";
import { historyFor, type AskCitation, type AskTurn } from "../askModel";
import {
  FOLLOW_SLACK_PX,
  answererName,
  askLine,
  draftText,
  followScrollBy,
  landStream,
  readerFollows,
  stillFollowing,
  scrollOnSettle,
  startOverEnabled,
  startOverOffered,
  turnErrorText,
  streamDone,
  streamFailed,
  streamStarted,
  streamWrote,
} from "../askStreamModel";
import { askThreadsReducer, threadBusy, type AskThreads } from "../askThreads";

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
    expect(failed.state).toBe("failed");
    expect(turnErrorText(failed, "Claude")).toBe("Claude couldn't be reached. Try again in a moment.");
    expect(failed.stream).toBeUndefined();
    expect(turnErrorText({ ...base, ...streamFailed({ stopped: false, status: 0 }) }, "Peekaboo")).toBe("Couldn't reach the server. Check your connection.");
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

  it("a turn on this Mac's own tool (the local route) shows no Stop and no status, as before streaming", () => {
    expect(askLine(asking({ local: true, who: "Claude Code" }))).toBeNull();
    expect(askLine(asking({ local: true, who: "Codex", stream: streamWrote(streamStarted([], null), "x") }))).toBeNull();
  });

  it("Start over is offered whenever there is a conversation, also while an answer is written (it stops it)", () => {
    expect(startOverOffered([])).toBe(false);
    expect(startOverOffered([asking()])).toBe(true);
    expect(startOverOffered([{ ...asking(), state: "answered", reply: { answer: "a", model: "m", citations: [] } }])).toBe(true);
  });

  it("whichever of Stop and done lands first wins; a late event never changes a settled turn", () => {
    const reply = { answer: "Done.", model: "m", citations: [] };
    const writing = asking({ stream: streamWrote(streamStarted([], null), "Do") });
    // Stop first, then a late done: stays stopped, with what was written.
    const stopped = landStream(writing, streamFailed({ stopped: true, status: 0 }));
    expect(landStream(stopped, streamDone(reply))).toBe(stopped);
    expect(stopped.state).toBe("stopped");
    // done first, then a late Stop or error: stays answered.
    const answered = landStream(writing, streamDone(reply));
    expect(landStream(answered, streamFailed({ stopped: true, status: 0 }))).toBe(answered);
    expect(landStream(answered, streamFailed({ stopped: false, status: 0 }))).toBe(answered);
    // A late delta after either.
    expect(landStream(answered, { stream: streamWrote(writing.stream!, "ne") })).toBe(answered);
    expect(landStream(stopped, { stream: streamWrote(writing.stream!, "ne") })).toBe(stopped);
  });

  it("a late event for an earlier turn never touches a newer turn in the same conversation", () => {
    const k = "v:d";
    let s: AskThreads = {};
    s = askThreadsReducer(s, { type: "start", key: k, turn: asking({ id: 1 }) });
    s = askThreadsReducer(s, { type: "stream", key: k, id: 1, patch: streamFailed({ stopped: true, status: 0 }) });
    s = askThreadsReducer(s, { type: "start", key: k, turn: asking({ id: 2, question: "Next?" }) });
    const before = s;
    s = askThreadsReducer(s, { type: "stream", key: k, id: 1, patch: streamDone({ answer: "late", model: "m", citations: [] }) });
    expect(s).toBe(before);
    expect(s[k].map((t) => [t.id, t.state])).toEqual([
      [1, "stopped"],
      [2, "asking"],
    ]);
  });

  it("names the answerer with the person's helper name, the default while it loads or failed", () => {
    expect(answererName({}, { name: "Peekaboo", status: "ready" })).toBe("Peekaboo");
    expect(answererName({}, { name: "Ziggy", status: "ready" })).toBe("Ziggy");
    expect(answererName({}, { name: "Ziggy", status: "loading" })).toBe("Peekaboo");
    expect(answererName({}, { name: "Ziggy", status: "failed" })).toBe("Peekaboo");
    expect(answererName({}, { name: "   ", status: "ready" })).toBe("Peekaboo");
    // This Mac's own tool keeps its own name.
    expect(answererName({ local: true, who: "Claude Code" }, { name: "Ziggy", status: "ready" })).toBe("Claude Code");
  });

  it("a failure names the same answerer as the line", () => {
    const t = (code: string): AskTurn => ({ ...asking(), ...streamFailed({ stopped: false, status: 502, code }) });
    expect(turnErrorText(t("ask_provider_error"), "Ziggy")).toBe("Ziggy couldn't be reached. Try again in a moment.");
    expect(turnErrorText(t("ask_refused"), "Ziggy")).toBe("Ziggy declined to answer that.");
  });

  it("a failure keeps no name: its words are put together with the name the person has NOW (#263 review C)", () => {
    const failed: AskTurn = { ...asking(), ...streamFailed({ stopped: false, status: 502, code: "ask_provider_error" }) };
    expect(JSON.stringify(failed)).not.toMatch(/Peekaboo|Claude/);
    // Their prefs were still loading when it failed, then the saved name arrived.
    expect(turnErrorText(failed, "Peekaboo")).toBe("Peekaboo couldn't be reached. Try again in a moment.");
    expect(turnErrorText(failed, "Ziggy")).toBe("Ziggy couldn't be reached. Try again in a moment.");
    // A local turn's own words are kept as they were.
    expect(turnErrorText({ error: "Claude Code isn't installed." }, "Ziggy")).toBe("Claude Code isn't installed.");
  });

  it("follows the text only while the reader is at its end", () => {
    // The end of the text is in view (or just below, within the slack): the reader follows.
    expect(readerFollows({ endBottom: 500, viewBottom: 600 })).toBe(true);
    expect(readerFollows({ endBottom: 600 + FOLLOW_SLACK_PX, viewBottom: 600 })).toBe(true);
    // They scrolled up to read: the end is far below the view.
    expect(readerFollows({ endBottom: 600 + FOLLOW_SLACK_PX + 1, viewBottom: 600 })).toBe(false);
    // New text pushed the end below the view: scroll by exactly what is hidden, only while following.
    expect(followScrollBy({ endBottom: 640, viewBottom: 600, following: true })).toBe(40);
    expect(followScrollBy({ endBottom: 640, viewBottom: 600, following: false })).toBe(0);
    expect(followScrollBy({ endBottom: 580, viewBottom: 600, following: true })).toBe(0);
  });

  it("stops following as soon as the reader moved up, even before their scroll event arrives", () => {
    // New text landed after the reader scrolled up but before the browser told us: the list moved up since our last pass.
    expect(stillFollowing({ following: true, lastTop: 900, nowTop: 500 })).toBe(false);
    expect(stillFollowing({ following: true, lastTop: 900, nowTop: 900 })).toBe(true);
    expect(stillFollowing({ following: true, lastTop: null, nowTop: 0 })).toBe(true);
    expect(stillFollowing({ following: false, lastTop: 500, nowTop: 500 })).toBe(false);
  });

  it("Start over is off while this Mac's own tool answers (it cannot be stopped), on for a server answer being written (#263 review A)", () => {
    expect(startOverEnabled([asking({ local: true, who: "Claude Code" })])).toBe(false);
    expect(startOverEnabled([asking()])).toBe(true);
    expect(startOverEnabled([{ ...asking({ local: true, who: "Claude Code" }), state: "answered", reply: { answer: "a", model: "m", citations: [] } }])).toBe(true);
    expect(startOverEnabled([])).toBe(true);
  });

  it("when the answer settles, the list goes to its end only for a reader who was there (#263 review B)", () => {
    expect(scrollOnSettle({ following: true, lastTop: 900, nowTop: 900 })).toBe(true);
    // They scrolled up while it was written: stay where they are.
    expect(scrollOnSettle({ following: false, lastTop: 900, nowTop: 900 })).toBe(false);
    // They moved up just before done arrived (no scroll event yet): stay too.
    expect(scrollOnSettle({ following: true, lastTop: 900, nowTop: 160 })).toBe(false);
  });
});
