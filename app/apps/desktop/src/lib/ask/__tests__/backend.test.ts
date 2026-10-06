import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { describe, expect, it, vi } from "vitest";
import {
  ASK_FALLBACK_BETA,
  ASK_MODEL,
  AskKeyMissingError,
  askRequestParams,
  createAnthropicBackend,
  describeAskError,
  readResult,
} from "../backend";
import { PROPOSE_TOOL_NAME } from "../prompt";

const request = {
  history: [],
  question: "Tighten the intro",
  context: { note: { path: "n.md", text: "body" }, related: [] },
};

function message(content: unknown[], stop_reason = "end_turn"): BetaMessage {
  return { content, stop_reason } as unknown as BetaMessage;
}

describe("askRequestParams", () => {
  it("ask mode sends no tools", () => {
    const p = askRequestParams({ ...request, mode: "ask" });
    expect(p.model).toBe(ASK_MODEL);
    expect(p.tools).toBeUndefined();
    expect(p.fallbacks).toBe("default");
    expect(p.betas).toEqual([ASK_FALLBACK_BETA]);
    expect(p.messages[p.messages.length - 1]?.role).toBe("user");
  });

  it("suggest mode offers only the proposal tool, never forced", () => {
    const p = askRequestParams({ ...request, mode: "suggest" });
    expect(p.tools?.map((t) => ("name" in t ? t.name : null))).toEqual([PROPOSE_TOOL_NAME]);
    expect(p.tool_choice).toEqual({ type: "auto" });
  });
});

describe("readResult", () => {
  it("collects text and validated proposals, counting malformed calls", () => {
    const r = readResult(
      message(
        [
          { type: "text", text: "Here is a tighter intro. " },
          { type: "tool_use", id: "1", name: PROPOSE_TOOL_NAME, input: { title: "t", anchor: "a", replacement: "b", mode: "replace" } },
          { type: "tool_use", id: "2", name: PROPOSE_TOOL_NAME, input: { title: "t" } },
          { type: "tool_use", id: "3", name: "something_else", input: {} },
        ],
        "tool_use",
      ),
    );
    expect(r.text).toBe("Here is a tighter intro.");
    expect(r.proposals).toHaveLength(1);
    expect(r.rejectedCalls).toBe(1);
    expect(r.stopReason).toBe("tool_use");
  });

  it("collects vault actions and refuses unsafe paths", () => {
    const r = readResult(
      message([
        { type: "tool_use", id: "1", name: "create_folder", input: { title: "t", parent: "", name: "Meetings" } },
        { type: "tool_use", id: "2", name: "move_path", input: { title: "t", from: "a.md", to: "../outside.md" } },
        { type: "tool_use", id: "3", name: "edit_note", input: { title: "t", path: "x.md", anchor: "a", replacement: "b", mode: "replace" } },
      ]),
    );
    expect(r.actions?.map((a) => a.kind)).toEqual(["create_folder", "edit_note"]);
    expect(r.rejectedCalls).toBe(1);
  });

  it("drops tool calls from a response cut off by max_tokens", () => {
    const r = readResult(
      message([{ type: "tool_use", id: "1", name: PROPOSE_TOOL_NAME, input: { title: "t", anchor: "a", replacement: "b", mode: "replace" } }], "max_tokens"),
    );
    expect(r.proposals).toHaveLength(0);
    expect(r.rejectedCalls).toBe(1);
  });
});

describe("createAnthropicBackend", () => {
  it("refuses to call without a key", async () => {
    const factory = vi.fn();
    const backend = createAnthropicBackend(async () => null, factory);
    await expect(backend.run({ ...request, mode: "ask" }, () => {})).rejects.toBeInstanceOf(AskKeyMissingError);
    expect(factory).not.toHaveBeenCalled();
  });

  it("streams text snapshots and returns the parsed final message", async () => {
    let textListener: ((d: string, s: string) => void) | null = null;
    const stream = {
      on: vi.fn((event: string, cb: (d: string, s: string) => void) => {
        if (event === "text") textListener = cb;
        return stream;
      }),
      finalMessage: vi.fn(async () => {
        textListener?.("Hel", "Hel");
        textListener?.("lo", "Hello");
        return message([{ type: "text", text: "Hello" }]);
      }),
    };
    const streamFn = vi.fn(() => stream);
    const factory = vi.fn(() => ({ beta: { messages: { stream: streamFn } } }) as unknown as Pick<Anthropic, "beta">);
    const snapshots: string[] = [];
    const backend = createAnthropicBackend(async () => "sk-test", factory);
    const result = await backend.run({ ...request, mode: "ask" }, (s) => snapshots.push(s));
    expect(factory).toHaveBeenCalledWith("sk-test");
    expect(snapshots).toEqual(["Hel", "Hello"]);
    expect(result.text).toBe("Hello");
    const [params] = streamFn.mock.calls[0] as unknown as [{ model: string }];
    expect(params.model).toBe(ASK_MODEL);
  });
});

describe("describeAskError", () => {
  it("names the common failures in plain words and never echoes details", () => {
    expect(describeAskError(new AskKeyMissingError())).toMatch(/No Claude API key/);
    expect(describeAskError(new Anthropic.APIConnectionError({ message: "x" }))).toMatch(/Couldn't reach Claude/);
    expect(describeAskError(new Error("sk-ant-secret"))).not.toContain("sk-ant");
  });
});
