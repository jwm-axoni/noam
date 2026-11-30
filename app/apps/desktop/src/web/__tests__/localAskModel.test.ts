import { describe, expect, it } from "vitest";
import {
  askFootText,
  askWithNote,
  askWithOptions,
  askWithShown,
  localAskError,
  localAskRoute,
  localAskStatus,
  localReply,
  parseAskWith,
  proposalEdit,
  runLocalAsk,
} from "../localAskModel";
import { LocalAgentError } from "../../lib/ask/localAgents";
import type { AskBackend, AskRequest } from "../../lib/ask/backend";
import { planAskEdits } from "../askModel";
import { sha256Text } from "../../lib/workflows/packages/bytes";

describe("the stored choice", () => {
  it("reads back only the two CLIs, anything else is the company's Claude", () => {
    expect(parseAskWith("claude")).toBe("claude");
    expect(parseAskWith("codex")).toBe("codex");
    expect(parseAskWith("pi")).toBe("company");
    expect(parseAskWith(null)).toBe("company");
  });
});

describe("localAskRoute", () => {
  it("is the company's Claude unless a CLI is chosen, allowed and installed", () => {
    expect(localAskRoute({ choice: "company", ownToolsAllowed: true, installed: ["claude"] })).toEqual({ kind: "company" });
    expect(localAskRoute({ choice: "claude", ownToolsAllowed: true, installed: ["claude"] })).toEqual({ kind: "local", agent: "claude" });
    expect(localAskRoute({ choice: "codex", ownToolsAllowed: true, installed: ["claude"] })).toEqual({ kind: "company" });
  });
  it("follows the workspace's company-only policy over the person's choice", () => {
    expect(localAskRoute({ choice: "claude", ownToolsAllowed: false, installed: ["claude"] })).toEqual({ kind: "company" });
    expect(localAskRoute({ choice: "claude", ownToolsAllowed: false, installed: null })).toEqual({ kind: "company" });
  });
  it("waits while the policy or the CLIs are still loading, so nothing goes to the wrong AI", () => {
    expect(localAskRoute({ choice: "claude", ownToolsAllowed: null, installed: ["claude"] })).toEqual({ kind: "pending" });
    expect(localAskRoute({ choice: "claude", ownToolsAllowed: true, installed: null })).toEqual({ kind: "pending" });
  });
});

describe("the card", () => {
  it("switches the CLIs off under company AI only, and a missing one off by itself", () => {
    const locked = askWithOptions({ ownToolsAllowed: false, installed: ["claude", "codex"] });
    expect(locked.map((o) => o.disabled)).toEqual([false, true, true]);
    expect(locked[1].why).toMatch(/company AI only/);
    const missing = askWithOptions({ ownToolsAllowed: true, installed: ["claude"] });
    expect(missing.map((o) => o.disabled)).toEqual([false, false, true]);
    expect(missing[2].why).toMatch(/isn't installed/);
  });
  it("marks the company's Claude when the saved choice cannot be used", () => {
    expect(askWithShown({ choice: "codex", ownToolsAllowed: true, installed: ["claude"] })).toBe("company");
    expect(askWithShown({ choice: "claude", ownToolsAllowed: false, installed: ["claude"] })).toBe("company");
    expect(askWithShown({ choice: "claude", ownToolsAllowed: true, installed: ["claude"] })).toBe("claude");
  });
  it("says why in plain words", () => {
    expect(askWithNote({ choice: "claude", ownToolsAllowed: false, installed: [] }, "Acme")).toBe(
      "Acme uses company AI only, so Ask uses the company's Claude.",
    );
    expect(askWithNote({ choice: "codex", ownToolsAllowed: true, installed: [] }, "Acme")).toMatch(/Codex isn't installed on this Mac/);
    expect(askWithNote({ choice: "claude", ownToolsAllowed: true, installed: ["claude"] }, "Acme")).toBeNull();
  });
});

describe("localReply", () => {
  const text = "# Leave\n\nAsk your manager first.\nThen book it.\n";
  it("turns proposals into the web's edits, an empty replacement into a delete", () => {
    expect(proposalEdit({ title: "t", anchor: "a", replacement: "b", mode: "replace" })).toEqual({ type: "replace", find: "a", replace: "b" });
    expect(proposalEdit({ title: "t", anchor: "a", replacement: "", mode: "replace" })).toEqual({ type: "delete", find: "a" });
    expect(proposalEdit({ title: "t", anchor: "a", replacement: "\nc", mode: "insert_after" })).toEqual({ type: "insert_after", anchor: "a", text: "\nc" });
  });
  it("keeps only proposals that still plan, in order, so Apply sees what was shown", () => {
    const reply = localReply({
      agent: "claude",
      text: "Tightened it.",
      docId: "d1",
      noteText: text,
      revision: "r1",
      proposals: [
        { title: "Clearer", anchor: "Ask your manager first.", replacement: "Ask your manager.", mode: "replace" },
        { title: "Gone", anchor: "not in the note", replacement: "x", mode: "replace" },
        // Its anchor was consumed by the first one.
        { title: "Again", anchor: "Ask your manager first.", replacement: "y", mode: "replace" },
        { title: "Add", anchor: "Then book it.", replacement: "\nTell the team.", mode: "insert_after" },
      ],
    });
    expect(reply.model).toBe("Claude Code");
    expect(reply.citations).toEqual([]);
    expect(reply.suggestions?.map((s) => s.description)).toEqual(["Clearer", "Add"]);
    expect(reply.suggestions?.every((s) => s.docId === "d1" && s.revision === "r1")).toBe(true);
    expect(planAskEdits(text, reply.suggestions!.map((s) => s.edit))).not.toBeNull();
  });
  it("leaves suggestions out when there are none", () => {
    expect(localReply({ agent: "codex", text: "No change.", docId: "d", noteText: text, revision: "r", proposals: [] })).not.toHaveProperty("suggestions");
  });
});

describe("runLocalAsk", () => {
  it("sends the open note, selection and earlier turns, and signs suggestions with the note's sha256", async () => {
    let seen: AskRequest | null = null;
    const backend: AskBackend = {
      async run(request) {
        seen = request;
        return { text: "Done.", proposals: [{ title: "Fix", anchor: "teh", replacement: "the", mode: "replace" }], rejectedCalls: 0, stopReason: "end_turn" };
      },
    };
    const note = { docId: "d9", path: "HR/Leave.md", text: "Read teh policy." };
    const reply = await runLocalAsk({ agent: "codex", backend }, note, {
      question: "Fix spelling",
      selection: "teh",
      history: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello" },
      ],
    });
    expect(seen!.mode).toBe("suggest");
    expect(seen!.context).toEqual({ note: { path: "HR/Leave.md", text: "Read teh policy." }, selection: "teh", related: [] });
    expect(seen!.history).toEqual([
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello" },
    ]);
    expect(reply.answer).toBe("Done.");
    expect(reply.suggestions?.[0].revision).toBe(await sha256Text(note.text));
  });
  it("puts a CLI's own failure in its words, anything else in one line", () => {
    expect(localAskError("claude", new LocalAgentError("Claude Code said: not signed in."))).toBe("Claude Code said: not signed in.");
    expect(localAskError("codex", new Error("boom"))).toBe("Something went wrong asking Codex on this Mac.");
  });
});

describe("askFootText", () => {
  it("says where the answer runs", () => {
    expect(askFootText(localAskStatus("claude"), "Acme")).toBe("Claude Code · runs on this Mac");
    expect(askFootText({ configured: true, allowed: true, model: "claude-sonnet-5-5" }, "Acme")).toBe("claude-sonnet-5-5 · runs through Acme's server");
  });
});

describe("a stalled CLI", () => {
  it("gives up after the deadline in plain words, so the thread is free again", async () => {
    const backend: AskBackend = { run: () => new Promise(() => {}) };
    const err = await runLocalAsk({ agent: "claude", backend }, { docId: "d", path: "a.md", text: "x" }, { question: "q", history: [] }, 10).catch((e: unknown) => e);
    expect(localAskError("claude", err)).toMatch(/didn't answer within five minutes/);
  });
});

describe("the deadline and a published page", () => {
  it("cancels the run when it gives up, and drops suggestions when only answers are wanted", async () => {
    let signal: AbortSignal | undefined;
    const hang: AskBackend = { run: (r) => ((signal = r.signal), new Promise(() => {})) };
    await runLocalAsk({ agent: "codex", backend: hang }, { docId: "d", path: "a.md", text: "x" }, { question: "q", history: [] }, 10).catch(() => {});
    expect(signal?.aborted).toBe(true);
    const edits: AskBackend = { run: async () => ({ text: "ok", proposals: [{ title: "t", anchor: "x", replacement: "y", mode: "replace" }], rejectedCalls: 0, stopReason: null }) };
    const reply = await runLocalAsk({ agent: "codex", backend: edits }, { docId: "d", path: "a.md", text: "x" }, { question: "q", history: [] }, undefined, true);
    expect(reply).not.toHaveProperty("suggestions");
  });
});
