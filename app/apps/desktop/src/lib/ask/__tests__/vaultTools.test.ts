import type Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { describe, expect, it, vi } from "vitest";
import { askRequestParams, createAnthropicBackend } from "../backend";
import { PROPOSE_TOOL_NAME } from "../prompt";
import { MAX_TOOL_ROUNDS, runVaultTool, type VaultToolHost } from "../vaultTools";

vi.mock("../../ipc", () => ({}));

function host(over: Partial<VaultToolHost> = {}): VaultToolHost {
  return {
    search: async () => [{ path: "Projects/Launch.md", title: "Launch", snippet: "the <mark>beta</mark> opens" }],
    resolve: async (name) => (name === "Launch" || name === "Projects/Launch.md" ? { id: "n1", path: "Projects/Launch.md" } : null),
    read: async () => "# Launch\nBeta opens Monday.",
    backlinks: async () => [{ path: "Daily/2026-10-01.md", title: "2026-10-01" }],
    tasks: async () => [{ path: "Projects/Launch.md", text: "Ship beta", status: "todo", due: "2026-10-09" }],
    recent: async () => [{ path: "Projects/Launch.md", title: "Launch", mtime: 1_790_000_000 }],
    tags: async () => [{ name: "launch", count: 3 }],
    ...over,
  };
}

const request = { mode: "ask" as const, history: [], question: "When does the beta open?", context: { related: [] } };

function msg(content: unknown[], stop: string): BetaMessage {
  return { id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: stop, stop_sequence: null, usage: {} } as unknown as BetaMessage;
}

function fakeClient(replies: BetaMessage[]) {
  const calls: { messages: unknown[]; tools?: { name: string }[] }[] = [];
  const stream = vi.fn((params: { messages: unknown[]; tools?: { name: string }[] }) => {
    calls.push({ messages: [...params.messages], tools: params.tools });
    const reply = replies.shift()!;
    const s = {
      on: () => s,
      finalMessage: async () => reply,
    };
    return s;
  });
  const factory = () => ({ beta: { messages: { stream } } }) as unknown as Pick<Anthropic, "beta">;
  return { calls, factory };
}

describe("vault lookup tools", () => {
  it("search strips highlight markup and reports what it searched", async () => {
    const out = await runVaultTool(host(), "search_notes", { query: "beta" });
    expect(out.isError).toBe(false);
    expect(JSON.parse(out.content)).toEqual([{ path: "Projects/Launch.md", title: "Launch", snippet: "the beta opens" }]);
    expect(out.summary).toBe('searched "beta"');
  });

  it("reads a note by title or [[link]], and says so when there is none", async () => {
    expect(JSON.parse((await runVaultTool(host(), "read_note", { path: "[[Launch]]" })).content)).toMatchObject({ path: "Projects/Launch.md" });
    const missing = await runVaultTool(host(), "read_note", { path: "Nope" });
    expect(missing.isError).toBe(true);
  });

  it("maps open tasks to the index's statuses and drops malformed dates", async () => {
    const tasks = vi.fn(async () => []);
    await runVaultTool(host({ tasks }), "find_tasks", { due_before: "next week", tag: "#launch" });
    expect(tasks).toHaveBeenCalledWith(expect.objectContaining({ statuses: ["todo", "in-progress"], dueBefore: null, tag: "launch" }));
  });

  it("turns a failing read into an error result instead of throwing", async () => {
    const out = await runVaultTool(host({ read: async () => { throw new Error("vault changed"); } }), "read_note", { path: "Launch" });
    expect(out).toMatchObject({ isError: true });
  });

  it("are only offered when a host is wired, alongside propose_edit in Suggest mode", () => {
    expect(askRequestParams(request).tools).toBeUndefined();
    const names = (askRequestParams({ ...request, mode: "suggest" }, { vaultTools: true }).tools ?? []).map((t) => ("name" in t ? t.name : ""));
    expect(names).toContain("search_notes");
    expect(names).toContain(PROPOSE_TOOL_NAME);
  });
});

describe("the answer loop", () => {
  it("runs lookups, feeds the results back and returns the final answer", async () => {
    const { calls, factory } = fakeClient([
      msg([{ type: "tool_use", id: "t1", name: "search_notes", input: { query: "beta" } }], "tool_use"),
      msg([{ type: "text", text: "Monday, per [[Launch]]." }], "end_turn"),
    ]);
    const backend = createAnthropicBackend(async () => "sk", factory, () => host());
    const result = await backend.run(request, () => {});
    expect(result.text).toBe("Monday, per [[Launch]].");
    expect(result.lookups).toEqual(['searched "beta"']);
    expect(calls).toHaveLength(2);
    const followUp = calls[1].messages[calls[1].messages.length - 1] as { role: string; content: { type: string; tool_use_id: string }[] };
    expect(followUp.role).toBe("user");
    expect(followUp.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
  });

  it("stops offering lookups after the round limit, so it has to answer", async () => {
    const lookup = msg([{ type: "tool_use", id: "t", name: "recent_notes", input: {} }], "tool_use");
    const replies = Array.from({ length: MAX_TOOL_ROUNDS }, () => lookup);
    replies.push(msg([{ type: "text", text: "Done." }], "end_turn"));
    const { calls, factory } = fakeClient(replies);
    const result = await createAnthropicBackend(async () => "sk", factory, () => host()).run(request, () => {});
    expect(result.text).toBe("Done.");
    expect(calls).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(calls[calls.length - 1].tools).toBeUndefined();
  });

  it("keeps suggestions made alongside lookups", async () => {
    const { factory } = fakeClient([
      msg([
        { type: "tool_use", id: "t1", name: "read_note", input: { path: "Launch" } },
        { type: "tool_use", id: "t2", name: PROPOSE_TOOL_NAME, input: { title: "t", anchor: "body", replacement: "Body", mode: "replace" } },
      ], "tool_use"),
      msg([{ type: "text", text: "Proposed one fix." }], "end_turn"),
    ]);
    const result = await createAnthropicBackend(async () => "sk", factory, () => host()).run({ ...request, mode: "suggest" }, () => {});
    expect(result.proposals).toHaveLength(1);
    expect(result.text).toBe("Proposed one fix.");
  });
});
