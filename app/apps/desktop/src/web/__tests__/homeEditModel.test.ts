import { describe, expect, it } from "vitest";
import type { OrgHome } from "../../lib/homeTypes";
import {
  addFeatured,
  applyPostForm,
  emptyPostForm,
  featuredSuggestions,
  moveFeatured,
  postFormEmpty,
  postFormDirty,
  postFormFor,
  teamOfPath,
  deadLinkIds,
  markDeadLinks,
  draftChanged,
  draftToHome,
  emptyGroup,
  homeToDraft,
  resolveTarget,
  saveErrorText,
  type HomeDraft,
  type LinkDraft,
} from "../homeEditModel";

const V = "vault-1";
const NOTES = [
  { docId: "d-week", path: "Onboarding/Your first week.md" },
  { docId: "d-hb", path: "Handbook.md" },
  { docId: "d-a", path: "HR/Benefits.md" },
  { docId: "d-b", path: "Finance/Benefits.md" },
];

const home: OrgHome = {
  banner: { title: "Welcome", body: "Hi", updatedBy: null, updatedAt: null },
  linkGroups: [
    {
      title: "Getting started",
      links: [
        { label: "Week", icon: "hand", color: 0, target: { kind: "note", docId: "d-week", vaultId: V, restricted: false, title: "x", relPath: "Onboarding/Your first week.md" } },
        { label: "Secret", icon: "book", color: 1, target: { kind: "note", docId: "d-hidden", vaultId: "other-vault", restricted: true } },
        { label: "Help", icon: "help", color: 2, target: { kind: "url", href: "https://example.com/help" } },
      ],
    },
  ],
  featured: [
    {
      docId: "d-week",
      vaultId: V,
      restricted: false,
      title: "x",
      relPath: "Onboarding/Your first week.md",
      team: "Onboarding",
      owner: null,
      excerpt: null,
      cover: { kind: "preset", id: "mist" },
      verified: true,
    },
    { docId: "d-hidden", vaultId: "other-vault", restricted: true },
  ],
  news: [
    {
      id: "n1",
      title: "Office closed",
      body: "Rotas unchanged.",
      group: { id: "g1", name: "People" },
      groupId: "g1",
      target: { kind: "note", docId: "d-hb", vaultId: V, restricted: false, title: "x", relPath: "Handbook.md" },
      postedBy: { id: "u", name: "Jordan Miles" },
      postedAt: "2026-11-24T12:00:00Z",
    },
    {
      id: "n2",
      title: "Q3 results",
      body: "",
      group: null,
      groupId: null,
      target: { kind: "url", href: "https://example.com/q3" },
      postedBy: null,
      postedAt: "2026-11-20T12:00:00Z",
    },
  ],
  updatedAt: "2026-11-25T00:00:00.000Z",
  canEdit: true,
};

const link = (over: Partial<LinkDraft>): LinkDraft => ({ key: "k", label: "L", icon: "book", color: 0, target: "", kept: null, ...over });

describe("loading a draft", () => {
  it("shows a note link by its filename stem, and keeps refs it can't name", () => {
    const d = homeToDraft(home);
    expect(d.banner).toEqual({ title: "Welcome", body: "Hi" });
    expect(d.groups[0].links.map((l) => l.target)).toEqual(["Your first week", "A note you can't open", "https://example.com/help"]);
    expect(d.groups[0].links[1].kept).toEqual({ docId: "d-hidden", vaultId: "other-vault", text: "A note you can't open" });
  });
  it("an empty Home is an empty draft", () => {
    expect(homeToDraft(null)).toMatchObject({ banner: { title: "", body: "" }, groups: [], featured: [], news: [] });
  });
});

describe("what a link opens", () => {
  it("an untouched loaded note link round-trips verbatim, even one this admin can't open", () => {
    const d = homeToDraft(home);
    const r = draftToHome(d, NOTES, V);
    expect(r.ok && r.home.linkGroups[0].links.map((l) => l.target)).toEqual([
      { kind: "note", docId: "d-week", vaultId: V },
      { kind: "note", docId: "d-hidden", vaultId: "other-vault" },
      { kind: "url", href: "https://example.com/help" },
    ]);
  });
  it("a note by name, any case, or by path when two share a name", () => {
    expect(resolveTarget(link({ target: "handbook" }), NOTES, V)).toEqual({ ok: true, target: { kind: "note", docId: "d-hb", vaultId: V } });
    expect(resolveTarget(link({ target: "HR/Benefits" }), NOTES, V)).toEqual({ ok: true, target: { kind: "note", docId: "d-a", vaultId: V } });
    const two = resolveTarget(link({ target: "Benefits" }), NOTES, V);
    expect(two.ok).toBe(false);
    expect(!two.ok && two.message).toMatch(/More than one note/);
    expect(!resolveTarget(link({ target: "Nope" }), NOTES, V).ok).toBe(true);
  });
  it("web links are https only, without credentials; www. gets https", () => {
    expect(resolveTarget(link({ target: "www.example.com" }), NOTES, V)).toEqual({ ok: true, target: { kind: "url", href: "https://www.example.com/" } });
    for (const bad of ["http://example.com", "javascript:alert(1)", "https://u:p@example.com"]) {
      expect(resolveTarget(link({ target: bad }), NOTES, V).ok).toBe(false);
    }
  });
  it("a note name with a colon is a note, not a web address", () => {
    const notes = [...NOTES, { docId: "d-q3", path: "Q3: plan.md" }];
    expect(resolveTarget(link({ target: "Q3: plan" }), notes, V)).toEqual({ ok: true, target: { kind: "note", docId: "d-q3", vaultId: V } });
    expect(resolveTarget(link({ target: "javascript:alert(1)" }), notes, V).ok).toBe(false);
  });
  it("editing a kept note's text re-resolves it", () => {
    const l = link({ target: "Handbook", kept: { docId: "d-week", vaultId: V, text: "Your first week" } });
    expect(resolveTarget(l, NOTES, V)).toEqual({ ok: true, target: { kind: "note", docId: "d-hb", vaultId: V } });
  });
});

describe("saving", () => {
  const base = (): HomeDraft => homeToDraft(null);
  it("empty blocks save as null; blank rows and groups are dropped", () => {
    const d = base();
    d.groups = [emptyGroup(), { key: "g", title: "Docs", links: [link({ label: "HB", target: "Handbook" }), link({ label: " ", target: "" })] }];
    expect(draftToHome(d, NOTES, V)).toEqual({
      ok: true,
      home: {
        banner: null,
        featured: [],
        news: [],
        linkGroups: [{ title: "Docs", links: [{ label: "HB", icon: "book", color: 0, target: { kind: "note", docId: "d-hb", vaultId: V } }] }],
      },
    });
  });
  it("names the problem and the tab it's on", () => {
    const d = base();
    d.banner.body = "only a body";
    expect(draftToHome(d, NOTES, V)).toEqual({ ok: false, tab: "banner", message: "Give the banner a title." });
    const f = base();
    f.groups = [{ key: "g", title: "", links: [link({ label: "x", target: "Handbook" })] }];
    expect(draftToHome(f, NOTES, V)).toEqual({ ok: false, tab: "links", message: "Give every group of links a name." });
    const g = base();
    g.groups = [{ key: "g", title: "G", links: [link({ label: "", target: "Handbook" })] }];
    expect(draftToHome(g, NOTES, V)).toMatchObject({ ok: false, tab: "links", message: 'A link in "G" needs a name.' });
  });
  it("trims what it sends", () => {
    const d = base();
    d.banner = { title: "  Hello  ", body: "  there " };
    expect(draftToHome(d, NOTES, V)).toMatchObject({ ok: true, home: { banner: { title: "Hello", body: "there" } } });
  });
});

describe("refusals and changes", () => {
  it("server codes in plain words", () => {
    expect(saveErrorText({ status: 403, body: { code: "not_admin" } }).message).toMatch(/owners and admins/);
    expect(saveErrorText({ status: 400, body: { code: "invalid_characters" } }).message).toMatch(/hidden formatting/);
    expect(saveErrorText({ status: 400, body: { code: "unknown_note" } }).message).toMatch(/no longer exists/);
    expect(saveErrorText({ status: 400, body: { code: "unknown_group" } }).tab).toBe("news");
    expect(saveErrorText({ status: 409, body: { code: "home_changed" } }).message).toMatch(/Someone changed Home/);
    expect(saveErrorText({ status: 400, body: { code: "unknown_post" } }).message).toMatch(/Someone changed Home/);
    expect(saveErrorText({ status: 400, body: { code: "home_too_large" } }).message).toMatch(/too much to save/);
    expect(saveErrorText({ status: 413 }).message).toMatch(/too much/);
    expect(saveErrorText(new Error("boom")).message).toBe("boom");
  });
  it("changed only when a visible field moved", () => {
    const a = homeToDraft(home);
    const b = homeToDraft(home);
    expect(draftChanged(a, b)).toBe(false);
    b.groups[0].links[0].color = 5;
    expect(draftChanged(a, b)).toBe(true);
  });
});

describe("a link to a deleted note", () => {
  it("reads the refused id from the server's answer", () => {
    expect(deadLinkIds({ status: 400, body: { code: "unknown_note", error: "Linked note d-gone is not a note in that vault" } })).toEqual(["d-gone"]);
    expect(deadLinkIds({ status: 400, body: { code: "unknown_note", docId: "d-x" } })).toEqual(["d-x"]);
    expect(deadLinkIds({ status: 400, body: { code: "invalid_url" } })).toEqual([]);
    expect(deadLinkIds(new Error("x"))).toEqual([]);
  });
  it("marks only the untouched kept link to it, by name", () => {
    const d = homeToDraft(home);
    const { draft, names } = markDeadLinks(d, ["d-hidden"]);
    // The fixture also features that page (kept by id, unnamed).
    expect(names).toEqual(["Secret", "A featured page"]);
    expect(draft.groups[0].links.map((l) => !!l.dead)).toEqual([false, true, false]);
    // Once its text is edited it is no longer the refused link.
    d.groups[0].links[1].target = "Handbook";
    expect(markDeadLinks(d, ["d-hidden"]).names).toEqual(["A featured page"]);
  });
});

describe("Featured tab", () => {
  it("loads pages in order; one this admin can't open is kept by id and never named", () => {
    const d = homeToDraft(home);
    expect(d.featured.map((f) => [f.docId, f.title, f.team, f.verified])).toEqual([
      ["d-week", "Your first week", "Onboarding", true],
      ["d-hidden", null, null, null],
    ]);
    expect(d.featured[0].cover).toMatchObject({ kind: "preset" });
    const r = draftToHome(d, NOTES, V);
    expect(r.ok && r.home.featured).toEqual([
      { docId: "d-week", vaultId: V },
      { docId: "d-hidden", vaultId: "other-vault" },
    ]);
  });
  it("adds a page last, never twice, and stops at six", () => {
    let d = homeToDraft(null);
    d = addFeatured(d, NOTES[1], V)!;
    expect(d.featured.map((f) => [f.title, f.team])).toEqual([["Handbook", null]]);
    expect(addFeatured(d, NOTES[1], V)).toBeNull();
    for (let i = 0; i < 5; i++) d = addFeatured(d, { docId: `x${i}`, path: `T/P${i}.md` }, V)!;
    expect(d.featured).toHaveLength(6);
    expect(d.featured[1].team).toBe("T");
    expect(addFeatured(d, NOTES[0], V)).toBeNull();
  });
  it("moves a page by drag or arrows, and ignores a move off the ends", () => {
    let d = homeToDraft(null);
    for (const n of NOTES.slice(0, 3)) d = addFeatured(d, n, V)!;
    expect(moveFeatured(d, 2, 0).featured.map((f) => f.docId)).toEqual(["d-a", "d-week", "d-hb"]);
    expect(moveFeatured(d, 0, -1)).toBe(d);
    expect(moveFeatured(d, 2, 3)).toBe(d);
  });
  it("suggests matching pages not yet featured, names starting with the text first", () => {
    const d = addFeatured(homeToDraft(null), NOTES[2], V)!;
    expect(featuredSuggestions("ben", NOTES, d).map((n) => n.docId)).toEqual(["d-b"]);
    expect(featuredSuggestions("e", NOTES, homeToDraft(null)).map((n) => n.docId)).toEqual(["d-a", "d-b", "d-week"]);
    expect(featuredSuggestions("  ", NOTES, d)).toEqual([]);
  });
  it("teamOfPath is the top-level folder", () => {
    expect(teamOfPath("HR/Policies/Leave.md")).toBe("HR");
    expect(teamOfPath("Leave.md")).toBeNull();
  });
});

describe("News tab", () => {
  it("loads posts with their team, date and link, and sends them back with their ids", () => {
    const d = homeToDraft(home);
    expect(d.news.map((n) => [n.id, n.groupId, n.target, n.posted])).toEqual([
      ["n1", "g1", "Handbook", "Nov 24 · Jordan Miles"],
      ["n2", null, "https://example.com/q3", "Nov 20"],
    ]);
    const r = draftToHome(d, NOTES, V);
    expect(r.ok && r.home.news).toEqual([
      { id: "n1", title: "Office closed", body: "Rotas unchanged.", groupId: "g1", target: { kind: "note", docId: "d-hb", vaultId: V } },
      { id: "n2", title: "Q3 results", body: "", groupId: null, target: { kind: "url", href: "https://example.com/q3" } },
    ]);
  });
  it("a new post goes on top with no id; an edited one keeps its place and id", () => {
    const d = homeToDraft(home);
    const added = applyPostForm(d, { ...emptyPostForm(), title: " Hack week ", body: "Pitch by Friday.", groupId: "g2" }, NOTES, V);
    expect(added.ok && added.draft.news.map((n) => [n.id, n.title, n.groupId])).toEqual([
      [null, "Hack week", "g2"],
      ["n1", "Office closed", "g1"],
      ["n2", "Q3 results", null],
    ]);
    const form = { ...postFormFor(d.news[1]), title: "Q3 results are in", target: "" };
    const edited = applyPostForm(d, form, NOTES, V);
    expect(edited.ok && edited.draft.news.map((n) => [n.id, n.title, n.target])).toEqual([
      ["n1", "Office closed", "Handbook"],
      ["n2", "Q3 results are in", ""],
    ]);
    const r = edited.ok ? draftToHome(edited.draft, NOTES, V) : null;
    expect(r?.ok && r.home.news[1].target).toBeNull();
  });
  it("refuses a post with no title, a two-line title or a link that goes nowhere", () => {
    const d = homeToDraft(null);
    expect(applyPostForm(d, { ...emptyPostForm(), body: "x" }, NOTES, V)).toEqual({ ok: false, message: "Give the post a title." });
    expect(applyPostForm(d, { ...emptyPostForm(), title: "a\nb" }, NOTES, V)).toMatchObject({ ok: false });
    expect(applyPostForm(d, { ...emptyPostForm(), title: "a", target: "http://x.com" }, NOTES, V)).toMatchObject({ ok: false });
    expect(applyPostForm(d, { ...emptyPostForm(), title: "a", target: "Nope" }, NOTES, V)).toMatchObject({ ok: false });
  });
  it("an empty box is empty; a changed post list is a change", () => {
    expect(postFormEmpty(emptyPostForm())).toBe(true);
    expect(postFormEmpty({ ...emptyPostForm(), groupId: "g" })).toBe(true);
    expect(postFormEmpty({ ...emptyPostForm(), title: "x" })).toBe(false);
    const a = homeToDraft(home);
    const b = homeToDraft(home);
    b.news = b.news.slice(1);
    expect(draftChanged(a, b)).toBe(true);
    const c = homeToDraft(home);
    c.featured = moveFeatured(c, 0, 1).featured;
    expect(draftChanged(a, c)).toBe(true);
  });
  it("knows when the post box holds text the draft does not", () => {
    const d = homeToDraft(home);
    expect(d.news.length).toBeGreaterThan(0);
    expect(postFormDirty(emptyPostForm(), d.news)).toBe(false);
    expect(postFormDirty({ ...emptyPostForm(), title: "Draft" }, d.news)).toBe(true);
    const open = postFormFor(d.news[0]);
    expect(postFormDirty(open, d.news)).toBe(false);
    expect(postFormDirty({ ...open, body: open.body + " more" }, d.news)).toBe(true);
    expect(postFormDirty({ ...open, groupId: "other" }, d.news)).toBe(true);
  });
  it("marks a featured page and a post link to a deleted page, on their tabs", () => {
    const d = homeToDraft(home);
    const hit = markDeadLinks(d, ["d-hb"]);
    expect(hit.names).toEqual(["Office closed"]);
    expect(hit.tab).toBe("news");
    const feat = markDeadLinks(d, ["d-week"]);
    expect(feat.tab).toBe("links");
    expect(feat.draft.featured[0].dead).toBe(true);
    expect(feat.names).toEqual(["Week", "Your first week"]);
  });
});
