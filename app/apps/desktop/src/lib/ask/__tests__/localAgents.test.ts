import { describe, expect, it, vi } from "vitest";
import type { LocalAgentExit } from "../../ipc";
import { describeAskError } from "../backend";
import {
  agentPrompt,
  agentSystemPrompt,
  createLocalAgentBackend,
  EDITS_OPEN,
  LocalAgentError,
  splitEdits,
  streamFor,
  visibleText,
  type AgentRunner,
} from "../localAgents";

vi.mock("../../ipc", () => ({ runLocalAgent: vi.fn(), cancelLocalAgent: vi.fn() }));

const context = { note: { path: "Launch.md", text: "The beta opens to fifty teams." }, related: [] };
const exit = (e: Partial<LocalAgentExit> = {}): LocalAgentExit => ({ code: 0, cancelled: false, stderr: "", lastMessage: null, ...e });
const j = (v: unknown) => JSON.stringify(v);

describe("prompts", () => {
  it("only suggest mode teaches the edits block", () => {
    expect(agentSystemPrompt("suggest")).toContain(EDITS_OPEN);
    expect(agentSystemPrompt("ask")).not.toContain(EDITS_OPEN);
    expect(agentSystemPrompt("ask")).toContain("no tools");
  });

  it("carries earlier turns, the note and the question in one prompt", () => {
    const p = agentPrompt(
      [
        { role: "user", text: "First?" },
        { role: "assistant", text: "Answer one." },
      ],
      "Second?",
      { context },
    );
    expect(p).toMatch(/<earlier_conversation>[\s\S]*First\?[\s\S]*Answer one\.[\s\S]*<\/earlier_conversation>/);
    expect(p).toContain('<open_note path="Launch.md">');
    expect(p.trimEnd().endsWith("Second?")).toBe(true);
  });
});

describe("edits block", () => {
  it("splits prose from validated proposals and counts the bad ones", () => {
    const raw = `Tightened it.\n${EDITS_OPEN}\n${j([
      { title: "Fewer", anchor: "fifty", replacement: "twenty", mode: "replace" },
      { title: "Bad", anchor: "x", mode: "delete_everything" },
    ])}\n</noam_edits>`;
    const r = splitEdits(raw);
    expect(r.text).toBe("Tightened it.");
    expect(r.proposals).toEqual([{ title: "Fewer", anchor: "fifty", replacement: "twenty", mode: "replace" }]);
    expect(r.rejectedCalls).toBe(1);
  });

  it("tolerates a fenced block and refuses unparseable JSON", () => {
    const fenced = splitEdits(`ok\n${EDITS_OPEN}\n\`\`\`json\n${j([{ title: "t", anchor: "a", replacement: "b", mode: "insert_after" }])}\n\`\`\`\n</noam_edits>`);
    expect(fenced.proposals).toHaveLength(1);
    expect(splitEdits(`ok\n${EDITS_OPEN}\n[{nope`).rejectedCalls).toBe(1);
    expect(splitEdits("no block").proposals).toEqual([]);
  });

  it("hides the block, even half-typed, while streaming", () => {
    expect(visibleText(`Done.\n${EDITS_OPEN}\n[{"ti`)).toBe("Done.");
    expect(visibleText("Done.\n<noam_ed")).toBe("Done.");
    expect(visibleText("a < b")).toBe("a < b");
  });
});

describe("event streams", () => {
  it("Claude Code: text deltas, then the result", () => {
    const s = streamFor("claude");
    expect(s.line("not json")).toBe(false);
    expect(s.line(j({ type: "system", subtype: "init" }))).toBe(false);
    expect(s.line(j({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } }))).toBe(true);
    s.line(j({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } }));
    expect(s.text()).toBe("Hello");
    s.line(j({ type: "result", is_error: false, result: "Hello." }));
    expect(s.text()).toBe("Hello.");
    const bad = streamFor("claude");
    bad.line(j({ type: "result", is_error: true, result: "Invalid API key · Please run /login" }));
    expect(bad.error()).toBe("Invalid API key · Please run /login");
  });

  it("Codex: agent messages; reconnect noise only matters without an answer", () => {
    const s = streamFor("codex");
    s.line(j({ type: "thread.started" }));
    s.line(j({ type: "error", message: "Reconnecting... 1/5" }));
    expect(s.error()).toBe("Reconnecting... 1/5");
    expect(s.line(j({ type: "item.completed", item: { type: "agent_message", text: "Hi there" } }))).toBe(true);
    expect(s.text()).toBe("Hi there");
    expect(s.error()).toBeNull();
    const failed = streamFor("codex");
    failed.line(j({ type: "turn.failed", error: { message: "Not logged in" } }));
    expect(failed.error()).toBe("Not logged in");
  });

  it("Pi: whole partial messages, and its error stop", () => {
    const s = streamFor("pi");
    s.line(j({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Q" }] } }));
    expect(s.text()).toBe("");
    s.line(j({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "Par" }] } }));
    s.line(j({ type: "message_update", message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "Partial" }] } }));
    expect(s.text()).toBe("Partial");
    const bad = streamFor("pi");
    bad.line(j({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "No API key for anthropic" } }));
    expect(bad.error()).toBe("No API key for anthropic");
  });
});

describe("createLocalAgentBackend", () => {
  const lines = (...ls: unknown[]) => ls.map((l) => j(l));

  it("streams visible text and turns the edits block into proposals", async () => {
    const reply = `One change.\n${EDITS_OPEN}\n${j([{ title: "Fewer", anchor: "fifty", replacement: "twenty", mode: "replace" }])}\n</noam_edits>`;
    const runner = vi.fn<AgentRunner>(async (_id, agent, system, prompt, onLine) => {
      expect(agent).toBe("claude");
      expect(system).toContain(EDITS_OPEN);
      expect(prompt).toContain("Tighten");
      for (const l of lines(
        { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: reply } } },
        { type: "result", is_error: false, result: reply },
      ))
        onLine(l);
      return exit();
    });
    const snapshots: string[] = [];
    const r = await createLocalAgentBackend("claude", runner).run({ mode: "suggest", history: [], question: "Tighten", context }, (t) => snapshots.push(t));
    expect(snapshots.every((t) => !t.includes(EDITS_OPEN))).toBe(true);
    expect(r.text).toBe("One change.");
    expect(r.proposals).toHaveLength(1);
  });

  it("ask mode drops any block the agent wrote anyway", async () => {
    const runner: AgentRunner = async () => exit({ lastMessage: `Sure.\n${EDITS_OPEN}\n${j([{ title: "t", anchor: "a", replacement: "b", mode: "replace" }])}` });
    const r = await createLocalAgentBackend("codex", runner).run({ mode: "ask", history: [], question: "Q", context }, () => {});
    expect(r).toMatchObject({ text: "Sure.", proposals: [], rejectedCalls: 0 });
  });

  it("an empty run fails with the CLI's reason and a sign-in hint", async () => {
    const runner: AgentRunner = async () => exit({ code: 1, stderr: "\u001b[31mError: not authenticated\u001b[0m\n" });
    const err = await createLocalAgentBackend("codex", runner)
      .run({ mode: "ask", history: [], question: "Q", context }, () => {})
      .catch((e) => e);
    expect(err).toBeInstanceOf(LocalAgentError);
    expect(describeAskError(err)).toBe("Codex said: Error: not authenticated If it isn't signed in, run `codex login` in a terminal once.");
  });

  it("Stop cancels the run and reads as stopped", async () => {
    const cancel = vi.fn(async () => {});
    const ctrl = new AbortController();
    const runner: AgentRunner = async () => {
      ctrl.abort();
      return exit({ cancelled: true, code: null });
    };
    const err = await createLocalAgentBackend("pi", runner, cancel)
      .run({ mode: "ask", history: [], question: "Q", context, signal: ctrl.signal }, () => {})
      .catch((e) => e);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(describeAskError(err)).toBe("Stopped.");
  });
});
