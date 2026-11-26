import { describe, expect, it } from "vitest";
import type { ServiceIdentity, ServiceToken } from "../../lib/egressTypes";
import type { OrgGroup } from "../../lib/featureTypes";
import {
  grantChip,
  identityRows,
  mintError,
  mintedNotice,
  modelHint,
  newIdentityError,
  pickIdentity,
  reachHint,
  serviceErrorText,
  tokenRows,
} from "../serviceModel";

const NOW = Date.parse("2026-11-26T12:00:00Z");
const ago = (mins: number) => new Date(NOW - mins * 60_000).toISOString();

const ident = (over: Partial<ServiceIdentity>): ServiceIdentity => ({
  id: "si1",
  organizationId: "o",
  participantId: "p1",
  name: "Handbook bot",
  maxPermission: "view",
  groupId: null,
  folderIds: [],
  createdAt: ago(1000),
  revokedAt: null,
  ...over,
});
const tok = (over: Partial<ServiceToken>): ServiceToken => ({
  id: "t1",
  identityId: "si1",
  name: "t",
  tokenPrefix: "svc_ab12",
  model: "assistant-large",
  tool: null,
  createdAt: ago(600),
  lastUsedAt: null,
  useCount: 0,
  revokedAt: null,
  ...over,
});
const groups: OrgGroup[] = [{ id: "g1", name: "People team", kind: "department", members: [] }];

describe("identityRows", () => {
  it("lists live identities by name with live tokens' models, reach and last use", () => {
    const rows = identityRows(
      [
        ident({ id: "si2", name: "Release agent", maxPermission: "edit", participantId: "p2" }),
        ident({ groupId: "g1", folderIds: ["f1", "gone"] }),
        ident({ id: "si3", name: "Old", revokedAt: ago(5) }),
      ],
      new Map([
        [
          "si1",
          [
            tok({ lastUsedAt: ago(12) }),
            tok({ id: "t2", model: "assistant-small", tool: "web-search", lastUsedAt: ago(90) }),
            tok({ id: "t3", model: "revoked-model", revokedAt: ago(1) }),
          ],
        ],
      ]),
      groups,
      new Map([["f1", "HR/Policies"]]),
      NOW,
    );
    expect(rows.map((r) => r.name)).toEqual(["Handbook bot", "Release agent"]);
    const hb = rows[0];
    expect(hb.models).toEqual(["assistant-large", "assistant-small"]);
    expect(hb.tools).toEqual(["web-search"]);
    expect(hb.reach.map((c) => c.label)).toEqual(["People team", "HR / Policies"]);
    expect(hb.tokens).toBe(2);
    expect(hb.lastUsed).toBe("12 min ago");
    expect(hb.atMost).toBe("View");
    expect(rows[1]).toMatchObject({ atMost: "Edit", tokens: 0, lastUsed: "Never", reach: [] });
  });

  it("names a group that is gone", () => {
    const [r] = identityRows([ident({ groupId: "gx" })], new Map(), groups, new Map(), NOW);
    expect(r.reach[0].label).toBe("A removed group");
  });
});

describe("what Access gives an agent", () => {
  it("draws each agent grant as a chip, saying where it came from", () => {
    expect(grantChip({ resourceType: "file", resourceId: "n1", permission: "view", name: "HR/Handbook.md" })).toMatchObject({ kind: "note", label: "Handbook", access: "Given in Access · View" });
    expect(grantChip({ resourceType: "folder", resourceId: "f1", permission: "edit", name: "HR/Policies" })).toMatchObject({ kind: "folder", label: "HR / Policies", access: "Given in Access · Edit" });
    expect(grantChip({ resourceType: "vault", resourceId: "o", permission: "view", name: "Sample Co" })).toMatchObject({ kind: "vault", label: "Whole workspace" });
    expect(grantChip({ resourceType: "file", resourceId: "nx", permission: "view", name: null }).label).toBe("A removed note");
    expect(grantChip({ resourceType: "folder", resourceId: "fx", permission: "view", name: null }).label).toBe("A removed folder");
  });

  it("adds them after the group and folders an identity is scoped to", () => {
    const [r] = identityRows(
      [ident({ groupId: "g1", folderIds: ["f1"] })],
      new Map(),
      groups,
      new Map([["f1", "HR/Policies"]]),
      NOW,
      new Map([["si1", [{ resourceType: "file" as const, resourceId: "n1", permission: "view" as const, name: "HR/Handbook.md" }]]]),
    );
    expect(r.reach.map((c) => [c.kind, c.label])).toEqual([
      ["group", "People team"],
      ["folder", "HR / Policies"],
      ["note", "Handbook"],
    ]);
    expect(r.reachIncomplete).toBe(false);
  });

  it("labels a grant inside someone's My notes without its name", () => {
    expect(grantChip({ resourceType: "file", resourceId: "n9", permission: "view", name: null, private: true })).toMatchObject({ kind: "note", label: "A private note" });
    expect(grantChip({ resourceType: "folder", resourceId: "f9", permission: "edit", name: null, private: true })).toMatchObject({ kind: "folder", label: "A private folder" });
  });

  it("marks only the reach as incomplete when an identity's grants failed to load", () => {
    const [r] = identityRows([ident({ groupId: "g1" })], new Map(), groups, new Map(), NOW, new Map([["si1", null]]));
    expect(r.reachIncomplete).toBe(true);
    expect(r.reach.map((c) => c.label)).toEqual(["People team"]);
  });
});

describe("pickIdentity", () => {
  const rows = identityRows([ident({}), ident({ id: "si2", name: "B" })], new Map(), [], new Map(), NOW);
  it("keeps a live wanted id, else the first", () => {
    expect(pickIdentity(rows, "si2")).toBe("si2");
    expect(pickIdentity(rows, "nope")).toBe("si2"); // "B" sorts first
    expect(pickIdentity([], null)).toBeNull();
  });
});

describe("tokenRows", () => {
  it("shows live tokens newest first by prefix only", () => {
    const rows = tokenRows([tok({ id: "old", createdAt: ago(3000) }), tok({ id: "new", createdAt: ago(5), tool: "web-search", lastUsedAt: ago(2) }), tok({ id: "x", revokedAt: ago(1) })], NOW);
    expect(rows.map((r) => r.id)).toEqual(["new", "old"]);
    expect(rows[0]).toMatchObject({ label: "svc_ab12…", tool: "web-search", created: "5 min ago", lastUsed: "2 min ago" });
    expect(rows[1]).toMatchObject({ tool: "—", lastUsed: "Never" });
    expect(JSON.stringify(rows)).not.toContain("token\":");
  });
});

describe("mintedNotice", () => {
  it("says what the token declares", () => {
    expect(mintedNotice({ token: "svc_x", model: "assistant-large", tool: null }).declared).toBe("assistant-large");
    expect(mintedNotice({ token: "svc_x", model: "assistant-large", tool: "web-search" }).declared).toBe("assistant-large and web-search");
  });
});

describe("forms", () => {
  const d = { name: "", maxPermission: "view" as const, groupId: "", folderIds: [] };
  it("checks the new identity's name", () => {
    expect(newIdentityError(d, [])).toBe("Give the agent a name.");
    expect(newIdentityError({ ...d, name: "x".repeat(201) }, [])).toMatch(/200/);
    expect(newIdentityError({ ...d, name: " handbook BOT " }, ["Handbook bot"])).toBe("Another agent already has that name.");
    expect(newIdentityError({ ...d, name: "New" }, ["Handbook bot"])).toBeNull();
  });
  it("hints when it reaches nothing", () => {
    expect(reachHint(d)).toMatch(/can't reach anything/);
    expect(reachHint({ ...d, groupId: "g1" })).toBeNull();
    expect(reachHint({ ...d, folderIds: ["f"] })).toBeNull();
  });
  it("checks a mint", () => {
    expect(mintError(" ", "")).toMatch(/Name the model/);
    expect(mintError("m", "t".repeat(201))).toMatch(/200/);
    expect(mintError("m", "")).toBeNull();
  });
  it("warns when the model is not on the allowlist", () => {
    expect(modelHint("assistant-xl", ["assistant-large"])).toMatch(/isn't on the egress allowlist/);
    expect(modelHint("assistant-large", ["assistant-large"])).toBeNull();
    expect(modelHint("", [])).toBeNull();
  });
});

describe("serviceErrorText", () => {
  it("puts server codes in plain words", () => {
    expect(serviceErrorText({ status: 409, body: { error: "duplicate_agent_name" } })).toBe("Another agent already has that name.");
    expect(serviceErrorText({ status: 400, body: { error: "personal_space_folder" } })).toMatch(/My notes/);
    expect(serviceErrorText({ status: 403, body: {} })).toMatch(/owners and admins/);
    expect(serviceErrorText(new Error("boom"))).toBe("boom");
  });
});

describe("token labels", () => {
  it("never doubles the server's own ellipsis", () => {
    expect(tokenRows([tok({ tokenPrefix: "svc_ab12…" })], NOW)[0].label).toBe("svc_ab12…");
  });
});
