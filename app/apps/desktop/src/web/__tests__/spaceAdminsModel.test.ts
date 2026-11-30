import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import type { SpaceAdminsView } from "../../lib/spaceAdminsTypes";
import { addOptions, adminErrorText, adminLoadErrorText, adminRows, initials, shortDate, workspaceAdminsText } from "../spaceAdminsModel";

const view: SpaceAdminsView = {
  groupId: "g1",
  groupName: "Revenue",
  builtIn: [
    { userId: "u1", name: "Priya Shah", email: "priya@example.com", why: ["lead"] },
    { userId: "u2", name: "Ken Ito", email: "ken@example.com", why: ["steward"] },
  ],
  added: [
    { userId: "u3", name: "Dana Ruiz", email: "dana@example.com", addedBy: { userId: "u1", name: "Priya Shah" }, addedAt: "2026-11-30T12:00:00Z" },
    { userId: "u4", name: "Marcus Lee", email: "marcus@example.com", addedBy: null, addedAt: "2025-03-02T12:00:00Z" },
  ],
  workspaceAdmins: [
    { userId: "w1", name: "Sam Okafor" },
    { userId: "w2", name: "Ana Diaz" },
    { userId: "w3", name: "Lee Park" },
  ],
  directory: [
    { userId: "u1", name: "Priya Shah", email: "priya@example.com" },
    { userId: "u3", name: "Dana Ruiz", email: "dana@example.com" },
    { userId: "u5", name: "Lena Fischer", email: "lena@example.com" },
    { userId: "u6", name: "Jon Nakamura", email: "jon@partner.example" },
  ],
  you: { userId: "u1", role: "space_admin" },
};

describe("Space settings › Admins", () => {
  const now = new Date("2026-12-01T00:00:00Z");

  it("draws the built-in admins first, with the reason, and never offers to remove them", () => {
    const rows = adminRows(view, now);
    expect(rows.map((r) => [r.name, r.tag, r.why, r.removable])).toEqual([
      ["Priya Shah", "Team lead", "from the company directory", false],
      ["Ken Ito", "Steward", "set in Settings › Groups", false],
      ["Dana Ruiz", null, "Added by Priya Shah · Nov 30", true],
      ["Marcus Lee", null, "Added · Mar 2, 2025", true],
    ]);
    const both = adminRows({ ...view, builtIn: [{ ...view.builtIn[0], why: ["lead", "steward"] }], added: [] }, now);
    expect(both[0].why).toBe("from the company directory, and a steward");
  });

  it("offers only people who don't run the space yet, matching every word of the search by name or email", () => {
    expect(addOptions(view, "").map((p) => p.name)).toEqual(["Lena Fischer", "Jon Nakamura"]);
    expect(addOptions(view, "partner").map((p) => p.name)).toEqual(["Jon Nakamura"]);
    expect(addOptions(view, "lena f").map((p) => p.name)).toEqual(["Lena Fischer"]);
    expect(addOptions({ ...view, directory: undefined }, "")).toEqual([]);
  });

  it("names the workspace admins briefly", () => {
    expect(workspaceAdminsText(view)).toBe("Sam Okafor and 2 others. They can always change any space.");
    expect(workspaceAdminsText({ ...view, workspaceAdmins: view.workspaceAdmins.slice(0, 2) })).toBe(
      "Sam Okafor and Ana Diaz. They can always change any space.",
    );
    expect(workspaceAdminsText({ ...view, workspaceAdmins: [] })).toBe("Workspace owners and admins can always change any space.");
  });

  it("puts the server's refusals in plain words", () => {
    const err = (status: number, code?: string) => new ApiError(status, "x", code ? { code } : {});
    expect(adminErrorText(err(400, "built_in_admin"))).toMatch(/can't be removed here/);
    expect(adminErrorText(err(409, "too_many_admins"))).toMatch(/as many admins/);
    expect(adminErrorText(err(403))).toMatch(/Only this space's admins/);
    expect(adminErrorText(new Error("network"))).toBe("Couldn't save that. Try again.");
    expect(adminLoadErrorText(err(404))).toBe("This space isn't there any more.");
  });

  it("initials and dates", () => {
    expect(initials("Priya Shah")).toBe("PS");
    expect(initials("cher")).toBe("C");
    expect(initials("  ")).toBe("?");
    expect(shortDate("not a date", now)).toBe("");
  });
});
