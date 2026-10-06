import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AskBackend, AskResult } from "../backend";
import { AskKeyMissingError } from "../backend";
import { pickRelated, rankHits, searchTermsFor } from "../context";
import { ask, historyOf } from "../session";
import { STALE_TEXT, UNAVAILABLE_TEXT, pendingFor, useAskStore } from "../store";

vi.mock("../../ipc", () => ({}));
vi.mock("../../../store", () => ({ useStore: { getState: () => ({}) } }));

const NOTE = "The beta opens to fifty teams.\n- Pricing\n";

function fakeBackend(result: Partial<AskResult>, snapshots: string[] = []): AskBackend {
  return {
    run: vi.fn(async (_req, onText) => {
      for (const s of snapshots) onText(s);
      return { text: "", proposals: [], rejectedCalls: 0, stopReason: "end_turn", ...result };
    }),
  };
}

function deps(backend: AskBackend, text = NOTE) {
  return {
    backend,
    gatherContext: async () => ({ note: { path: "n.md", text }, related: [{ path: "r.md", text: "r" }] }),
    liveNote: () => ({ docId: "doc-1", text }),
  };
}

beforeEach(() => {
  useAskStore.getState().reset();
  useAskStore.getState().bindEditor(null);
  useAskStore.setState({ mode: "ask", draft: "" });
});

describe("ask()", () => {
  it("streams into an assistant turn and records how much it read", async () => {
    await ask("What is this?", "ask", deps(fakeBackend({ text: "An answer." }, ["An", "An answer."])));
    const turns = useAskStore.getState().turns;
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(turns[1]).toMatchObject({ text: "An answer.", status: "done", readCount: 2, question: "What is this?" });
    expect(useAskStore.getState().busy).toBe(false);
  });

  it("turns tool calls into pending proposals for the open note and explains skipped ones", async () => {
    const backend = fakeBackend({
      text: "Two changes.",
      proposals: [
        { title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" },
        { title: "Ghost", anchor: "not in the note", replacement: "x", mode: "replace" },
      ],
      rejectedCalls: 1,
    });
    await ask("Tighten", "suggest", deps(backend));
    const { proposals, turns } = useAskStore.getState();
    expect(proposals).toHaveLength(1);
    expect(pendingFor(proposals, "doc-1")).toHaveLength(1);
    expect(pendingFor(proposals, "other-doc")).toHaveLength(0);
    expect(turns[1].proposalIds).toEqual([proposals[0].id]);
    expect(turns[1].dropped).toEqual([
      '"Ghost" was skipped: the text it targets isn\'t in the note.',
      "1 malformed suggestion was skipped.",
    ]);
  });

  it("resolves proposals against the note as it is when the answer lands", async () => {
    let text = NOTE;
    const backend: AskBackend = {
      run: async () => {
        text = `New first line\n${text}`; // a teammate typed while Claude was answering
        return { text: "", proposals: [{ title: "t", anchor: "fifty", replacement: "twenty", mode: "replace" }], rejectedCalls: 0, stopReason: "tool_use" };
      },
    };
    await ask("Tighten", "suggest", { ...deps(backend), liveNote: () => ({ docId: "doc-1", text }) });
    const [p] = useAskStore.getState().proposals;
    expect(text.slice(p.from, p.to)).toBe("fifty");
  });

  it("never resolves proposals against a different note opened while Claude was answering", async () => {
    let open = { docId: "doc-a", text: NOTE };
    const backend: AskBackend = {
      run: async () => {
        open = { docId: "doc-b", text: NOTE }; // same anchor text, different note
        return { text: "", proposals: [{ title: "Fewer", anchor: "fifty", replacement: "twenty", mode: "replace" }], rejectedCalls: 0, stopReason: "tool_use" };
      },
    };
    await ask("Tighten", "suggest", { ...deps(backend), liveNote: () => open });
    expect(useAskStore.getState().proposals).toHaveLength(0);
    expect(useAskStore.getState().turns[1].dropped).toEqual(['"Fewer" was skipped: it was written for a note that is no longer open.']);
  });

  it("drops an answer that lands after the chat was reset (Clear chat or another vault)", async () => {
    const backend: AskBackend = {
      run: async () => {
        useAskStore.getState().reset();
        return { text: "old vault answer", proposals: [{ title: "t", anchor: "fifty", replacement: "twenty", mode: "replace" }], rejectedCalls: 0, stopReason: "tool_use" };
      },
    };
    await ask("Tighten", "suggest", deps(backend));
    expect(useAskStore.getState().turns).toEqual([]);
    expect(useAskStore.getState().proposals).toEqual([]);
    expect(useAskStore.getState().busy).toBe(false);
  });

  it("reports a failure on the turn instead of throwing", async () => {
    const backend: AskBackend = { run: async () => { throw new AskKeyMissingError(); } };
    await ask("Hi", "ask", deps(backend));
    expect(useAskStore.getState().turns[1]).toMatchObject({ status: "error", text: "No Claude API key is set on this device." });
    expect(useAskStore.getState().busy).toBe(false);
  });

  it("says so when Claude declines or the answer is cut off", async () => {
    await ask("Hi", "ask", deps(fakeBackend({ stopReason: "refusal" })));
    expect(useAskStore.getState().turns[1].text).toBe("Claude declined to answer this one.");
    useAskStore.getState().reset();
    await ask("Hi", "ask", deps(fakeBackend({ text: "Part", stopReason: "max_tokens" })));
    expect(useAskStore.getState().turns[1].text).toBe("Part\n\n(The answer was cut off.)");
  });

  it("ignores blank questions and questions asked while busy", async () => {
    const backend = fakeBackend({ text: "x" });
    await ask("   ", "ask", deps(backend));
    useAskStore.getState().setBusy(true);
    await ask("real", "ask", deps(backend));
    expect(backend.run).not.toHaveBeenCalled();
  });

  it("sends earlier finished turns as history", async () => {
    const backend = fakeBackend({ text: "second answer" });
    await ask("first", "ask", deps(fakeBackend({ text: "first answer" })));
    await ask("second", "ask", deps(backend));
    const [req] = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(req.history).toEqual([
      { role: "user", text: "first" },
      { role: "assistant", text: "first answer" },
    ]);
  });
});

describe("resetForVault", () => {
  it("clears the conversation, the proposals and the unsent draft", async () => {
    await ask("first", "suggest", deps(fakeBackend({ text: "a", proposals: [{ title: "t", anchor: "fifty", replacement: "twenty", mode: "replace" }] })));
    useAskStore.getState().setDraft("text quoting the old vault");
    const before = useAskStore.getState().generation;
    useAskStore.getState().resetForVault();
    const s = useAskStore.getState();
    expect(s.turns).toEqual([]);
    expect(s.proposals).toEqual([]);
    expect(s.draft).toBe("");
    expect(s.generation).toBe(before + 1);
  });
});

describe("historyOf", () => {
  it("leaves out a question whose answer failed, so it is not asked again", async () => {
    await ask("first", "ask", deps({ run: async () => { throw new Error("boom"); } }));
    const backend = fakeBackend({ text: "second answer" });
    await ask("second", "ask", deps(backend));
    const [req] = (backend.run as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(req.history).toEqual([]);
    expect(req.question).toBe("second");
  });

  it("drops the oldest whole exchanges once history passes its budget", () => {
    const t = (role: "user" | "assistant", text: string) => ({ id: Math.random().toString(), role, text, status: "done" as const });
    const turns = [t("user", "q1"), t("assistant", "a".repeat(50)), t("user", "q2"), t("assistant", "b".repeat(50)), t("user", "q3"), t("assistant", "c")];
    expect(historyOf(turns, 60).map((x) => x.text)).toEqual(["q2", "b".repeat(50), "q3", "c"]);
    expect(historyOf(turns, 10).map((x) => x.text)).toEqual(["q3", "c"]);
  });

  it("keeps a proposals-only answer as a short placeholder", () => {
    const t = (role: "user" | "assistant", text: string, status: "done" | "error" = "done", proposalIds?: string[]) =>
      ({ id: Math.random().toString(), role, text, status, proposalIds });
    expect(
      historyOf([t("user", "a"), t("assistant", "", "done", ["p1", "p2"]), t("user", "b"), t("assistant", "x", "error"), t("user", "c")]),
    ).toEqual([
      { role: "user", text: "a" },
      { role: "assistant", text: "(Proposed 2 changes.)" },
    ]);
  });
});

describe("accept / reject", () => {
  async function seed() {
    await ask("Tighten", "suggest", deps(fakeBackend({ proposals: [{ title: "t", anchor: "fifty", replacement: "twenty", mode: "replace" }] })));
    return useAskStore.getState().proposals[0];
  }

  it("an applied accept settles the proposal", async () => {
    const p = await seed();
    const applier = vi.fn(() => "applied" as const);
    useAskStore.getState().bindEditor({ applier, revealer: () => true });
    expect(useAskStore.getState().accept(p.id)).toBe("applied");
    expect(applier).toHaveBeenCalledWith(expect.objectContaining({ id: p.id }));
    expect(useAskStore.getState().proposals[0].state).toBe("accepted");
    // Deciding twice is a no-op.
    expect(useAskStore.getState().accept(p.id)).toBeNull();
  });

  it("a stale accept is settled as not applied, with a reason", async () => {
    const p = await seed();
    useAskStore.getState().bindEditor({ applier: () => "stale", revealer: () => false });
    useAskStore.getState().accept(p.id);
    expect(useAskStore.getState().proposals[0]).toMatchObject({ state: "rejected", staleReason: STALE_TEXT });
    expect(useAskStore.getState().notice).toBe(STALE_TEXT);
  });

  it("with no editor for the note, the proposal stays pending and the panel says why", async () => {
    const p = await seed();
    const before = useAskStore.getState().proposals;
    expect(useAskStore.getState().accept(p.id)).toBe("unavailable");
    expect(useAskStore.getState().proposals[0].state).toBe("pending");
    expect(useAskStore.getState().proposals).not.toBe(before); // surfaces reload
    expect(useAskStore.getState().notice).toBe(UNAVAILABLE_TEXT);
  });

  it("reject never touches the editor", async () => {
    const p = await seed();
    const applier = vi.fn(() => "applied" as const);
    useAskStore.getState().bindEditor({ applier, revealer: () => true });
    useAskStore.getState().reject(p.id);
    expect(applier).not.toHaveBeenCalled();
    expect(useAskStore.getState().proposals[0].state).toBe("rejected");
  });

  const TWO = [
    { title: "a", anchor: "fifty", replacement: "twenty", mode: "replace" as const },
    { title: "b", anchor: "Pricing", replacement: "Cost", mode: "replace" as const },
  ];

  it("Accept all applies every pending suggestion, in order", async () => {
    const applier = vi.fn(() => "applied" as const);
    useAskStore.getState().bindEditor({ applier, revealer: () => true });
    await ask("Tighten", "suggest", deps(fakeBackend({ proposals: TWO })));
    const ids = useAskStore.getState().proposals.map((p) => p.id);
    useAskStore.getState().acceptAll(ids);
    expect((applier.mock.calls as unknown as [{ title: string }][]).map(([p]) => p.title)).toEqual(["a", "b"]);
    expect(useAskStore.getState().proposals.every((p) => p.state === "accepted")).toBe(true);
  });

  it("auto-apply accepts suggestions as they arrive, and only when switched on", async () => {
    const applier = vi.fn(() => "applied" as const);
    useAskStore.getState().bindEditor({ applier, revealer: () => true });
    useAskStore.setState({ autoApply: false });
    await ask("Tighten", "suggest", deps(fakeBackend({ proposals: TWO })));
    expect(applier).not.toHaveBeenCalled();

    useAskStore.getState().reset();
    useAskStore.setState({ autoApply: true });
    await ask("Tighten", "suggest", deps(fakeBackend({ proposals: TWO })));
    expect(applier).toHaveBeenCalledTimes(2);
    expect(useAskStore.getState().proposals.every((p) => p.state === "accepted")).toBe(true);
    useAskStore.setState({ autoApply: false });
  });

  it("keeps vault actions as pending rows, and turns an edit of the open note into a suggestion", async () => {
    const runner = vi.fn(async () => null);
    useAskStore.getState().setActionRunner(runner);
    const backend = fakeBackend({
      actions: [
        { kind: "create_folder", title: "Folder", parent: "", name: "Meetings" },
        { kind: "edit_note", title: "Open note", path: "n.md", anchor: "fifty", replacement: "twenty", mode: "replace" },
        { kind: "edit_note", title: "Other note", path: "other.md", anchor: "a", replacement: "b", mode: "replace" },
      ],
    });
    await ask("Organize", "suggest", deps(backend));
    const { proposals, actions, turns } = useAskStore.getState();
    expect(proposals.map((p) => p.title)).toEqual(["Open note"]);
    expect(actions.map((a) => [a.title, a.state])).toEqual([["Folder", "pending"], ["Other note", "pending"]]);
    expect(turns[1].actionIds).toEqual(actions.map((a) => a.id));
    expect(runner).not.toHaveBeenCalled();

    await useAskStore.getState().acceptAll(actions.map((a) => a.id));
    expect(runner.mock.calls.map((c) => (c as unknown as [{ title: string }])[0].title)).toEqual(["Folder", "Other note"]);
    expect(useAskStore.getState().actions.every((a) => a.state === "accepted")).toBe(true);
  });

  it("reports a failed action and leaves it pending; auto-apply runs actions too", async () => {
    useAskStore.getState().setActionRunner(async () => "Something with that name already exists.");
    useAskStore.setState({ autoApply: true });
    await ask("Organize", "suggest", deps(fakeBackend({ actions: [{ kind: "create_folder", title: "F", parent: "", name: "M" }] })));
    expect(useAskStore.getState().actions[0]).toMatchObject({ state: "pending", error: "Something with that name already exists." });
    useAskStore.setState({ autoApply: false });
  });
});

describe("related-note selection", () => {
  it("prefers backlinks, skips the open note, duplicates and non-markdown", () => {
    expect(
      pickRelated(
        "open.md",
        [{ path: "a.md" }, { path: "open.md" }, { path: "pic.png" }],
        [{ path: "a.md" }, { path: "b.md" }, { path: "c.md" }],
        3,
      ),
    ).toEqual(["a.md", "b.md", "c.md"]);
  });

  it("searches the longest distinct words and ranks notes hit by more of them", () => {
    expect(searchTermsFor("Which questions about pricing, pricing and rollout?")).toEqual(["questions", "pricing", "rollout"]);
    expect(rankHits([[{ path: "x" }, { path: "y" }], [{ path: "y" }]])).toEqual([{ path: "y" }, { path: "x" }]);
  });
});
