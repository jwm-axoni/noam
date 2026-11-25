import { describe, expect, it } from "vitest";
import type { WhatsNewItem } from "../../lib/homeTypes";
import {
  bannerFootnote,
  bannerMonogram,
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

describe("feedRow", () => {
  it("an approval reads '<title> was approved' with an Approved badge and team · person · time", () => {
    const r = feedRow(item({ kind: "approved", approval: "approved", team: "HR", actor: { id: "u", name: "Priya Nair" }, at: ago(2 * H) }), NOW);
    expect(r.verb).toBe("was approved");
    expect(r.icon).toBe("approved");
    expect(r.badge).toEqual({ label: "Approved", tone: "approved" });
    expect(r.meta).toBe("HR · Priya Nair · 2h ago");
    expect(r.open).toEqual({ docId: "d1", vaultId: "v1" });
  });
  it("an update of a draft gets a Draft badge; a note with no approval gets none", () => {
    expect(feedRow(item(), NOW).badge).toEqual({ label: "Draft", tone: "draft" });
    expect(feedRow(item({ approval: "none" }), NOW).badge).toBeNull();
    expect(feedRow(item({ kind: "created" }), NOW).verb).toBe("was added");
  });
  it("a factory output is a Digest with no verb", () => {
    const r = feedRow(item({ kind: "factory_output", title: "Weekly digest · Nov 24", relPath: "", actor: null, team: "Weekly digest factory" }), NOW);
    expect(r.title).toBe("Weekly digest · Nov 24");
    expect(r.verb).toBeNull();
    expect(r.badge).toEqual({ label: "Digest", tone: "digest" });
    expect(r.meta).toBe("Weekly digest factory · 5h ago");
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
  const ann = { title: "Open enrollment closes Dec 12", body: "Pick a plan.", pinnedBy: { id: "s", name: "Sara Adams" }, pinnedAt: ago(48 * H) };
  it("places the announcement by its time in Everything", () => {
    const rows = feedRows(items, ann, "everything", NOW);
    expect(rows.map((r) => r.open?.docId ?? "ann")).toEqual(["a", "b", "ann", "c"]);
    expect(rows[2].meta).toBe("Announcement · Sara Adams · 2 days ago");
    expect(rows[2].open).toBeNull();
  });
  it("leaves generated index pages out", () => {
    const withIndex = [
      item({ docId: "i", at: ago(1 * H), relPath: "Team/_Index.md" }),
      item({ docId: "v", at: ago(2 * H), relPath: "_Vault Index.md" }),
      ...items,
    ];
    expect(feedRows(withIndex, null, "everything", NOW).map((r) => r.open?.docId)).toEqual(["a", "b", "c"]);
  });
  it("leaves it out of the other tabs", () => {
    expect(feedRows(items, ann, "approved", NOW)).toHaveLength(3);
    expect(feedRows(items, ann, "my-teams", NOW)).toHaveLength(3);
  });
  it("puts an undated announcement first and an old one last", () => {
    expect(feedRows(items, { ...ann, pinnedAt: null }, "everything", NOW)[0].icon).toBe("announcement");
    expect(feedRows(items, { ...ann, pinnedAt: ago(500 * H) }, "everything", NOW)[3].icon).toBe("announcement");
    expect(feedRows([], ann, "everything", NOW)).toHaveLength(1);
  });
});

describe("feed tabs", () => {
  it("hides a filter the server refused", () => {
    expect(visibleFeedTabs(new Set()).map((t) => t.label)).toEqual(["Everything", "Approved", "My teams"]);
    expect(visibleFeedTabs(new Set(["my-teams"])).map((t) => t.label)).toEqual(["Everything", "Approved"]);
  });
  it("recognises filter_unsupported only on a 400", () => {
    expect(isFilterUnsupported({ status: 400, body: { code: "filter_unsupported" } })).toBe(true);
    expect(isFilterUnsupported({ status: 400, body: { error: "filter_unsupported" } })).toBe(true);
    expect(isFilterUnsupported({ status: 500, body: { code: "filter_unsupported" } })).toBe(false);
    expect(isFilterUnsupported({ status: 400, body: { code: "other" } })).toBe(false);
    expect(isFilterUnsupported(null)).toBe(false);
  });
});

describe("banner", () => {
  it("credits the last editor", () => {
    expect(bannerFootnote({ title: "Hi", body: "", updatedBy: { id: "s", name: "Sara Adams" }, updatedAt: null })).toBe(
      "Shown to everyone · edited by Sara Adams",
    );
    expect(bannerFootnote({ title: "Hi", body: "", updatedBy: null, updatedAt: null })).toBe("Shown to everyone");
  });
  it("monogram is the first letter or digit", () => {
    expect(bannerMonogram("acme corp")).toBe("A");
    expect(bannerMonogram("  #42 team")).toBe("4");
    expect(bannerMonogram("")).toBe("N");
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
