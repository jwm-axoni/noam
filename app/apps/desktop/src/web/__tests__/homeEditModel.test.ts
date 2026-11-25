import { describe, expect, it } from "vitest";
import type { OrgHome } from "../../lib/homeTypes";
import {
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
  announcement: null,
  canEdit: true,
};

const link = (over: Partial<LinkDraft>): LinkDraft => ({ key: "k", label: "L", icon: "book", color: 0, target: "", kept: null, ...over });

describe("loading a draft", () => {
  it("shows a note link by its filename stem, and keeps refs it can't name", () => {
    const d = homeToDraft(home);
    expect(d.banner).toEqual({ title: "Welcome", body: "Hi" });
    expect(d.announcement).toEqual({ title: "", body: "" });
    expect(d.groups[0].links.map((l) => l.target)).toEqual(["Your first week", "A note you can't open", "https://example.com/help"]);
    expect(d.groups[0].links[1].kept).toEqual({ docId: "d-hidden", vaultId: "other-vault", text: "A note you can't open" });
  });
  it("an empty Home is an empty draft", () => {
    expect(homeToDraft(null)).toMatchObject({ banner: { title: "", body: "" }, groups: [], announcement: { title: "", body: "" } });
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
        announcement: null,
        linkGroups: [{ title: "Docs", links: [{ label: "HB", icon: "book", color: 0, target: { kind: "note", docId: "d-hb", vaultId: V } }] }],
      },
    });
  });
  it("names the problem and the tab it's on", () => {
    const d = base();
    d.banner.body = "only a body";
    expect(draftToHome(d, NOTES, V)).toEqual({ ok: false, tab: "banner", message: "Give the banner a title." });
    const e = base();
    e.announcement = { title: "Two\nlines", body: "" };
    expect(draftToHome(e, NOTES, V)).toMatchObject({ ok: false, tab: "announcement" });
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
    expect(saveErrorText({ status: 400, body: { code: "unknown_note" } }).tab).toBe("links");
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
    expect(names).toEqual(["Secret"]);
    expect(draft.groups[0].links.map((l) => !!l.dead)).toEqual([false, true, false]);
    // Once its text is edited it is no longer the refused link.
    d.groups[0].links[1].target = "Handbook";
    expect(markDeadLinks(d, ["d-hidden"]).names).toEqual([]);
  });
});
