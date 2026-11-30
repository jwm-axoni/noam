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
  /** False when an admin allows only the company's AI in this workspace. */
  ownToolsAllowed: boolean;
  connections: MyConnection[];
}

// Wire types of the admin `GET /api/orgs/:orgId/connections` (server src/connections/overview.ts).

export type PersonalTools = "allowed" | "company_only";

export interface ConnectionsOverview {
  ai: {
    personalTools: PersonalTools;
    anthropicKey: { source: "server" | "workspace" | null; last4: string | null; unreadable?: boolean };
    model: string;
    updatedAt: string | null;
    signOutPreview: { tools: number; people: number };
  };
  signIn: {
    emailPassword: boolean;
    passwordReset: boolean;
    google: { on: boolean; redirectUrl: string };
    sso: { on: boolean; name: string | null; issuer: string | null; redirectUrl: string; initiateUrl: string; startUrl: string };
  };
  directory: { scimUrl: string; tokens: number; lastUsedAt: string | null };
  agents: { serviceIdentities: number };
}
