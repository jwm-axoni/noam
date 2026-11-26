// One loader for the three egress pages (Managed spaces, Service identities,
// Egress allowlist): each needs a slice of the same owner/admin reads.

import type { ApiClient, Member } from "../lib/api";
import type { AskStatus } from "../lib/askTypes";
import type { AgentGrantInfo, EgressAllowlist, EgressAuditEntry, ServiceIdentity, ServiceToken } from "../lib/egressTypes";
import type { OrgGroup } from "../lib/featureTypes";
import type { ManagedFolder } from "../lib/governanceTypes";
import type { Participant } from "../lib/presence/participants";
import type { VaultTree } from "./managedModel";

export interface EgressContext {
  managed: ManagedFolder[];
  groups: OrgGroup[];
  allowlist: EgressAllowlist;
  trees: VaultTree[];
  audit: EgressAuditEntry[];
  identities: ServiceIdentity[];
  tokens: Map<string, ServiceToken[]>;
  /** Each live identity's agent Access grants (what "Can reach" adds to its group and folders); `null` when that read failed. */
  grants: Map<string, AgentGrantInfo[] | null>;
  ask: AskStatus | null;
  members: Member[];
  participants: Participant[];
}

export async function loadEgressContext(api: ApiClient, orgId: string, vaultIds: readonly string[]): Promise<EgressContext> {
  const [managed, groups, allowlist, trees, audit, identities, ask, members, participants] = await Promise.all([
    api.listManagedFolders(orgId),
    api.listOrgGroups(orgId),
    api.getEgressAllowlist(orgId),
    Promise.all(
      vaultIds.map((id) =>
        api.listAccessTree(id).then(
          (t) => ({ vaultId: id, folders: t.folders, notes: t.notes }),
          () => ({ vaultId: id, folders: [], notes: [] }),
        ),
      ),
    ),
    api.listEgressAudit(orgId, 200).catch(() => [] as EgressAuditEntry[]),
    api.listServiceIdentities(orgId),
    api.askStatus(orgId).catch(() => null),
    api.listMembers(orgId).catch(() => [] as Member[]),
    api.listParticipants(orgId).then(
      (r) => r.participants,
      () => [] as Participant[],
    ),
  ]);
  const tokens = new Map<string, ServiceToken[]>();
  const grants = new Map<string, AgentGrantInfo[] | null>();
  await Promise.all(
    identities
      .filter((i) => !i.revokedAt)
      .map(async (i) => {
        const [t, g] = await Promise.all([api.listServiceTokens(orgId, i.id).catch(() => [] as ServiceToken[]), api.listServiceIdentityGrants(orgId, i.id).catch(() => null)]);
        tokens.set(i.id, t);
        grants.set(i.id, g);
      }),
  );
  return { managed, groups, allowlist, trees, audit, identities, tokens, grants, ask, members, participants };
}
