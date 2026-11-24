// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getNoteMeta: vi.fn(),
  queryKnowledge: vi.fn(),
  readNote: vi.fn(),
}));

vi.mock("../../lib/ipc", async () => {
  const actual = await vi.importActual<typeof import("../../lib/ipc")>("../../lib/ipc");
  return {
    ...actual,
    getNoteMeta: mocks.getNoteMeta,
    queryKnowledge: mocks.queryKnowledge,
    readNote: mocks.readNote,
  };
});

import { ApiError } from "../../lib/api";
import {
  APPROVED_PREVIEW_ID,
  REVISION_CONFLICT_MESSAGE,
  type NoteApprovalStatus,
} from "../../lib/approval/approvalCard";
import { authManager } from "../../lib/auth/authManager";
import { setActiveNote } from "../../lib/editor/activeView";
import { bindActiveNote } from "../../lib/editor/activeNoteBinding";
import { resetKnowledgeCatalog } from "../../lib/knowledge/catalogStore";
import { useStore } from "../../store";
import { PropertiesDockPanel } from "../PropertiesDockPanel";
import { ApprovalCard, type ApprovalApi } from "./ApprovalCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEXT = "# Opportunity Management SOP\n\nQualify every opportunity — naïve leads excluded. ✅\n";
const APPROVED_TEXT = "# Opportunity Management SOP\n\nThe approved wording.\n";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const draft: NoteApprovalStatus = {
  status: "draft",
  approvedRevision: sha(APPROVED_TEXT),
  approvedAt: "2026-11-18T15:30:00.000Z",
  approvedBy: { id: "u1", name: "Maya Okafor" },
  liveRevision: sha(TEXT),
  canApprove: true,
};

describe("ApprovalCard", () => {
  let host: HTMLDivElement;
  let root: Root;
  let api: { getNoteApproval: ReturnType<typeof vi.fn>; approveNote: ReturnType<typeof vi.fn> };

  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
  };
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === label) ?? null;
  const render = async (text = TEXT) => {
    await act(async () => {
      root.render(
        createElement(ApprovalCard, {
          docId: "doc-1",
          getText: () => text,
          textRevision: 1,
          api: api as unknown as ApprovalApi,
        }),
      );
    });
    await settle();
  };

  beforeEach(() => {
    api = {
      getNoteApproval: vi.fn(async () => draft),
      approveNote: vi.fn(async () => ({})),
    };
    useStore.setState({ versionPreview: null });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("renders the draft card from the status payload: chip, meta with a monospace short revision, both buttons", async () => {
    await render();
    expect(api.getNoteApproval).toHaveBeenCalledWith("doc-1");
    expect(host.querySelector(".approval-card.is-draft .approval-chip")?.textContent).toBe(
      "Draft ahead of approved",
    );
    const meta = host.querySelector(".approval-meta")!;
    expect(meta.textContent).toContain(`Approved revision ${draft.approvedRevision!.slice(0, 7)} by Maya Okafor`);
    expect(meta.textContent).toContain("This page has changed since then.");
    expect(meta.querySelector("code")?.textContent).toBe(draft.approvedRevision!.slice(0, 7));
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "Approve this revision",
      "View approved",
    ]);
  });

  it("Approve this revision sends the sha256 of the exact editor text as expectedRevision, then reloads the status", async () => {
    await render();
    const approvedNow: NoteApprovalStatus = {
      ...draft,
      status: "approved",
      approvedRevision: sha(TEXT),
    };
    api.getNoteApproval.mockResolvedValue(approvedNow);
    await act(async () => button("Approve this revision")!.click());
    await settle();

    expect(api.approveNote).toHaveBeenCalledTimes(1);
    expect(api.approveNote).toHaveBeenCalledWith("doc-1", sha(TEXT));
    expect(api.getNoteApproval).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".approval-card.is-approved .approval-chip")?.textContent).toBe("Approved");
    expect(button("Approve this revision")).toBeNull();
    expect(button("View approved")).not.toBeNull();
    expect(host.querySelector(".approval-error")).toBeNull();
  });

  it("Approve this revision is disabled and sends nothing while a read-only overlay covers the live text", async () => {
    await render();
    await act(async () => {
      useStore.setState({ versionPreview: { versionId: 7, content: "an older version" } });
    });
    const approve = button("Approve this revision")!;
    expect(approve.disabled).toBe(true);
    await act(async () => approve.click());
    await settle();
    expect(api.approveNote).not.toHaveBeenCalled();

    await act(async () => {
      useStore.getState().clearVersionPreview();
    });
    expect(button("Approve this revision")!.disabled).toBe(false);
  });

  it("a 409 shows the review-again message inline and reloads the status", async () => {
    await render();
    api.approveNote.mockRejectedValue(
      new ApiError(409, "The note changed since it was reviewed.", {
        code: "revision_conflict",
        currentRevision: "f".repeat(64),
      }),
    );
    await act(async () => button("Approve this revision")!.click());
    await settle();

    expect(host.querySelector(".approval-error")?.textContent).toBe(REVISION_CONFLICT_MESSAGE);
    expect(host.querySelector(".approval-error")?.getAttribute("role")).toBe("alert");
    expect(api.getNoteApproval).toHaveBeenCalledTimes(2);
    expect(button("Approve this revision")!.disabled).toBe(false);
  });

  it("a viewer who cannot approve sees no Approve button", async () => {
    api.getNoteApproval.mockResolvedValue({ ...draft, canApprove: false });
    await render();
    expect(button("Approve this revision")).toBeNull();
    expect(button("View approved")).not.toBeNull();
  });

  it("View approved puts the approved text in the editor's read-only preview overlay, and the same button takes it away", async () => {
    await render();
    api.getNoteApproval.mockResolvedValue({ ...draft, content: APPROVED_TEXT });
    await act(async () => button("View approved")!.click());
    await settle();

    expect(api.getNoteApproval).toHaveBeenLastCalledWith("doc-1", { content: true });
    expect(useStore.getState().versionPreview).toEqual({
      versionId: APPROVED_PREVIEW_ID,
      content: APPROVED_TEXT,
      label: `Viewing approved revision ${draft.approvedRevision!.slice(0, 7)} — read-only`,
    });
    const hide = button("Hide approved")!;
    expect(hide.getAttribute("aria-pressed")).toBe("true");
    await act(async () => hide.click());
    expect(useStore.getState().versionPreview).toBeNull();
    expect(button("View approved")).not.toBeNull();
  });

  it("a View approved answer that lands after the card unmounted writes no preview", async () => {
    await render();
    let answer!: (s: NoteApprovalStatus) => void;
    api.getNoteApproval.mockImplementation(
      () => new Promise<NoteApprovalStatus>((resolve) => (answer = resolve)),
    );
    await act(async () => button("View approved")!.click());
    await act(async () => root.unmount());
    await act(async () => answer({ ...draft, content: APPROVED_TEXT }));
    await settle();
    expect(useStore.getState().versionPreview).toBeNull();
    // afterEach unmounts again; give it a fresh root to unmount.
    root = createRoot(host);
  });

  it("a View approved answer that lands after a switch away and back to the note writes no preview", async () => {
    await render();
    let answer!: (s: NoteApprovalStatus) => void;
    api.getNoteApproval.mockImplementationOnce(
      () => new Promise<NoteApprovalStatus>((resolve) => (answer = resolve)),
    );
    await act(async () => button("View approved")!.click());
    const show = async (docId: string) =>
      act(async () => {
        root.render(
          createElement(ApprovalCard, {
            docId,
            getText: () => TEXT,
            textRevision: 1,
            api: api as unknown as ApprovalApi,
          }),
        );
      });
    // The same docId comes back, so a docId comparison alone cannot tell.
    await show("doc-2");
    await show("doc-1");
    await settle();
    await act(async () => answer({ ...draft, content: APPROVED_TEXT }));
    await settle();
    expect(useStore.getState().versionPreview).toBeNull();
  });

  it("renders nothing when the server refuses the status read", async () => {
    api.getNoteApproval.mockRejectedValue(new ApiError(403, "You do not have access to this note"));
    await render();
    expect(host.innerHTML).toBe("");
  });
});

describe("PropertiesDockPanel approval section", () => {
  let host: HTMLDivElement;
  let editorHost: HTMLDivElement;
  let root: Root;
  let view: EditorView;
  const props = {
    activeNotePath: "Notes/Project.md",
    vaultEpoch: 1,
    onOpenNote: vi.fn(),
  } as unknown as Parameters<typeof PropertiesDockPanel>[0];

  const mount = async () => {
    await act(async () => {
      setActiveNote(bindActiveNote(view, "Notes/Project.md"));
      root.render(createElement(PropertiesDockPanel, props));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
  };
  const headings = () => [...host.querySelectorAll(".properties-inspector-heading h2")].map((h) => h.textContent);

  beforeEach(() => {
    resetKnowledgeCatalog();
    mocks.getNoteMeta.mockReset().mockResolvedValue(null);
    mocks.readNote.mockReset().mockResolvedValue("");
    mocks.queryKnowledge.mockReset().mockResolvedValue({ items: [], nextCursor: null, generation: 1 });
    vi.spyOn(authManager.api, "getNoteApproval").mockResolvedValue(draft);
    host = document.createElement("div");
    editorHost = document.createElement("div");
    document.body.append(host, editorHost);
    root = createRoot(host);
    view = new EditorView({ state: EditorState.create({ doc: TEXT }), parent: editorHost });
  });

  afterEach(async () => {
    setActiveNote(null);
    await act(async () => root.unmount());
    view.destroy();
    host.remove();
    editorHost.remove();
    vi.restoreAllMocks();
    useStore.setState({ syncEnabled: false, session: null, docIdByPath: {} });
  });

  it("puts Approval above Properties for a synced note of a signed-in user", async () => {
    useStore.setState({
      vault: { path: "/vault-a", name: "vault-a", epoch: 1 },
      syncEnabled: true,
      session: { user: { id: "u1", name: "Maya Okafor", email: "maya@example.test" } } as never,
      docIdByPath: { "Notes/Project.md": "doc-1" },
    });
    await mount();
    expect(authManager.api.getNoteApproval).toHaveBeenCalledWith("doc-1");
    expect(headings().slice(0, 2)).toEqual(["Approval", "Properties"]);
    expect(host.querySelector(".properties-inspector-section:first-child .approval-card")).not.toBeNull();
  });

  it("renders no Approval section for a local-only vault, a signed-out user, or a note with no server doc id", async () => {
    const cases: Partial<ReturnType<typeof useStore.getState>>[] = [
      { syncEnabled: false, session: { user: { id: "u1" } } as never, docIdByPath: { "Notes/Project.md": "doc-1" } },
      { syncEnabled: true, session: null, docIdByPath: { "Notes/Project.md": "doc-1" } },
      { syncEnabled: true, session: { user: { id: "u1" } } as never, docIdByPath: {} as Record<string, string> },
    ];
    for (const state of cases) {
      await act(async () => {
        useStore.setState({ vault: { path: "/vault-a", name: "vault-a", epoch: 1 }, ...state });
      });
      await mount();
      expect(headings()).not.toContain("Approval");
      expect(headings()[0]).toBe("Properties");
      expect(host.querySelector(".approval-card")).toBeNull();
    }
    expect(authManager.api.getNoteApproval).not.toHaveBeenCalled();
  });
});
