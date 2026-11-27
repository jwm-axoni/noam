import { describe, expect, it } from "vitest";
import type { KnowledgeBaseTree } from "../../lib/api";
import {
  GENERAL_SECTION,
  kbEmptyState,
  kbListItems,
  kbSections,
  kbSubtitle,
  kbTitle,
  recentlyVerified,
  searchKb,
  sectionIcon,
  sectionOf,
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
