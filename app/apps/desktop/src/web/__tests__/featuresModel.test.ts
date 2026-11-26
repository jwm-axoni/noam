import { describe, expect, it } from "vitest";
import type { FeatureConfig, OrgGroup, ResolvedFeatures } from "../../lib/featureTypes";
import {
  addPreset,
  advancedRows,
  assignGroups,
  deletePreset,
  featureErrorText,
  missingRows,
  overrideRows,
  presetCards,
  previewSections,
  previewSubtitle,
  renamePreset,
  setAudience,
  setOptIn,
  toggleFeature,
  usedByLine,
} from "../featuresModel";

const F = ["markdown_source_view", "properties_editing", "factories_section", "personal_space"];
const config = (): FeatureConfig => ({
  catalog: { version: 1, features: F.map((id) => ({ id, label: id.replace(/_/g, " "), description: "" })) },
  presets: [
    { id: "simple", name: "Simple", builtin: true, features: ["properties_editing", "personal_space"], catalogVersion: 1 },
    { id: "standard", name: "Standard", builtin: true, features: ["markdown_source_view", "properties_editing", "personal_space"], catalogVersion: 1 },
    { id: "power", name: "Power", builtin: true, features: [...F], catalogVersion: 1 },
  ],
  defaultPresetId: "standard",
  assignments: [
    { groupId: "g-sales", presetId: "simple" },
    { groupId: "g-eng", presetId: "power" },
  ],
  audiences: [],
  userOverrides: [{ userId: "u-ann", feature: "factories_section", enabled: true }],
  optInPolicy: F.map((feature) => ({ feature, userCanOptIn: feature === "markdown_source_view" })),
});
const groups: OrgGroup[] = [
  { id: "g-sales", name: "Sales", kind: "department", members: ["u-ann", "u-bob"] },
  { id: "g-eng", name: "Engineering", kind: "department", members: ["u-cy", "u-owner"] },
  { id: "g-ops", name: "Ops", kind: "group", members: [] },
];
const members = [
  { userId: "u-ann", name: "Ann Lee", role: "member" },
  { userId: "u-bob", name: "Bob Ray", role: "member" },
  { userId: "u-cy", name: "Cy Fox", role: "member" },
  { userId: "u-dee", name: "Dee Ng", role: "member" },
  { userId: "u-owner", name: "Olu", role: "owner" },
];

describe("preset cards", () => {
  it("count features, groups and the people each preset reaches", () => {
    const cards = presetCards(config(), members, groups);
    expect(cards.map((c) => [c.name, `${c.on} of ${c.total}`, c.groups.map((g) => g.name), c.peopleLine])).toEqual([
      ["Simple", "2 of 4", ["Sales"], "2 people"],
      ["Standard", "3 of 4", [], "1 person + everyone else"],
      ["Power", "4 of 4", ["Engineering"], "1 person"],
    ]);
    expect(presetCards(config(), members.filter((m) => m.userId !== "u-dee"), groups)[1].peopleLine).toBe("Everyone else");
    expect(cards[0].segments).toEqual([false, true, false, true]);
    expect(usedByLine(cards[0])).toBe("Used by Sales · 2 people");
    expect(usedByLine(cards[1])).toBe("Used by people in no group · 1 person");
  });
});

describe("editing presets", () => {
  it("a toggle sends the full preset list with one feature flipped", () => {
    const patch = toggleFeature(config(), "simple", "factories_section", true);
    expect(patch.presets?.find((p) => p.id === "simple")?.features).toEqual(["properties_editing", "personal_space", "factories_section"]);
    expect(patch.presets).toHaveLength(3);
    expect(toggleFeature(config(), "simple", "personal_space", false).presets?.[0].features).toEqual(["properties_editing"]);
  });
  it("new and duplicated presets get a name nobody has", () => {
    const c = config();
    expect(addPreset(c, "custom-1", null).name).toBe("New preset");
    const dup = addPreset(c, "custom-2", "simple");
    expect(dup.name).toBe("Copy of Simple");
    expect(dup.patch.presets?.slice(-1)[0]).toEqual({ id: "custom-2", name: "Copy of Simple", features: ["properties_editing", "personal_space"] });
    c.presets.push({ id: "x", name: "New preset", builtin: false, features: [], catalogVersion: 1 });
    expect(addPreset(c, "custom-3", null).name).toBe("New preset 2");
    const long = "L".repeat(60);
    c.presets.push({ id: "long", name: long, builtin: false, features: [], catalogVersion: 1 });
    const first = addPreset(c, "custom-4", "long").name;
    expect(Array.from(first)).toHaveLength(64);
    c.presets.push({ id: "custom-4", name: first, builtin: false, features: [], catalogVersion: 1 });
    const second = addPreset(c, "custom-5", "long").name;
    expect(second.endsWith(" 2") && Array.from(second).length <= 64).toBe(true);
  });
  it("rename refuses empty, too long and taken names", () => {
    expect(renamePreset(config(), "simple", "  ")).toMatchObject({ ok: false });
    expect(renamePreset(config(), "simple", "x".repeat(65))).toMatchObject({ ok: false });
    expect(renamePreset(config(), "simple", "power")).toEqual({ ok: false, message: 'Another preset is already called "power".' });
    const r = renamePreset(config(), "simple", "  Everyday ");
    expect(r.ok && r.patch.presets?.[0].name).toBe("Everyday");
  });
  it("only a custom preset that isn't the default can be deleted", () => {
    const c = config();
    expect(deletePreset(c, "simple").ok).toBe(false);
    c.presets.push({ id: "c1", name: "Field", builtin: false, features: [], catalogVersion: 1 });
    c.defaultPresetId = "c1";
    expect(deletePreset(c, "c1")).toMatchObject({ ok: false, message: expect.stringMatching(/no group/) });
    c.defaultPresetId = "standard";
    const r = deletePreset(c, "c1");
    expect(r.ok && r.patch.presets?.map((p) => p.id)).toEqual(["simple", "standard", "power"]);
  });
  it("a group picked for a preset moves off its old one", () => {
    expect(assignGroups(config(), "simple", ["g-sales", "g-eng"]).assignments).toEqual([
      { groupId: "g-sales", presetId: "simple" },
      { groupId: "g-eng", presetId: "simple" },
    ]);
    expect(assignGroups(config(), "simple", []).assignments).toEqual([{ groupId: "g-eng", presetId: "power" }]);
  });
});

describe("advanced", () => {
  it("rows default to presets; an audience replaces only its own feature", () => {
    const c = config();
    expect(advancedRows(c).map((r) => [r.id, r.audience, r.userCanOptIn])[0]).toEqual(["markdown_source_view", "presets", true]);
    const p = setAudience(c, "factories_section", "groups", ["g-eng", "g-eng"]);
    expect(p).toEqual({ audiences: [{ feature: "factories_section", audience: "groups", groupIds: ["g-eng"] }] });
    c.audiences = p!.audiences!;
    expect(setAudience(c, "public", "admins_only")?.audiences).toHaveLength(2);
    expect(setAudience(c, "factories_section", "presets")).toEqual({ audiences: [] });
    expect(setAudience(c, "graph_view", "groups", [])).toBeNull();
    expect(setAudience(c, "graph_view", "everyone", ["g-eng"])?.audiences?.slice(-1)[0]).toEqual({
      feature: "graph_view",
      audience: "everyone",
      groupIds: [],
    });
    expect(setOptIn("graph_view", true)).toEqual({ optInPolicy: [{ feature: "graph_view", userCanOptIn: true }] });
  });
  it("lists personal overrides by name", () => {
    expect(overrideRows(config(), members)).toEqual([
      { userId: "u-ann", name: "Ann Lee", feature: "factories section", enabled: true },
    ]);
  });
});

describe("preview as", () => {
  const r: ResolvedFeatures = {
    userId: "u-ann",
    role: "member",
    presets: [{ id: "simple", name: "Simple", via: "group", groupIds: ["g-sales"] }],
    features: [
      { id: "markdown_source_view", label: "Markdown source view", enabled: false, reason: { source: "preset", presets: [{ id: "simple", name: "Simple" }] } },
      { id: "factories_section", label: "Automations section", enabled: false, reason: { source: "audience", audience: "groups", groupIds: ["g-eng"] } },
      { id: "public_links", label: "Public links", enabled: false, reason: { source: "audience", audience: "admins_only", groupIds: [] } },
      { id: "personal_space", label: "Personal space", enabled: true, reason: { source: "preset", presets: [] } },
    ],
    enabled: ["personal_space"],
  };
  it("shows the sections left in their sidebar and why the rest are gone", () => {
    expect(previewSections(r).sections).toEqual(["My notes", "Teams"]);
    expect(missingRows(r, groups)).toEqual([
      { label: "Markdown source view", why: "Simple" },
      { label: "Automations section", why: "Engineering" },
      { label: "Public links", why: "Admins only" },
    ]);
    expect(previewSubtitle(r, groups)).toBe("Sales · Simple");
    expect(previewSubtitle({ ...r, role: "owner" }, groups)).toBe("Owner · everything");
  });
});

describe("errors", () => {
  it("in plain words", () => {
    expect(featureErrorText({ status: 403, body: { error: "admin_required" } })).toMatch(/owners and admins/);
    expect(featureErrorText({ status: 400, body: { code: "default_preset_deleted" } })).toMatch(/Pick another/);
    expect(featureErrorText(new Error("boom"))).toBe("boom");
  });
});
