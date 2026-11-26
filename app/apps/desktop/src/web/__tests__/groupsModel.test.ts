import { describe, expect, it } from "vitest";
import type { GroupAccessOverride, Member } from "../../lib/api";
import type { GroupPlacement, OrgGroup } from "../../lib/featureTypes";
import {
  accessChips,
  addSteward,
  chipsShown,
  groupDetail,
  groupLists,
  nameIndex,
  peopleById,
  pickGroup,
  placementErrorText,
  placementPick,
  placementReset,
  placementRows,
  possessive,
  scimTokenName,
  scimTokenRows,
  removeSteward,
  stewardErrorText,
  syncBanner,
} from "../groupsModel";

const NOW = Date.parse("2026-11-26T12:00:00Z");
const groups: OrgGroup[] = [
  { id: "g-hb", name: "Handbook editors", kind: "group", members: ["u1"], externalId: null, stewards: [] },
  { id: "d-sales", name: "Sales", kind: "department", members: ["u3"], externalId: "ext-sales", stewards: [] },
  { id: "d-hr", name: "HR", kind: "department", members: ["u3", "u2", "u2", "gone"], externalId: "ext-hr", stewards: ["u2"] },
];
const member = (userId: string, name: string): Member => ({ id: userId, userId, organizationId: "o", role: "member", user: { id: userId, name, email: `${userId}@example.com` } });
const people = peopleById([member("u1", "Demo Owner"), member("u2", "Priya Nair"), member("u3", "Sara Adams")]);

describe("the two lists", () => {
  it("sorts departments and groups apart, counting each person once", () => {
    expect(groupLists(groups)).toEqual({
      departments: [
        { id: "d-hr", name: "HR", count: "3 people" },
        { id: "d-sales", name: "Sales", count: "1 person" },
      ],
      groups: [{ id: "g-hb", name: "Handbook editors", count: "1 person" }],
    });
  });

  it("opens the asked-for group, else the first department", () => {
    expect(pickGroup(groups, "g-hb")).toBe("g-hb");
    expect(pickGroup(groups, "missing")).toBe("d-hr");
    expect(pickGroup([groups[0]], null)).toBe("g-hb");
    expect(pickGroup([], null)).toBeNull();
  });

  it("opens the first department that has access rows or stewards, not simply the first by name", () => {
    const depts: OrgGroup[] = [
      { id: "d-a", name: "Accounts", kind: "department", members: [], externalId: "x", stewards: [] },
      { id: "d-o", name: "Operations", kind: "department", members: [], externalId: "y", stewards: [] },
      { id: "d-p", name: "People", kind: "department", members: ["u"], externalId: "z", stewards: ["u"] },
    ];
    const row = (groupId: string) => ({ id: `s-${groupId}`, groupId, vaultId: "v", resourceType: "folder" as const, resourceId: "f", permission: "edit" as const });
    expect(pickGroup(depts, null)).toBe("d-p");
    expect(pickGroup(depts, null, [row("d-o")])).toBe("d-o");
    expect(pickGroup(depts.map((d) => ({ ...d, stewards: [] })), null)).toBe("d-a");
    expect(pickGroup(depts, "d-a", [row("d-o")])).toBe("d-a");
  });
});

describe("the open group", () => {
  it("lists stewards first and marks who came from the identity provider", () => {
    const d = groupDetail(groups[2], people);
    expect(d).toMatchObject({ kindLabel: "Department", provisioned: true, membersNote: "Add or remove people in your identity provider" });
    expect(d.members.map((x) => [x.name, x.steward])).toEqual([
      ["Priya Nair", true],
      ["Former member", false],
      ["Sara Adams", false],
    ]);
    expect(d.stewards.map((s) => s.name)).toEqual(["Priya Nair"]);
    expect(d.stewardCandidates.map((s) => s.userId)).toEqual(["u3"]);
  });

  it("gives a plain group no stewards", () => {
    const d = groupDetail({ ...groups[0], stewards: ["u1"] }, people);
    expect(d).toMatchObject({ kindLabel: "Group", provisioned: false, stewards: [] });
  });

  it("writes the stewards line's possessive", () => {
    expect(possessive("HR")).toBe("HR's");
    expect(possessive("Operations")).toBe("Operations'");
  });

  it("edits the steward list without repeats", () => {
    expect(addSteward(["a"], "b")).toEqual(["a", "b"]);
    expect(addSteward(["a"], "a")).toEqual(["a"]);
    expect(removeSteward(["a", "b"], "a")).toEqual(["b"]);
  });

  it("names what a group can open, folders first, unknown targets left out", () => {
    const names = nameIndex([
      { folders: [{ id: "f-hr", path: "HR" }, { id: "f-pol", path: "HR/Policies" }], notes: [{ id: "n1", relPath: "HR/Onboarding.md" }] },
    ]);
    const rows: GroupAccessOverride[] = [
      { id: "1", groupId: "d-hr", vaultId: "v", resourceType: "file", resourceId: "n1", permission: "view" },
      { id: "2", groupId: "d-hr", vaultId: "v", resourceType: "folder", resourceId: "f-pol", permission: "edit" },
      { id: "3", groupId: "d-hr", vaultId: "v", resourceType: "folder", resourceId: "f-hr", permission: "edit" },
      { id: "4", groupId: "d-hr", vaultId: "v", resourceType: "folder", resourceId: "f-secret", permission: "edit" },
      { id: "5", groupId: "d-sales", vaultId: "v", resourceType: "folder", resourceId: "f-hr", permission: "view" },
      { id: "6", groupId: "d-hr", vaultId: null, resourceType: "vault", resourceId: "o", permission: "view" },
    ];
    const chips = accessChips("d-hr", rows, names);
    expect(chips.map((c) => [c.kind, c.label])).toEqual([
      ["vault", "Entire workspace"],
      ["folder", "HR"],
      ["folder", "Policies"],
      ["note", "Onboarding"],
    ]);
    expect(chipsShown(chips)).toMatchObject({ more: 1 });
    expect(chipsShown(chips).shown).toHaveLength(3);
  });
});

describe("the identity-provider banner", () => {
  it("shows only when something is synced", () => {
    expect(syncBanner([groups[0]], [], NOW)).toBeNull();
    expect(syncBanner(groups, [], NOW)).toBe("no changes yet");
    expect(
      syncBanner([], [{ id: "t", name: "IdP", tokenPrefix: "p", createdAt: "", lastUsedAt: "2026-11-26T11:56:00Z" }], NOW),
    ).toBe("last change 4 min ago");
  });

  it("puts a steward refusal in plain words", () => {
    expect(stewardErrorText({ body: { code: "not_in_department", error: "x" } })).toBe("A steward has to be in the department.");
  });
});

describe("sync tokens", () => {
  it("lists tokens newest first by prefix and names a new one", () => {
    const rows = scimTokenRows(
      [
        { id: "a", name: "Old", tokenPrefix: "scim_aaaaaaa", createdAt: "2026-10-02T09:00:00Z", lastUsedAt: null },
        { id: "b", name: "Identity provider", tokenPrefix: "scim_bbbbbbb", createdAt: "2026-11-26T11:58:00Z", lastUsedAt: "2026-11-26T11:56:00Z" },
      ],
      NOW,
    );
    expect(rows.map((r) => [r.id, r.label, r.created, r.lastUsed])).toEqual([
      ["b", "scim_bbbbbbb…", "2 min ago", "4 min ago"],
      ["a", "scim_aaaaaaa…", "Oct 2", "Never"],
    ]);
    expect(scimTokenName("  ")).toBe("Identity provider");
    expect(scimTokenName(" Directory sync ")).toBe("Directory sync");
  });
});

describe("Part of + Lead pickers (option A)", () => {
  const groups: OrgGroup[] = [
    { id: "g-sales", name: "Sales", kind: "department", members: [] },
    { id: "g-ops", name: "GTM Ops", kind: "department", members: [] },
    { id: "g-desk", name: "Deal desk", kind: "department", members: ["u-dana", "u-marcus"] },
  ];
  const members = [
    { userId: "u-marcus", name: "Marcus Reed", email: "marcus@demo.example" },
    { userId: "u-dana", name: "Dana Ruiz", email: "dana@demo.example" },
  ];
  const view = (over: Partial<GroupPlacement> = {}): GroupPlacement => ({
    groupId: "g-desk",
    name: "Deal desk",
    parent: { current: { groupId: "g-ops", name: "GTM Ops" }, source: "directory", directory: { groupId: "g-ops", name: "GTM Ops" } },
    lead: { current: { userId: "u-dana", name: "Dana Ruiz" }, source: "admin", directory: { userId: "u-marcus", name: "Marcus Reed" } },
    ...over,
  });

  it("offers every other team (top level first) and the team's members (no lead first)", () => {
    const rows = placementRows(view(), groups, members);
    expect(rows.parent.options.map((o) => o.label)).toEqual(["Top level", "GTM Ops", "Sales"]);
    expect(rows.parent.value).toBe("g-ops");
    expect(rows.lead.options.map((o) => o.label)).toEqual(["No lead", "Dana Ruiz", "Marcus Reed"]);
    expect(rows.lead.value).toBe("u-dana");
    expect(rows.lead.leadName).toBe("Dana Ruiz");
  });

  it("says where each answer comes from, with the way back to the directory", () => {
    const rows = placementRows(view(), groups, members);
    expect(rows.parent.fixed).toBe(false);
    expect(rows.parent.resetLabel).toBeNull();
    expect(rows.lead.fixed).toBe(true);
    expect(rows.lead.resetLabel).toBe("Use directory (Marcus Reed)");
    const top = placementRows(
      view({ parent: { current: { groupId: "g-sales", name: "Sales" }, source: "admin", directory: null } }),
      groups,
      members,
    );
    expect(top.parent.resetLabel).toBe("Use directory (top level)");
  });

  it("keeps a current answer the lists no longer hold", () => {
    const rows = placementRows(
      view({ lead: { current: { userId: "u-gone", name: "Pat Lee" }, source: "admin", directory: null } }),
      groups,
      members,
    );
    expect(rows.lead.options[rows.lead.options.length - 1]).toEqual({ value: "u-gone", label: "Pat Lee" });
    expect(rows.lead.resetLabel).toBe("Use directory (no lead)");
  });

  it("builds the PUT bodies", () => {
    const rows = placementRows(view(), groups, members);
    expect(placementPick("parent", "g-ops", rows)).toBeNull();
    expect(placementPick("parent", "", rows)).toEqual({ parent: { groupId: null } });
    expect(placementPick("lead", "u-marcus", rows)).toEqual({ lead: { userId: "u-marcus" } });
    expect(placementReset("lead")).toEqual({ lead: "directory" });
    expect(placementReset("parent")).toEqual({ parent: "directory" });
  });

  it("puts refusals in plain words", () => {
    expect(placementErrorText({ body: { code: "team_loop" } }, "GTM Ops", "Deal desk")).toBe(
      "Deal desk is already inside GTM Ops, so it can't be the team GTM Ops is part of.",
    );
    expect(placementErrorText({ body: { code: "not_a_member" } }, "Deal desk", null)).toBe("The lead has to be a member of this workspace.");
  });
});
