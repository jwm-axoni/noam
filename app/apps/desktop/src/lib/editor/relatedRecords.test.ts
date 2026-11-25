import { describe, expect, it, vi } from "vitest";
import {
  approvalLabel,
  createLocalRelatedSource,
  parseRelatedBlock,
  propertyText,
  relatedCountLabel,
  relationLabel,
  relativeTime,
  resolveRelatedRecords,
  type RelatedRecord,
} from "./relatedRecords";

const row = (docId: string, title: string): RelatedRecord => ({
  docId,
  title,
  path: `SOPs/${title}.md`,
  properties: {},
  updatedAt: null,
  approval: null,
});

describe("related block body", () => {
  it("reads the relation and up to two columns", () => {
    expect(parseRelatedBlock("relation: governs")).toEqual({ relation: "governs", columns: ["owner"] });
    expect(parseRelatedBlock("relation: Governs\ncolumns: owner, stage, extra")).toEqual({
      relation: "governs",
      columns: ["owner", "stage"],
    });
    expect(parseRelatedBlock("")).toBeNull();
    expect(parseRelatedBlock("relation: not an id")).toBeNull();
  });
});

describe("related records resolver", () => {
  it("leaves a record the viewer cannot read ABSENT, keeps order, drops duplicates and other relations", async () => {
    const readable = new Map([
      ["sop", row("sop", "Opportunity Management SOP")],
      ["tpl", row("tpl", "Proposal Template")],
    ]);
    const rows = await resolveRelatedRecords(
      [
        { relationshipId: "governs", targetDocId: "sop" },
        { relationshipId: "governs", targetDocId: "hidden" },
        { relationshipId: "mentions", targetDocId: "tpl" },
        { relationshipId: "governs", targetDocId: "tpl" },
        { relationshipId: "governs", targetDocId: "sop" },
        { relationshipId: "governs", targetDocId: null },
      ],
      "governs",
      async (id) => readable.get(id) ?? null,
    );
    expect(rows.map((r) => r.docId)).toEqual(["sop", "tpl"]);
    // The count the view shows is the rows it shows: nothing reveals the hidden one.
    expect(relatedCountLabel(rows.length)).toBe("2 related records");
    expect(JSON.stringify(rows)).not.toContain("hidden");
  });

  it("treats a failing lookup like an unreadable record", async () => {
    const rows = await resolveRelatedRecords(
      [{ relationshipId: "governs", targetDocId: "x" }],
      "governs",
      () => Promise.reject(new Error("403")),
    );
    expect(rows).toEqual([]);
  });

  it("desktop source: only notes on this device become rows, with property, mtime and approval", async () => {
    const approval = vi.fn(async (id: string) => (id === "sop" ? ("approved" as const) : ("draft" as const)));
    const source = createLocalRelatedSource({
      relationships: async () => [
        { relationshipId: "governs", targetNoteId: "sop", targetPath: "SOPs/Opportunity Management SOP.md" },
        { relationshipId: "governs", targetNoteId: "gone", targetPath: null },
        { relationshipId: "governs", targetNoteId: "tpl", targetPath: "SOPs/Proposal Template.md" },
      ],
      noteMeta: async (path) =>
        path.includes("Opportunity")
          ? { id: "sop", path, mtime: 1_700_000_000, frontmatter: JSON.stringify({ owner: "Sample Owner" }) }
          : { id: "tpl", path, mtime: 0, frontmatter: null },
      approval,
    });
    const rows = await source({ relation: "governs", columns: ["owner"] });
    expect(rows.map((r) => [r.title, r.properties.owner, r.approval])).toEqual([
      ["Opportunity Management SOP", "Sample Owner", "approved"],
      ["Proposal Template", "", "draft"],
    ]);
    expect(rows[0].updatedAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(approval).not.toHaveBeenCalledWith("gone");
  });
});

describe("related view labels", () => {
  it("formats relation names, counts, statuses and times", () => {
    expect(relationLabel("governs")).toBe("Governs");
    expect(relationLabel("owned_by")).toBe("Owned by");
    expect(relatedCountLabel(1)).toBe("1 related record");
    expect(approvalLabel("approved")).toBe("Approved");
    expect(approvalLabel("draft")).toBe("Draft");
    expect(approvalLabel("none")).toBe("Not approved");
    const now = new Date(2026, 10, 25, 12);
    expect(relativeTime(new Date(2026, 10, 25, 1).toISOString(), now)).toBe("today");
    expect(relativeTime(new Date(2026, 10, 23).toISOString(), now)).toBe("2 days ago");
    expect(relativeTime(new Date(2026, 10, 16).toISOString(), now)).toBe("last week");
    expect(relativeTime(null, now)).toBe("");
  });

  it("reads frontmatter JSON values as text", () => {
    expect(propertyText('{"owner":"Sample Owner"}', "owner")).toBe("Sample Owner");
    expect(propertyText('{"tags":["a","b"]}', "tags")).toBe("a, b");
    expect(propertyText("not json", "owner")).toBe("");
    expect(propertyText(null, "owner")).toBe("");
  });
});
