// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelBodyProps } from "../../layout/panelRegistry";
import { SUGGESTIONS_V0_FLAG } from "../../lib/review/flag";
import { resolveProposal, type AskProposal } from "../../lib/ask/proposals";
import { useAskStore } from "../../lib/ask/store";
import { useStore } from "../../store";
import { ASK_HINT, ReviewPanel } from "./ReviewPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const props: PanelBodyProps = {
  instanceId: "review-1", vaultKey: "v", vaultEpoch: 0, activeNotePath: null,
  visible: true, compact: false, onOpenNote: () => {}, onRequestClose: () => {},
};

let container: HTMLDivElement;
let root: Root;
// Node 26 ships its own (disabled) localStorage global that hides jsdom's, so stub it.
let storage: Map<string, string>;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  storage = new Map();
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("ReviewPanel", () => {
  it("flag off: empty state plus the Ask-panel line", async () => {
    await act(async () => root.render(createElement(ReviewPanel, props)));
    expect(container.textContent).toContain("Nothing to review. You are caught up.");
    expect(container.textContent).toContain(ASK_HINT);
    expect(container.querySelectorAll(".review-card")).toHaveLength(0);
  });

  it("flag on: the three demo suggestions and the digest", async () => {
    storage.set(SUGGESTIONS_V0_FLAG, "1");
    await act(async () => root.render(createElement(ReviewPanel, props)));
    expect(container.querySelectorAll(".review-card")).toHaveLength(3);
    expect(container.textContent).toContain("While you were away");
    expect(container.textContent).not.toContain(ASK_HINT);
    expect(container.textContent).toContain("Keep theirs");
    expect(container.textContent).not.toContain("Keep both"); // the demo conflict is a title
  });

  it("shows the open note's Ask proposals and accepts through the Ask store", async () => {
    storage.set(SUGGESTIONS_V0_FLAG, "1"); // live proposals win over the demo queue
    const p = resolveProposal("The beta opens to fifty teams.", "doc-1", {
      title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace",
    }) as AskProposal;
    const other = { ...p, id: "elsewhere", docId: "doc-2", title: "Other note" };
    const applier = vi.fn(() => "applied" as const);
    useAskStore.getState().reset();
    useAskStore.getState().bindEditor({ applier, revealer: () => true });
    useAskStore.getState().addProposals([p, other]);
    useStore.setState({ openNote: { path: "Launch.md", id: "doc-1", title: "Launch" } });
    await act(async () => root.render(createElement(ReviewPanel, props)));
    const cards = container.querySelectorAll(".review-card");
    expect(cards).toHaveLength(1);
    expect(container.textContent).toContain("Fewer teams");
    expect(container.textContent).not.toContain("Other note");
    expect(container.textContent).not.toContain("While you were away");
    const accept = [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Accept") && !b.disabled)!;
    await act(async () => accept.click());
    expect(applier).toHaveBeenCalledWith(expect.objectContaining({ id: p.id }));
    expect(useAskStore.getState().proposals.find((x) => x.id === p.id)?.state).toBe("accepted");
    useStore.setState({ openNote: null });
    useAskStore.getState().reset();
    useAskStore.getState().bindEditor(null);
  });

  it("an accept that did not reach the note says so in Review", async () => {
    const p = resolveProposal("The beta opens to fifty teams.", "doc-1", {
      title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace",
    }) as AskProposal;
    useAskStore.getState().reset();
    useAskStore.getState().bindEditor({ applier: () => "stale", revealer: () => true });
    useAskStore.getState().addProposals([p]);
    useStore.setState({ openNote: { path: "Launch.md", id: "doc-1", title: "Launch" } });
    await act(async () => root.render(createElement(ReviewPanel, props)));
    const accept = [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Accept") && !b.disabled)!;
    await act(async () => accept.click());
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Not applied.");
    const dismiss = [...container.querySelectorAll("button")].find((b) => b.textContent === "Dismiss")!;
    await act(async () => dismiss.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    useStore.setState({ openNote: null });
    useAskStore.getState().reset();
    useAskStore.getState().bindEditor(null);
  });

  it("Open in Review on one proposal makes that one the active card", async () => {
    const doc = "The beta opens to fifty teams in May.";
    const a = resolveProposal(doc, "doc-1", { title: "Fewer teams", anchor: "fifty", replacement: "twenty", mode: "replace" }) as AskProposal;
    const b = resolveProposal(doc, "doc-1", { title: "Later month", anchor: "May", replacement: "June", mode: "replace" }) as AskProposal;
    useAskStore.getState().reset();
    useAskStore.getState().addProposals([a, b]);
    useStore.setState({ openNote: { path: "Launch.md", id: "doc-1", title: "Launch" } });
    await act(async () => root.render(createElement(ReviewPanel, props)));
    const active = () => container.querySelector('.review-card[aria-current="true"]')?.getAttribute("data-suggestion-id");
    expect(active()).toBe(a.id);
    await act(async () => useAskStore.getState().requestReview(b.id));
    expect(active()).toBe(b.id);
    await act(async () => useAskStore.getState().requestReview(a.id));
    expect(active()).toBe(a.id);
    useStore.setState({ openNote: null });
    useAskStore.getState().reset();
  });
});
