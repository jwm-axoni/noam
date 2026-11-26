import { describe, expect, it } from "vitest";
import type { TeamAccess } from "../../lib/api";
import {
  ACCESS_CHOICES,
  deleteAllowed,
  generalErrorText,
  modeSavedText,
  overrideLine,
  planModeChange,
  recheckChange,
  signInRows,
  vaultLetter,
} from "../generalModel";

const NOW = Date.parse("2026-11-26T12:00:00Z");
const folder = (id: string) => ({ id, vaultId: "v", resourceType: "folder" as const, resourceId: id, permission: "view" as const });
const note = (id: string) => ({ id, vaultId: "v", resourceType: "file" as const, resourceId: id, permission: "edit" as const });
const access = (over: Partial<TeamAccess> = {}): TeamAccess => ({ mode: "open", grantId: "g", overrides: [], groupOverrides: [], ...over });

describe("who can open notes by default", () => {
  it("offers the three modes in the mockup's order", () => {
    expect(ACCESS_CHOICES.map((c) => [c.mode, c.label])).toEqual([
      ["open", "Shared"],
      ["readonly", "Read-only"],
      ["private", "Private"],
    ]);
  });

  it("counts folders and notes with their own access", () => {
    expect(overrideLine(access())).toBeNull();
    expect(overrideLine(access({ overrides: [folder("a"), folder("b"), folder("c"), note("n1"), note("n2")] }))).toBe(
      "3 folders and 2 notes have their own access.",
    );
    expect(overrideLine(access({ overrides: [note("n1")] }))).toBe("1 note has their own access.");
    expect(
      overrideLine(
        access({
          groupOverrides: [
            { id: "x", groupId: "g", vaultId: "v", resourceType: "folder", resourceId: "f", permission: "view" },
            { id: "y", groupId: "h", vaultId: "v", resourceType: "folder", resourceId: "f", permission: "edit" },
            { id: "z", groupId: "h", vaultId: null, resourceType: "vault", resourceId: "o", permission: "edit" },
          ],
        }),
      ),
    ).toBe("3 group or department grants also apply.");
  });

  it("counts groups in the same unit as the confirm (grants, not items)", () => {
    const a = access({
      groupOverrides: [
        { id: "x", groupId: "g", vaultId: "v", resourceType: "folder", resourceId: "f", permission: "view" },
        { id: "y", groupId: "h", vaultId: "v", resourceType: "folder", resourceId: "f", permission: "edit" },
      ],
    });
    expect(overrideLine(a)).toBe("2 group or department grants also apply.");
    const plan = planModeChange(a, "private");
    if (plan.kind !== "confirm") throw new Error("expected a confirm");
    expect(plan.body).toContain("2 group or department grants are removed.");
  });

  it("does nothing for the current mode when nothing would be cleared", () => {
    expect(planModeChange(access(), "open")).toEqual({ kind: "none" });
  });

  it("applies at once when nothing would be cleared", () => {
    expect(planModeChange(access(), "readonly")).toEqual({ kind: "apply", mode: "readonly", clearGroupGrants: false });
  });

  it("confirms with exact counts before clearing item settings or group grants", () => {
    const plan = planModeChange(
      access({
        overrides: [folder("a"), note("n")],
        groupOverrides: [{ id: "x", groupId: "g", vaultId: "v", resourceType: "folder", resourceId: "f", permission: "view" }],
      }),
      "private",
    );
    expect(plan).toMatchObject({ kind: "confirm", mode: "private", clearGroupGrants: true, title: "Make the entire workspace Private?" });
    if (plan.kind !== "confirm") throw new Error("expected a confirm");
    expect(plan.body).toContain("1 folder and 1 note lose their own team setting");
    expect(plan.body).toContain("1 group or department grant is removed.");
    expect(plan.body).toContain("People shared with by name keep their access.");
    expect(planModeChange(access({ overrides: [folder("a")] }), "open")).toMatchObject({
      kind: "confirm",
      clearGroupGrants: false,
      title: "Apply Shared to the entire workspace again?",
    });
  });

  it("re-plans right before saving and asks again when the counts moved", () => {
    const grant = { id: "x", groupId: "g", vaultId: "v", resourceType: "folder" as const, resourceId: "f", permission: "view" as const };
    // Nothing to clear when the page opened, but a group grant arrived since.
    const first = planModeChange(access(), "readonly");
    if (first.kind === "none") throw new Error("expected a change");
    const again = recheckChange(first, access({ groupOverrides: [grant] }));
    expect(again.kind).toBe("reconfirm");
    if (again.kind !== "reconfirm") throw new Error("expected a reconfirm");
    expect(again.change.clearGroupGrants).toBe(true);
    expect(again.change.title).toMatch(/^The counts changed\./);
    expect(again.change.body).toContain("1 group or department grant is removed.");
    // Same counts as confirmed: go ahead with what was shown.
    const shown = planModeChange(access({ groupOverrides: [grant] }), "private");
    if (shown.kind !== "confirm") throw new Error("expected a confirm");
    expect(recheckChange(shown, access({ groupOverrides: [grant] }))).toMatchObject({ kind: "go", change: { clearGroupGrants: true } });
    // The thing to clear went away: nothing left to confirm, save as a plain change.
    expect(recheckChange(shown, access())).toEqual({ kind: "go", change: { kind: "apply", mode: "private", clearGroupGrants: false } });
    // More grants than were confirmed: ask again.
    expect(recheckChange(shown, access({ groupOverrides: [grant, { ...grant, id: "y" }] })).kind).toBe("reconfirm");
    // Already in that mode with nothing to clear: nothing to save.
    expect(recheckChange(first, access({ mode: "readonly" }))).toEqual({ kind: "none" });
  });

  it("asks again when different items would be cleared, even at the same counts", () => {
    const shown = planModeChange(access({ overrides: [folder("a"), note("n1")] }), "private");
    if (shown.kind !== "confirm") throw new Error("expected a confirm");
    expect(shown.clears).toHaveLength(2);
    // Same rows (in another order): go ahead.
    expect(recheckChange(shown, access({ overrides: [note("n1"), folder("a")] })).kind).toBe("go");
    // Folder "a" was replaced by folder "b": the sentence reads the same, the set does not.
    const swapped = recheckChange(shown, access({ overrides: [folder("b"), note("n1")] }));
    expect(swapped.kind).toBe("reconfirm");
    if (swapped.kind !== "reconfirm") throw new Error("expected a reconfirm");
    expect(swapped.change.body).toBe(shown.body);
    expect(swapped.change.title).toMatch(/^What would be cleared changed\./);
    // A group grant swapped for another one of the same count: ask again too.
    const g = { id: "x", groupId: "g", vaultId: "v", resourceType: "folder" as const, resourceId: "f", permission: "view" as const };
    const withGrant = planModeChange(access({ groupOverrides: [g] }), "private");
    if (withGrant.kind !== "confirm") throw new Error("expected a confirm");
    expect(recheckChange(withGrant, access({ groupOverrides: [{ ...g, id: "y", groupId: "h" }] })).kind).toBe("reconfirm");
  });

  it("puts a 409 group_overrides_present in plain words", () => {
    expect(generalErrorText({ status: 409, body: { error: "group_overrides_present" } })).toMatch(/nothing was changed/);
  });

  it("says what a save did", () => {
    expect(modeSavedText("readonly", 0)).toBe("Saved · Read-only");
    expect(modeSavedText("private", 3)).toBe("Saved · Private, 3 item settings cleared");
  });
});

describe("sign-in methods", () => {
  const base = { emailPassword: true, google: false, passwordReset: false, invitationEmail: false, oidc: null };

  it("reads every row from the server's answer", () => {
    const rows = signInRows(base, [], NOW);
    expect(rows.map((r) => [r.key, r.state])).toEqual([
      ["password", "On"],
      ["sso", "Not set up"],
      ["google", "Not set up"],
      ["scim", "Not set up"],
    ]);
    expect(rows[0].detail).toBe("Password reset emails are off: this server has no mail service.");
    expect(rows[3].linksToGroups).toBe(false);
  });

  it("shows single sign-on, Google and account sync when they are on", () => {
    const rows = signInRows(
      { ...base, google: true, passwordReset: true, oidc: { id: "oidc", name: "Company sign-in" } },
      [
        { id: "t1", name: "IdP", tokenPrefix: "scim_x", createdAt: "2026-11-01T00:00:00Z", lastUsedAt: "2026-11-26T11:56:00Z" },
        { id: "t2", name: "Old", tokenPrefix: "scim_y", createdAt: "2026-10-01T00:00:00Z", lastUsedAt: null },
      ],
      NOW,
    );
    expect(rows[0].detail).toBe("People can reset a forgotten password by email.");
    expect(rows[1]).toMatchObject({ state: "On", tone: "green", detail: "The sign-in button reads “Company sign-in”." });
    expect(rows[2]).toMatchObject({ state: "On", tone: "green" });
    expect(rows[3]).toMatchObject({ state: "Connected", detail: "Last change 4 min ago", linksToGroups: true });
  });

  it("says Unknown when the token list could not be read", () => {
    expect(signInRows(base, null, NOW)[3].state).toBe("Unknown");
    expect(signInRows(null, [{ id: "t", name: "n", tokenPrefix: "p", createdAt: "", lastUsedAt: null }], NOW)[3].detail).toBe("No changes yet");
  });
});

describe("name, icon and delete", () => {
  it("draws the first letter as the sidebar does", () => {
    expect(vaultLetter("Demo Workspace")).toBe("D");
    expect(vaultLetter("  ébène")).toBe("É");
    expect(vaultLetter("— 2026 plan")).toBe("2");
    expect(vaultLetter("")).toBe("?");
  });

  it("deletes only once the exact name is typed", () => {
    expect(deleteAllowed("Demo Workspace", "")).toBe(false);
    expect(deleteAllowed("Demo Workspace", "demo workspace")).toBe(false);
    expect(deleteAllowed("Demo Workspace", " Demo Workspace ")).toBe(true);
  });

  it("puts refusals in plain words", () => {
    expect(generalErrorText({ status: 502, body: { error: "subscription_cancel_failed" } })).toMatch(/nothing was deleted/);
    expect(generalErrorText({ status: 403, body: { error: "x" } })).toBe("Only the workspace owner can do that.");
    expect(generalErrorText(new Error("boom"))).toBe("boom");
  });
});
