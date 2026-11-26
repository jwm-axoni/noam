import { describe, expect, it } from "vitest";
import type { ApiClient } from "../../lib/api";
import { loadEgressContext } from "../egressData";

// One failed grants read must not blank the three egress pages: the loader
// keeps going and records `null` for that identity only.
function fakeApi(failGrantsFor: string): ApiClient {
  const identities = [
    { id: "si1", organizationId: "o", participantId: "p1", name: "A", maxPermission: "view", groupId: null, folderIds: [], createdAt: "2026-11-01T00:00:00Z", revokedAt: null },
    { id: "si2", organizationId: "o", participantId: "p2", name: "B", maxPermission: "view", groupId: null, folderIds: [], createdAt: "2026-11-01T00:00:00Z", revokedAt: null },
  ];
  const api = {
    listManagedFolders: async () => [],
    listOrgGroups: async () => [],
    getEgressAllowlist: async () => ({ models: [], tools: [] }),
    listAccessTree: async () => ({ folders: [], notes: [] }),
    listEgressAudit: async () => [],
    listServiceIdentities: async () => identities,
    askStatus: async () => null,
    listMembers: async () => [],
    listParticipants: async () => ({ participants: [] }),
    listServiceTokens: async () => [],
    listServiceIdentityGrants: async (_org: string, id: string) => {
      if (id === failGrantsFor) throw new Error("boom");
      return [{ resourceType: "vault", resourceId: "o", permission: "view", name: "Sample Co" }];
    },
  };
  return api as unknown as ApiClient;
}

describe("loadEgressContext", () => {
  it("survives one identity's grants failing and marks only that identity", async () => {
    const ctx = await loadEgressContext(fakeApi("si1"), "o", ["v1"]);
    expect(ctx.identities).toHaveLength(2);
    expect(ctx.grants.get("si1")).toBeNull();
    expect(ctx.grants.get("si2")).toHaveLength(1);
  });
});
