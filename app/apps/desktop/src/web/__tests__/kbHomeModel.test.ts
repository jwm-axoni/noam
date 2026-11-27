import { describe, expect, it } from "vitest";
import type { KnowledgeBaseTree } from "../../lib/api";
import {
  GENERAL_SECTION,
  deleteSectionBlock,
  kbEmptyState,
  kbListItems,
  kbSections,
  kbSubtitle,
  kbTitle,
  recentlyVerified,
  searchKb,
  sectionError,
  sectionIcon,
  sectionNameProblem,
  sectionNames,
  sectionOf,
  sectionPath,
  sortKbRows,
} from "../kbHomeModel";

type Page = KnowledgeBaseTree["pages"][number];
const page = (docId: string, relPath: string, over: Partial<Page> = {}): Page => ({
  docId,
  relPath,
  folderId: null,
  access: "live",
  status: "verified",
  publishedAt: "2026-11-20T10:00:00Z",
  updatedAt: "2026-11-20T10:00:00Z",
  ownerName: "Priya Nair",
  type: "policy",
  icon: null,
  tags: [],
  excerpt: null,
  ...over,
});
const tree = (pages: Page[]): KnowledgeBaseTree => ({
  knowledgeBase: { folderId: "kb", vaultId: "v", groupId: null, path: "Knowledge base", writes: true },
  folders: [],
  pages,
});

const T = tree([
  page("h1", "Knowledge base/HR/Remote work.md", { updatedAt: "2026-11-27T09:00:00Z", publishedAt: "2026-11-27T09:00:00Z", excerpt: "Who can work remotely." }),
  page("h2", "Knowledge base/HR/Parental leave.md", { updatedAt: "2026-11-22T09:00:00Z", publishedAt: "2026-11-22T09:00:00Z" }),
  page("h3", "Knowledge base/HR/Working hours.md", { updatedAt: "2026-11-10T09:00:00Z", publishedAt: "2026-11-10T09:00:00Z" }),
  page("h4", "Knowledge base/HR/Code of conduct.md", { updatedAt: "2026-11-09T09:00:00Z", publishedAt: "2026-11-09T09:00:00Z" }),
  page("h5", "Knowledge base/HR/Dress code.md", { updatedAt: "2026-11-26T09:00:00Z", status: "draft", publishedAt: null }),
  page("f1", "Knowledge base/Finance/Expense reimbursement.md", { tags: ["money", "claims"] }),
  page("f2", "Knowledge base/Finance/Travel/Booking flights.md"),
  page("g1", "Knowledge base/Welcome.md", { type: null }),
]);

describe("sections", () => {
  it("a page's section is the first folder under the knowledge base; none is General", () => {
    expect(sectionOf("Knowledge base", "Knowledge base/HR/Remote work.md")).toBe("HR");
    // A deeper folder still belongs to its top one.
    expect(sectionOf("Knowledge base", "Knowledge base/Finance/Travel/Booking flights.md")).toBe("Finance");
    expect(sectionOf("Knowledge base", "Knowledge base/Welcome.md")).toBeNull();
    expect(sectionOf("Sales/Knowledge base", "sales/knowledge base/Pricing/Rules.md")).toBe("Pricing");
  });

  it("one card per section, biggest first, General last, each with its newest verified pages", () => {
    const cards = kbSections(T);
    expect(cards.map((c) => [c.name, c.count])).toEqual([
      ["HR", 5],
      ["Finance", 2],
      [GENERAL_SECTION, 1],
    ]);
    // Four pages on a card: verified ones lead (newest first), so the newer draft waits behind "See all".
    expect(cards[0].top.map((p) => p.docId)).toEqual(["h1", "h2", "h3", "h4"]);
    // "See all" opens the section's newest page beside the list.
    expect(cards[0].firstDocId).toBe("h1");
    expect(cards[2].key).toBe("none");
  });

  it("a card orders by when a page was verified, not by its last edit", () => {
    // Someone who reads drafts gets each row's last edit time: "old" was edited long ago and verified yesterday.
    const tree: KnowledgeBaseTree = {
      ...T,
      pages: [
        page("old", "Knowledge base/HR/Old but just verified.md", { updatedAt: "2026-01-05T09:00:00Z", publishedAt: "2026-11-26T09:00:00Z" }),
        ...["b", "c", "d", "e"].map((id, i) =>
          page(id, `Knowledge base/HR/Page ${id}.md`, { updatedAt: `2026-11-0${i + 2}T09:00:00Z`, publishedAt: `2026-11-0${i + 2}T09:00:00Z` }),
        ),
      ],
    };
    expect(kbSections(tree)[0].top.map((p) => p.docId)).toEqual(["old", "e", "d", "c"]);
  });

  it("a section's icon is guessed from its name, never from part of a word", () => {
    expect(["HR", "People team", "Finance", "IT & Security", "Legal", "Recipes"].map(sectionIcon)).toEqual([
      "users",
      "users",
      "receipt-text",
      "lock",
      "scale",
      "book-open",
    ]);
    // "Security audits" matches Security; "Kitchen" must not match "it".
    expect(sectionIcon("Kitchen")).toBe("book-open");
  });
});

describe("adding, renaming and deleting sections", () => {
  const folder = (id: string, name: string, parentId: string | null = "kb") => ({ id, parentId, name, path: `Knowledge base/${name}`, sort: 0 });
  const withFolders: KnowledgeBaseTree = {
    ...T,
    folders: [folder("f-hr", "HR"), folder("f-fin", "Finance"), folder("f-legal", "Legal"), folder("f-travel", "Travel", "f-fin")],
  };

  it("a card knows its folder, and everyone else's page stays as it was", () => {
    // Without the folders (or without asking), nothing new shows.
    expect(kbSections(T).map((c) => [c.name, c.folderId])).toEqual([
      ["HR", null],
      ["Finance", null],
      [GENERAL_SECTION, null],
    ]);
    expect(kbSections(withFolders).map((c) => [c.name, c.folderId])).toEqual([
      ["HR", "f-hr"],
      ["Finance", "f-fin"],
      [GENERAL_SECTION, null],
    ]);
  });

  it("a section with no page yet shows to the people who manage it, after the others and before General", () => {
    const cards = kbSections(withFolders, { withEmpty: true });
    expect(cards.map((c) => [c.name, c.count, c.folderId])).toEqual([
      ["HR", 5, "f-hr"],
      ["Finance", 2, "f-fin"],
      ["Legal", 0, "f-legal"],
      [GENERAL_SECTION, 1, null],
    ]);
    // Nothing to open in it yet. A folder deeper down (Finance/Travel) is never a section.
    expect(cards[2]).toMatchObject({ top: [], firstDocId: null, key: "s:legal" });
  });

  it("the folder's own spelling names the section, and a folder called General is the General card", () => {
    const t: KnowledgeBaseTree = {
      ...tree([page("a", "knowledge base/hr/A.md")]),
      folders: [folder("f-hr", "HR"), folder("f-gen", "General")],
    };
    const cards = kbSections(t, { withEmpty: true });
    expect(cards.map((c) => [c.key, c.name])).toEqual([
      ["s:hr", "HR"],
      ["none", "General"],
    ]);
    // General is never renamed or deleted from the page: it carries no folder.
    expect(cards[1].folderId).toBeNull();
  });

  it("names: every section this read knows is taken, a page's section included", () => {
    expect(sectionNames(withFolders).sort()).toEqual(["Finance", "HR", "Legal"]);
    // A reader whose tree has no folder rows still knows the sections from the pages.
    expect(sectionNames(T).sort()).toEqual(["Finance", "HR"]);
  });

  it("refuses a name in plain words before anything is sent", () => {
    const taken = sectionNames(withFolders);
    expect(sectionNameProblem("  Product  ", taken)).toBeNull();
    expect(sectionNameProblem("   ", taken)).toBe("Give the section a name.");
    expect(sectionNameProblem("x".repeat(61), taken)).toBe("Keep the name to 60 characters or fewer.");
    expect(sectionNameProblem("x".repeat(60), taken)).toBeNull();
    expect(sectionNameProblem("HR/Leave", taken)).toBe('A name can\'t contain / \\ : * ? " < > |');
    expect(sectionNameProblem("What?", taken)).toBe('A name can\'t contain / \\ : * ? " < > |');
    expect(sectionNameProblem(".hidden", taken)).toBe("A name can't start with a dot.");
    expect(sectionNameProblem("Legal.", [])).toBe("A name can't end with a dot.");
    // A page's file is "<name>.md": a section must never share a path with a page.
    expect(sectionNameProblem("Travel policy.md", taken)).toBe("A name can't end in .md or .html.");
    expect(sectionNameProblem("Index.HTML", taken)).toBe("A name can't end in .md or .html.");
    expect(sectionNameProblem("Docs.mdx", taken)).toBeNull();
    expect(sectionNameProblem("general", taken)).toBe("General is where pages without a section go. Pick another name.");
    expect(sectionNameProblem("legal", taken)).toBe("There is already a section with that name.");
    // Renaming: the section's own name is not taken, so a change of case goes through.
    expect(sectionNameProblem("hr", taken, "HR")).toBeNull();
    expect(sectionNameProblem("Finance", taken, "HR")).toBe("There is already a section with that name.");
  });

  it("a new section's folder goes right under the knowledge base", () => {
    expect(sectionPath("Knowledge base", " Legal ")).toBe("Knowledge base/Legal");
    expect(sectionPath("Sales/Knowledge base", "Pricing")).toBe("Sales/Knowledge base/Pricing");
  });

  it("delete waits until the section is empty, and says how many pages are in the way", () => {
    expect(deleteSectionBlock(0)).toBeNull();
    expect(deleteSectionBlock(1)).toBe("Move its 1 page out first");
    expect(deleteSectionBlock(8)).toBe("Move its 8 pages out first");
    expect(deleteSectionBlock(1200)).toBe("Move its 1,200 pages out first");
  });

  it("puts the server's refusal in plain words by its code or status, never its wording", () => {
    expect(sectionError("delete", { status: 409, body: { code: "folder_not_empty", error: "whatever" } })).toBe(
      "This section isn't empty. It may hold pages or folders you can't see. Move them out first.",
    );
    expect(sectionError("rename", { status: 403, body: {} })).toBe("You can't change the sections of this knowledge base.");
    expect(sectionError("add", { status: 404 })).toBe("This knowledge base is no longer there.");
    expect(sectionError("delete", { status: 404 })).toBe("This section is no longer there.");
    expect(sectionError("rename", { status: 400 })).toBe("There is already a section with that name.");
    expect(sectionError("add", new Error("offline"))).toBe("Couldn't add the section. Try again.");
    expect(sectionError("rename", null)).toBe("Couldn't rename the section. Try again.");
    expect(sectionError("delete", { status: 500 })).toBe("Couldn't delete the section. Try again.");
  });
});

describe("the list's rows", () => {
  it("carry the section, and say whether the reader sees the verified text", () => {
    const rows = kbListItems(T);
    expect(rows.find((r) => r.docId === "h1")).toMatchObject({ section: "HR", approval: "approved", type: "policy" });
    expect(rows.find((r) => r.docId === "h5")).toMatchObject({ approval: "draft" });
    expect(rows.find((r) => r.docId === "g1")).toMatchObject({ section: GENERAL_SECTION });
    // A published-only reader reads the published text whatever the draft's state is.
    const reader = kbListItems(tree([page("p", "Knowledge base/HR/A.md", { access: "published", status: "draft" })]));
    expect(reader[0].approval).toBe("approved");
  });

  it("sort in the browser: newest first, or by name", () => {
    const rows = kbListItems(T).filter((r) => r.section === "HR");
    expect(sortKbRows(rows, "updated").map((r) => r.docId)).toEqual(["h1", "h5", "h2", "h3", "h4"]);
    expect(sortKbRows(rows, "title").map((r) => r.docId)).toEqual(["h4", "h5", "h2", "h1", "h3"]);
  });
});

describe("the front page", () => {
  it("names the space and counts pages and sections", () => {
    expect(kbTitle("Demo Team")).toBe("Demo Team knowledge base");
    expect(kbSubtitle("company", 24, 3)).toBe("The company wiki. Every page here is verified by its owner. 24 pages, 3 sections.");
    expect(kbSubtitle("team", 1, 1)).toBe("This team's wiki. Every page here is verified by its owner. 1 page, 1 section.");
    expect(kbSubtitle("company", 0, 0)).toBe("The company wiki. Every page here is verified by its owner.");
  });

  it("lists the newest verifications, never a draft", () => {
    expect(recentlyVerified(T).map((r) => r.item.docId)).toEqual(["h1", "h2", "f1"]);
  });

  it("searches names, text, tags and sections; a name match comes first", () => {
    expect(searchKb(T, "  ")).toEqual([]);
    expect(searchKb(T, "remote").map((r) => r.docId)).toEqual(["h1"]);
    expect(searchKb(T, "claims").map((r) => r.docId)).toEqual(["f1"]);
    // "work" is in two names and one excerpt.
    expect(searchKb(T, "work").map((r) => r.docId).slice(0, 2).sort()).toEqual(["h1", "h3"]);
    expect(searchKb(T, "finance").map((r) => r.docId).sort()).toEqual(["f1", "f2"]);
    expect(searchKb(T, "zebra")).toEqual([]);
  });

  it("says what to do when there is nothing to show", () => {
    expect(kbEmptyState({ hasKb: false, isAdmin: true, writes: false, spaceKind: "company" }).action).toBe("setup");
    expect(kbEmptyState({ hasKb: false, isAdmin: false, writes: false, spaceKind: "team" }).action).toBeNull();
    expect(kbEmptyState({ hasKb: true, isAdmin: false, writes: true, spaceKind: "company" }).action).toBe("new-page");
    expect(kbEmptyState({ hasKb: true, isAdmin: false, writes: false, spaceKind: "company" }).action).toBeNull();
  });
});
