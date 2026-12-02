import { describe, expect, it } from "vitest";
import type { HomeFeatured, HomeNewsPost, WhatsNewItem } from "../../lib/homeTypes";
import {
  bannerFootnote,
  cardCover,
  featuredCards,
  featuredMeta,
  homeDateLine,
  homeGreeting,
  homeTrailSub,
  welcomeLine,
  initials,
  newsRow,
  shortDate,
  feedRow,
  feedRows,
  isFilterUnsupported,
  relativeTime,
  safeExternalHref,
  tileIcon,
  tileTarget,
  tileTint,
  visibleFeedTabs,
  TILE_TINTS,
} from "../homeModel";
import type { WebVault } from "../routes";

const NOW = Date.parse("2026-11-25T18:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const H = 3_600_000;

const item = (over: Partial<WhatsNewItem> = {}): WhatsNewItem => ({
  kind: "updated",
  docId: "d1",
  vaultId: "v1",
  title: "Q1 pricing guide",
  relPath: "Sales/Q1 pricing guide.md",
  team: "Sales",
  actor: { id: "u1", name: "Tomas Ruiz" },
  at: ago(5 * H),
  approval: "draft",
  excerpt: "New annual-plan discount table.",
  ...over,
});

const handbook: WebVault = { id: "v1", organizationId: "o1", name: "Acme", slug: "acme" };
const eng: WebVault = { id: "v2", organizationId: "o2", name: "Eng", slug: null };

describe("relativeTime", () => {
  it("reads like the mockup", () => {
    expect(relativeTime(ago(10_000), NOW)).toBe("just now");
    expect(relativeTime(ago(5 * 60_000), NOW)).toBe("5m ago");
    expect(relativeTime(ago(2 * H), NOW)).toBe("2h ago");
    expect(relativeTime(ago(30 * H), NOW)).toBe("yesterday");
    expect(relativeTime(ago(50 * H), NOW)).toBe("2 days ago");
    expect(relativeTime("2026-11-02T12:00:00Z", NOW)).toBe("Nov 2");
  });
  it("is empty for a missing or bad time, and never negative", () => {
    expect(relativeTime(null, NOW)).toBe("");
    expect(relativeTime("nope", NOW)).toBe("");
    expect(relativeTime(new Date(NOW + H).toISOString(), NOW)).toBe("just now");
  });
});

describe("feedRow (Recent changes)", () => {
  it("an approval reads '<title> was verified' with a Verified badge and team · person · time", () => {
    const r = feedRow(item({ kind: "approved", approval: "approved", team: "HR", actor: { id: "u", name: "Priya Nair" }, at: ago(2 * H) }), NOW);
    expect(r.verb).toBe("was verified");
    expect(r.icon).toBe("approved");
    expect(r.badge).toEqual({ label: "Verified", tone: "approved" });
    expect(r.meta).toBe("HR · Priya Nair · 2h ago");
    expect(r.open).toEqual({ docId: "d1", vaultId: "v1" });
  });
  it("an update of a draft gets a Draft badge; a page with no approval reads Not verified", () => {
    expect(feedRow(item(), NOW).badge).toEqual({ label: "Draft", tone: "draft" });
    expect(feedRow(item({ approval: "none" }), NOW).badge).toEqual({ label: "Not verified", tone: "none" });
    expect(feedRow(item({ kind: "created" }), NOW).verb).toBe("was created");
  });
  it("an automation's published draft reads 'was created', credited to its agent when there is one", () => {
    const r = feedRow(
      item({
        kind: "factory_output",
        title: "Weekly deal desk update",
        relPath: "",
        actor: { id: "u", name: "Sam Ortiz" },
        agent: { participantId: "p", name: "Deal desk automation", color: null },
      }),
      NOW,
    );
    expect(r.title).toBe("Weekly deal desk update");
    expect(r.verb).toBe("was created");
    expect(r.badge).toBeNull();
    expect(r.meta).toBe("Sales · Deal desk automation · 5h ago");
    expect(feedRow(item({ kind: "factory_output", agent: null }), NOW).meta).toBe("Sales · Tomas Ruiz · 5h ago");
  });
  it("shows the filename stem, not the server's title", () => {
    expect(feedRow(item({ title: "Sales/Q1 pricing guide.md" }), NOW).title).toBe("Q1 pricing guide");
  });
  it("drops empty meta parts and a blank excerpt", () => {
    const r = feedRow(item({ team: null, actor: null, excerpt: "  " }), NOW);
    expect(r.meta).toBe("5h ago");
    expect(r.excerpt).toBeNull();
  });
});

describe("feedRows", () => {
  const items = [item({ docId: "a", at: ago(1 * H) }), item({ docId: "b", at: ago(30 * H) }), item({ docId: "c", at: ago(80 * H) })];
  it("keeps the server's order", () => {
    expect(feedRows(items, NOW).map((r) => r.open.docId)).toEqual(["a", "b", "c"]);
  });
  it("leaves generated index pages out", () => {
    const withIndex = [
      item({ docId: "i", at: ago(1 * H), relPath: "Team/_Index.md" }),
      item({ docId: "v", at: ago(2 * H), relPath: "_Vault Index.md" }),
      ...items,
    ];
    expect(feedRows(withIndex, NOW).map((r) => r.open.docId)).toEqual(["a", "b", "c"]);
  });
});

describe("feed tabs", () => {
  it("names the approved filter Verified, and hides a filter the server refused", () => {
    expect(visibleFeedTabs(new Set()).map((t) => t.label)).toEqual(["Everything", "Verified", "My teams"]);
    expect(visibleFeedTabs(new Set(["my-teams"])).map((t) => t.label)).toEqual(["Everything", "Verified"]);
  });
  it("recognises filter_unsupported only on a 400", () => {
    expect(isFilterUnsupported({ status: 400, body: { code: "filter_unsupported" } })).toBe(true);
    expect(isFilterUnsupported({ status: 400, body: { error: "filter_unsupported" } })).toBe(true);
    expect(isFilterUnsupported({ status: 500, body: { code: "filter_unsupported" } })).toBe(false);
    expect(isFilterUnsupported({ status: 400, body: { code: "other" } })).toBe(false);
    expect(isFilterUnsupported(null)).toBe(false);
  });
});

const featured = (over: Partial<Extract<HomeFeatured, { restricted: false }>> = {}): HomeFeatured => ({
  docId: "f1",
  vaultId: "v1",
  restricted: false,
  title: "server title",
  relPath: "Leadership/FY27 company goals.md",
  team: "Leadership",
  owner: { id: "u1", name: "Riley Chen", color: "#8a3f6b" },
  excerpt: "The three goals for next year.",
  cover: { kind: "preset", id: "mist" },
  verified: true,
  stale: false,
  ...over,
});

describe("featuredCards", () => {
  it("draws a readable page with its stem, excerpt, owner initials, team and Verified", () => {
    const [c] = featuredCards([featured({ cover: null })]);
    expect(c).toMatchObject({
      docId: "f1",
      title: "FY27 company goals",
      excerpt: "The three goals for next year.",
      team: "Leadership",
      owner: { initials: "RC", name: "Riley Chen", color: "#8a3f6b" },
      verified: true,
      cover: { kind: "plain" },
    });
  });
  it("never draws a page the reader can't open, and keeps the admins' order", () => {
    const cards = featuredCards([
      featured({ docId: "a" }),
      { docId: "x", vaultId: "v1", restricted: true },
      featured({ docId: "b" }),
    ]);
    expect(cards.map((c) => c.docId)).toEqual(["a", "b"]);
  });
  it("a cover is a known preset's CSS, a vault image, or plain", () => {
    expect(cardCover({ kind: "preset", id: "no-such-preset" }, "v1")).toEqual({ kind: "plain" });
    expect(cardCover({ kind: "image", path: "attachments/cover a.png", y: 30 }, "v1")).toEqual({
      kind: "image",
      vaultId: "v1",
      src: "/attachments/cover%20a.png",
      y: 30,
    });
    expect(cardCover(null, "v1")).toEqual({ kind: "plain" });
  });
  it("initials take the first and last word", () => {
    expect(initials("Riley Chen")).toBe("RC");
    expect(initials("Ana María de la Cruz")).toBe("AC");
    expect(initials("sam")).toBe("S");
    expect(initials("  ")).toBe("?");
    expect(initials(null)).toBe("?");
  });
});

describe("newsRow", () => {
  const post = (over: Partial<HomeNewsPost> = {}): HomeNewsPost => ({
    id: "n1",
    title: "Office closed Dec 24 to Jan 1",
    body: "Payroll runs early.",
    group: { id: "g1", name: "People team" },
    groupId: "g1",
    target: null,
    postedBy: { id: "u", name: "Jordan Miles" },
    postedAt: "2026-11-25T10:00:00Z",
    ...over,
  });
  it("reads '<team> · <date>' like the picked Serenity mockup, with the date and team apart for the phone's date column", () => {
    const r = newsRow(post(), [handbook], handbook);
    expect(r.meta).toBe("People team · Nov 25");
    expect(r.date).toBe("Nov 25");
    expect(r.team).toBe("People team");
    expect(r.body).toBe("Payroll runs early.");
    expect(r.open).toBeNull();
    expect(newsRow(post({ group: null, body: " " }), [handbook], handbook)).toMatchObject({ meta: "Nov 25", team: null, body: null });
  });
  it("opens its page in the page's vault, an https link outside, and nothing for a page the reader can't open", () => {
    expect(newsRow(post({ target: { kind: "note", docId: "d", vaultId: "v2", restricted: false } }), [handbook, eng], handbook).open).toEqual({
      kind: "app",
      href: "/v/v2/n/d",
    });
    expect(newsRow(post({ target: { kind: "url", href: "https://example.com/x" } }), [handbook], handbook).open).toEqual({
      kind: "external",
      href: "https://example.com/x",
    });
    expect(newsRow(post({ target: { kind: "note", docId: "d", vaultId: "v1", restricted: true } }), [handbook], handbook).open).toBeNull();
    expect(newsRow(post({ target: { kind: "url", href: "http://example.com" } }), [handbook], handbook).open).toBeNull();
  });
  it("keeps one megaphone tint per post", () => {
    expect(newsRow(post(), [handbook], handbook).tint).toBe(newsRow(post({ title: "other" }), [handbook], handbook).tint);
    expect(shortDate(null)).toBe("");
  });
});

describe("banner", () => {
  it("credits the last editor", () => {
    expect(bannerFootnote({ title: "Hi", body: "", updatedBy: { id: "s", name: "Sara Adams" }, updatedAt: null })).toBe(
      "Shown to everyone · edited by Sara Adams",
    );
    expect(bannerFootnote({ title: "Hi", body: "", updatedBy: null, updatedAt: null })).toBe("Shown to everyone");
  });
});

describe("welcome card (Serenity option A)", () => {
  // Local time: the reader's clock decides, so build dates from local parts.
  const at = (h: number, m = 0) => new Date(2026, 11, 2, h, m);
  it("greets by the reader's local time and first name", () => {
    expect(homeGreeting("Elena Vance", at(9))).toBe("Good morning, Elena.");
    expect(homeGreeting("Elena Vance", at(11, 59))).toBe("Good morning, Elena.");
    expect(homeGreeting("Elena Vance", at(12))).toBe("Good afternoon, Elena.");
    expect(homeGreeting("Elena Vance", at(17, 59))).toBe("Good afternoon, Elena.");
    expect(homeGreeting("Elena Vance", at(18))).toBe("Good evening, Elena.");
    expect(homeGreeting("Elena Vance", at(2))).toBe("Good evening, Elena.");
    expect(homeGreeting("Elena Vance", at(5))).toBe("Good morning, Elena.");
  });
  it("has no name part when the name is missing, blank or an email address", () => {
    expect(homeGreeting(null, at(9))).toBe("Good morning.");
    expect(homeGreeting("   ", at(14))).toBe("Good afternoon.");
    expect(homeGreeting("elena@example.com", at(20))).toBe("Good evening.");
  });
  it("the phone's line under the greeting is the workspace and the day", () => {
    expect(homeDateLine("Northstar Studio", new Date(2026, 11, 1, 9))).toBe("Northstar Studio · Tuesday, December 1");
    expect(homeDateLine("  ", new Date(2026, 10, 29, 9))).toBe("Sunday, November 29");
  });
  it("the line under the greeting is the admin's message, else the default welcome", () => {
    const banner = (body: string) => ({ title: "Ignored", body, updatedBy: null, updatedAt: null });
    expect(welcomeLine(banner("Start with the links below."), false, false)).toEqual({ text: "Start with the links below.", kind: "admin" });
    // The banner's title is not drawn on Home any more.
    expect(welcomeLine(banner("  "), false, true).text).not.toContain("Ignored");
    expect(welcomeLine(banner("  "), false, true).kind).toBe("default");
    expect(welcomeLine(null, false, false).kind).toBe("default");
    // Only an admin on a Home nobody set up is told what to put there.
    expect(welcomeLine(null, true, true).text).toMatch(/^Greet everyone/);
    expect(welcomeLine(null, true, false).text).toMatch(/^Everything you need/);
    expect(welcomeLine(banner(""), false, true).text).toMatch(/^Everything you need/);
  });
  it("the top bar names the space after Home", () => {
    expect(homeTrailSub({ kind: "company", name: "Acme" })).toBe("Company space");
    expect(homeTrailSub({ kind: "team", name: "Sales" })).toBe("Sales");
    expect(homeTrailSub({ kind: "personal", name: "My notes" })).toBe("My notes");
    expect(homeTrailSub(null)).toBe("Company space");
  });
  it("a Featured row on the phone reads 'team · owner'", () => {
    const [c] = featuredCards([featured()]);
    expect(featuredMeta(c)).toBe("Leadership · Riley Chen");
    const [noTeam] = featuredCards([featured({ team: null })]);
    expect(featuredMeta(noTeam)).toBe("Riley Chen");
  });
});

describe("tiles", () => {
  it("a note link opens in its own vault when known, else the open one", () => {
    expect(tileTarget({ kind: "note", docId: "d9", vaultId: "v2" }, [handbook, eng], handbook)).toEqual({ kind: "app", href: "/v/v2/n/d9" });
    expect(tileTarget({ kind: "note", docId: "d9", vaultId: "gone" }, [handbook, eng], handbook)).toEqual({ kind: "app", href: "/v/acme/n/d9" });
    expect(tileTarget({ kind: "note", docId: "d9" }, [handbook], handbook)).toEqual({ kind: "app", href: "/v/acme/n/d9" });
  });
  it("hides a restricted, malformed or missing target", () => {
    expect(tileTarget({ kind: "note", docId: "d9", vaultId: "v1", restricted: true }, [handbook], handbook)).toEqual({ kind: "hidden" });
    expect(tileTarget({ kind: "note", docId: "" }, [handbook], handbook)).toEqual({ kind: "hidden" });
    expect(tileTarget(null, [handbook], handbook)).toEqual({ kind: "hidden" });
  });
  it("only an https URL without credentials is followed", () => {
    expect(safeExternalHref("https://example.com/help")).toEqual({ kind: "external", href: "https://example.com/help" });
    expect(safeExternalHref("http://example.com")).toEqual({ kind: "none" });
    expect(safeExternalHref("javascript:alert(1)")).toEqual({ kind: "none" });
    expect(safeExternalHref("https://user:pw@example.com")).toEqual({ kind: "none" });
    expect(safeExternalHref("not a url")).toEqual({ kind: "none" });
    expect(safeExternalHref(42)).toEqual({ kind: "none" });
  });
  it("unknown icons draw as a page; colours wrap and default", () => {
    expect(tileIcon("wifi")).toBe("wifi");
    expect(tileIcon("rocket")).toBe("doc");
    expect(tileTint(1)).toBe(TILE_TINTS[1]);
    expect(tileTint(9)).toBe(TILE_TINTS[1]);
    expect(tileTint(-1)).toBe(TILE_TINTS[7]);
    expect(tileTint("x")).toBe(TILE_TINTS[7]);
  });
});
