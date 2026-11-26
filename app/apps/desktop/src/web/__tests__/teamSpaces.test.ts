import { describe, expect, it } from "vitest";
import type { TeamHome, TeamSpaceRow } from "../../lib/sidebarTypes";
import { buildSpaces, newNoteFolder, spaceMenu, spaceScope, switcherSub, teamSub, teamsLabel } from "../spacesModel";
import { homeCard, homeSections, homeTrail, initials, shortDay, whenLabel } from "../teamHomeModel";
import type { WebTreeFolder, WebTreeNode } from "../tree";

const note = (path: string): WebTreeNode => ({ kind: "note", docId: path, path, label: path.split("/").pop()!.replace(/\.md$/, "") });
const folder = (id: string, path: string, children: WebTreeNode[]): WebTreeFolder => ({
  kind: "folder",
  id,
  path,
  label: path.split("/").pop()!,
  children,
});

// Sales > GTM Ops > Deal desk, Sales > Sales Engineering, plus HR (no folder here).
const tree: WebTreeNode[] = [
  folder("f-sales", "Sales", [note("Sales/Plan.md")]),
  folder("f-gtm", "GTM Ops", [note("GTM Ops/Routing.md"), folder("f-deal", "GTM Ops/Deal desk", [note("GTM Ops/Deal desk/Pricing.md")])]),
  folder("f-se", "Sales Engineering", [note("Sales Engineering/Demo.md")]),
];

const row = (over: Partial<TeamSpaceRow> & { groupId: string; name: string }): TeamSpaceRow => ({
  kind: "group",
  relation: "own",
  isLead: false,
  parentId: null,
  childIds: [],
  memberCount: 3,
  teamCount: 0,
  folders: [],
  ...over,
});

const exec: TeamSpaceRow[] = [
  row({
    groupId: "sales",
    name: "Sales",
    isLead: true,
    childIds: ["gtm", "se"],
    memberCount: 150,
    teamCount: 3,
    folders: [
      { id: "f-sales", vaultId: "v", own: true },
      { id: "f-gtm", vaultId: "v" },
      { id: "f-deal", vaultId: "v" },
      { id: "f-se", vaultId: "v" },
    ],
  }),
  row({
    groupId: "gtm",
    name: "GTM Ops",
    relation: "under",
    parentId: "sales",
    childIds: ["deal"],
    teamCount: 1,
    folders: [
      { id: "f-gtm", vaultId: "v", own: true },
      { id: "f-deal", vaultId: "v" },
    ],
  }),
  row({ groupId: "deal", name: "Deal desk", relation: "under", parentId: "gtm", folders: [{ id: "f-deal", vaultId: "v", own: true }] }),
  row({ groupId: "se", name: "Sales Engineering", relation: "under", parentId: "sales", folders: [{ id: "f-se", vaultId: "v", own: true }] }),
  row({ groupId: "hr", name: "HR", relation: "under", parentId: "sales", folders: [{ id: "f-hr", vaultId: "other" }] }),
];

const build = (teamSpaces: TeamSpaceRow[]) =>
  buildSpaces({
    vaultId: "v",
    vaultName: "Demo Co",
    companyCount: 4,
    teams: null,
    teamSpaces,
    personal: { folderId: "f-me", path: "My notes - Riley" },
    tree,
  });

describe("team spaces from the tree", () => {
  const spaces = build(exec);
  const by = (k: string) => spaces.find((s) => s.key === k)!;

  it("makes a space per team with a folder here, rolling up its subtree", () => {
    expect(spaces.map((s) => s.key)).toEqual(["company", "team:deal", "team:gtm", "team:sales", "team:se", "personal"]);
    // Nested folders are drawn once: GTM Ops' roots are GTM Ops alone.
    expect(by("team:gtm").roots.map((r) => r.id)).toEqual(["f-gtm"]);
    expect(by("team:sales").count).toBe(4);
    expect(by("team:gtm").count).toBe(2);
  });

  it("says where a team sits on its card and on the switcher", () => {
    expect(by("team:sales").sub).toBe("All your teams · 150 people");
    expect(switcherSub(by("team:sales"), "Demo Co")).toBe("All your teams · 150 people");
    expect(by("team:gtm").sub).toBe("Team · 3 people");
    expect(teamSub({ relation: "own", isLead: false, teamCount: 0, memberCount: 9 })).toBe("Your team · 9 people");
    expect(teamSub({ relation: "own", isLead: true, teamCount: 0, memberCount: 1 })).toBe("Your team · 1 person");
  });

  it("scopes lists to the team and every team under it, and puts New note in its own folder", () => {
    expect(spaceScope(by("team:sales"))).toEqual({ teamGroupId: "sales", subteams: 1 });
    // Sales' outermost roots are Sales, GTM Ops and Sales Engineering; New note goes to its own.
    expect(newNoteFolder(by("team:sales"))).toEqual({ id: "f-sales", path: "Sales" });
    expect(newNoteFolder(by("team:se"))).toEqual({ id: "f-se", path: "Sales Engineering" });
  });

  it("draws the exec's menu: own card, teams under as rows folded in place, then company and My notes", () => {
    const m = spaceMenu(spaces, "team:sales", { expanded: false, openTeams: new Set() });
    expect(m.own.map((s) => s.key)).toEqual(["team:sales"]);
    expect(m.under.map((r) => [r.space.name, r.depth, r.children, r.open])).toEqual([
      ["GTM Ops", 0, 1, false],
      ["Sales Engineering", 0, 0, false],
    ]);
    expect(m.above).toEqual([]);
    expect(m.company?.key).toBe("company");
    expect(m.personal?.key).toBe("personal");
    expect(teamsLabel(by("team:gtm").teamCount!)).toBe("1 team");
  });

  it("opens a fold in place, and keeps the current team's chain open", () => {
    const opened = spaceMenu(spaces, "team:sales", { expanded: false, openTeams: new Set(["team:gtm"]) });
    expect(opened.under.map((r) => [r.space.name, r.depth])).toEqual([
      ["GTM Ops", 0],
      ["Deal desk", 1],
      ["Sales Engineering", 0],
    ]);
    const onDeal = spaceMenu(spaces, "team:deal", { expanded: false, openTeams: new Set() });
    expect(onDeal.under.map((r) => r.space.name)).toEqual(["GTM Ops", "Deal desk", "Sales Engineering"]);
  });

  it("draws a member's teams above theirs, nearest first", () => {
    const member = build([
      row({ groupId: "deal", name: "Deal desk", parentId: "gtm", memberCount: 9, folders: [{ id: "f-deal", vaultId: "v", own: true }] }),
      row({ groupId: "gtm", name: "GTM Ops", relation: "above", parentId: "sales", folders: [{ id: "f-gtm", vaultId: "v", own: true }] }),
      row({ groupId: "sales", name: "Sales", relation: "above", folders: [{ id: "f-sales", vaultId: "v", own: true }] }),
    ]);
    const m = spaceMenu(member, "team:deal", { expanded: false, openTeams: new Set() });
    expect(m.own.map((s) => s.sub)).toEqual(["Your team · 9 people"]);
    expect(m.above.map((s) => s.name)).toEqual(["GTM Ops", "Sales"]);
    expect(m.under).toEqual([]);
  });

  it("folds own teams past the menu's room, the current one always shown", () => {
    const many = build(
      ["Alpha", "Beta", "Gamma", "Delta"].map((name, i) =>
        row({ groupId: name.toLowerCase(), name, folders: [{ id: ["f-sales", "f-gtm", "f-se", "f-deal"][i], vaultId: "v", own: true }] }),
      ),
    );
    const m = spaceMenu(many, "team:gamma", { expanded: false, openTeams: new Set() });
    expect(m.own.map((s) => s.name)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(m.more).toBe(1);
    expect(spaceMenu(many, "team:gamma", { expanded: true, openTeams: new Set() }).own).toHaveLength(4);
  });
});

const home = (over: Partial<TeamHome["team"]> = {}, sections: Partial<TeamHome["sections"]> = {}): TeamHome => ({
  team: {
    groupId: "deal",
    name: "Deal desk",
    relation: "own",
    isLead: false,
    rollup: false,
    chain: [
      { groupId: "sales", name: "Sales", isSpace: true },
      { groupId: "gtm", name: "GTM Ops", isSpace: true },
    ],
    lead: { name: "Dana Ruiz", color: "#b4325a" },
    children: [],
    teamCount: 0,
    people: {
      count: 9,
      sample: [
        { name: "Dana Ruiz", color: "#b4325a" },
        { name: "Marcus Reed", color: "#2a6f97" },
        { name: "Jordan Miles", color: "#4d6b53" },
      ],
    },
    ...over,
  },
  sections: {
    knowledgeBase: {
      total: 9,
      items: [{ docId: "k1", relPath: "Deal desk/Pricing approval rules.md", team: "Deal desk", updatedAt: "2026-11-12T10:00:00Z", status: "verified" }],
    },
    projects: {
      total: 4,
      items: [{ docId: "p1", relPath: "Deal desk/Q4 pricing exceptions.md", team: "Deal desk", updatedAt: "2026-11-20T10:00:00Z", owner: "Dana Ruiz", status: "In progress" }],
    },
    meetings: {
      total: 12,
      items: [{ docId: "m1", relPath: "Deal desk/Weekly deal review.md", team: "Deal desk", updatedAt: "2026-11-24T10:00:00Z", date: "2026-11-24", people: 8 }],
    },
    working: {
      total: 23,
      items: [{ docId: "w1", relPath: "Deal desk/Exception log.md", team: "Deal desk", updatedAt: "2026-11-26T09:00:00", editor: "Dana Ruiz" }],
    },
    ...sections,
  },
});

describe("team home model", () => {
  const now = new Date("2026-11-26T15:00:00");

  it("reads days and times the way the mockup does", () => {
    expect(shortDay("2026-11-24")).toBe("Nov 24");
    expect(shortDay("nope")).toBe("");
    expect(whenLabel("2026-11-26T08:00:00", now)).toBe("today");
    expect(whenLabel("2026-11-25T08:00:00", now)).toBe("yesterday");
    expect(whenLabel("2026-11-20T08:00:00", now)).toBe("Nov 20");
    expect(initials("Dana Ruiz")).toBe("DR");
    expect(initials("cher")).toBe("C");
  });

  it("builds one team's card: Part of with the team above, the lead, faces and the rest", () => {
    const card = homeCard(home(), () => true);
    expect(card.partOf).toEqual({ chip: { groupId: "gtm", name: "GTM Ops", opens: true }, above: "Sales" });
    expect(card.lead?.name).toBe("Dana Ruiz");
    expect(card.teams).toBeNull();
    expect(card.people.faces).toHaveLength(3);
    expect(card.people.text).toBe("and 6 more");
    // A chip whose team is not one of the reader's spaces here does not open.
    expect(homeCard(home(), () => false).partOf?.chip.opens).toBe(false);
    // No faces (a team the reader is not close to): just the count.
    expect(homeCard(home({ people: { count: 9, sample: [] } }), () => true).people.text).toBe("9 people");
  });

  it("builds a roll-up's card: teams as chips and people across teams", () => {
    const card = homeCard(
      home({
        rollup: true,
        chain: [],
        teamCount: 6,
        children: [{ groupId: "gtm", name: "GTM Ops", isSpace: true }],
        people: { count: 150, sample: [] },
      }),
      () => true,
    );
    expect(card.partOf).toBeNull();
    expect(card.teams?.map((t) => t.name)).toEqual(["GTM Ops"]);
    expect(card.people.text).toBe("150 across 7 teams");
  });

  it("counts the teams under a roll-up the reader cannot open, never naming them", () => {
    const base = { rollup: true, chain: [], teamCount: 3, people: { count: 20, sample: [] } };
    const some = homeCard(home({ ...base, children: [{ groupId: "gtm", name: "GTM Ops", isSpace: true }], hiddenTeams: 2 }), () => true);
    expect(some.teamsMore).toBe("and 2 more teams");
    const none = homeCard(home({ ...base, children: [], hiddenTeams: 1 }), () => true);
    expect(none.teams).toEqual([]);
    expect(none.teamsMore).toBe("1 team");
    expect(homeCard(home({ ...base, children: [] }), () => true).teamsMore).toBeNull();
  });

  it("lays out one team's four sections in the mockup's order", () => {
    const s = homeSections(home(), now);
    expect(s.map((x) => [x.title, x.total])).toEqual([
      ["Knowledge base", 9],
      ["Projects", 4],
      ["Meetings", 12],
      ["Working pages", 23],
    ]);
    expect(s[0].rows[0]).toMatchObject({ title: "Pricing approval rules", cells: ["Nov 12"], badge: { label: "Verified" }, badgeFirst: true });
    expect(s[1].rows[0].cells).toEqual(["Dana Ruiz", "In progress"]);
    expect(s[2].rows[0].cells).toEqual(["Nov 24", "8 people"]);
    expect(s[3].rows[0].cells).toEqual(["Dana Ruiz", "today"]);
  });

  it("gives a roll-up each page's team and What changed this week", () => {
    const s = homeSections(
      home(
        { rollup: true },
        {
          working: undefined,
          changed: {
            total: 12,
            items: [{ docId: "c1", relPath: "Deal desk/Pricing approval rules.md", team: "Deal desk", updatedAt: "2026-11-26T09:00:00", change: "published" }],
          },
        },
      ),
      now,
    );
    expect(s.map((x) => x.title)).toEqual(["Knowledge base", "Projects", "Meetings", "What changed this week"]);
    expect(s[0].rows[0]).toMatchObject({ cells: ["Deal desk"], badgeFirst: false });
    expect(s[1].rows[0].cells).toEqual(["Deal desk", "In progress"]);
    expect(s[3].rows[0]).toMatchObject({ title: "Pricing approval rules · published", cells: ["Deal desk", "today"] });
  });

  it("trails the teams above, or the company for a team at the top", () => {
    expect(homeTrail(home(), "Demo Co", () => true).map((t) => t.name)).toEqual(["Sales", "GTM Ops", "Deal desk"]);
    expect(homeTrail(home({ chain: [], name: "Sales", groupId: "sales" }), "Demo Co", () => true).map((t) => [t.name, t.opens])).toEqual([
      ["Demo Co", true],
      ["Sales", false],
    ]);
  });
});
