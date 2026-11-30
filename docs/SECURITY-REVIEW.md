# Self-hosted security review

Use this guide to decide what to enable, where data can go, and what to verify before rollout. It describes the source at `ec544775d99dd3e11a47535c6f0a34a866de9992` on `main`, not a certification or an audit of your deployment. For installation, see the [production checklist](PRODUCTION-CHECKLIST.md). For parameter names and defaults, see [server settings](SERVER-SETTINGS.md). For encryption and credential storage details, see [Security](SECURITY.md). To report a vulnerability privately, use the [security policy](../SECURITY.md).

## Where the data goes

| Path | What crosses the boundary | What the operator controls |
| --- | --- | --- |
| Browser, Mac, MCP, SCIM → Noam | Sign-in, page data, attachments, live changes, or directory updates, depending on the client | HTTPS origin, reverse proxy, client access, and who can provision agents |
| Noam → PostgreSQL | Pages and history, search text, attachments, access records and credentials | Private networking, TLS, database privileges, storage encryption, backups |
| Noam → Redis | Live editing and vault replication traffic in multi-instance deployments | Leave unset on one instance; use private networking and TLS when enabled |
| Noam → external services | Optional sign-in, outbound email, source connections, or model inference | Enable only approved services; review provider data handling and outbound network rules |
| Noam → Mac filesystem | Markdown files and local search or history data when a workspace folder is used | FileVault, device management, backup policy, and access to the folder and local tools |

Self-hosting means your organization runs Noam and controls the server and database. It does not make Noam's built-in Ask inference local. Nor does HTTPS make content end-to-end encrypted: the server and database need access to content to serve, sync, and search it. Binary Yjs updates are not encryption. Disk encryption and backup encryption are deployment requirements, not Noam application features.

## Sign-in, access and public sharing

- **People.** Noam supports account/password sign-in and can configure Google OAuth or an OpenID Connect provider. For OIDC, set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, and `OIDC_CLIENT_SECRET`. Review `OIDC_JIT` (off by default) and `OIDC_LINK_UNVERIFIED` before connecting existing accounts. Enabling SSO is not proof that all other sign-in methods are disabled. Verify the sign-in methods your deployment actually exposes.
- **Provisioning.** SCIM uses a workspace credential and supports users and groups. Deactivation removes workspace membership and invokes revocation; it cannot deactivate the workspace owner. Test multi-workspace deprovisioning, department moves, role changes, and reactivation with your IdP. Live sync credentials have a separate lifetime (`SYNC_TOKEN_TTL_SECONDS`, 600 seconds by default); measure disconnect and reconnect behavior during each revocation path rather than assuming every credential expires immediately.
- **Permissions.** Access depends on vault posture, applicable group/folder/item grants, and explicit denies or read-only locks. Folder grants inherit. Review vault defaults before adding members: a new vault is Shared by default, not automatically private. Test a regular member and an unauthorized user in addition to admins.
- **Public links.** The link itself grants unauthenticated, read-only access. A private deep link is not the same feature. Public responses use no-index and no-store headers, but those do not make a shared link private. Revoke links when no longer needed. Managed content is blocked even if a link was minted before the folder was marked managed.
- **Agents and services.** Separate personal OAuth or MCP tokens from company-owned agent/service identities. Document each credential's owner, vault scope, granted capabilities, intended model, and rotation/revocation procedure. A machine credential is not interchangeable with a user session.

Source: [OIDC](../app/apps/server/src/auth/oidc.ts), [SCIM](../app/apps/server/src/scim/service.ts), [permission resolver](../app/apps/server/src/permissions/resolver.ts), [public links](../app/apps/server/src/http/routes/public-links.ts), [MCP access](../app/apps/server/src/permissions/mcp-access.ts), and [service scope](../app/apps/server/src/permissions/service-scope.ts).

## AI and egress

| Mode | Where inference runs | What to review |
| --- | --- | --- |
| Company Ask | Anthropic API, called by the Noam server | Approved model and provider, question/context sent to the provider, vendor retention and residency |
| Personal MCP client | Wherever the connected client runs its model | Client and provider controls, scopes, and whether personal tools should be enabled |
| Mac page Ask with a local CLI | A CLI on the Mac handles the request; its model may still use an external provider | CLI provider, endpoint controls, and request scope. Home Ask and history use the server path. |

Company Ask is optional. `ASK_ANTHROPIC_API_KEY` takes precedence over an encrypted workspace key; `ASK_MODEL` selects the model. The request can include as context eligible note text, not just the question. The server scopes retrieval to the caller's access and checks managed-content egress before sending. Review the deployed model and provider configuration rather than assuming it follows the location or retention policy of your server. Use `ASK_REQUESTS_PER_MINUTE`, `ASK_MAX_QUESTION_CHARS` and `ASK_MAX_CONTEXT_CHARS` to set resource and context limits.

The workspace Connections policy defaults to allowing personal tools. **Company-only** blocks personal MCP and the Mac personal CLI route for that workspace; it does not disable company agent/service credentials. Review those credentials separately. This policy is not device-level DLP: it does not control what someone types elsewhere or what a tool can read from files it already has access to on the Mac.

**Managed spaces** add controls on top of ordinary access. They block public links, restrict supported exports and out-of-department sharing, and apply organization and space model/tool rules where the relevant Noam route enforces them. A space can narrow the organization's model/tool allowlists. Decisions for managed content are recorded in egress audit. Treat this as Noam application egress control, not a guarantee against screenshots, copied text, data already replicated to a device, or data held by an external client.

Source: [AI settings](../app/apps/server/src/connections/ai-settings.ts), [Ask service](../app/apps/server/src/ask/service.ts), [provider](../app/apps/server/src/ask/provider.ts), [desktop local Ask](../app/apps/desktop/src/web/localAskModel.ts), and [egress policy](../app/apps/server/src/egress/policy.ts).

## Operator controls

| Control | Deployment decision |
| --- | --- |
| Transport | Set an HTTPS `BETTER_AUTH_URL`, leave `ALLOW_INSECURE_HTTP` unset, and verify both WebSocket paths through the proxy. Keep Postgres and Redis private; use certificate-verified PostgreSQL TLS across networks and `rediss://` for Redis where applicable. If you enable email, verify that your provider uses an encrypted transport. |
| Secrets | Store `JWT_SECRET`, database credentials, IdP/provider secrets, and `SOURCES_SECRET_KEY` in a secret manager. Set the source-encryption key separately if you want to rotate session signing without also changing the effective source/key encryption key. Plan session revocation and source-key re-entry before rotation. |
| Storage and recovery | Encrypt the database volume, backups and Macs. DB copies can contain content, active sessions and OAuth credentials, so restrict and monitor backup access. Back up the encryption keys separately and test a restore in isolation. Noam's backup script does not encrypt its output. |
| Evidence and monitoring | Collect server logs and restrict access to the collector. Review admin, egress, MCP and Ask audit records. Ask records metadata such as model, source IDs, lengths and outcome, not the question or context in that audit table. This does not set the external provider's logging policy. Review `ADMIN_AUDIT_RETENTION_DAYS`, System log retention and `SYSTEM_ADMIN_EMAILS`; restrict and rotate metrics credentials if scraping `/metrics`. |
| Network access | Allow only needed destinations for enabled features. Keep `SOURCES_ALLOW_PRIVATE_NETWORKS` off unless an approved source requires it and the deployment has a dedicated outbound network policy. |

Source: [server environment example](../app/apps/server/.env.example), [transport security](../app/apps/server/src/http/transport-security.ts), [Ask audit](../app/apps/server/src/ask/audit.ts), [MCP audit](../app/apps/server/src/audit/mcp-audit.ts), [admin audit](../app/apps/server/src/system/audit.ts), and [backup and restore](../deploy/ops/README.md).

## Sign-off in staging

Use test accounts and non-sensitive documents. Keep a note of the build, environment and results.

1. Check HTTPS, cookie flags, and both browser and Mac sync paths through the production-style proxy. Verify that only the intended services are exposed.
2. Compare permitted and denied access for an owner/admin, member, unrelated user and scoped agent. Include direct access, search, Ask and sync; test a private folder and a read-only lock.
3. Verify OIDC sign-in and SCIM deactivation with your IdP. Check the member's web, Mac, sync and MCP access after removal.
4. Confirm a public link opens without sign-in, then stops serving the note and its assets after revocation or managed classification. Verify private links still require access.
5. Turn on Company-only and confirm personal MCP and Mac CLI behavior. Check that the company service identity still honors its scope. Use a test document to verify a managed-content model denial, an approved request and their audit records.
6. Restore an encrypted backup copy in an isolated environment. Check notes, attachments, permissions and the credential/key recovery plan. Record measured recovery time and data loss, rather than assuming either.

Don't treat SAML, customer-held content encryption, host-side DLP, provider zero retention, data residency, or compliance certification as verified by this guide. If your review requires any of those, record it as a separate rollout requirement with evidence from the deployment and providers.
