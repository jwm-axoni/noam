import { describe, expect, it } from "vitest";
import { agentRows, sourceRows, syncedLabel, syncedTitle, visibleSections } from "../sidebarModel";
import type { Participant } from "../../lib/presence/participants";

const ALL = ["factories_section", "agents_section", "sources_section"];

describe("agents and sources sections", () => {
  it("sit between Factories and Types, in the mockup's order", () => {
    expect(visibleSections(null, ALL)).toEqual([
      "inbox",
      "all_notes",
      "teams",
      "factories",
      "agents",
      "sources",
      "types",
      "folders",
    ]);
  });
  it("each follow their own feature, and stay out until features answer", () => {
    expect(visibleSections(null, ["agents_section"])).toContain("agents");
    expect(visibleSections(null, ["agents_section"])).not.toContain("sources");
    expect(visibleSections(null, ["sources_section"])).toContain("sources");
    expect(visibleSections(null, null)).not.toContain("agents");
    expect(visibleSections(null, null)).not.toContain("sources");
  });
  it("can be hidden by the person's own prefs", () => {
    const prefs = { order: [], hidden: ["agents"], pinned: [], updatedAt: "2026-11-25T00:00:00Z" };
    expect(visibleSections(prefs, ALL)).not.toContain("agents");
    expect(visibleSections(prefs, ALL)).toContain("sources");
  });
});

describe("agentRows", () => {
  const p = (id: string, kind: "human" | "agent", displayName: string): Participant => ({
    id,
    kind,
    displayName,
    color: "#2981fb",
    harness: kind === "agent" ? "custom" : null,
    createdAt: "2026-11-01T00:00:00Z",
  });
  it("keeps agents only, sorted by name", () => {
    const rows = agentRows([p("1", "human", "Ana"), p("2", "agent", "Sales researcher"), p("3", "agent", "Docs steward")]);
    expect(rows.map((r) => r.name)).toEqual(["Docs steward", "Sales researcher"]);
  });
});

describe("syncedLabel", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  const src = (lastRunAt: string | null, lastRunStatus: string | null = "succeeded", enabled = true) => ({
    lastRunAt,
    lastRunStatus,
    enabled,
  });
  it("words the last run the way the mockup does", () => {
    expect(syncedLabel(src("2026-11-25T11:55:00Z"), now)).toBe("5m ago");
    expect(syncedLabel(src("2026-11-25T11:59:40Z"), now)).toBe("just now");
    expect(syncedLabel(src("2026-11-25T09:00:00Z"), now)).toBe("3h ago");
    expect(syncedLabel(src("2026-11-22T12:00:00Z"), now)).toBe("3d ago");
  });
  it("says so when a source never ran, failed, or is paused", () => {
    expect(syncedLabel(src(null, null), now)).toBe("never synced");
    expect(syncedLabel(src("2026-11-25T11:55:00Z", "failed"), now)).toBe("failed");
    expect(syncedLabel(src("2026-11-25T11:55:00Z", "partial"), now)).toBe("incomplete");
    expect(syncedLabel(src("2026-11-25T11:55:00Z", "succeeded", false), now)).toBe("paused");
    expect(syncedLabel(src("not a date"), now)).toBe("never synced");
  });
  it("never reads a clock skew as a negative age", () => {
    expect(syncedLabel(src("2026-11-25T12:10:00Z"), now)).toBe("just now");
  });
});

describe("sourceRows", () => {
  it("sorts by name and flags a failed run", () => {
    const now = Date.parse("2026-11-25T12:00:00Z");
    const rows = sourceRows(
      [
        { id: "b", name: "Release notes", lastRunAt: null, lastRunStatus: "failed", enabled: true },
        { id: "a", name: "Help center", lastRunAt: "2026-11-25T11:55:00Z", lastRunStatus: "succeeded", enabled: true },
      ],
      now,
    );
    expect(rows).toEqual([
      { id: "a", name: "Help center", note: "5m ago", failed: false },
      { id: "b", name: "Release notes", note: "failed", failed: true },
    ]);
  });
});

describe("syncedTitle", () => {
  it("spells the note out for the tooltip", () => {
    expect(syncedTitle("5m ago")).toBe("Synced 5m ago");
    expect(syncedTitle("failed")).toBe("The last sync failed");
    expect(syncedTitle("incomplete")).toBe("The last sync skipped some pages");
    expect(syncedTitle("never synced")).toBe("Not synced: never run");
    expect(syncedTitle("paused")).toBe("Not synced: paused");
  });
});
