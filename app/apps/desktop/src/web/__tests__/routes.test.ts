import { describe, expect, it } from "vitest";
import { ApiError } from "../../lib/api";
import {
  decideEntry,
  decideLanding,
  homeHref,
  kbHref,
  settingsHref,
  spaceSettingsHref,
  spaceAdminsHref,
  spaceVerifiedHref,
  isPersonalSettingsTab,
  VAULT_SETTINGS_ROWS,
  findVault,
  joinErrorText,
  joinedVaultHref,
  landingHref,
  normalizeJoinCode,
  noteHref,
  parseRoute,
  readLastLocation,
  safeNext,
  signInHref,
  vaultHref,
  vaultKey,
  writeLastLocation,
  type KeyValueStore,
  type WebVault,
} from "../routes";

const handbook: WebVault = { id: "vault-1", organizationId: "org-1", name: "Team Handbook", slug: "team-handbook" };
const eng: WebVault = { id: "vault-2", organizationId: "org-2", name: "Engineering", slug: null };

describe("Space settings route", () => {
  const vault = { id: "v1", organizationId: "o1", name: "Demo", slug: "demo" };
  it("parses and builds the Verified pages tab, with or without a knowledge base", () => {
    for (const at of [
      { folderId: "f/1", groupId: null },
      { folderId: null, groupId: null },
      { folderId: null, groupId: "g 1" },
    ]) {
      expect(parseRoute(spaceVerifiedHref("demo", at))).toEqual({ kind: "space-settings", vault: "demo", ...at, tab: "verified" });
    }
    expect(spaceVerifiedHref("demo", { folderId: null, groupId: null })).toBe("/v/demo/space/verified");
    expect(spaceAdminsHref("demo", "g 1")).toBe("/v/demo/space/team/g%201/admins");
    expect(parseRoute(spaceAdminsHref("demo", "g1"))).toEqual({ kind: "space-settings", vault: "demo", folderId: null, groupId: "g1", tab: "admins" });
    // The company's space has no admins of its own, and a knowledge base URL has no Admins tab.
    expect(parseRoute("/v/demo/space/admins").kind).toBe("unknown");
    expect(parseRoute("/v/demo/kb/f1/settings/admins").kind).toBe("unknown");
    expect(spaceVerifiedHref("demo", { folderId: "f1", groupId: "g1" })).toBe("/v/demo/kb/f1/settings/verified");
    expect(parseRoute("/v/demo/space")).toEqual({ kind: "unknown" });
    expect(parseRoute("/v/demo/space/team//verified")).toEqual({ kind: "unknown" });
    const route = parseRoute("/v/demo/space/team/g1/verified");
    expect(decideLanding(route, [vault], null)).toEqual({ action: "space-settings", vault, folderId: null, groupId: "g1", tab: "verified" });
  });
  it("parses, builds and lands on a knowledge base's settings", () => {
    expect(parseRoute("/v/demo/kb/f%2F1/settings")).toEqual({
      kind: "space-settings",
      vault: "demo",
      folderId: "f/1",
      groupId: null,
      tab: "kb",
    });
    expect(parseRoute("/v/demo/kb/f1")).toEqual({ kind: "unknown" });
    expect(parseRoute("/v/demo/kb/f1/settings/x")).toEqual({ kind: "unknown" });
    expect(spaceSettingsHref("demo", "f/1")).toBe("/v/demo/kb/f%2F1/settings");
    const route = parseRoute(spaceSettingsHref("demo", "f1"));
    expect(decideLanding(route, [vault], null)).toEqual({ action: "space-settings", vault, folderId: "f1", groupId: null, tab: "kb" });
    expect(decideLanding(parseRoute("/v/nope/kb/f1/settings"), [vault], null)).toEqual({ action: "not-found" });
    expect(decideEntry(route, false, "/v/demo/kb/f1/settings")).toEqual({
      action: "redirect",
      to: "/sign-in?next=%2Fv%2Fdemo%2Fkb%2Ff1%2Fsettings",
    });
  });
});

describe("parseRoute", () => {
  it("recognises the app routes", () => {
    expect(parseRoute("/")).toEqual({ kind: "root" });
    expect(parseRoute("/sign-in")).toEqual({ kind: "sign-in", next: null });
    expect(parseRoute("/sign-in", "?next=%2Fv%2Fa%2Fn%2Fb")).toEqual({ kind: "sign-in", next: "/v/a/n/b" });
    expect(parseRoute("/v/team-handbook")).toEqual({ kind: "vault", vault: "team-handbook" });
    expect(parseRoute("/v/team-handbook/review")).toEqual({ kind: "review", vault: "team-handbook" });
    expect(parseRoute("/v/team-handbook/review/x")).toEqual({ kind: "unknown" });
    expect(parseRoute("/v/team-handbook/n/doc-1")).toEqual({ kind: "note", vault: "team-handbook", docId: "doc-1" });
    expect(parseRoute("/v/team%20handbook/n/doc%2F1/")).toEqual({
      kind: "note",
      vault: "team handbook",
      docId: "doc/1",
    });
  });

  it("treats anything else as unknown", () => {
    for (const path of ["/v", "/v/", "/v/a/x/b", "/v/a/n", "/v/a/n/b/c", "/settings", "/v/%E0%A4%A/n/x"]) {
      expect(parseRoute(path), path).toEqual({ kind: "unknown" });
    }
  });

  it("drops an unsafe next on the sign-in page", () => {
    expect(parseRoute("/sign-in", "?next=https://evil.example")).toEqual({ kind: "sign-in", next: null });
    expect(parseRoute("/sign-in", "?next=//evil.example/v/x")).toEqual({ kind: "sign-in", next: null });
  });
});

describe("safeNext + hrefs", () => {
  it("only keeps same-origin note/vault paths", () => {
    expect(safeNext("/v/a/n/b")).toBe("/v/a/n/b");
    expect(safeNext("/")).toBeNull();
    expect(safeNext("/api/notes")).toBeNull();
    expect(safeNext("https://evil.example/v/a")).toBeNull();
    expect(safeNext("/v/\\evil")).toBeNull();
    expect(safeNext(null)).toBeNull();
  });

  it("builds note, sign-in and landing links", () => {
    expect(noteHref("team handbook", "d/1")).toBe("/v/team%20handbook/n/d%2F1");
    expect(signInHref("/v/a/n/b")).toBe("/sign-in?next=%2Fv%2Fa%2Fn%2Fb");
    expect(signInHref("https://evil.example")).toBe("/sign-in");
    expect(landingHref(null)).toBe("/app/after-sign-in");
    expect(landingHref("/v/a/n/b")).toBe("/app/after-sign-in?next=%2Fv%2Fa%2Fn%2Fb");
  });
});

describe("decideEntry", () => {
  it("sends signed-out visitors to /sign-in, remembering a deep link", () => {
    expect(decideEntry(parseRoute("/"), false, "/")).toEqual({ action: "redirect", to: "/sign-in" });
    expect(decideEntry(parseRoute("/v/a/n/b"), false, "/v/a/n/b")).toEqual({
      action: "redirect",
      to: "/sign-in?next=%2Fv%2Fa%2Fn%2Fb",
    });
    expect(decideEntry(parseRoute("/sign-in"), false, "/sign-in")).toEqual({ action: "sign-in", next: null });
    expect(decideEntry(parseRoute("/nowhere"), false, "/nowhere")).toEqual({ action: "redirect", to: "/sign-in" });
  });

  it("takes signed-in visitors into the workspace", () => {
    expect(decideEntry(parseRoute("/"), true, "/")).toEqual({ action: "workspace" });
    expect(decideEntry(parseRoute("/v/a/n/b"), true, "/v/a/n/b")).toEqual({ action: "workspace" });
    expect(decideEntry(parseRoute("/sign-in"), true, "/sign-in")).toEqual({ action: "redirect", to: "/" });
    expect(decideEntry(parseRoute("/sign-in", "?next=%2Fv%2Fa%2Fn%2Fb"), true, "/sign-in")).toEqual({
      action: "redirect",
      to: "/v/a/n/b",
    });
    expect(decideEntry(parseRoute("/nowhere"), true, "/nowhere")).toEqual({ action: "redirect", to: "/" });
  });
});

describe("decideLanding", () => {
  const vaults = [handbook, eng];

  it("opens the last vault + note on /", () => {
    expect(decideLanding(parseRoute("/"), vaults, { vaultId: "vault-2", docId: "d9" })).toEqual({
      action: "open",
      vault: eng,
      docId: "d9",
    });
  });

  it("falls back to the first vault's Home when there is no (valid) last location", () => {
    expect(decideLanding(parseRoute("/"), vaults, null)).toEqual({ action: "home", vault: handbook, page: null });
    expect(decideLanding(parseRoute("/"), vaults, { vaultId: "gone", docId: "d" })).toEqual({
      action: "home",
      vault: handbook,
      page: null,
    });
  });

  it("resolves a URL's vault by id or slug", () => {
    expect(decideLanding(parseRoute("/v/team-handbook/n/d1"), vaults, null)).toEqual({
      action: "open",
      vault: handbook,
      docId: "d1",
    });
    expect(decideLanding(parseRoute("/v/vault-2"), vaults, null)).toEqual({ action: "home", vault: eng, page: null });
    expect(decideLanding(parseRoute("/v/someone-elses/n/d1"), vaults, null)).toEqual({ action: "not-found" });
  });

  it("opens Home's own pages: See all, All news and Recent changes", () => {
    expect(parseRoute("/v/team-handbook/news")).toEqual({ kind: "vault", vault: "team-handbook", page: "news" });
    expect(parseRoute("/v/team-handbook/featured/")).toEqual({ kind: "vault", vault: "team-handbook", page: "featured" });
    expect(parseRoute("/v/team-handbook/recent")).toEqual({ kind: "vault", vault: "team-handbook", page: "recent" });
    expect(parseRoute("/v/team-handbook/recent/x")).toEqual({ kind: "unknown" });
    expect(decideLanding(parseRoute("/v/vault-2/news"), vaults, null)).toEqual({ action: "home", vault: eng, page: "news" });
    expect(decideEntry(parseRoute("/v/a/recent"), false, "/v/a/recent")).toEqual({
      action: "redirect",
      to: "/sign-in?next=%2Fv%2Fa%2Frecent",
    });
    expect(homeHref("team handbook", "recent")).toBe("/v/team%20handbook/recent");
    expect(homeHref("team-handbook")).toBe("/v/team-handbook");
  });

  it("opens the knowledge base front page of a URL's vault", () => {
    expect(parseRoute("/v/team-handbook/kb")).toEqual({ kind: "kb", vault: "team-handbook" });
    expect(parseRoute("/v/team-handbook/kb/")).toEqual({ kind: "kb", vault: "team-handbook" });
    expect(decideLanding(parseRoute("/v/team-handbook/kb"), vaults, null)).toEqual({ action: "kb", vault: handbook });
    expect(decideLanding(parseRoute("/v/someone-elses/kb"), vaults, null)).toEqual({ action: "not-found" });
    expect(decideEntry(parseRoute("/v/a/kb"), false, "/v/a/kb")).toEqual({ action: "redirect", to: "/sign-in?next=%2Fv%2Fa%2Fkb" });
    expect(kbHref("team handbook")).toBe("/v/team%20handbook/kb");
  });

  it("opens the Needs review inbox of a URL's vault", () => {
    expect(decideLanding(parseRoute("/v/team-handbook/review"), vaults, null)).toEqual({ action: "review", vault: handbook });
    expect(decideLanding(parseRoute("/v/someone-elses/review"), vaults, null)).toEqual({ action: "not-found" });
    expect(decideEntry(parseRoute("/v/a/review"), false, "/v/a/review")).toEqual({
      action: "redirect",
      to: "/sign-in?next=%2Fv%2Fa%2Freview",
    });
  });

  it("opens a vault's settings tabs", () => {
    expect(parseRoute("/v/team-handbook/settings")).toEqual({ kind: "settings", vault: "team-handbook", tab: "general" });
    for (const tab of ["general", "members", "groups"] as const) {
      expect(parseRoute(`/v/team-handbook/settings/${tab}`)).toEqual({ kind: "settings", vault: "team-handbook", tab });
    }
    expect(parseRoute("/v/team-handbook/settings/groups/g%201")).toEqual({
      kind: "settings",
      vault: "team-handbook",
      tab: "groups",
      groupId: "g 1",
    });
    expect(parseRoute("/v/team-handbook/settings/members/x")).toEqual({ kind: "unknown" });
    expect(settingsHref("team-handbook", "groups", "g 1")).toBe("/v/team-handbook/settings/groups/g%201");
    expect(settingsHref("team-handbook", "members", "g 1")).toBe("/v/team-handbook/settings/members");
    expect(decideLanding(parseRoute("/v/team-handbook/settings/groups/g1"), vaults, null)).toEqual({
      action: "settings",
      vault: handbook,
      tab: "groups",
      groupId: "g1",
    });
    expect(parseRoute("/v/team-handbook/settings/features")).toEqual({ kind: "settings", vault: "team-handbook", tab: "features" });
    expect(parseRoute("/v/team-handbook/settings/governance")).toEqual({ kind: "settings", vault: "team-handbook", tab: "governance" });
    expect(settingsHref("team-handbook", "governance")).toBe("/v/team-handbook/settings/governance");
    expect(parseRoute("/v/team-handbook/settings/payments")).toEqual({ kind: "unknown" });
    expect(decideLanding(parseRoute("/v/team-handbook/settings/features"), vaults, null)).toEqual({
      action: "settings",
      vault: handbook,
      tab: "features",
      groupId: null,
    });
    expect(decideEntry(parseRoute("/v/a/settings/features"), false, "/v/a/settings/features")).toEqual({
      action: "redirect",
      to: "/sign-in?next=%2Fv%2Fa%2Fsettings%2Ffeatures",
    });
    expect(settingsHref("team handbook")).toBe("/v/team%20handbook/settings/general");
    // Every row of the picked mockup, in its order.
    expect(VAULT_SETTINGS_ROWS.map((r) => r.label)).toEqual([
      "General",
      "Members",
      "Groups & departments",
      "Managed spaces",
      "Usage",
      "Service identities",
      "Connections",
      "Egress allowlist",
      "Verification",
      "Features",
      "System",
      "Billing",
    ]);
    for (const tab of ["managed", "usage", "service", "egress", "system", "billing"] as const) {
      expect(parseRoute(`/v/a/settings/${tab}`)).toEqual({ kind: "settings", vault: "a", tab });
      expect(settingsHref("a", tab)).toBe(`/v/a/settings/${tab}`);
    }
  });

  it("opens Your helper under Your settings", () => {
    expect(parseRoute("/v/a/settings/me/helper")).toEqual({ kind: "settings", vault: "a", tab: "helper" });
    expect(parseRoute("/v/a/settings/me/helper/")).toEqual({ kind: "settings", vault: "a", tab: "helper" });
    expect(settingsHref("a", "helper")).toBe("/v/a/settings/me/helper");
    expect(settingsHref("team handbook", "helper")).toBe("/v/team%20handbook/settings/me/helper");
    // Only under /me: there is no /settings/helper, and nothing else nests under /me.
    expect(parseRoute("/v/a/settings/helper")).toEqual({ kind: "unknown" });
    expect(parseRoute("/v/a/settings/me/other")).toEqual({ kind: "unknown" });
    expect(isPersonalSettingsTab("helper")).toBe(true);
    expect(isPersonalSettingsTab("me")).toBe(true);
    expect(isPersonalSettingsTab("general")).toBe(false);
    expect(VAULT_SETTINGS_ROWS.some((r) => (r.tab as string) === "helper")).toBe(false);
  });

  it("reports an account with no vaults", () => {
    expect(decideLanding(parseRoute("/"), [], null)).toEqual({ action: "no-vaults" });
  });

  it("prefers the slug in links and matches ids before slugs", () => {
    expect(vaultKey(handbook)).toBe("team-handbook");
    expect(vaultKey(eng)).toBe("vault-2");
    const tricky: WebVault = { id: "team-handbook", organizationId: "o", name: "x", slug: null };
    expect(findVault([handbook, tricky], "team-handbook")).toBe(tricky);
  });
});

describe("last location storage", () => {
  function memory(): KeyValueStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
  }

  it("round-trips per user", () => {
    const store = memory();
    writeLastLocation(store, "u1", { vaultId: "v", docId: "d" });
    expect(readLastLocation(store, "u1")).toEqual({ vaultId: "v", docId: "d" });
    expect(readLastLocation(store, "u2")).toBeNull();
  });

  it("survives storage that throws or holds junk", () => {
    const throwing: KeyValueStore = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => writeLastLocation(throwing, "u1", { vaultId: "v", docId: "d" })).not.toThrow();
    expect(readLastLocation(throwing, "u1")).toBeNull();
    expect(readLastLocation(null, "u1")).toBeNull();
    const junk = memory();
    junk.data.set("noam.web.last:u1", "{not json");
    expect(readLastLocation(junk, "u1")).toBeNull();
    junk.data.set("noam.web.last:u1", JSON.stringify({ vaultId: 3 }));
    expect(readLastLocation(junk, "u1")).toBeNull();
  });
});

describe("joining with a code (the no-vault screen)", () => {
  it("lands in the joined organization's vault, by slug when known", () => {
    expect(joinedVaultHref([eng, handbook], "org-1")).toBe("/v/team-handbook");
    expect(joinedVaultHref([eng, handbook], "org-2")).toBe("/v/vault-2");
    expect(vaultHref("team handbook")).toBe("/v/team%20handbook");
    expect(parseRoute(joinedVaultHref([handbook], "org-1")!)).toEqual({ kind: "vault", vault: "team-handbook" });
  });

  it("has nowhere to land while the vault list lacks the joined organization", () => {
    expect(joinedVaultHref([], "org-1")).toBeNull();
    expect(joinedVaultHref([eng], "org-1")).toBeNull();
  });

  it("upper-cases what is typed, like the desktop's Join with a code step", () => {
    expect(normalizeJoinCode("q4tz8hwn")).toBe("Q4TZ8HWN");
    expect(normalizeJoinCode("Ab1")).toBe("AB1");
    expect(normalizeJoinCode("")).toBe("");
  });

  it("shows the server's message, and words the seat cap for people", () => {
    expect(joinErrorText(new ApiError(404, "Unknown join code", { error: "Unknown join code" }))).toBe("Unknown join code");
    expect(joinErrorText(new ApiError(402, "member_limit_reached", { error: "member_limit_reached", limit: 3 }))).toBe(
      "This workspace has no free seat left. Ask its owner to make room.",
    );
    expect(joinErrorText(new Error("Failed to fetch"))).toBe("Failed to fetch");
    expect(joinErrorText("offline")).toBe("offline");
    expect(joinErrorText(null)).toBe("null");
  });
});
