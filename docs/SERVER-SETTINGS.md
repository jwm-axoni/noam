# Server settings

Start with the [production checklist](PRODUCTION-CHECKLIST.md). This page lists the settings to agree on before a connected rollout. Keep secrets out of source control, tickets, and screenshots. Use the [server environment example](../app/apps/server/.env.example) for the full sample and [server configuration](../app/apps/server/src/config.ts) for defaults on your chosen commit.

## Required for a connected server

| Setting | What to enter |
| --- | --- |
| `DATABASE_URL` | A private PostgreSQL connection string. With the supplied Compose bundle, set `POSTGRES_PASSWORD` instead; Compose builds the URL. Use a random hex password because the bundle does not escape it. |
| `JWT_SECRET` | A unique secret, generated with `openssl rand -base64 32`. It signs sync tokens and also protects authentication. Keep the original secret for restore. Rotating it invalidates sessions and tokens. |
| `BETTER_AUTH_URL` | The public HTTPS server URL users enter in Noam, with no trailing slash. Account links and callbacks use it. |
| `NOAM_DOMAIN` | If using bundled Caddy, set the DNS hostname without a scheme. It must match the hostname in `BETTER_AUTH_URL`. |

Expose the proxy, not the PostgreSQL port. Forward both `/sync` and `/vault-sync` WebSocket paths to the same Noam origin as the API. The Compose stack binds the server's host port to `127.0.0.1:3010` by default. `ALLOW_INSECURE_HTTP` should stay unset in production. `DEEP_LINK_SCHEME` defaults to `noam`; the Staging app uses `noam-staging`.

## People, email, and provisioning

| Feature | Where to configure it | First check |
| --- | --- | --- |
| Email and invitations | Set `EMAIL_FROM` and either `SMTP_URL` or `RESEND_API_KEY`. No mailer means copy-link invitations and no email password reset. | Invite a test user and complete verification and password reset, if enabled. |
| Google sign-in | Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Register the callback `https://<host>/api/auth/callback/google`. | Confirm the expected sign-in option and test a member account. |
| Workforce OIDC | Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`. Register `https://<host>/api/auth/sso/oidc/callback`. `OIDC_JIT` defaults off; review `OIDC_LINK_UNVERIFIED` before linking existing addresses. | Verify expected account linking, access, and recovery paths. SSO alone does not prove other sign-in paths are disabled. |
| SCIM account sync | Set up Account sync in workspace administration. Point the identity provider at `https://<host>/scim/v2` using a workspace SCIM credential. | Verify user and group mappings and deprovisioning with your IdP. |

## AI, external sources, and agents

| Setting | Default and effect |
| --- | --- |
| `ASK_ANTHROPIC_API_KEY` | Unset. Company Ask can use an encrypted workspace key set in **Workspace settings → Connections**. A server key takes precedence. Without a usable key, company Ask is off. |
| `ASK_MODEL` | Uses the server's [provider default](../app/apps/server/src/ask/provider.ts) unless set. Match the configured model to your approved provider and workspace allowlist. |
| `ASK_REQUESTS_PER_MINUTE` | 10. Limits Ask requests per user under the server's request limiter. |
| `ASK_MAX_QUESTION_CHARS` / `ASK_MAX_CONTEXT_CHARS` | 4,000 / 48,000 characters. Limits question size and the context assembled for a model request. |
| Workspace AI policy | Personal tools are allowed by default. **Only the company's AI** blocks personal MCP and personal Mac Ask. Company agent and service identities keep their assigned scopes. |
| `MCP_AGENT_TOKEN_DAYS` | 90 days for new and renewed agent tokens. Plan rotation. |
| `MCP_USER_TOKEN_SUNSET` | December 31, 2026 at 00:00 UTC for legacy user tokens in this source. Review [agent-token migration](AGENT-TOKENS.md) before relying on a personal bearer token. |
| `MCP_READ_CALLS_PER_MINUTE` / `MCP_READ_BYTES_PER_HOUR` | 120 calls per minute / 50 MiB per hour for the configured read budget on covered tools. Scoped permissions still apply. |
| `SOURCES_SECRET_KEY` | Unset. Source-token encryption falls back to `JWT_SECRET`. Set and protect a separate key if you need to rotate session signing without changing the source key. Keep a recovery copy separate from database backups. |
| `SOURCES_ALLOW_PRIVATE_NETWORKS` | Off. Leave off unless an approved source and outbound access policy require it. |
| `SOURCES_POLL_SECONDS` | 300 seconds; `0` disables scheduled source polling. |
| `FACTORY_WORKER` / `FACTORY_TRIGGER_POLL_SECONDS` | On / 30 seconds. Review the enabled triggers and identities before enabling automated work on real content. |

Self-hosting Noam does not host an AI model. Company Ask calls Anthropic. A personal Mac CLI may call its own provider. Read [AI and egress](SECURITY-REVIEW.md#ai-and-egress) before enabling either path.

## Monitoring and scale

| Setting | Default and effect |
| --- | --- |
| `REDIS_URL` | Unset for one instance. Multi-instance deployments use it for shared sync fanout; keep Redis on a private network and use TLS as appropriate. |
| `PG_POOL_MAX` | 20 server database connections per instance. Leave room for authentication and other consumers of the PostgreSQL connection limit. |
| `METRICS_TOKEN` | Unset; set a bearer token of at least 16 characters or mint one under **Settings → System → Connect monitoring**. |
| `SYSTEM_ADMIN_EMAILS` | Unset. On a single-workspace server, workspace owners and admins can see server health. For multi-workspace deployments, specify verified owner/admin addresses that may see server-level data. |
| `LOG_FORMAT` / `LOG_LEVEL` | JSON / info. Restrict access to collected logs. |
| `ADMIN_AUDIT_RETENTION_DAYS` / `MCP_AUDIT_RETENTION_DAYS` | 365 / 180 days. Set retention with your security team and check the requirements of your log collector separately. |

For system timers, billing, and lower-level sync settings, see [deployment options](DEPLOY.md#environment-variables). A healthy HTTP process does not prove login, storage, or sync works. Run the [first-run checks](PRODUCTION-CHECKLIST.md#3-start-the-stack-and-verify-it) before opening access.
