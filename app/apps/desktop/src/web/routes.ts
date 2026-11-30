// Routing for the browser build (served by the Noam server on its own origin).
// Pure: no DOM, no fetch, so every decision is unit-tested in Node.
//
//   /sign-in[?next=…]   signed out
//   /v/:vault/n/:docId  one note (`:vault` is the vault's slug, or its id)
//   /v/:vault/review    the Needs review inbox (pages this person looks after)
//   /v/:vault/settings/me        your own settings: profile, appearance, My notes, password (everyone)
//   /v/:vault/settings/me/helper your own settings: Your helper (the Ask mascot's look and tone; everyone)
//   /v/:vault/settings/me/connections your own settings: Connections (your own AI tools; everyone)
//   /v/:vault/settings/general   vault settings: General (owners/admins; `/settings` lands here)
//   /v/:vault/settings/members   vault settings: Members (people, invitations, join code)
//   /v/:vault/settings/groups[/:groupId]  vault settings: Groups & departments (and sync tokens)
//   /v/:vault/settings/managed   vault settings: Managed spaces
//   /v/:vault/settings/service   vault settings: Service identities
//   /v/:vault/settings/egress[?tab=models|tools|log]  vault settings: Egress allowlist
//   /v/:vault/settings/billing   vault settings: Billing
//   /v/:vault/settings/governance  vault settings: Governance (review rules)
//   /v/:vault/settings/features  vault settings: Features
//   /v/:vault/kb        the knowledge base front page of the space you are in (section cards)
//   /v/:vault/kb/:folderId/settings  Space settings › Knowledge base (workspace owners/admins, the team's leads)
//   /v/:vault/factories/:id[/r/:requestId]  a factory's requests, one draft as a document (factory review)
//   /v/:vault/featured  every page featured on Home, as cards
//   /v/:vault/news      every News post, newest first
//   /v/:vault/recent    Recent changes: every page change this person can open
//   /v/:vault           a vault's Home page (banner, Featured, News, Find your way)
//   /                   the last vault + note this person had open, else the first vault's Home
//
// Signed-out access to any app route goes to /sign-in with `next` set, and the
// server's `/app/after-sign-in` landing step brings the browser back there.

export type WebRoute =
  | { kind: "root" }
  | { kind: "sign-in"; next: string | null }
  | { kind: "vault"; vault: string; page?: HomeSubPage }
  | { kind: "note"; vault: string; docId: string }
  | { kind: "review"; vault: string }
  | { kind: "kb"; vault: string }
  | { kind: "settings"; vault: string; tab: SettingsTab; groupId?: string | null }
  | { kind: "factory"; vault: string; factoryId: string; requestId: string | null }
  | {
      kind: "space-settings";
      vault: string;
      /** The space's knowledge base, when the URL names one (`/kb/:folderId/settings…`). */
      folderId: string | null;
      /** A team's space with no knowledge base in the URL (`/space/team/:groupId/verified`); null = the company's or the knowledge base's own. */
      groupId: string | null;
      tab: SpaceSettingsTab;
    }
  | { kind: "unknown" };

/** Space settings' tabs: the knowledge base's settings, what a rename of a verified page does, and who runs a team's space. */
export type SpaceSettingsTab = "kb" | "verified" | "admins";

/** Home's own pages behind "See all", "All news" and "Recent changes". */
export type HomeSubPage = "featured" | "news" | "recent";
const HOME_SUB_PAGES: readonly HomeSubPage[] = ["featured", "news", "recent"];

export type SettingsTab =
  | "me"
  | "helper"
  | "my-connections"
  | "general"
  | "usage"
  | "members"
  | "groups"
  | "managed"
  | "service"
  | "connections"
  | "egress"
  | "governance"
  | "features"
  | "system"
  | "billing";
const SETTINGS_TABS: readonly SettingsTab[] = [
  "me",
  "general",
  "members",
  "groups",
  "managed",
  "usage",
  "service",
  "connections",
  "egress",
  "governance",
  "features",
  "system",
  "billing",
];

/** The Vault settings rows, in the picked mockup's order (option A). */
/** The Your settings rows: a person's own, open to everyone (never redirected to their own settings). */
export const PERSONAL_SETTINGS_TABS: readonly SettingsTab[] = ["me", "helper", "my-connections"];

export function isPersonalSettingsTab(tab: SettingsTab): boolean {
  return PERSONAL_SETTINGS_TABS.includes(tab);
}

export const VAULT_SETTINGS_ROWS: readonly { tab: Exclude<SettingsTab, "me" | "helper" | "my-connections">; label: string }[] = [
  { tab: "general", label: "General" },
  { tab: "members", label: "Members" },
  { tab: "groups", label: "Groups & departments" },
  { tab: "managed", label: "Managed spaces" },
  { tab: "usage", label: "Usage" },
  { tab: "service", label: "Service identities" },
  { tab: "connections", label: "Connections" },
  { tab: "egress", label: "Egress allowlist" },
  { tab: "governance", label: "Verification" },
  { tab: "features", label: "Features" },
  { tab: "system", label: "System" },
  { tab: "billing", label: "Billing" },
];

function decodeSegment(raw: string): string | null {
  try {
    const value = decodeURIComponent(raw);
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

export function parseRoute(pathname: string, search = ""): WebRoute {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { kind: "root" };
  if (path === "/sign-in") {
    return { kind: "sign-in", next: safeNext(new URLSearchParams(search).get("next")) };
  }
  const parts = path.split("/").slice(1);
  if (parts[0] !== "v") return { kind: "unknown" };
  const vault = parts[1] !== undefined ? decodeSegment(parts[1]) : null;
  if (!vault) return { kind: "unknown" };
  if (parts.length === 2) return { kind: "vault", vault };
  if (parts.length === 3 && parts[2] === "review") return { kind: "review", vault };
  if (parts.length === 3 && parts[2] === "kb") return { kind: "kb", vault };
  if (parts.length === 3 && (HOME_SUB_PAGES as readonly string[]).includes(parts[2])) {
    return { kind: "vault", vault, page: parts[2] as HomeSubPage };
  }
  if (parts[2] === "settings" && parts.length === 3) return { kind: "settings", vault, tab: "general" };
  if (parts[2] === "settings" && parts.length === 5 && parts[3] === "me" && parts[4] === "helper") {
    return { kind: "settings", vault, tab: "helper" };
  }
  if (parts[2] === "settings" && parts.length === 5 && parts[3] === "me" && parts[4] === "connections") {
    return { kind: "settings", vault, tab: "my-connections" };
  }
  if (parts[2] === "settings" && parts.length === 5 && parts[3] === "groups") {
    const groupId = decodeSegment(parts[4]);
    if (groupId) return { kind: "settings", vault, tab: "groups", groupId };
  }
  if (parts[2] === "settings" && parts.length === 4 && (SETTINGS_TABS as readonly string[]).includes(parts[3])) {
    return { kind: "settings", vault, tab: parts[3] as SettingsTab };
  }
  if (parts[2] === "factories" && (parts.length === 4 || (parts.length === 6 && parts[4] === "r"))) {
    const factoryId = decodeSegment(parts[3]);
    const requestId = parts.length === 6 ? decodeSegment(parts[5]) : null;
    if (factoryId && (parts.length === 4 || requestId)) return { kind: "factory", vault, factoryId, requestId };
  }
  if ((parts.length === 5 || (parts.length === 6 && parts[5] === "verified")) && parts[2] === "kb" && parts[4] === "settings") {
    const folderId = decodeSegment(parts[3]);
    if (folderId) return { kind: "space-settings", vault, folderId, groupId: null, tab: parts.length === 6 ? "verified" : "kb" };
  }
  if (parts.length === 4 && parts[2] === "space" && parts[3] === "verified") {
    return { kind: "space-settings", vault, folderId: null, groupId: null, tab: "verified" };
  }
  if (parts.length === 6 && parts[2] === "space" && parts[3] === "team" && (parts[5] === "verified" || parts[5] === "admins")) {
    const groupId = decodeSegment(parts[4]);
    if (groupId) return { kind: "space-settings", vault, folderId: null, groupId, tab: parts[5] === "admins" ? "admins" : "verified" };
  }
  if (parts.length === 4 && parts[2] === "n") {
    const docId = decodeSegment(parts[3]);
    if (docId) return { kind: "note", vault, docId };
  }
  return { kind: "unknown" };
}

/**
 * The client half of the server's `safeAppPath`: only a same-origin app path
 * may ride along as `next`, never an absolute or protocol-relative URL.
 */
export function safeNext(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw.startsWith("/v/") || raw.startsWith("//")) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  return raw;
}

export function noteHref(vaultKey: string, docId: string): string {
  return `/v/${encodeURIComponent(vaultKey)}/n/${encodeURIComponent(docId)}`;
}

export function signInHref(next: string | null): string {
  const safe = safeNext(next);
  return safe ? `/sign-in?next=${encodeURIComponent(safe)}` : "/sign-in";
}

/** The server's shared landing step; every sign-in method ends here. */
export function landingHref(next: string | null): string {
  const safe = safeNext(next);
  return safe ? `/app/after-sign-in?next=${encodeURIComponent(safe)}` : "/app/after-sign-in";
}

export interface WebVault {
  /** The note collection's id (`vaults.id`), the `vaultId` every route takes. */
  id: string;
  organizationId: string;
  name: string;
  /** The organization's slug, when known. Preferred in URLs. */
  slug: string | null;
}

/** What a URL calls this vault: its slug when one is known, else its id. */
export function vaultKey(vault: WebVault): string {
  return vault.slug || vault.id;
}

/** Resolve a URL's `:vault` segment: an exact id first, then a slug. */
export function findVault(vaults: readonly WebVault[], key: string): WebVault | null {
  return vaults.find((v) => v.id === key) ?? vaults.find((v) => v.slug === key) ?? null;
}

export function vaultHref(vaultKey: string): string {
  return `/v/${encodeURIComponent(vaultKey)}`;
}

/** Home, or one of its own pages. */
export function homeHref(vaultKey: string, page: HomeSubPage | null = null): string {
  return page ? `${vaultHref(vaultKey)}/${page}` : vaultHref(vaultKey);
}

/** The knowledge base front page (of whichever space is picked). */
export function kbHref(vaultKey: string): string {
  return `/v/${encodeURIComponent(vaultKey)}/kb`;
}

export function reviewHref(vaultKey: string): string {
  return `/v/${encodeURIComponent(vaultKey)}/review`;
}

export function factoryHref(vaultKey: string, factoryId: string, requestId?: string | null): string {
  const base = `/v/${encodeURIComponent(vaultKey)}/factories/${encodeURIComponent(factoryId)}`;
  return requestId ? `${base}/r/${encodeURIComponent(requestId)}` : base;
}

/** Space settings › Knowledge base, keyed by the knowledge base's folder. */
export function spaceSettingsHref(vaultKey: string, folderId: string): string {
  return `/v/${encodeURIComponent(vaultKey)}/kb/${encodeURIComponent(folderId)}/settings`;
}

/**
 * Space settings › Verified pages: under the knowledge base's settings when the
 * space has one, else keyed by the space itself (the company's, or a team's).
 */
export function spaceVerifiedHref(vaultKey: string, at: { folderId: string | null; groupId: string | null }): string {
  const v = `/v/${encodeURIComponent(vaultKey)}`;
  if (at.folderId) return `${v}/kb/${encodeURIComponent(at.folderId)}/settings/verified`;
  return at.groupId ? `${v}/space/team/${encodeURIComponent(at.groupId)}/verified` : `${v}/space/verified`;
}

/** Space settings › Admins: always keyed by the team, since only a team's space has admins of its own. */
export function spaceAdminsHref(vaultKey: string, groupId: string): string {
  return `/v/${encodeURIComponent(vaultKey)}/space/team/${encodeURIComponent(groupId)}/admins`;
}

export function settingsHref(vaultKey: string, tab: SettingsTab = "general", groupId?: string | null): string {
  if (tab === "helper") return `/v/${encodeURIComponent(vaultKey)}/settings/me/helper`;
  if (tab === "my-connections") return `/v/${encodeURIComponent(vaultKey)}/settings/me/connections`;
  const base = `/v/${encodeURIComponent(vaultKey)}/settings/${tab}`;
  return tab === "groups" && groupId ? `${base}/${encodeURIComponent(groupId)}` : base;
}

/**
 * Where a join code lands: the joined organization's vault, once the vault
 * list has been re-read after `POST /api/orgs/join`. `null` while the list
 * does not have it yet.
 */
export function joinedVaultHref(vaults: readonly WebVault[], organizationId: string): string | null {
  const vault = vaults.find((v) => v.organizationId === organizationId);
  return vault ? vaultHref(vaultKey(vault)) : null;
}

/** The join-code field's own text: typed codes read upper-case, as on desktop. */
export function normalizeJoinCode(raw: string): string {
  return raw.toUpperCase();
}

/**
 * What the join form says when `POST /api/orgs/join` refuses: the server's own
 * message ("Unknown join code"), except for the seat cap, whose `error` is a
 * machine code.
 */
export function joinErrorText(error: unknown): string {
  const body = (error as { body?: unknown } | null)?.body;
  if (body && typeof body === "object" && (body as { error?: unknown }).error === "member_limit_reached") {
    return "This workspace has no free seat left. Ask its owner to make room.";
  }
  return error instanceof Error ? error.message : String(error);
}

/** The note a person last had open, kept per user in localStorage. */
export interface LastLocation {
  vaultId: string;
  docId: string;
}

/** What to do with a route before any vault data is loaded. */
export type EntryDecision =
  | { action: "sign-in"; next: string | null }
  | { action: "redirect"; to: string }
  | { action: "workspace" };

export function decideEntry(route: WebRoute, signedIn: boolean, pathname: string): EntryDecision {
  if (!signedIn) {
    if (route.kind === "sign-in") return { action: "sign-in", next: route.next };
    if (route.kind === "note" || route.kind === "vault" || route.kind === "review" || route.kind === "kb" || route.kind === "settings" || route.kind === "factory" || route.kind === "space-settings") {
      return { action: "redirect", to: signInHref(pathname) };
    }
    return { action: "redirect", to: "/sign-in" };
  }
  // Signed in: the sign-in page and unknown paths both mean "take me in".
  if (route.kind === "sign-in") return { action: "redirect", to: route.next ?? "/" };
  if (route.kind === "unknown") return { action: "redirect", to: "/" };
  return { action: "workspace" };
}

/** Which vault (and maybe which note) a signed-in route opens. */
export type LandingDecision =
  | { action: "open"; vault: WebVault; docId: string | null }
  | { action: "review"; vault: WebVault }
  | { action: "kb"; vault: WebVault }
  | { action: "settings"; vault: WebVault; tab: SettingsTab; groupId: string | null }
  | { action: "factory"; vault: WebVault; factoryId: string; requestId: string | null }
  | { action: "space-settings"; vault: WebVault; folderId: string | null; groupId: string | null; tab: SpaceSettingsTab }
  | { action: "home"; vault: WebVault; page: HomeSubPage | null }
  | { action: "no-vaults" }
  | { action: "not-found" };

export function decideLanding(
  route: WebRoute,
  vaults: readonly WebVault[],
  last: LastLocation | null,
): LandingDecision {
  if (vaults.length === 0) return { action: "no-vaults" };
  if (
    route.kind === "note" ||
    route.kind === "vault" ||
    route.kind === "review" ||
    route.kind === "kb" ||
    route.kind === "settings" ||
    route.kind === "factory" ||
    route.kind === "space-settings"
  ) {
    const vault = findVault(vaults, route.vault);
    if (!vault) return { action: "not-found" };
    if (route.kind === "review") return { action: "review", vault };
    if (route.kind === "kb") return { action: "kb", vault };
    if (route.kind === "settings") return { action: "settings", vault, tab: route.tab, groupId: route.groupId ?? null };
    if (route.kind === "factory") return { action: "factory", vault, factoryId: route.factoryId, requestId: route.requestId };
    if (route.kind === "space-settings") {
      return { action: "space-settings", vault, folderId: route.folderId, groupId: route.groupId, tab: route.tab };
    }
    return route.kind === "note"
      ? { action: "open", vault, docId: route.docId }
      : { action: "home", vault, page: route.page ?? null };
  }
  // `/`: the last place, if that vault is still one of theirs, else Home.
  const lastVault = last ? vaults.find((v) => v.id === last.vaultId) : undefined;
  if (lastVault && last) return { action: "open", vault: lastVault, docId: last.docId };
  return { action: "home", vault: vaults[0], page: null };
}

/** Minimal Storage surface, so tests can pass a fake (or a throwing one). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const LAST_KEY_PREFIX = "noam.web.last:";

export function readLastLocation(store: KeyValueStore | null, userId: string): LastLocation | null {
  try {
    const raw = store?.getItem(LAST_KEY_PREFIX + userId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastLocation>;
    if (typeof parsed.vaultId !== "string" || typeof parsed.docId !== "string") return null;
    return { vaultId: parsed.vaultId, docId: parsed.docId };
  } catch {
    return null;
  }
}

export function writeLastLocation(
  store: KeyValueStore | null,
  userId: string,
  location: LastLocation,
): void {
  try {
    store?.setItem(LAST_KEY_PREFIX + userId, JSON.stringify(location));
  } catch {
    /* private window or blocked storage: the landing just falls back to the first vault */
  }
}

/** `window.localStorage`, or null where reading it throws. */
export function browserStorage(): KeyValueStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
