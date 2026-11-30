import { describe, expect, it } from "vitest";
import type { KbSettings, KbSettingsView } from "../../lib/knowledgeBaseTypes";
import {
  addReviewer,
  advancedSummary,
  checkTypeRule,
  defaultChipLabel,
  everyText,
  initials,
  isDirty,
  joinDays,
  lastChangedText,
  pageRulesText,
  pageStem,
  readChoices,
  removeFromList,
  removeReviewer,
  removeTypeRule,
  reviewerChips,
  reviewerOptions,
  saveBody,
  saveErrorText,
  sectionRows,
  showSectionsTable,
  setSectionReviewers,
  spaceName,
  spaceSettingsTarget,
  splitDays,
  typeLabel,
  typeRuleDraft,
  upsertTypeRule,
  writerChoices,
  writerValue,
} from "../kbSettingsModel";

const settings: KbSettings = {
  reviewers: null,
  readScope: "company",
  draftWriters: "team",
  recheckDays: 180,
  reviewersRequired: 1,
  overdueMode: "label",
  typeRules: [],
};

function view(over: Partial<KbSettingsView> = {}): KbSettingsView {
  return {
    knowledgeBase: { folderId: "kb", vaultId: "v", name: "Knowledge base", path: "Deal desk/Knowledge base" },
    space: { kind: "team", name: "Deal desk", groupId: "g1", groupKind: "department", memberCount: 9 },
    companyName: "Demo Co",
    settings,
    defaultReviewers: {
      kind: "leads",
      teamName: "Deal desk",
      people: [
        { id: "u1", name: "Dana Ruiz" },
        { id: "u2", name: "Sam Lee" },
      ],
    },
    directory: {
      people: [
        { id: "u1", name: "Dana Ruiz" },
        { id: "u2", name: "Sam Lee" },
        { id: "u3", name: "Alex Kim" },
      ],
      groups: [
        { id: "g1", name: "Deal desk", kind: "department", memberCount: 9 },
        { id: "g2", name: "Legal", kind: "group", memberCount: 1 },
      ],
    },
    pageRules: { count: 0, pages: [] },
    manage: "lead",
    updatedBy: null,
    updatedAt: null,
    ...over,
  };
}

const company = view({
  space: { kind: "company", name: "Demo Co", groupId: null, groupKind: null, memberCount: null },
  defaultReviewers: { kind: "admins" },
});

describe("re-check time", () => {
  it("shows days in the largest unit that divides them", () => {
    expect(splitDays(180)).toEqual({ count: 6, unit: "months" });
    expect(splitDays(365)).toEqual({ count: 1, unit: "years" });
    expect(splitDays(730)).toEqual({ count: 2, unit: "years" });
    expect(splitDays(14)).toEqual({ count: 2, unit: "weeks" });
    expect(splitDays(45)).toEqual({ count: 45, unit: "days" });
    expect(splitDays(1)).toEqual({ count: 1, unit: "days" });
  });
  it("joins a count and unit into days within the server's bounds", () => {
    expect(joinDays("6", "months")).toEqual({ ok: true, days: 180 });
    expect(joinDays(" 2 ", "weeks")).toEqual({ ok: true, days: 14 });
    expect(joinDays("10", "years")).toEqual({ ok: true, days: 3650 });
    expect(joinDays("11", "years").ok).toBe(false);
    expect(joinDays("0", "days").ok).toBe(false);
    expect(joinDays("1.5", "months").ok).toBe(false);
    expect(joinDays("", "months").ok).toBe(false);
  });
  it("round-trips every split back to the same days", () => {
    for (const d of [1, 7, 30, 90, 180, 364, 365, 1000, 3650]) {
      const { count, unit } = splitDays(d);
      expect(joinDays(String(count), unit)).toEqual({ ok: true, days: d });
    }
  });
  it("says how often in plain words", () => {
    expect(everyText(90)).toBe("Every 3 months");
    expect(everyText(45)).toBe("Every 45 days");
    expect(everyText(365)).toBe("Every year");
    expect(everyText(7)).toBe("Every week");
    expect(everyText(null)).toBe("Never");
  });
});

describe("choices", () => {
  it("names the team or the company", () => {
    expect(spaceName(view())).toBe("Deal desk");
    expect(spaceName(company)).toBe("Demo Co");
  });
  it("offers only company-wide reading for now", () => {
    expect(readChoices(view())).toEqual([
      { value: "company", label: "Everyone at Demo Co" },
      { value: "team", label: "Only Deal desk (coming soon)", disabled: true },
    ]);
    expect(readChoices(company)).toEqual([{ value: "company", label: "Everyone at Demo Co" }]);
  });
  it("offers the team, reviewers or anyone with edit access as draft writers", () => {
    expect(writerChoices(view()).map((c) => c.label)).toEqual(["Everyone on Deal desk", "Only reviewers", "Anyone who can edit it"]);
    expect(writerChoices(company).map((c) => c.value)).toEqual(["team", "reviewers"]);
    expect(writerValue(company, "company")).toBe("team");
    expect(writerValue(view(), "company")).toBe("company");
  });
});

describe("reviewers", () => {
  it("draws the default as one chip that can't be removed", () => {
    expect(defaultChipLabel(view())).toBe("Deal desk leads · 2");
    expect(reviewerChips(view(), null)).toEqual([
      { key: "default", label: "Deal desk leads · 2", initials: "DL", removable: false, reviewer: null },
    ]);
    expect(reviewerChips(company, null)[0].label).toBe("Workspace owners and admins");
  });
  it("names people and groups from the directory, and says when one is gone", () => {
    const chips = reviewerChips(view(), [
      { kind: "user", id: "u3" },
      { kind: "group", id: "g2" },
      { kind: "user", id: "gone" },
      { kind: "group", id: "gone" },
    ]);
    expect(chips.map((c) => c.label)).toEqual(["Alex Kim", "Legal · 1", "Someone who left", "A removed group"]);
    expect(chips.every((c) => c.removable)).toBe(true);
  });
  it("offers what isn't chosen yet, groups first, filtered", () => {
    const opts = reviewerOptions(view(), [{ kind: "user", id: "u1" }], "");
    expect(opts.map((o) => o.label)).toEqual(["Deal desk", "Legal", "Sam Lee", "Alex Kim"]);
    expect(opts[0].sub).toBe("Department · 9 people");
    expect(opts[1].sub).toBe("Group · 1 person");
    expect(reviewerOptions(view(), null, "  LE ").map((o) => o.label)).toEqual(["Legal", "Sam Lee", "Alex Kim"]);
  });
  it("adding replaces the default, removing the last goes back to it", () => {
    const one = addReviewer(null, { kind: "user", id: "u3" });
    expect(one).toEqual([{ kind: "user", id: "u3" }]);
    expect(addReviewer(one, { kind: "user", id: "u3" })).toBe(one);
    expect(removeReviewer(one, { kind: "user", id: "u3" })).toBeNull();
    expect(removeReviewer([...one, { kind: "group", id: "g2" }], { kind: "user", id: "u3" })).toEqual([{ kind: "group", id: "g2" }]);
  });
  it("makes initials", () => {
    expect(initials("Dana Ruiz")).toBe("DR");
    expect(initials("legal")).toBe("LE");
    expect(initials("  ")).toBe("?");
  });
});

describe("type rules", () => {
  const rules = [{ type: "policy", recheckDays: 90, reviewersRequired: null }];
  it("drafts a row from a rule", () => {
    expect(typeRuleDraft(null)).toEqual({ type: "", unit: "months", count: "3" });
    expect(typeRuleDraft(rules[0])).toEqual({ type: "policy", unit: "months", count: "3" });
    expect(typeRuleDraft({ type: "template", recheckDays: null, reviewersRequired: null })).toEqual({
      type: "template",
      unit: "never",
      count: "",
    });
  });
  it("checks a row", () => {
    expect(checkTypeRule({ type: " Template ", unit: "never", count: "" }, rules, null)).toEqual({
      ok: true,
      rule: { type: "template", recheckDays: null, reviewersRequired: null },
    });
    expect(checkTypeRule({ type: "", unit: "never", count: "" }, rules, null).ok).toBe(false);
    expect(checkTypeRule({ type: "Policy", unit: "days", count: "30" }, rules, null)).toEqual({
      ok: false,
      message: "Policy already has a rule. Edit that one.",
    });
    expect(checkTypeRule({ type: "Policy", unit: "days", count: "30" }, rules, "policy").ok).toBe(true);
    expect(checkTypeRule({ type: "faq", unit: "days", count: "x" }, rules, null).ok).toBe(false);
    expect(checkTypeRule({ type: "x".repeat(65), unit: "never", count: "" }, rules, null).ok).toBe(false);
  });
  it("keeps the stored two-reviewer value of an edited rule", () => {
    const r = checkTypeRule({ type: "policy", unit: "days", count: "30" }, rules, "policy", 2);
    expect(r).toEqual({ ok: true, rule: { type: "policy", recheckDays: 30, reviewersRequired: 2 } });
  });
  it("puts a rule in place or at the end, and removes one", () => {
    const tpl = { type: "template", recheckDays: null, reviewersRequired: null };
    expect(upsertTypeRule(rules, null, tpl)).toEqual([...rules, tpl]);
    expect(upsertTypeRule([...rules, tpl], "policy", { ...rules[0], type: "rule" })[0].type).toBe("rule");
    expect(removeTypeRule([...rules, tpl], "policy")).toEqual([tpl]);
    expect(typeLabel("policy")).toBe("Policy");
  });
});

describe("the draft", () => {
  it("is dirty only when something changed", () => {
    expect(isDirty(settings, { ...settings })).toBe(false);
    expect(isDirty(settings, { ...settings, recheckDays: 90 })).toBe(true);
    expect(isDirty(settings, { ...settings, reviewers: [] })).toBe(true);
  });
  it("sends the whole settings", () => {
    expect(saveBody({ ...settings, overdueMode: "hide" })).toEqual({ ...settings, overdueMode: "hide", sectionReviewers: [], alsoNotify: [] });
  });
  it("words the rest", () => {
    expect(pageRulesText(0)).toBe("Set from the page's own menu. No page has its own rule yet.");
    expect(pageRulesText(1)).toBe("Set from the page's own menu. 1 page has its own rule.");
    expect(pageRulesText(2)).toBe("Set from the page's own menu. 2 pages have their own rule.");
    expect(pageStem("Deal desk/Knowledge base/Pricing.md")).toBe("Pricing");
    expect(advancedSummary(true)).toBe("most teams never open this");
    expect(advancedSummary(false)).not.toMatch(/two reviewers/);
    expect(lastChangedText(view())).toBeNull();
    expect(lastChangedText(view({ updatedAt: "2026-11-26T12:00:00Z", updatedBy: { id: "u1", name: "Dana Ruiz" } }), "en-GB")).toBe(
      "Last changed by Dana Ruiz on 26 Nov 2026",
    );
    expect(saveErrorText({ body: { error: "Pick at least one reviewer" } })).toBe("Pick at least one reviewer");
    expect(saveErrorText(new Error("x"))).toBe("Couldn't save. Try again.");
  });
});

describe("the space menu's entry", () => {
  const kbs = [
    { folderId: "kb-team", vaultId: "v", groupId: "g1", path: "Deal desk/Knowledge base", writes: true, canManage: true },
    { folderId: "kb-other", vaultId: "v", groupId: "g2", path: "Legal/Knowledge base", writes: false, canManage: false },
    { folderId: "kb-company", vaultId: "v", groupId: null, path: "Knowledge base", writes: true, canManage: true },
    { folderId: "kb-elsewhere", vaultId: "w", groupId: "g1", path: "Knowledge base", writes: true, canManage: true },
  ];
  it("opens the space's own knowledge base when the caller manages it", () => {
    expect(spaceSettingsTarget(kbs, { kind: "team", groupId: "g1" }, "v")).toBe("kb-team");
    expect(spaceSettingsTarget(kbs, { kind: "company" }, "v")).toBe("kb-company");
    expect(spaceSettingsTarget(kbs, { kind: "team", groupId: "g2" }, "v")).toBeNull();
    expect(spaceSettingsTarget(kbs, { kind: "team", groupId: "g1" }, "x")).toBeNull();
    expect(spaceSettingsTarget(kbs, { kind: "personal" }, "v")).toBeNull();
    expect(spaceSettingsTarget(kbs, { kind: "team" }, "v")).toBeNull();
    expect(spaceSettingsTarget(null, { kind: "company" }, "v")).toBeNull();
    // An answer without canManage (an older server) offers nothing.
    expect(spaceSettingsTarget([{ ...kbs[0], canManage: undefined }], { kind: "team", groupId: "g1" }, "v")).toBeNull();
  });
});

describe("round 1 review fixes", () => {
  it("the same reviewers in another order are not a change", async () => {
    const { isDirty } = await import("../kbSettingsModel");
    const base = {
      reviewers: [
        { kind: "user" as const, id: "u1" },
        { kind: "group" as const, id: "g1" },
      ],
      readScope: "company" as const,
      draftWriters: "team" as const,
      recheckDays: 180,
      reviewersRequired: 1,
      overdueMode: "label" as const,
      typeRules: [],
    };
    const reordered = { ...base, reviewers: [{ id: "g1", kind: "group" as const }, { id: "u1", kind: "user" as const }] };
    expect(isDirty(base as any, reordered as any)).toBe(false);
  });

  it("a group a lead may not count shows no count", async () => {
    const { reviewerOptions } = await import("../kbSettingsModel");
    const view = {
      directory: { people: [], groups: [{ id: "g2", name: "Legal", kind: "department", memberCount: null }] },
    } as any;
    expect(reviewerOptions(view, null, "")[0].sub).toBe("Department");
  });
});

describe("reviewers by section and Also tell", () => {
  const sections = [
    { folderId: "s1", name: "Pricing", pages: 18, general: false },
    { folderId: "s2", name: "Sales", pages: 31, general: false },
    { folderId: "kb", name: "General", pages: 6, general: true },
  ];

  it("lists each section with its own reviewers, else the reviewers above by name", () => {
    const draft: KbSettings = { ...settings, sectionReviewers: [{ folderId: "s1", reviewers: [{ kind: "user", id: "u3" }] }] };
    const rows = sectionRows(view({ sections }), draft);
    expect(rows.map((r) => [r.name, r.pages, r.chips.map((c) => c.label), r.fallback])).toEqual([
      ["Pricing", 18, ["Alex Kim"], null],
      ["Sales", 31, [], "Uses the reviewers above (Dana Ruiz, Sam Lee)"],
      ["General", 6, [], "Uses the reviewers above (Dana Ruiz, Sam Lee)"],
    ]);
    const explicit = sectionRows(view({ sections }), { ...draft, reviewers: [{ kind: "user", id: "u2" }] });
    expect(explicit[1].fallback).toBe("Uses the reviewers above (Sam Lee)");
  });

  it("shows the sections table past one section, or while General alone still has its own reviewers", () => {
    const onlyGeneral = [sections[2]];
    expect(showSectionsTable(view({ sections }), settings)).toBe(true);
    expect(showSectionsTable(view({ sections: onlyGeneral }), settings)).toBe(false);
    const own = { ...settings, sectionReviewers: [{ folderId: "kb", reviewers: [{ kind: "user" as const, id: "u3" }] }] };
    expect(showSectionsTable(view({ sections: onlyGeneral, settings: own }), settings)).toBe(true);
    expect(showSectionsTable(view({ sections: onlyGeneral }), own)).toBe(true);
    expect(showSectionsTable(view(), settings)).toBe(false);
  });

  it("an older server sends no sections and no lists", () => {
    expect(sectionRows(view(), settings)).toEqual([]);
    expect(saveBody(settings)).toMatchObject({ sectionReviewers: [], alsoNotify: [] });
  });

  it("setting a section's list replaces it, and an empty one goes back to the reviewers above", () => {
    const one = setSectionReviewers(undefined, "s1", [{ kind: "user", id: "u1" }]);
    expect(one).toEqual([{ folderId: "s1", reviewers: [{ kind: "user", id: "u1" }] }]);
    const two = setSectionReviewers(one, "s1", [{ kind: "group", id: "g2" }]);
    expect(two).toEqual([{ folderId: "s1", reviewers: [{ kind: "group", id: "g2" }] }]);
    expect(setSectionReviewers(two, "s1", [])).toEqual([]);
    expect(removeFromList([{ kind: "user", id: "u1" }], { kind: "user", id: "u1" })).toEqual([]);
  });

  it("the same lists in another order are not a change; a hidden section's list is kept as sent", () => {
    const a: KbSettings = {
      ...settings,
      sectionReviewers: [
        { folderId: "s2", reviewers: [{ kind: "user", id: "u1" }] },
        { folderId: "hidden", reviewers: [{ kind: "user", id: "u2" }] },
      ],
      alsoNotify: [
        { kind: "user", id: "u1" },
        { kind: "group", id: "g2" },
      ],
    };
    const b: KbSettings = {
      ...a,
      sectionReviewers: [...a.sectionReviewers!].reverse(),
      alsoNotify: [...a.alsoNotify!].reverse(),
    };
    expect(isDirty(a, b)).toBe(false);
    expect(isDirty(a, { ...a, alsoNotify: [] })).toBe(true);
    expect(saveBody(a).sectionReviewers!.map((x) => x.folderId)).toEqual(["hidden", "s2"]);
  });
});
