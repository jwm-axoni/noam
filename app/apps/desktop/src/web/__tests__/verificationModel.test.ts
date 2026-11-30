import { describe, expect, it } from "vitest";
import type { NoteVerification } from "../../lib/verificationTypes";
import {
  badgeFor,
  bannerFor,
  canNameVerifiers,
  confirmKind,
  everyLabel,
  inheritedVerifiersText,
  initialDraft,
  initials,
  intervalText,
  lifecycleActions,
  nextDueText,
  parseInterval,
  pickOptions,
  planSave,
  primaryLabel,
  reviewedLabel,
  ruleLockReason,
  typeLabel,
  unitFor,
  verificationErrorText,
  PAGE_NOT_LOADED,
  verifierLockReason,
  verifiersLine,
} from "../verificationModel";

const NOW = Date.parse("2026-03-01T12:00:00Z");
const legal = { kind: "group" as const, id: "g-legal", name: "Legal stewards", detail: "4 people" };
const dana = { kind: "user" as const, id: "u-dana", name: "Dana Ruiz", detail: "dana@example.com" };

function view(over: Partial<NoteVerification> = {}): NoteVerification {
  return {
    governed: true,
    effective: {
      source: "type",
      mode: "approval",
      reviewIntervalDays: 360,
      verifiers: [legal],
      reviewer: { kind: "verifiers" },
      state: "fresh",
      reasons: [],
      lastReviewedAt: "2026-02-20T10:00:00Z",
      reviewDueAt: "2027-02-15T10:00:00Z",
    },
    pageRule: null,
    typeRule: { type: "policies", mode: "approval", reviewIntervalDays: 360, verifiers: [legal] },
    lifecycle: null,
    canEditRule: true,
    canTurnOff: true,
    canVerify: true,
    canApprove: true,
    canRetire: true,
    ...over,
  };
}
const withEffective = (e: Partial<NonNullable<NoteVerification["effective"]>>, over: Partial<NoteVerification> = {}) =>
  view({ ...over, effective: { ...view().effective!, ...e } });

describe("inheritedVerifiersText", () => {
  const folderRule = (reviewer: NonNullable<NoteVerification["effective"]>["reviewer"]) =>
    withEffective({ source: "folder", mode: "recurring", verifiers: [], reviewer }, { typeRule: null });

  it("names the verifiers of the rule the page follows", () => {
    expect(inheritedVerifiersText(view())).toBe("From the rule it follows: Legal stewards.");
  });
  it("a type rule with no verifiers is the note's owner", () => {
    const v = view({ typeRule: { type: "policies", mode: "approval", reviewIntervalDays: 360, verifiers: [] } });
    expect(inheritedVerifiersText(withEffective({ verifiers: [], reviewer: { kind: "owner" } }, { typeRule: v.typeRule }))).toBe(
      "The note's owner checks it, plus workspace owners and admins.",
    );
  });
  it("a folder or vault rule says who actually gets the review", () => {
    expect(inheritedVerifiersText(folderRule({ kind: "owner" }))).toBe("The note's owner checks it, plus workspace owners and admins.");
    expect(inheritedVerifiersText(folderRule({ kind: "admins" }))).toBe("Workspace owners and admins check it.");
    expect(inheritedVerifiersText(folderRule({ kind: "group", groupId: "g1", name: "Finance" }))).toBe(
      "Finance checks it, plus workspace owners and admins.",
    );
    expect(inheritedVerifiersText(withEffective({ source: "vault", verifiers: [], reviewer: { kind: "admins" } }, { typeRule: null }))).toBe(
      "Workspace owners and admins check it.",
    );
  });
  it("a group's name falls back to the loaded groups, and a gone group to admins", () => {
    const noName = folderRule({ kind: "group", groupId: "g1" });
    expect(inheritedVerifiersText(noName, [{ id: "g1", name: "Ops" }])).toBe("Ops checks it, plus workspace owners and admins.");
    expect(inheritedVerifiersText(noName)).toBe("A group checks it, plus workspace owners and admins.");
    expect(inheritedVerifiersText(folderRule({ kind: "group", groupId: "g1", name: null }))).toBe("Workspace owners and admins check it.");
  });
  it("a page rule with no verifiers still names the folder's reviewer underneath", () => {
    const page = { mode: "recurring" as const, reviewIntervalDays: 30, verifiers: [], adminSet: false, updatedBy: null, updatedAt: "" };
    const v = withEffective(
      { source: "page", mode: "recurring", verifiers: [], reviewer: { kind: "group", groupId: "g1", name: "Legal" } },
      { typeRule: null, pageRule: page },
    );
    expect(inheritedVerifiersText(v)).toBe("Legal checks it, plus workspace owners and admins.");
  });
});

describe("intervals", () => {
  it("reads whole months from half a year up, days below", () => {
    expect(unitFor(90)).toBe("days");
    expect(unitFor(180)).toBe("months");
    expect(unitFor(181)).toBe("days");
    expect(intervalText(360)).toEqual({ amount: "12", unit: "months" });
    expect(intervalText(null)).toEqual({ amount: "", unit: "days" });
    expect(everyLabel(360)).toBe("12 months");
    expect(everyLabel(1)).toBe("1 day");
    expect(everyLabel(90)).toBe("90 days");
    expect(everyLabel(null)).toBe("–");
  });

  it("parses a whole number of the chosen unit, within 1 to 3650 days", () => {
    expect(parseInterval("12", "months")).toEqual({ ok: true, days: 360 });
    expect(parseInterval(" 90 ", "days")).toEqual({ ok: true, days: 90 });
    expect(parseInterval("", "days")).toEqual({ ok: true, days: null });
    expect(parseInterval("1.5", "days").ok).toBe(false);
    expect(parseInterval("0", "days").ok).toBe(false);
    expect(parseInterval("3651", "days").ok).toBe(false);
    expect(parseInterval("122", "months").ok).toBe(false);
  });
});

describe("names", () => {
  it("shows a type as the vault spells it, else capitalised", () => {
    expect(typeLabel("policies", ["Runbooks", "Policies"])).toBe("Policies");
    expect(typeLabel("meetings")).toBe("Meetings");
  });
  it("makes initials and a short list", () => {
    expect(initials("Legal stewards")).toBe("LS");
    expect(initials("dana@example.com")).toBe("DE");
    expect(initials("")).toBe("?");
    expect(verifiersLine([])).toBe("Note owner");
    expect(verifiersLine([legal, dana])).toBe("Legal stewards, Dana Ruiz");
    expect(verifiersLine([legal, dana, { ...dana, id: "x", name: "Sam" }])).toBe("Legal stewards and 2 more");
    expect(verifiersLine([{ ...legal, name: null }])).toBe("A deleted group");
  });
});

describe("badgeFor", () => {
  it("says Verified with the newest of the last check and the approval", () => {
    expect(badgeFor(view(), null, NOW)).toEqual({ tone: "verified", label: "Verified · Feb 20" });
    const approval = { status: "approved" as const, approvedRevision: "r", approvedAt: "2026-02-25T00:00:00Z", approvedBy: null, liveRevision: "r", canApprove: true };
    expect(badgeFor(view(), approval, NOW)?.label).toBe("Verified · Feb 25");
  });
  it("shows nothing without governance, a rule, or any check yet", () => {
    expect(badgeFor(null, null, NOW)).toBeNull();
    expect(badgeFor(view({ governed: false }), null, NOW)).toBeNull();
    expect(badgeFor(withEffective({ mode: "off" }), null, NOW)).toBeNull();
    expect(badgeFor(view({ effective: null }), null, NOW)).toBeNull();
    expect(badgeFor(withEffective({ lastReviewedAt: null }), null, NOW)).toBeNull();
  });
  it("says the other states plainly", () => {
    expect(badgeFor(withEffective({ state: "in_review" }), null, NOW)).toEqual({ tone: "in_review", label: "In review" });
    expect(badgeFor(withEffective({ state: "overdue", reviewDueAt: "2026-02-02T00:00:00Z" }), null, NOW)?.label).toBe("Overdue since Feb 2");
    expect(badgeFor(withEffective({ state: "due", reviewDueAt: "2026-03-08T00:00:00Z" }), null, NOW)?.label).toBe("Check due Mar 8");
    expect(badgeFor(withEffective({ state: "stale" }), null, NOW)?.tone).toBe("stale");
    expect(badgeFor(withEffective({ state: "unapproved" }), null, NOW)?.label).toBe("Not approved");
  });
  it("Obsolete wins over everything", () => {
    const v = withEffective({ state: "fresh" }, { lifecycle: { state: "obsolete", revision: null, message: null, setBy: null, setAt: "" } });
    expect(badgeFor(v, null, NOW)).toEqual({ tone: "obsolete", label: "Obsolete" });
  });
});

describe("the window's draft", () => {
  it("opens on what the page inherits when it has no rule of its own", () => {
    expect(initialDraft(view())).toEqual({ mode: "approval", verifiers: [], amount: "12", unit: "months", reviewed: false });
  });
  it("opens on the page's own rule with its verifiers", () => {
    const v = view({ pageRule: { mode: "recurring", reviewIntervalDays: 90, verifiers: [dana], adminSet: true, updatedBy: null, updatedAt: "" } });
    expect(initialDraft(v)).toEqual({ mode: "recurring", verifiers: [dana], amount: "90", unit: "days", reviewed: false });
  });
  it("starts a 90-day check when no rule applies or the folder is exempt", () => {
    const none = view({ typeRule: null, effective: null });
    expect(initialDraft(none)).toMatchObject({ mode: "recurring", amount: "90" });
    const exempt = view({ typeRule: null, effective: { ...view().effective!, source: "folder", mode: "off", reviewIntervalDays: null } });
    expect(initialDraft(exempt)).toMatchObject({ mode: "recurring", amount: "90" });
  });
});

describe("planSave", () => {
  it("only confirms when the rule is what already applies", () => {
    const v = view();
    const r = planSave(v, { ...initialDraft(v), reviewed: true });
    expect(r).toEqual({ ok: true, plan: { rule: undefined, confirm: "approve" } });
  });
  it("sends a page rule when it differs from what the page inherits", () => {
    const v = view();
    const r = planSave(v, { mode: "recurring", verifiers: [legal, dana], amount: "90", unit: "days", reviewed: true });
    expect(r).toEqual({
      ok: true,
      plan: {
        rule: { mode: "recurring", reviewIntervalDays: 90, verifiers: [{ kind: "group", id: "g-legal" }, { kind: "user", id: "u-dana" }] },
        confirm: "still_accurate",
      },
    });
  });
  it("refuses a recurring check without an interval, a bad number, and nothing to do", () => {
    const v = view();
    expect(planSave(v, { ...initialDraft(v), mode: "recurring", amount: "" })).toEqual({ ok: false, message: "A recurring check needs an interval." });
    expect(planSave(v, { ...initialDraft(v), amount: "x" }).ok).toBe(false);
    expect(planSave(v, initialDraft(v))).toEqual({ ok: false, message: "Nothing to save." });
  });
  it("someone who may not name verifiers sends none, and an unchanged admin list is not a change", () => {
    const page = { mode: "recurring" as const, reviewIntervalDays: 60, verifiers: [dana], adminSet: true, updatedBy: null, updatedAt: "" };
    const author = view({ canTurnOff: false, canApprove: false, pageRule: page });
    expect(canNameVerifiers(author)).toBe(false);
    const d = initialDraft(author);
    expect(planSave(author, { ...d, reviewed: true })).toEqual({ ok: true, plan: { rule: undefined, confirm: "still_accurate" } });
    const tighter = planSave(author, { ...d, amount: "30" });
    expect(tighter).toEqual({ ok: true, plan: { rule: { mode: "recurring", reviewIntervalDays: 30, verifiers: [] }, confirm: null } });
  });
  it("a confirm on an exempt page (type Off, or no rule) adds no rule; a changed mode does", () => {
    const offType = view({
      typeRule: { type: "meetings", mode: "off", reviewIntervalDays: null, verifiers: [] },
      effective: { ...view().effective!, source: "type", mode: "off", reviewIntervalDays: null, verifiers: [] },
    });
    const noRule = withEffective({ source: "vault", mode: null, reviewIntervalDays: null, verifiers: [] }, { typeRule: null });
    for (const v of [offType, noRule]) {
      const d = initialDraft(v);
      expect(planSave(v, { ...d, reviewed: true })).toEqual({ ok: true, plan: { rule: undefined, confirm: "still_accurate" } });
      const picked = planSave(v, { ...d, amount: "30", reviewed: true });
      expect(picked.ok && picked.plan.rule).toEqual({ mode: "recurring", reviewIntervalDays: 30, verifiers: [] });
      // Save with the box unticked adopts the suggestion as it stands.
      expect(planSave(v, d)).toEqual({ ok: true, plan: { rule: { mode: "recurring", reviewIntervalDays: 90, verifiers: [] }, confirm: null } });
    }
  });
  it("a reader who can neither change the rule nor confirm gets a plain refusal", () => {
    const reader = view({ canEditRule: false, canVerify: false, canApprove: false, canTurnOff: false });
    expect(planSave(reader, { ...initialDraft(reader), mode: "recurring" })).toEqual({ ok: false, message: "You can't change how this page is verified." });
  });
});

describe("labels and permissions", () => {
  it("confirms by approving under approval steps, else by Still accurate", () => {
    expect(confirmKind(view(), "approval")).toBe("approve");
    expect(confirmKind(view(), "recurring")).toBe("still_accurate");
    expect(confirmKind(view({ canApprove: false }), "approval")).toBe("still_accurate");
    expect(confirmKind(view({ canApprove: false, canVerify: false }), "approval")).toBeNull();
    expect(reviewedLabel(view(), "recurring")).toBe("I've reviewed this page and it's accurate");
    expect(reviewedLabel(view(), "approval")).toBe("I've reviewed this page and approve this version");
    expect(primaryLabel({ ...initialDraft(view()), reviewed: true })).toBe("Verify");
    expect(primaryLabel(initialDraft(view()))).toBe("Save");
  });
  it("explains a locked rule and locked verifiers", () => {
    expect(ruleLockReason(view())).toBeNull();
    expect(ruleLockReason(view({ governed: false }))).toMatch(/Verification isn't on/);
    expect(ruleLockReason(view({ canEditRule: false }))).toMatch(/owner or admin, or the page's author/);
    expect(verifierLockReason(view())).toBeNull();
    expect(verifierLockReason(view({ canTurnOff: false }))).toMatch(/Only a workspace owner or admin can name verifiers/);
    expect(verifierLockReason(view({ canTurnOff: false, canEditRule: false }))).toBeNull();
  });
});

describe("bannerFor", () => {
  it("names the type default under a page rule and offers to go back", () => {
    const v = view({ pageRule: { mode: "recurring", reviewIntervalDays: 90, verifiers: [], adminSet: true, updatedBy: null, updatedAt: "" } });
    expect(bannerFor(v, ["Policies"])).toEqual({
      text: "Custom for this page. The Policies default is approval steps, every 12 months.",
      action: "Use type default",
    });
  });
  it("an author cannot clear an admin's page rule", () => {
    const v = view({ canTurnOff: false, pageRule: { mode: "recurring", reviewIntervalDays: 90, verifiers: [], adminSet: true, updatedBy: null, updatedAt: "" } });
    expect(bannerFor(v).action).toBeNull();
  });
  it("says what the page follows without a rule of its own", () => {
    expect(bannerFor(view(), ["Policies"]).text).toBe("This page follows its type. The Policies default is approval steps, every 12 months.");
    const folder = view({ typeRule: null, effective: { ...view().effective!, source: "folder", mode: "recurring", reviewIntervalDays: 60 } });
    expect(bannerFor(folder).text).toBe("This page follows its folder's rule: recurring check, every 60 days.");
    const pageNoType = view({ typeRule: null, pageRule: { mode: "recurring", reviewIntervalDays: 90, verifiers: [], adminSet: false, updatedBy: null, updatedAt: "" } });
    expect(bannerFor(pageNoType).action).toBe("Use the default");
    expect(bannerFor(view({ typeRule: null, effective: null })).text).toMatch(/No rule covers this page/);
  });
});

describe("nextDueText", () => {
  it("counts from today when confirming, else from the last check", () => {
    const v = view();
    expect(nextDueText(v, { ...initialDraft(v), mode: "recurring", amount: "7", unit: "days", reviewed: true }, NOW)).toBe(
      "Next due Mar 8. It shows in the verifiers' Needs review inbox.",
    );
    expect(nextDueText(v, { ...initialDraft(v), mode: "recurring", amount: "10", unit: "days" }, NOW)).toMatch(/^Next due Mar 2\./);
    expect(nextDueText(view({ effective: null }), { ...initialDraft(v), mode: "recurring", amount: "10", unit: "days" }, NOW)).toBe(
      "Due 10 days after its first check.",
    );
    expect(nextDueText(v, { ...initialDraft(v), amount: "" }, NOW)).toMatch(/No scheduled re-check/);
  });
});

describe("lifecycleActions", () => {
  it("offers what fits the state and the person", () => {
    expect(lifecycleActions(view(), true).map((a) => a.action)).toEqual(["request_review", "obsolete"]);
    const inReview = view({ lifecycle: { state: "in_review", revision: "r", message: null, setBy: "u", setAt: "" } });
    expect(lifecycleActions(inReview, true).map((a) => a.action)).toEqual(["withdraw", "obsolete"]);
    const obsolete = view({ lifecycle: { state: "obsolete", revision: null, message: null, setBy: "u", setAt: "" } });
    expect(lifecycleActions(obsolete, true).map((a) => a.action)).toEqual(["restore"]);
    expect(lifecycleActions(view({ canRetire: false }), false)).toEqual([]);
    expect(lifecycleActions(view({ governed: false }), true)).toEqual([]);
    expect(lifecycleActions(withEffective({ mode: "recurring" }, { canRetire: false }), true)).toEqual([]);
  });
});

describe("pickOptions", () => {
  const members = [
    { userId: "u-dana", name: "Dana Ruiz", email: "dana@example.com" },
    { userId: "u-sam", name: "", email: "sam@example.com" },
  ];
  const groups = [
    { id: "g-legal", name: "Legal stewards", kind: "group" as const, members: ["u-sam", "u-x", "u-y", "u-z"] },
    { id: "d-people", name: "People Ops", kind: "department" as const, members: ["u-dana"] },
  ];
  it("lists groups first, then people with their department, minus those chosen", () => {
    const o = pickOptions(members, groups, [{ kind: "group", id: "g-legal" }], "");
    expect(o.map((x) => [x.label, x.detail])).toEqual([
      ["People Ops", "Department · 1 person"],
      ["Dana Ruiz", "People Ops"],
      ["sam@example.com", "sam@example.com"],
    ]);
  });
  it("matches a name or an email", () => {
    expect(pickOptions(members, groups, [], "SAM").map((x) => x.label)).toEqual(["sam@example.com"]);
    expect(pickOptions(members, groups, [], "legal").map((x) => x.detail)).toEqual(["Group · 4 people"]);
  });
});

describe("verificationErrorText", () => {
  it("asks to wait when no loaded view of the page exists to approve", () => {
    expect(verificationErrorText(PAGE_NOT_LOADED)).toBe("Wait for the page to finish loading, then approve again.");
  });

  it("passes the server's own words through for a refusal", () => {
    const e = { status: 403, body: { error: "Only a workspace owner or admin can turn verification off", code: "not_allowed" } };
    expect(verificationErrorText(e)).toBe("Only a workspace owner or admin can turn verification off.");
  });
  it("words the known codes", () => {
    expect(verificationErrorText({ status: 409, body: { code: "revision_conflict" } })).toMatch(/changed while you were reading/);
    expect(verificationErrorText({ status: 409, body: { code: "governance_off" } })).toMatch(/Verification isn't on/);
    expect(verificationErrorText({ status: 404 })).toBe("This page is gone.");
    expect(verificationErrorText(new Error("boom"))).toBe("Couldn't save. Try again.");
  });
});
