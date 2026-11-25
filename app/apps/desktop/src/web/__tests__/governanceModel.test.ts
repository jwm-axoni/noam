import { describe, expect, it } from "vitest";
import type { GovernancePolicy } from "../../lib/governanceTypes";
import {
  addableFolders,
  addFolderRule,
  governanceErrorText,
  intervalRows,
  parseDays,
  removeFolderRule,
  reviewerFromKey,
  reviewerKey,
  reviewerOptions,
  setAiMode,
  setDefault,
  setFolderRule,
  setStale,
  sweepLine,
  toggleRecipient,
} from "../governanceModel";

const policy = (): GovernancePolicy => ({
  default: { reviewIntervalDays: 180, reviewer: { kind: "owner" } },
  folders: [
    { folderId: "f-legal", reviewIntervalDays: 60, reviewer: { kind: "group", groupId: "g-legal" } },
    { folderId: "f-meet", reviewIntervalDays: null, reviewer: { kind: "owner" } },
  ],
  stale: { afterNoEditDays: 120, approvalDriftDays: 7, reviewDueCounts: true, flagUnapprovedInManagedAfterDays: null },
  feedRecipients: ["note_owner"],
  aiStaleMode: "normal",
});
const folders = [
  { id: "f-legal", path: "Legal" },
  { id: "f-meet", path: "Meeting notes" },
  { id: "f-hr", path: "HR/Policies" },
  { id: "f-sales", path: "Sales/Playbook" },
];
const managed = [
  { folderId: "f-legal", vaultId: "v1", path: "Legal" },
  { folderId: "f-hr", vaultId: "v1", path: "HR/Policies" },
];

describe("days", () => {
  it("empty is off, whole numbers in range pass, the rest say why", () => {
    expect(parseDays("  ", 1)).toEqual({ ok: true, value: null });
    expect(parseDays(" 90 ", 1)).toEqual({ ok: true, value: 90 });
    expect(parseDays("0", 0)).toEqual({ ok: true, value: 0 });
    expect(parseDays("0", 1)).toEqual({ ok: false, message: "Use 1 to 3650 days." });
    expect(parseDays("3651", 1)).toMatchObject({ ok: false });
    expect(parseDays("1.5", 1)).toEqual({ ok: false, message: "Use a whole number of days." });
    expect(parseDays("-3", 0)).toMatchObject({ ok: false });
  });
});

describe("reviewers", () => {
  it("round-trip through a select value and keep a deleted group visible", () => {
    for (const r of [{ kind: "owner" }, { kind: "admins" }, { kind: "group", groupId: "g1" }] as const) {
      expect(reviewerFromKey(reviewerKey(r))).toEqual(r);
    }
    const groups = [{ id: "g1", name: "Legal stewards", kind: "group" as const, members: [] }];
    expect(reviewerOptions(groups).map((o) => o.label)).toEqual(["Note owner", "Admins", "Legal stewards"]);
    expect(reviewerOptions(groups, { kind: "group", groupId: "gone" }).slice(-1)[0]).toEqual({ value: "group:gone", label: "A deleted group" });
  });
});

describe("interval rows", () => {
  it("label folders by path, mark managed ones, and offer the rest managed first", () => {
    expect(intervalRows(policy(), folders, managed).map((r) => [r.label, r.managed, r.days])).toEqual([
      ["Legal", true, 60],
      ["Meeting notes", false, null],
    ]);
    expect(addableFolders(policy(), folders, managed).map((f) => f.label)).toEqual(["HR / Policies", "Sales / Playbook"]);
    const other = { ...policy(), folders: [{ folderId: "f-x", reviewIntervalDays: 30, reviewer: { kind: "owner" as const } }] };
    expect(intervalRows(other, folders, [])[0].label).toBe("A folder in another vault");
  });
});

describe("edits", () => {
  it("each return a whole new policy and leave the old one alone", () => {
    const p = policy();
    const added = addFolderRule(p, "f-hr");
    expect(added.folders.slice(-1)[0]).toEqual({ folderId: "f-hr", reviewIntervalDays: 180, reviewer: { kind: "owner" } });
    expect(p.folders).toHaveLength(2);
    expect(addFolderRule(added, "f-hr")).toBe(added);
    expect(addFolderRule(setDefault(p, { reviewIntervalDays: null }), "f-hr").folders.slice(-1)[0].reviewIntervalDays).toBe(90);
    expect(setFolderRule(p, "f-legal", { reviewIntervalDays: null }).folders[0]).toMatchObject({ reviewIntervalDays: null });
    expect(removeFolderRule(p, "f-meet").folders.map((f) => f.folderId)).toEqual(["f-legal"]);
    expect(setStale(p, { afterNoEditDays: null }).stale).toEqual({ ...p.stale, afterNoEditDays: null });
    expect(toggleRecipient(p, "admins", true).feedRecipients).toEqual(["note_owner", "admins"]);
    expect(toggleRecipient(p, "note_owner", true).feedRecipients).toEqual(["note_owner"]);
    expect(toggleRecipient(p, "note_owner", false).feedRecipients).toEqual([]);
    expect(setAiMode(p, "hidden").aiStaleMode).toBe("hidden");
    expect(p).toEqual(policy());
  });
});

describe("status and errors", () => {
  it("say what the sweep found, in plain words", () => {
    expect(sweepLine(undefined)).toBe("Saved");
    const counts = { fresh: 9, due: 1, overdue: 2, stale: 0, unapproved: 1 };
    expect(sweepLine({ evaluated: 13, counts })).toBe("Saved · 4 notes need review (2 overdue, 1 unapproved, 1 due soon)");
    expect(sweepLine({ evaluated: 9, counts: { ...counts, due: 0, overdue: 0, unapproved: 0 } })).toBe(
      "Saved · no note needs review under these rules",
    );
    expect(governanceErrorText({ status: 403, body: {} })).toMatch(/owners and admins/);
    expect(governanceErrorText({ status: 400, body: { code: "unknown_group" } })).toMatch(/Pick another reviewer/);
    expect(governanceErrorText(new Error("boom"))).toBe("boom");
    expect(governanceErrorText(null)).toBe("Couldn't save. Try again.");
  });
});
