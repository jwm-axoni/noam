// Wire types of `GET /api/orgs/:orgId/connections/me` (server src/connections/mine.ts).

export type MyConnection =
  | { kind: "signin"; id: string; name: string; connectedAt: string; refreshedAt: string; expiresAt: string }
  | {
      kind: "token";
      id: string;
      name: string;
      tokenPrefix: string;
      connectedAt: string;
      lastUsedAt: string | null;
      lastClient: string | null;
      expiresAt: string | null;
    };

export interface MyConnections {
  mcpUrl: string;
  connections: MyConnection[];
}
