import { describe, expect, it } from "vitest";
import type { NoteSharing, SharingGrant } from "../../lib/api";
import {
  addCandidates,
  addPlaceholder,
  avatarList,
  countHeading,
  isStarred,
  managedNotice,
  managedNoticeText,
  maskLink,
  peopleRows,
  permOptions,
  planStar,
  publishView,
  shareErrorText,
  starredRows,
  summaryLabel,
} from "../shareModel";

const member = (userId: string, name: string, role = "member", permission: "edit" | "view" | "none" = "edit") => ({
  userId,
  name,
  email: `${userId}@example.test`,
  role,
  permission,
  capped: false,
});

const grant = (over: Partial<SharingGrant>): SharingGrant => ({
  id: "g",
  resourceType: "file",
  resourceId: "doc",
  inherited: false,
  folderName: null,
  principalType: "user",
  principalId: "u",
  principalName: null,
  groupKind: null,
  memberIds: [],
  stewardIds: [],
  permission: "view",
  createdBy: null,
  createdByName: null,
  canChange: true,
  ...over,
});

/** The mockup's note: HR (6 people, from the folder), its owner, the vault owner, one person by name. */
function hrNote(): NoteSharing {
  const hr = ["pn", "a", "b", "c", "d", "e"];
  return {
    members: [
      member("me", "Demo Owner", "owner"),
      member("pn", "Priya Nair"),
      ...["a", "b", "c", "d", "e"].map((id) => member(id, `HR ${id}`)),
      member("lo", "Lena Ortiz", "member", "view"),
      member("x", "Out Sider", "member", "none"),
    ],
    agents: [],
    grants: [
      grant({
        id: "hr",
        resourceType: "folder",
        resourceId: "f-hr",
        inherited: true,
        folderName: "HR",
        principalType: "group",
        principalId: "grp-hr",
        principalName: "HR",
        groupKind: "department",
        memberIds: hr,
        stewardIds: ["pn"],
        permission: "edit",
      }),
      grant({ id: "lena", principalId: "lo", createdBy: "pn", createdByName: "Priya Nair" }),
    ],
    managed: { folderId: "f-hr", name: "HR", ownerGroupId: "grp-hr", ownerGroupName: "HR", ownerMemberIds: hr },
    groups: [
      { id: "grp-hr", name: "HR", kind: "department", memberCount: 6 },
      { id: "grp-sales", name: "Sales", kind: "group", memberCount: 4 },
    ],
    createdBy: "pn",
    viewer: { userId: "me", stewardCap: null },
  } as unknown as NoteSharing;
}

describe("summary label", () => {
  it("names the group and counts the people outside it", () => {
    expect(summaryLabel(hrNote(), "me")).toBe("HR + 2 people");
  });
  it("says Share when the caller may not see who has access", () => {
    expect(summaryLabel(null, "me")).toBe("Share");
  });
  it("says Everyone in the vault when every member can open it", () => {
    const s = hrNote();
    s.members = s.members.map((m) => ({ ...m, permission: "view" as const }));
    expect(summaryLabel(s, "me")).toBe("Everyone in the vault");
  });
  it("says Only you, and counts people with no group", () => {
    const s = { ...hrNote(), grants: [] };
    s.members = [member("me", "Me", "owner"), member("o", "O", "member", "none")];
    expect(summaryLabel(s, "me")).toBe("Only you");
    s.members[1] = member("o", "O", "member", "view");
    s.members.push(member("p", "P", "member", "none"));
    expect(summaryLabel(s, "me")).toBe("2 people");
  });
  it("adds further groups", () => {
    const s = hrNote();
    s.grants.push(grant({ id: "s", principalType: "group", principalId: "grp-s", principalName: "Sales", memberIds: ["lo"] }));
    expect(summaryLabel(s, "me")).toBe("HR + 1 group + 1 person");
  });
});

describe("avatars and heading", () => {
  it("puts the owner and people shared by name first, then +N", () => {
    const { faces, more } = avatarList(hrNote());
    expect(faces.map((f) => f.userId)).toEqual(["pn", "lo", "me"]);
    expect(faces[0].initials).toBe("PN");
    expect(more).toBe(5);
    expect(countHeading(hrNote())).toBe("8 people can open this");
  });
  it("draws nothing without the server's answer", () => {
    expect(avatarList(null)).toEqual({ faces: [], more: 0 });
  });
});

describe("people rows", () => {
  it("lists group, owner, vault owner and the person by name, in that order", () => {
    const rows = peopleRows(hrNote(), "me");
    expect(rows.map((r) => r.title)).toEqual(["HR", "Priya Nair", "Demo Owner", "Lena Ortiz"]);
    expect(rows[0].sub).toBe("Department · 6 people · from the folder HR");
    expect(rows[0].grant?.id).toBe("hr");
    expect(rows[1]).toMatchObject({ sub: "Owner of this note · HR steward", right: "Owner", grant: null });
    expect(rows[2]).toMatchObject({ you: true, sub: "Vault owner", right: "Can edit", grant: null });
    expect(rows[3]).toMatchObject({ sub: "Shared by Priya Nair", value: "view" });
  });
  it("offers a control only where the server says the caller may change the row", () => {
    const s = hrNote();
    s.grants[0].canChange = false;
    const rows = peopleRows(s, "me");
    expect(rows[0].grant).toBeNull();
    expect(rows[0].right).toBe("Can edit");
  });
  it("never offers the vault posture from a note", () => {
    const s = hrNote();
    s.grants.push(grant({ id: "v", resourceType: "vault", inherited: true, principalType: "org", permission: "edit", canChange: true }));
    const row = peopleRows(s, "me").find((r) => r.key === "v")!;
    expect(row).toMatchObject({ title: "Everyone in the vault", grant: null });
    expect(row.sub).toContain("vault setting");
  });
  it("says when the person gets more, or less, than the row grants", () => {
    const s = hrNote();
    s.members = s.members.map((m) => (m.userId === "lo" ? { ...m, permission: "edit" as const } : m));
    expect(peopleRows(s, "me")[3].sub).toBe("Shared by Priya Nair · edit via another grant");
    s.grants[1].permission = "edit";
    s.members = s.members.map((m) => (m.userId === "lo" ? { ...m, permission: "view" as const } : m));
    expect(peopleRows(s, "me")[3].sub).toBe("Shared by Priya Nair · capped at view here");
  });
  it("skips a by-name row for someone no longer in the vault", () => {
    const s = hrNote();
    s.grants.push(grant({ id: "gone", principalId: "ghost" }));
    expect(peopleRows(s, "me").some((r) => r.key === "gone")).toBe(false);
  });
  it("limits a view-capped steward to Can view", () => {
    const s = hrNote();
    expect(permOptions(s)).toEqual(["edit", "view"]);
    s.viewer.stewardCap = "view";
    expect(permOptions(s)).toEqual(["view"]);
  });
});

describe("managed space", () => {
  it("words the notice and the field", () => {
    const n = managedNotice(hrNote())!;
    expect(managedNoticeText(n)).toBe("In HR, a managed space. Only HR can be added, and it can't be published.");
    expect(addPlaceholder(hrNote())).toBe("Add someone from HR…");
    expect(managedNotice({ ...hrNote(), managed: null })).toBeNull();
  });
  it("offers only the owning department and its members, minus anyone shared on the note", () => {
    const c = addCandidates(hrNote(), "");
    expect(c.map((x) => x.principalId)).toEqual(["grp-hr", "pn", "a", "b", "c", "d", "e"]);
    expect(addCandidates(hrNote(), "priya").map((x) => x.label)).toEqual(["Priya Nair"]);
  });
  it("offers every group and member outside a managed space", () => {
    const s = { ...hrNote(), managed: null };
    const c = addCandidates(s, "", 50).map((x) => x.principalId);
    expect(c).toContain("grp-sales");
    expect(c).toContain("x");
    expect(c).not.toContain("lo"); // already shared on the note
    expect(addPlaceholder(s)).toBe("Add someone…");
  });
});

describe("publish tab and refusals", () => {
  it("is off in a managed space, whatever the link says", () => {
    expect(publishView(hrNote(), { status: "loading" }).kind).toBe("managed");
  });
  it("shows the link, its absence, or the refusal", () => {
    const s = { ...hrNote(), managed: null };
    expect(publishView(s, { status: "ready", url: null, createdAt: null })).toEqual({ kind: "off" });
    expect(publishView(s, { status: "ready", url: "https://h/p/abc", createdAt: "t" })).toMatchObject({ kind: "on" });
    expect(publishView(null, { status: "error", error: { body: { error: "Not allowed to manage sharing here" } } })).toEqual({
      kind: "refused",
      text: "Not allowed to manage sharing here",
    });
  });
  it("puts egress refusals in plain words", () => {
    expect(shareErrorText({ body: { error: "egress_blocked", reason: "managed_space_no_public_link" } })).toMatch(/managed space/);
    expect(shareErrorText({ body: { error: "A steward can grant at most view here" } })).toBe("A steward can grant at most view here");
    expect(shareErrorText(new Error("boom"))).toBe("boom");
  });
  it("masks a link's token", () => {
    expect(maskLink("https://host/p/secret123")).toBe("https://host/p/••••••••");
  });
});

describe("stars", () => {
  const drawn = ["inbox", "all_notes", "teams", "folders"];
  const fresh = { order: ["inbox", "all_notes", "archive", "teams", "folders"], hidden: ["archive"], pinned: [{ kind: "folder", id: "f" }], updatedAt: "2026-01-01" };
  it("adds one pin and keeps everything else another tab saved", () => {
    const plan = planStar(fresh, "d1", true, drawn);
    expect(plan).toEqual({ prefs: { order: fresh.order, hidden: ["archive"], pinned: [{ kind: "folder", id: "f" }, { kind: "note", id: "d1" }] } });
  });
  it("removes only that note's pin, and is a no-op when nothing changes", () => {
    const starred = { ...fresh, pinned: [...fresh.pinned, { kind: "note", id: "d1" }] };
    expect(planStar(starred, "d1", false, drawn)).toEqual({ prefs: { order: fresh.order, hidden: ["archive"], pinned: fresh.pinned } });
    expect(planStar(starred, "d1", true, drawn)).toBeNull();
    expect(isStarred(starred, "d1")).toBe(true);
  });
  it("saves the drawn order when the person never saved one", () => {
    const plan = planStar({ ...fresh, updatedAt: null }, "d1", true, drawn) as { prefs: { order: string[] } };
    expect(plan.prefs.order).toEqual(["inbox", "all_notes", "teams", "folders", "archive"]);
  });
  it("refuses past the server's pin limit", () => {
    const full = { ...fresh, pinned: Array.from({ length: 200 }, (_, i) => ({ kind: "note", id: `n${i}` })) };
    expect(planStar(full, "d1", true, drawn)).toEqual({ error: expect.stringMatching(/200/) });
  });
  it("draws starred notes the reader can open, in star order, skipping the rest", () => {
    const prefs = { order: [], hidden: [], pinned: [{ kind: "note", id: "b" }, { kind: "folder", id: "f" }, { kind: "note", id: "gone" }, { kind: "note", id: "a" }] };
    const notes = [
      { docId: "a", path: "HR/Policies/Remote work.md" },
      { docId: "b", path: "IT/Get a laptop.md" },
    ];
    expect(starredRows(prefs, notes)).toEqual([
      { docId: "b", label: "Get a laptop" },
      { docId: "a", label: "Remote work" },
    ]);
    expect(starredRows(null, notes)).toEqual([]);
  });
});
