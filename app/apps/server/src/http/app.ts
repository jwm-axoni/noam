import { Hono } from "hono";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { oAuthDiscoveryMetadata, oAuthProtectedResourceMetadata } from "better-auth/plugins";
import { config } from "../config.js";
import { securityHeaders } from "./transport-security.js";
import { auth } from "../auth/auth.js";
import { oauthConnectRoutes } from "./routes/oauth-connect.js";
import { accountPageRoutes } from "./routes/account-pages.js";
import { invitationRoutes } from "./routes/invitations.js";
import { passwordResetRoutes } from "./routes/password-reset.js";
import { openLinkRoutes } from "./routes/open-link.js";
import { createPublicPageRoutes, publicLinkApiRoutes } from "./routes/public-links.js";
import { blobRoutes } from "./routes/blobs.js";
import { createRegistryRoutes, ORIGIN_HEADER } from "./routes/registry.js";
import { syncTokenRoutes } from "./routes/sync-token.js";
import { vaultTokenRoutes } from "./routes/vault-token.js";
import { desktopOauthRoutes } from "./routes/desktop-oauth.js";
import { createShareRoutes, type ShareDeps } from "./routes/shares.js";
import { createOrgRoutes } from "./routes/orgs.js";
import { createParticipantRoutes } from "./routes/participants.js";
import { graphRoutes } from "./routes/graph.js";
import { vaultReadRoutes } from "./routes/vault-reads.js";
import { createMcpRoutes } from "./routes/mcp.js";
import { createRepairRoutes } from "./routes/repair.js";
import { createVersionRoutes } from "./routes/versions.js";
import { createExportRoutes } from "./routes/export.js";
import { createApprovalRoutes } from "./routes/approvals.js";
import { createKnowledgeBaseRoutes } from "./routes/knowledge-base.js";
import { createNotePropertyRoutes } from "./routes/note-properties.js";
import { createNoteDuplicateRoutes } from "./routes/note-duplicate.js";
import { createNoteIconRoutes } from "./routes/note-icon.js";
import { createCommentRoutes } from "./routes/comments.js";
import { createGovernanceRoutes } from "./routes/governance.js";
import { createKnowledgeBaseSettingsRoutes } from "./routes/knowledge-base-settings.js";
import { createSpaceAdminRoutes } from "./routes/space-admins.js";
import { createHomeRoutes } from "./routes/home.js";
import { createSidebarListRoutes } from "./routes/sidebar-lists.js";
import { createTeamSpaceRoutes } from "./routes/team-spaces.js";
import { createSearchRoutes } from "./routes/search.js";
import { createFactoryRoutes } from "./routes/factories.js";
import { createBillingRoutes } from "./routes/billing.js";
import { PolarBillingProvider } from "../billing/polar.js";
import type { BillingProvider } from "../billing/provider.js";
import type { DocWriter } from "../mcp/doc-writer.js";
import { createMcpAudit, type McpAudit } from "../audit/mcp-audit.js";
import { createWebAppRoutes } from "./web-app.js";
import { createGroupAdminRoutes, createScimRoutes } from "./routes/scim.js";
import { createEgressRoutes } from "./routes/egress.js";
import { createSourceRoutes, type SourceRouteDeps } from "./routes/sources.js";
import { createAskRoutes } from "./routes/ask.js";
import { createHelperPrefsRoutes } from "./routes/helper-prefs.js";
import { createMyConnectionsRoutes } from "./routes/my-connections.js";
import { createAiSettingsRoutes } from "./routes/ai-settings.js";
import { createFilterRoutes } from "./routes/filters.js";
import { createPageTypeRoutes } from "./routes/page-types.js";
import { createRenameReviewRoutes } from "./routes/rename-review.js";
import { createInboxRoutes } from "./routes/inbox.js";
import { createReadRoutes } from "./routes/reads.js";
import { createAnalyticsRoutes } from "./routes/analytics.js";
import { type AskProvider } from "../ask/provider.js";
import { askProviderForOrg } from "../connections/ai-settings.js";
import type { AskLimits } from "../ask/service.js";
import { createFeatureRoutes } from "./routes/features.js";
import type { LiveConnection } from "../sync/hocuspocus.js";
import { createSystemRoutes } from "./routes/system.js";
import { createEmbeddingRoutes } from "./routes/embeddings.js";
import { metricsAuthorized, renderMetrics, requestMetricsMiddleware } from "../system/metrics.js";
import { pendingIndexCount } from "../index/indexer.js";

export interface AppDeps extends ShareDeps {
  /** Server-side note writer for the MCP tools (backed by the sync server). */
  docWriter: DocWriter;
  /**
   * Close every socket on a doc AND drop the server's cached copy of it.
   *
   * Stronger than `disconnectDoc`, and required by any route that rewrites a
   * doc's rows underneath the sync server: without the unload, Hocuspocus keeps
   * the loaded `Y.Doc` and hands that stale copy to the next client, undoing the
   * write. Backed by `sync/hocuspocus.ts` `evictDoc`.
   */
  evictDoc: (vaultId: string, docId: string) => Promise<void> | void;
  /** Payment provider. Defaults to Polar; tests inject a fake. */
  billingProvider?: BillingProvider;
  /**
   * The web Ask's model provider. Undefined = from the environment
   * (`ASK_ANTHROPIC_API_KEY` / `ASK_MODEL`, `ask/provider.ts`); null = Ask off
   * (503 `ask_not_configured`). Tests inject a fake: no network.
   */
  askProvider?: AskProvider | null;
  /** Overrides for the Ask's budget (tests). */
  askLimits?: Partial<AskLimits>;
  /**
   * Structure changed (folder/note create/rename/move/delete) → broadcast.
   * `originId` identifies the client that made the change (x-noam-origin), so
   * the broadcast can skip it — see `RegistryDeps.onRegistryChanged`.
   *
   * **Required**, unlike its counterparts on the inner `RegistryDeps`/`McpDeps`.
   * This is the one seam where the whole app is constructed, and forgetting it
   * here is both catastrophic and silent: every write still succeeds, and no
   * running app ever hears about it — a note exists in Postgres and in nobody's
   * sidebar until they restart. Making it required turns that into a compile
   * error. Pass an explicit no-op if a test genuinely doesn't care.
   */
  onRegistryChanged: (vaultId: string, originId: string | null) => void;
  /**
   * Access changed in a collection → subscribers re-resolve their readable set.
   *
   * Narrowed from optional (`ShareDeps`) to **required** here for the same reason,
   * with sharper teeth: this is the only thing that revokes access on a live
   * vault-channel socket. An app built without it keeps streaming vault content to
   * someone whose share — or whose membership — was just taken away, until their
   * token expires. Inner routers keep it optional for focused unit tests.
   */
  onAclChanged: (vaultId: string) => void;
  /**
   * A note's inline comments changed (src/comments/) → subscribers who can read
   * the note re-read its threads (`comments` vault-channel frame). Optional: a
   * missing broadcast only delays a teammate's panel until it is next opened.
   */
  onCommentsChanged?: (vaultId: string, docId: string) => void;
  /**
   * Agent-token revocation (ADR 0003 item 5). Both fire from
   * `DELETE /api/mcp/tokens/:id` when the token was an agent token:
   * `disconnectParticipant` closes every doc socket whose connection context
   * carries that participant (`sync/hocuspocus.ts`), and `onParticipantGone`
   * publishes a `gone` presence frame for the participant on every collection
   * of the organization (`sync/vault-channel.ts publishParticipantGone`) so
   * the chip retracts without waiting for decay. Optional here so focused
   * tests can omit them; `src/index.ts` always wires both.
   */
  disconnectParticipant?: (participantId: string) => void;
  /**
   * Close ONE user's live sockets on a doc (`sync/hocuspocus.ts
   * disconnectUserDoc`). Used by group/department changes, which narrow one
   * person's access; optional, falling back to `disconnectDoc`.
   */
  disconnectUserDoc?: (vaultId: string, docId: string, userId: string) => void;
  onParticipantGone?: (organizationId: string, participantId: string) => void;
  /**
   * The MCP audit sink + read budget (ADR 0003 items 4 and 6). Defaults to the
   * Postgres-backed `createMcpAudit()`; tests inject a fake or a tighter budget.
   */
  mcpAudit?: McpAudit;
  /**
   * Live doc sockets on this process, for `GET /api/orgs/:orgId/activity`'s
   * live-collaborator list (`sync/hocuspocus.ts listLiveConnections`).
   * Optional: without it the list is empty.
   */
  liveConnections?: () => LiveConnection[];
  /**
   * Directory of the built browser app to serve on this origin. Defaults to
   * `WEB_APP_DIR` (`config.webAppDir`); `null` turns it off. Tests pass a temp dir.
   */
  webAppDir?: string | null;
  /**
   * Connected sources (src/sources/): test seams for outbound I/O (`fetch`,
   * `lookup`), the private-network switch and the upload cap. Production
   * passes nothing and gets the real fetch/DNS and the env config.
   */
  sources?: Omit<SourceRouteDeps, "docWriter" | "onRegistryChanged">;
}

/**
 * Origins allowed to call the API cross-origin. The Tauri desktop UI runs on
 * http://localhost:1420 in dev and tauri://localhost / http://tauri.localhost
 * in packaged builds; the configured auth URL is included so a same-origin web
 * client works too. Extra origins can be added via CORS_ORIGINS (comma-list).
 */
function allowedOrigins(): string[] {
  const defaults = [
    "http://localhost:1420",
    "tauri://localhost",
    "http://tauri.localhost",
  ];
  try {
    defaults.push(new URL(config.betterAuthUrl).origin);
  } catch {
    // betterAuthUrl isn't a full URL — skip; defaults still apply.
  }
  const extra = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...defaults, ...extra]));
}

/**
 * The HTTP surface (Hono):
 *  - /api/auth/*  → Better Auth (sign-up/in, sessions, organization plugin:
 *                   invitations, members, etc.)
 *  - /api/sync-token → mint per-doc sync JWTs
 *  - /api/{vaults,folders,notes,files} → registry
 *  - /api/vaults/:id/blobs, /api/blobs/:id → attachment blob store
 *  - /api/notes/:id/versions, /api/vaults/:id/checkpoints → version history
 *  - /api/notes/:id/approvals → approve the live text at an expected revision (owner/admin)
 *  - /api/notes/:id/approval  → the note's approval status (any reader); ?content=1 adds the approved text
 *  - /api/factories/... → factories: recipes, pins, the request queue, traces, review, eval cases
 *  - /api/shares → folder/file ACL management
 *  - /api/notes/:docId/public-link → mint/inspect/revoke a public note link
 *  - /p/:token → public read-only note page (no auth; token is the capability)
 *  - /api/orgs/join-code, /api/orgs/join → vault join codes
 *  - /api/orgs/:orgId/participants[/:id] → participant registry (roster, agent rows)
 *  - /api/invitations/mine, /api/invitations/:id/{preview,send} → invitation inbox/preview/email
 *  - /api/password-reset/request → emailed reset link (reports the outcome)
 *  - /forgot-password, /reset-password, /email-verified, /invite/:id → account pages
 *  - /api/vaults/:id/graph, /api/vaults/:id/search → note index (links+vectors)
 *  - /api/mcp → Model Context Protocol endpoint (AI clients); /api/mcp/tokens → token mgmt
 *  - /api/sources[/:id[/run|/upload|/runs]] → connected sources: imports (owner/admin; migration 040)
 *  - /api/orgs/:orgId/{managed-folders,egress-allowlist,egress-audit,service-identities,activity}
 *    → managed spaces, egress checks, service identities, activity (owner/admin; S3c)
 *  - /app/after-sign-in → the shared "session exists, go into the app" landing step
 *  - /, /sign-in, /v/* + static files → the browser app (WEB_APP_DIR), mounted LAST
 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  // Request counts and speed for GET /metrics (method + status class only).
  app.use("*", requestMetricsMiddleware());

  // HSTS (when the public address is https), nosniff, Referrer-Policy and
  // X-Frame-Options on every response a route did not set them on.
  app.use("*", securityHeaders(config.betterAuthUrl));

  // CORS must run before any route (incl. Better Auth) so cross-origin browser
  // clients — chiefly the Tauri webview — succeed and can read auth headers.
  // Applied to everything; also answers OPTIONS preflights for /api/*.
  const origins = allowedOrigins();
  app.use(
    "*",
    cors({
      origin: origins,
      credentials: true,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "x-file-name",
        "x-rel-path",
        // Opaque per-client instance id on registry writes, so the vault channel
        // doesn't tell a client to re-pull its own structural change.
        ORIGIN_HEADER,
      ],
      // set-auth-token carries the session token the desktop client reads after
      // sign-in/up; without exposing it the browser hides it even on success.
      exposeHeaders: ["set-auth-token"],
    }),
  );

  // Response compression for the JSON API. The registry listings are what make
  // this worth having: GET /api/notes for a several-hundred-note vault is a few
  // hundred KB of highly repetitive JSON, and it is on the critical path of every
  // client start-up and every `registry` broadcast.
  //
  // After CORS (so preflights are answered plain) and scoped to /api/*, which
  // also keeps it off the WS upgrade paths — those are handled by the Node
  // server, not by Hono, but /health and /p/:token stay uncompressed too.
  //
  // Hono's compress already limits itself to compressible content types (its
  // default regex covers JSON/text and never image/*, application/octet-stream
  // or text/event-stream). Blob DOWNLOAD is nonetheless excluded by path rather
  // than trusted to that: a stored mime of text/markdown would otherwise put a
  // re-encode on a route whose only job is handing back exact bytes. The blob
  // LIST route (/api/vaults/:id/blobs) is JSON and stays compressed.
  const compressor = compress();
  app.use("/api/*", async (c, next) => {
    if (c.req.path.startsWith("/api/blobs/")) return next();
    return compressor(c, next);
  });

  app.get("/health", (c) => c.json({ ok: true }));

  // Prometheus scrape (src/system/metrics.ts): bearer METRICS_TOKEN or a token
  // minted in Settings > System > Connect monitoring. Numbers about the server only.
  app.get("/metrics", async (c) => {
    if (!(await metricsAuthorized(c.req.header("authorization")))) {
      c.header("www-authenticate", 'Bearer realm="noam-metrics"');
      return c.json({ error: "metrics_token_required" }, 401);
    }
    const body = await renderMetrics({
      liveConnections: deps.liveConnections?.().length ?? 0,
      searchPending: pendingIndexCount(),
    });
    c.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    c.header("cache-control", "no-store");
    return c.body(body);
  });

  // ── MCP OAuth discovery (RFC 8414 / RFC 9728) ─────────────────────────────
  // These MUST sit at the origin root: our protected-resource metadata names
  // the origin as the authorization server, so an MCP client (e.g. a Claude
  // custom connector) fetches /.well-known/* from the origin, not /api/auth.
  // The helpers proxy to the Better Auth `mcp` plugin's own endpoints.
  app.get("/.well-known/oauth-authorization-server", (c) =>
    oAuthDiscoveryMetadata(auth)(c.req.raw),
  );
  app.get("/.well-known/oauth-protected-resource", (c) =>
    oAuthProtectedResourceMetadata(auth)(c.req.raw),
  );
  // The human-facing login + consent screens of that OAuth flow.
  app.route("/", oauthConnectRoutes);
  // Account pages the emails link to: forgot/reset password, email verified,
  // and the invitation landing page (bounces into the app's deep link).
  app.route("/", accountPageRoutes);

  // Clickable share links: https://<server>/open/note/… bounces into the app's
  // noam:// deep link. Public — the URL carries identity, never access.
  app.route("/", openLinkRoutes);

  // Public note pages: /p/<token> renders a note read-only for anyone with the
  // link. Here the URL DOES carry access — the token is the capability.
  app.route("/", createPublicPageRoutes({ docWriter: deps.docWriter }));

  // Better Auth owns everything under /api/auth (web-standard Request handler).
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  // Desktop Google sign-in handoff — deliberately NOT under /api/auth (the
  // catch-all above would shadow it). See desktop-oauth.ts.
  app.route("/api", desktopOauthRoutes);
  // Invitation preview (public, by unguessable id) + the signed-in inbox that
  // sidesteps Better Auth's verified-email gate on list-user-invitations.
  app.route("/api", invitationRoutes);
  // Password reset request that reports sent / no account / failed (Better
  // Auth's own endpoint is neutral and swallows send errors).
  app.route("/api", passwordResetRoutes);
  app.route("/api", syncTokenRoutes);
  app.route("/api", vaultTokenRoutes);
  app.route(
    "/api",
    createRegistryRoutes({
      onRegistryChanged: deps.onRegistryChanged,
      disconnectDoc: deps.disconnectDoc,
    }),
  );
  app.route("/api", blobRoutes);
  app.route(
    "/api",
    createVersionRoutes({
      docWriter: deps.docWriter,
      onRegistryChanged: deps.onRegistryChanged,
    }),
  );
  app.route("/api", createApprovalRoutes({ docWriter: deps.docWriter }));
  // Knowledge bases: each space's trusted area, read as published by its readers (migration 046).
  app.route(
    "/api",
    createKnowledgeBaseRoutes({
      docWriter: deps.docWriter,
      onRegistryChanged: deps.onRegistryChanged,
      onAclChanged: deps.onAclChanged,
      disconnectDoc: deps.disconnectDoc,
    }),
  );
  // Who last read a note and what it said then: the Ask's "what changed since I last read it" (migration 045).
  app.route("/api", createReadRoutes({ docWriter: deps.docWriter }));
  app.route("/api", createAnalyticsRoutes());
  // Your helper: the caller's own Ask mascot and style (GET/PUT /api/me/helper).
  app.route("/api", createHelperPrefsRoutes());
  app.route("/api", createMyConnectionsRoutes());
  app.route("/api", createAiSettingsRoutes());
  app.route("/api", createFilterRoutes());
  app.route("/api", createPageTypeRoutes());
  app.route("/api", createRenameReviewRoutes());
  app.route("/api", createInboxRoutes());
  // One frontmatter property per call: the web board/table write (a minimal span edit).
  app.route("/api", createNotePropertyRoutes({ docWriter: deps.docWriter }));
  app.route("/api", createNoteIconRoutes({ docWriter: deps.docWriter }));
  app.route(
    "/api",
    createNoteDuplicateRoutes({ docWriter: deps.docWriter, onRegistryChanged: deps.onRegistryChanged }),
  );
  app.route("/api", createCommentRoutes({ onCommentsChanged: deps.onCommentsChanged }));
  app.route("/api", createExportRoutes({ docWriter: deps.docWriter }));
  // Freshness governance + the Needs review feed (migration 035).
  app.route("/api", createGovernanceRoutes({ docWriter: deps.docWriter }));
  // A knowledge base's settings: reviewers, who can write drafts, re-check (migration 047).
  app.route(
    "/api",
    createKnowledgeBaseSettingsRoutes({ disconnectDoc: deps.disconnectDoc, onAclChanged: deps.onAclChanged }),
  );
  // Space settings › Admins: who runs a team's space (migration 060).
  app.route("/api", createSpaceAdminRoutes());
  // The Home portal page: org banner/links/announcement + the What's new feed (migration 039).
  app.route("/api", createHomeRoutes({ docWriter: deps.docWriter }));
  // Sidebar lists for the web client: types, notes-list, teams (over the readable set).
  app.route("/api", createSidebarListRoutes({ docWriter: deps.docWriter }));
  app.route("/api", createTeamSpaceRoutes());
  // Before graphRoutes: owns GET /vaults/:vaultId/search and hands legacy `?k=` calls on to it.
  app.route("/api", createSearchRoutes({ docWriter: deps.docWriter }));
  app.route(
    "/api",
    createAskRoutes({
      docWriter: deps.docWriter,
      provider: deps.askProvider === undefined ? (orgId: string) => askProviderForOrg(orgId) : deps.askProvider,
      limits: deps.askLimits,
    }),
  );
  app.route(
    "/api",
    createFactoryRoutes({ docWriter: deps.docWriter, onRegistryChanged: deps.onRegistryChanged }),
  );
  app.route(
    "/api",
    createSourceRoutes({
      ...deps.sources,
      docWriter: deps.docWriter,
      onRegistryChanged: deps.onRegistryChanged,
    }),
  );
  app.route("/api", createRepairRoutes({ evictDoc: deps.evictDoc }));
  app.route("/api", createShareRoutes(deps));
  // Groups/departments + SCIM provisioning (migration 030). The SCIM surface
  // has its own bearer-token auth and SCIM error shape.
  app.route("/api", createGroupAdminRoutes());
  app.route(
    "/api",
    createEgressRoutes({
      liveConnections: deps.liveConnections,
      disconnectParticipant: deps.disconnectParticipant,
      onParticipantGone: deps.onParticipantGone,
    }),
  );
  // Settings > System: server health, problems, the admin audit log, monitoring (migration 055).
  app.route("/api", createSystemRoutes({ liveConnections: deps.liveConnections }));
  // Meaning search: the workspace's embedder choice and the vectors' progress (issue #201).
  app.route("/api", createEmbeddingRoutes());
  // Feature presets (visibility only), sidebar prefs, personal spaces (migration 037).
  app.route("/api", createFeatureRoutes({
      onRegistryChanged: deps.onRegistryChanged,
      disconnectDoc: deps.disconnectDoc,
      onAclChanged: deps.onAclChanged,
    }));
  app.route(
    "/scim/v2",
    createScimRoutes({
      disconnectDoc: deps.disconnectDoc,
      disconnectUserDoc: deps.disconnectUserDoc,
      onAclChanged: deps.onAclChanged,
    }),
  );
  app.route("/api", publicLinkApiRoutes);
  const billingProvider = deps.billingProvider ?? new PolarBillingProvider();
  app.route(
    "/api",
    createOrgRoutes({
      disconnectDoc: deps.disconnectDoc,
      // Was simply never plumbed here, which is why removing a member left their
      // vault-channel socket streaming content for up to the token TTL.
      onAclChanged: deps.onAclChanged,
      billingProvider,
    }),
  );
  app.route(
    "/api",
    createParticipantRoutes({
      onAclChanged: deps.onAclChanged,
      disconnectParticipant: deps.disconnectParticipant,
      onParticipantGone: deps.onParticipantGone,
    }),
  );
  app.route("/api", createBillingRoutes({ provider: billingProvider }));
  app.route("/api", graphRoutes);
  app.route("/api", vaultReadRoutes);
  app.route(
    "/api",
    createMcpRoutes({
      docWriter: deps.docWriter,
      disconnectDoc: deps.disconnectDoc,
      onRegistryChanged: deps.onRegistryChanged,
      onCommentsChanged: deps.onCommentsChanged,
      onAclChanged: deps.onAclChanged,
      disconnectParticipant: deps.disconnectParticipant,
      onParticipantGone: deps.onParticipantGone,
      audit: deps.mcpAudit ?? createMcpAudit(),
    }),
  );

  // Last on purpose: Hono answers with the first route that responds, so the
  // web app's catch-all static handler can never shadow anything above.
  app.route(
    "/",
    createWebAppRoutes({
      dir: deps.webAppDir === undefined ? config.webAppDir : deps.webAppDir,
    }),
  );

  return app;
}
