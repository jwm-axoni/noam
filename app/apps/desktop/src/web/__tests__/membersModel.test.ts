import { describe, expect, it } from "vitest";
import type { Invitation, Member } from "../../lib/api";
import type { OrgGroup } from "../../lib/featureTypes";
import {
  agoText,
  canManageMember,
  departmentOptions,
  filterRows,
  initials,
  inviteErrorText,
  inviteFieldError,
  inviteSummary,
  invitationRows,
  memberRows,
  parseInviteEmails,
} from "../membersModel";

const NOW = Date.parse("2026-11-26T12:00:00Z");
const m = (userId: string, name: string, role: string): Member => ({
  id: `m-${userId}`,
  userId,
  organizationId: "o",
  role,
  user: { id: userId, name, email: `${name.split(" ")[0].toLowerCase()}@example.com` },
});
const members = [m("u3", "Sara Adams", "member"), m("u1", "Demo Owner", "owner"), m("u2", "Priya Nair", "admin"), m("u2", "Priya Nair", "admin")];
const groups: OrgGroup[] = [
  { id: "d-hr", name: "HR", kind: "department", members: ["u2", "u3"] },
  { id: "g-lead", name: "Leadership", kind: "group", members: ["u1"] },
];

describe("member rows", () => {
  const rows = memberRows({
    members,
    groups,
    sessions: [
      { userId: "u1", sessions: 1, lastSeenAt: "2026-11-26T11:58:00Z" },
      { userId: "u2", sessions: 2, lastSeenAt: "2026-11-26T10:00:00Z" },
    ],
    selfId: "u1",
    callerRole: "owner",
    now: NOW,
  });

  it("puts the owner first, then admins, then members, each once", () => {
    expect(rows.map((r) => r.name)).toEqual(["Demo Owner", "Priya Nair", "Sara Adams"]);
  });

  it("names the department, never a plain group", () => {
    expect(rows.map((r) => r.department?.name ?? null)).toEqual([null, "HR", "HR"]);
  });

  it("reads last active from sessions and says so when there is none", () => {
    expect(rows.map((r) => r.lastActive)).toEqual(["Active now", "2h ago", null]);
  });

  it("lets nobody manage themselves or the owner", () => {
    expect(rows.map((r) => [r.isSelf, r.manageable])).toEqual([
      [true, false],
      [false, true],
      [false, true],
    ]);
  });

  it("filters by text, role and department", () => {
    expect(filterRows(rows, "PRIYA", "all", "all").map((r) => r.userId)).toEqual(["u2"]);
    expect(filterRows(rows, "example.com", "member", "all").map((r) => r.userId)).toEqual(["u3"]);
    expect(filterRows(rows, "", "all", "d-hr").map((r) => r.userId)).toEqual(["u2", "u3"]);
    expect(filterRows(rows, "", "all", "none").map((r) => r.userId)).toEqual(["u1"]);
    expect(departmentOptions(groups)).toEqual([
      { value: "all", label: "All departments" },
      { value: "d-hr", label: "HR" },
      { value: "none", label: "No department" },
    ]);
  });
});

describe("who may change whom (the server's rules)", () => {
  it("follows routes/orgs.ts", () => {
    expect(canManageMember("owner", "admin", false)).toBe(true);
    expect(canManageMember("admin", "admin", false)).toBe(false);
    expect(canManageMember("admin", "member", false)).toBe(true);
    expect(canManageMember("owner", "owner", false)).toBe(false);
    expect(canManageMember("owner", "member", true)).toBe(false);
    expect(canManageMember("member", "member", false)).toBe(false);
  });
});

describe("inviting", () => {
  it("splits addresses and drops repeats", () => {
    expect(parseInviteEmails(" a@example.com, B@example.com;a@example.com  c@x ")).toEqual({
      emails: ["a@example.com", "B@example.com"],
      invalid: ["c@x"],
    });
  });

  it("refuses what cannot be sent, in place", () => {
    expect(inviteFieldError("", [])).toBe("Type at least one email address.");
    expect(inviteFieldError("nope", [])).toBe("nope isn't an email address.");
    expect(inviteFieldError("sara@example.com", ["Sara@example.com"])).toBe("sara@example.com is already a member.");
    expect(inviteFieldError("new@example.com", ["sara@example.com"])).toBeNull();
  });

  it("says what happened to each address", () => {
    expect(inviteSummary([{ email: "a@example.com", ok: true, emailed: true, link: null }])).toBe("Invitation emailed to a@example.com.");
    expect(
      inviteSummary([
        { email: "a@example.com", ok: true, emailed: false, link: "https://x/invite/1" },
        { email: "b@example.com", ok: false, emailed: false, link: null, error: "no free seat left" },
      ]),
    ).toBe("Invited a@example.com. Share the link below. b@example.com: no free seat left.");
    expect(inviteErrorText({ body: { message: "member_limit_reached" } })).toBe("no free seat left");
  });

  it("lists pending, unexpired invitations with time left", () => {
    const inv = (id: string, status: string, expiresAt: string): Invitation => ({ id, email: `${id}@example.com`, role: "member", status, organizationId: "o", expiresAt });
    expect(
      invitationRows(
        [inv("a", "pending", "2026-11-27T12:00:00Z"), inv("b", "canceled", "2026-11-27T12:00:00Z"), inv("c", "pending", "2026-11-26T11:00:00Z"), inv("d", "pending", "2026-11-26T12:30:00Z")],
        NOW,
      ),
    ).toEqual([
      { id: "d", email: "d@example.com", role: "Member", expires: "Expires within the hour" },
      { id: "a", email: "a@example.com", role: "Member", expires: "Expires in 24h" },
    ]);
  });
});

describe("small words", () => {
  it("draws initials", () => {
    expect(initials("Priya Nair")).toBe("PN");
    expect(initials("Demo")).toBe("DE");
    expect(initials("ole.hansen@example.com")).toBe("OH");
    expect(initials("")).toBe("?");
  });

  it("says how long ago", () => {
    expect(agoText(NOW - 20_000, NOW)).toBe("just now");
    expect(agoText(NOW - 4 * 60_000, NOW)).toBe("4 min ago");
    expect(agoText(NOW - 2 * 3_600_000, NOW)).toBe("2h ago");
    expect(agoText(NOW - 30 * 3_600_000, NOW)).toBe("Yesterday");
    expect(agoText(NOW - 3 * 86_400_000, NOW)).toBe("3 days ago");
    expect(agoText(Date.parse("2026-11-12T12:00:00Z"), NOW)).toBe("Nov 12");
  });
});
