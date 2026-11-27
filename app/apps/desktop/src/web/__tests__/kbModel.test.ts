import { describe, expect, it } from "vitest";
import type { KbChangeOp, KnowledgeBaseRow, NoteKnowledgeBase } from "../../lib/api";
import {
  actionsFor,
  changeCards,
  changeMarks,
  draftText,
  joinsChanges,
  kbCrumbs,
  kbErrorText,
  kbForSpace,
  kbPlaceLabel,
  linkableNotes,
  publishReadersNote,
  publishTargets,
  inKnowledgeBasePath,
  reviewersLine,
  sideFor,
} from "../kbModel";

const lena = { id: "u-lena", name: "Lena Kowalski" };
const sam = { id: "u-sam", name: "Sam Ortiz" };

/** The demo page: Lena changed one table cell and dropped a sentence, Sam added one. */
const OPS: KbChangeOp[] = [
  { t: "=", text: "| 10% to 20% | Regional sales lead | " },
  { t: "+", text: "1", by: lena, at: "2026-11-21T10:00:00.000Z" },
  { t: "-", text: "2", by: lena, at: "2026-11-21T10:00:00.000Z" },
  { t: "=", text: " working " },
  { t: "+", text: "day", by: lena, at: "2026-11-21T10:00:00.000Z" },
  { t: "-", text: "days", by: lena, at: "2026-11-21T10:00:00.000Z" },
  { t: "=", text: " |\n\nThen term length." },
  { t: "+", text: " Partners need an OK.", by: sam, at: null },
  { t: "=", text: "\n\n" },
  { t: "-", text: "Finance reviews anything over $250k. ", by: lena, at: "2026-11-21T10:00:00.000Z" },
  { t: "=", text: "A request with no reply goes to the lead.\n" },
];

function kb(over: Partial<NoteKnowledgeBase> = {}): NoteKnowledgeBase {
  return {
    knowledgeBase: { folderId: "f-kb", groupId: "g-sales" },
    vaultId: "v1",
    relPath: "Sales/Knowledge base/Pricing/Rules.md",
    access: "live",
    status: "draft",
    author: lena,
    published: { revision: "r1", publishedAt: "2026-11-12T10:00:00.000Z", publishedBy: sam, content: "x" },
    inReview: null,
    changes: { count: 3, contributors: [lena, sam], ops: OPS },
    canSubmit: true,
    canPublish: false,
    canSendBack: false,
    ...over,
  };
}

describe("one change, the same on the switch, the avatars and the cards", () => {
  it("two words on one line join edits; a line break or more words split them", () => {
    expect(joinsChanges(" working ")).toBe(true);
    expect(joinsChanges("")).toBe(true);
    expect(joinsChanges("\n\n")).toBe(false);
    expect(joinsChanges(" goes to the lead ")).toBe(false);
  });

  it("the table cell edit is one change with one avatar, and the cards match the count", () => {
    const who = changeMarks(OPS).filter((m) => m.kind === "who");
    expect(who.map((m) => (m.kind === "who" ? m.by?.id : null))).toEqual(["u-lena", "u-sam", "u-lena"]);
    const cards = changeCards(OPS);
    expect(cards).toHaveLength(3);
    expect(cards.map((c) => c.by?.id)).toEqual(["u-lena", "u-sam", "u-lena"]);
    // A table row reads as cells, not pipes.
    const first = cards[0].runs.map((r) => r.text).join("");
    expect(first).not.toContain("|");
    expect(first).toContain("10% to 20% · Regional sales lead · ");
  });

  it("an edit that is only whitespace is no change: no card, no avatar", () => {
    const ws: KbChangeOp[] = [
      { t: "=", text: "a b" },
      { t: "+", text: "\n\n\n", by: lena, at: null },
      { t: "-", text: "\n\n", by: lena, at: null },
      { t: "=", text: "c" },
    ];
    expect(changeCards(ws)).toEqual([]);
    expect(changeMarks(ws)).toEqual([]);
  });

  it("the draft text the marks describe is the kept and added text", () => {
    expect(draftText(OPS)).toContain("1 working day |");
    expect(draftText(OPS)).not.toContain("Finance");
  });
});

describe("who sees what", () => {
  it("a reader only ever gets the published side and no buttons", () => {
    const reader = kb({ access: "published", changes: null, canSubmit: false });
    expect(sideFor(reader, "draft")).toBe("published");
    expect(actionsFor(reader)).toEqual([]);
  });

  it("an editor lands on Published and submits; a reviewer sends back or publishes", () => {
    expect(sideFor(kb(), null)).toBe("published");
    expect(sideFor(kb(), "draft")).toBe("draft");
    expect(sideFor(kb({ published: null }), null)).toBe("draft");
    expect(sideFor(kb({ published: null }), "published")).toBe("draft");
    expect(actionsFor(kb())).toEqual(["submit"]);
    expect(actionsFor(kb({ status: "in_review" }))).toEqual([]);
    expect(actionsFor(kb({ status: "in_review", canPublish: true }))).toEqual(["send_back", "publish"]);
  });
});

describe("where the knowledge base sits", () => {
  const rows: KnowledgeBaseRow[] = [
    { folderId: "f-co", vaultId: "v1", groupId: null, path: "Knowledge base", writes: false },
    { folderId: "f-kb", vaultId: "v1", groupId: "g-sales", path: "Sales/Knowledge base", writes: true },
  ];

  it("a team space gets its own knowledge base, the company space the company's, My notes none", () => {
    expect(kbForSpace(rows, "v1", { kind: "team", groupId: "g-sales" })?.folderId).toBe("f-kb");
    expect(kbForSpace(rows, "v1", { kind: "company" })?.folderId).toBe("f-co");
    expect(kbForSpace(rows, "v1", { kind: "personal" })).toBeNull();
    expect(kbForSpace(rows, "v2", { kind: "company" })).toBeNull();
  });

  it("the breadcrumb starts at the knowledge base", () => {
    expect(kbCrumbs("Sales/Knowledge base", "Sales/Knowledge base/Pricing/Pricing approval rules.md")).toEqual([
      "Knowledge base",
      "Pricing",
      "Pricing approval rules",
    ]);
  });
});

describe("publishing and links", () => {
  it("publishing from the wrong side or before the draft loads is refused in plain words", () => {
    expect(kbErrorText({ body: { code: "kb_not_on_draft" } })).toMatch(/draft you.re publishing/);
    expect(kbErrorText({ body: { code: "kb_draft_not_loaded" } })).toMatch(/hasn't finished loading/);
  });

  it("links reach knowledge base pages a reader can open but not list, by their published name", () => {
    const notes = [{ kind: "note" as const, docId: "d1", path: "Sales/Other.md", label: "Other" }];
    const tree = {
      knowledgeBase: { folderId: "f-kb", vaultId: "v1", groupId: "g-sales", path: "Sales/Knowledge base", writes: false },
      folders: [],
      pages: [
        { docId: "d1", relPath: "Sales/Other.md", folderId: null, access: "published" as const, status: "verified" as const, publishedAt: null },
        { docId: "d2", relPath: "Sales/Knowledge base/Rules.md", folderId: "f-kb", access: "published" as const, status: "verified" as const, publishedAt: null },
      ],
    };
    const out = linkableNotes(notes, tree);
    expect(out.map((n) => n.docId)).toEqual(["d1", "d2"]);
    expect(out[1]).toMatchObject({ path: "Sales/Knowledge base/Rules.md", label: "Rules" });
    expect(linkableNotes(notes, null)).toEqual(notes);
  });
});

describe("publish to knowledge base", () => {
  const rows: KnowledgeBaseRow[] = [
    { folderId: "f-co", vaultId: "v1", groupId: null, path: "Knowledge base", writes: true },
    { folderId: "f-kb", vaultId: "v1", groupId: "g-sales", path: "Sales/Knowledge base", writes: true },
    { folderId: "f-hr", vaultId: "v1", groupId: "g-hr", path: "HR/Knowledge base", writes: false },
    { folderId: "f-x", vaultId: "v2", groupId: null, path: "Knowledge base", writes: true },
  ];

  it("offers the knowledge bases this person writes in this workspace, the space's first", () => {
    expect(publishTargets(rows, "v1", rows[1]).map((r) => r.folderId)).toEqual(["f-kb", "f-co"]);
    expect(publishTargets(rows, "v1", null).map((r) => r.folderId)).toEqual(["f-co", "f-kb"]);
    expect(inKnowledgeBasePath(rows, "v1", "Sales/Knowledge base/Pricing/Rules.md")).toBe(true);
    expect(inKnowledgeBasePath(rows, "v1", "sales/knowledge BASE/Rules.md")).toBe(true);
    expect(inKnowledgeBasePath(rows, "v1", "Sales/Knowledge base.md")).toBe(false);
    expect(inKnowledgeBasePath(rows, "v1", "Sales/Playbook/Guide.md")).toBe(false);
    expect(inKnowledgeBasePath(rows, "v2", "Sales/Knowledge base/Rules.md")).toBe(false);
    expect(publishTargets(rows, "v3", null)).toEqual([]);
  });

  it("names the place and who verifies in plain words", () => {
    expect(kbPlaceLabel("Sales/Knowledge base")).toBe("Sales / Knowledge base");
    expect(reviewersLine([{ role: "owner" }, { role: "admin" }, { role: "member" }])).toBe("Workspace owners and admins · 2 people");
    expect(reviewersLine([{ role: "owner" }])).toBe("Workspace owners and admins · 1 person");
    expect(reviewersLine(null)).toBe("Workspace owners and admins");
  });

  it("says what readers get meanwhile: nothing, or the page's last approved version", () => {
    expect(publishReadersNote(null, Date.now())).toBe("Readers see it once it's verified");
    expect(publishReadersNote("2026-11-12T10:00:00.000Z", Date.parse("2026-11-26T10:00:00.000Z"))).toMatch(/^Readers see the .+ approved version until then$/);
  });
});
