// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelBodyProps } from "../../layout/panelRegistry";
import type { AskResult } from "../../lib/ask/backend";
import { useAskStore } from "../../lib/ask/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  key: null as string | null,
  agents: [] as { id: string; name: string; path: string; version: string | null }[],
  detect: vi.fn(),
  agentRun: vi.fn(),
  deleteFails: false,
  setKey: vi.fn(),
  run: vi.fn(),
  live: { docId: "doc-1", path: "Launch.md", text: "The beta opens to fifty teams.\n", selection: "", caret: 4 },
}));

vi.mock("../../lib/ipc", () => ({
  keychainGet: vi.fn(async () => h.key),
  keychainSet: vi.fn(async (_k: string, v: string) => {
    h.setKey(v);
    h.key = v;
  }),
  keychainDelete: vi.fn(async () => {
    if (h.deleteFails) throw new Error("keychain locked");
    h.key = null;
  }),
  resolveWikilink: vi.fn(async (name: string) => ({ id: "x", path: `${name}.md` })),
  detectLocalAgents: vi.fn(async (refresh: boolean) => {
    h.detect(refresh);
    return h.agents;
  }),
}));
vi.mock("../../lib/ask/context", () => ({
  gatherAskContext: vi.fn(async () => ({ note: { path: h.live.path, text: h.live.text }, related: [] })),
  liveEditorNote: () => h.live,
  watchVaultForAsk: vi.fn(),
  createVaultToolHost: vi.fn(),
}));
vi.mock("../../lib/ask/actionHost", () => ({ createActionHost: vi.fn() }));
vi.mock("../../lib/ask/backend", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/ask/backend")>();
  return { ...real, createAnthropicBackend: () => ({ run: h.run }) };
});
vi.mock("../../lib/ask/localAgents", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/ask/localAgents")>();
  return { ...real, createLocalAgentBackend: (id: string) => ({ run: (...a: unknown[]) => h.agentRun(id, ...a) }) };
});

const { AskPanel, STARTERS } = await import("./AskPanel");

const onOpenNote = vi.fn();
const props: PanelBodyProps = {
  instanceId: "ask-1", vaultKey: "v", vaultEpoch: 0, activeNotePath: "Launch.md",
  visible: true, compact: false, onOpenNote, onRequestClose: () => {},
};

let container: HTMLDivElement;
let root: Root;

const result = (r: Partial<AskResult>): AskResult => ({ text: "", proposals: [], rejectedCalls: 0, stopReason: "end_turn", ...r });

async function render() {
  await act(async () => root.render(createElement(AskPanel, props)));
  await act(async () => {}); // the keychain read resolves
}

function setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label) as HTMLButtonElement;

beforeEach(() => {
  h.key = "sk-test";
  h.agents = [];
  h.detect.mockReset();
  h.agentRun.mockReset();
  localStorage.clear();
  h.run.mockReset();
  h.setKey.mockReset();
  useAskStore.getState().reset();
  useAskStore.getState().bindEditor(null);
  useAskStore.setState({ mode: "ask", draft: "" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe("AskPanel", () => {
  it("without a key, asks for one and stores it in the keychain", async () => {
    h.key = null;
    await render();
    expect(container.textContent).toContain("Use an Anthropic API key");
    expect(container.textContent).toContain("never to your Noam server");
    const input = container.querySelector<HTMLInputElement>("#ask-key-input")!;
    expect(input.type).toBe("password");
    await act(async () => setInput(input, "  sk-ant-abc  "));
    await act(async () => button("Save key").click());
    expect(h.setKey).toHaveBeenCalledWith("sk-ant-abc");
    expect(container.textContent).toContain("Start from the note you're in");
  });

  it("focuses the composer for a request made while the key was still loading", async () => {
    useAskStore.getState().requestFocus();
    await render(); // the first paint is the loading state; the composer mounts after the keychain read
    expect(document.activeElement).toBe(container.querySelector("textarea"));
  });

  it("keeps a focus request pending through key setup", async () => {
    h.key = null;
    useAskStore.getState().requestFocus();
    await render();
    const input = container.querySelector<HTMLInputElement>("#ask-key-input")!;
    await act(async () => setInput(input, "sk-ant-abc"));
    await act(async () => button("Save key").click());
    expect(document.activeElement).toBe(container.querySelector("textarea"));
  });

  it("offers the starter prompts from the design", async () => {
    await render();
    expect(STARTERS.map((s) => s.label)).toEqual(["Tighten this section", "Find related notes", "Summarize backlinks", "Draft from outline"]);
    for (const s of STARTERS) expect(button(s.label)).toBeTruthy();
  });

  it("sends the question, shows the answer and turns wikilinks into note links", async () => {
    h.run.mockImplementation(async (_req, onText) => {
      onText("See [[Pricing questions]].");
      return result({ text: "See [[Pricing questions]]." });
    });
    await render();
    const input = container.querySelector<HTMLTextAreaElement>("#ask-input")!;
    await act(async () => setInput(input, "What about pricing?"));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.run.mock.calls[0][0]).toMatchObject({ mode: "ask", question: "What about pricing?" });
    expect(container.querySelector(".ask-question")?.textContent).toBe("What about pricing?");
    expect(container.querySelector(".ask-answer-text")?.textContent).toBe("See Pricing questions.");
    await act(async () => button("Pricing questions").click());
    expect(onOpenNote).toHaveBeenCalledWith("Pricing questions.md");
  });

  it("suggest mode: proposals appear as reviewable rows and the note is untouched until Accept", async () => {
    h.run.mockResolvedValue(
      result({ text: "One change.", proposals: [{ title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" }], stopReason: "tool_use" }),
    );
    const applier = vi.fn(() => "applied" as const);
    useAskStore.getState().bindEditor({ applier, revealer: () => true });
    await render();
    await act(async () => button("Tighten this section").click());
    expect(h.run.mock.calls[0][0].mode).toBe("suggest");
    expect(container.textContent).toContain("Claude · 1 change");
    const row = container.querySelector(".ask-proposal")!;
    expect(row.querySelector(".review-del")?.textContent).toContain("fifty");
    expect(row.querySelector(".review-ins")?.textContent).toContain("twenty");
    expect(applier).not.toHaveBeenCalled();
    await act(async () => button("Accept").click());
    expect(applier).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ask-proposal")?.textContent).toContain("Accepted");
  });

  it("Insert at cursor makes a suggestion instead of writing the note", async () => {
    h.run.mockResolvedValue(result({ text: "Rollout owner: TBD" }));
    await render();
    const input = container.querySelector<HTMLTextAreaElement>("#ask-input")!;
    await act(async () => setInput(input, "Draft a line"));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await act(async () => button("Insert at cursor as a suggestion").click());
    const [p] = useAskStore.getState().proposals;
    expect(p).toMatchObject({ docId: "doc-1", kind: "insert", from: 4, after: "Rollout owner: TBD", state: "pending" });
  });

  it("Forget key says so when the keychain refuses, and keeps the panel connected", async () => {
    h.deleteFails = true;
    await render();
    await act(async () => button("Forget key").click());
    expect(container.textContent).toContain("Couldn't remove the key from the system keychain");
    expect(container.textContent).not.toContain("Use an Anthropic API key");
    h.deleteFails = false;
    await act(async () => button("Forget key").click());
    expect(container.textContent).toContain("Use an Anthropic API key");
  });

  it("shows a failed request on the card", async () => {
    h.run.mockRejectedValue(new Error("boom"));
    await render();
    const input = container.querySelector<HTMLTextAreaElement>("#ask-input")!;
    await act(async () => setInput(input, "Hi"));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(container.querySelector(".ask-card--error")?.textContent).toContain("Something went wrong asking Claude.");
  });

  it("with no key, an installed agent answers and the card names it", async () => {
    h.key = null;
    h.agents = [{ id: "claude", name: "Claude Code", path: "/opt/me/.local/bin/claude", version: "2.1.0" }];
    h.agentRun.mockResolvedValue(result({ text: "Hello from the CLI." }));
    await render();
    expect(container.textContent).not.toContain("Use an Anthropic API key");
    const picker = container.querySelector<HTMLSelectElement>("#ask-agent")!;
    expect(picker.value).toBe("claude");
    const input = container.querySelector<HTMLTextAreaElement>("#ask-input")!;
    await act(async () => setInput(input, "Hi"));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(h.agentRun).toHaveBeenCalledTimes(1);
    expect(h.agentRun.mock.calls[0][0]).toBe("claude");
    expect(h.run).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Claude Code");
    expect(container.querySelector(".ask-answer-text")?.textContent).toBe("Hello from the CLI.");
    // No key stored, so nothing to change or forget.
    expect(button("Forget key")).toBeUndefined();
  });

  it("switching to the API key is remembered on this device", async () => {
    h.agents = [{ id: "codex", name: "Codex", path: "/opt/homebrew/bin/codex", version: null }];
    h.run.mockResolvedValue(result({ text: "From the API." }));
    await render();
    const picker = container.querySelector<HTMLSelectElement>("#ask-agent")!;
    expect([...picker.options].map((o) => o.textContent)).toEqual(["Codex", "Claude API key", "Connect…"]);
    await act(async () => {
      picker.value = "api";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(localStorage.getItem("noam.ask.backend")).toBe("api");
    const input = container.querySelector<HTMLTextAreaElement>("#ask-input")!;
    await act(async () => setInput(input, "Hi"));
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.agentRun).not.toHaveBeenCalled();
  });

  it("Scan again picks up an agent installed after the panel opened", async () => {
    h.key = null;
    await render();
    expect(container.textContent).toContain("None found");
    h.agents = [{ id: "pi", name: "Pi", path: "/opt/me/.npm-global/bin/pi", version: "0.73.1" }];
    await act(async () => button("Scan again").click());
    expect(h.detect).toHaveBeenLastCalledWith(true);
    expect(container.querySelector<HTMLSelectElement>("#ask-agent")!.value).toBe("pi");
  });

  it("Connect… lists the agents found and picking one switches to it", async () => {
    h.agents = [
      { id: "claude", name: "Claude Code", path: "/a/claude", version: null },
      { id: "pi", name: "Pi", path: "/a/pi", version: "0.73.1" },
    ];
    localStorage.setItem("noam.ask.backend", "api");
    await render();
    const picker = container.querySelector<HTMLSelectElement>("#ask-agent")!;
    expect(picker.value).toBe("api");
    await act(async () => {
      picker.value = "__connect";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("Use an agent on this computer");
    await act(async () => button("Pi0.73.1").click());
    expect(localStorage.getItem("noam.ask.backend")).toBe("pi");
    expect(container.querySelector<HTMLSelectElement>("#ask-agent")!.value).toBe("pi");
  });
});
