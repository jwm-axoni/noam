import "dotenv/config";
import { publicUrlProblem } from "./http/transport-security.js";

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

/** The insecure example secret shipped in .env.example. Never allowed in prod. */
const INSECURE_JWT_SECRET = "dev-only-insecure-change-me-please-32bytes";

/**
 * The shared signing secret (Better Auth crypto + HS256 sync/vault JWTs), read
 * fail-closed. In production (NODE_ENV=production, set by the Dockerfile) an
 * unset secret OR the known example placeholder is a FATAL startup error, so a
 * deploy can never silently sign real tokens with a globally-known key
 * (`cp .env.example .env` and forget). Outside production the placeholder is
 * tolerated with a loud warning, so local dev / tests keep working unchanged.
 */
function jwtSecret(): string {
  const v = process.env.JWT_SECRET;
  const prod = process.env.NODE_ENV === "production";
  if (v === undefined || v === "") {
    if (prod) {
      throw new Error(
        "JWT_SECRET is required in production. Generate one with: openssl rand -base64 32",
      );
    }
    console.warn(
      "[config] JWT_SECRET is unset — falling back to an INSECURE development secret. Never run production this way.",
    );
    return INSECURE_JWT_SECRET;
  }
  if (v === INSECURE_JWT_SECRET) {
    if (prod) {
      throw new Error(
        "JWT_SECRET is the insecure .env.example placeholder. Generate a real secret with: openssl rand -base64 32",
      );
    }
    console.warn(
      "[config] JWT_SECRET is the insecure .env.example placeholder — fine for local dev only, FATAL in production.",
    );
  }
  return v;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be an integer`);
  return n;
}

/** An ISO-8601 instant, returned as a Date. */
function isoDate(name: string, fallback: string): Date {
  const raw = process.env[name];
  const v = raw === undefined || raw === "" ? fallback : raw;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`Env var ${name} must be an ISO-8601 date`);
  return d;
}

/** `DEEP_LINK_SCHEME`, validated to the shape a URL scheme may take. */
function deepLinkScheme(): string {
  const v = optional("DEEP_LINK_SCHEME") ?? "noam";
  if (!/^[a-z][a-z0-9+.-]{0,63}$/.test(v)) {
    throw new Error(`DEEP_LINK_SCHEME must be a URL scheme like "noam" (got "${v}")`);
  }
  return v;
}

/** An env var that may be absent; empty string is treated as unset. */
function optional(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

/** `on` / `off` (also true/false, 1/0). Anything else is a startup error. */
function onOff(name: string, fallback: boolean): boolean {
  const v = optional(name)?.toLowerCase();
  if (v === undefined) return fallback;
  if (v === "on" || v === "true" || v === "1") return true;
  if (v === "off" || v === "false" || v === "0") return false;
  throw new Error(`Env var ${name} must be on or off`);
}

/**
 * BETTER_AUTH_URL, the public address clients reach, read fail-closed like
 * {@link jwtSecret}: in production a plain-http address off loopback is a FATAL
 * startup error (credentials and session tokens would cross the network in the
 * clear, and the session cookie would lose `Secure`), unless
 * `ALLOW_INSECURE_HTTP=on` says the operator accepts that on purpose.
 */
function publicUrl(): string {
  const v = required("BETTER_AUTH_URL", "http://localhost:3010");
  const problem = publicUrlProblem(v, {
    production: process.env.NODE_ENV === "production",
    allowInsecureHttp: onOff("ALLOW_INSECURE_HTTP", false),
  });
  if (problem) throw new Error(problem);
  return v;
}

export const config = {
  databaseUrl: required(
    "DATABASE_URL",
    "postgres://context:context@localhost:5439/context",
  ),
  /** Shared secret: Better Auth crypto + HS256 per-doc sync JWTs. Fail-closed
   *  in production (see {@link jwtSecret}). */
  jwtSecret: jwtSecret(),
  /** The public address (https in production; see {@link publicUrl}). */
  betterAuthUrl: publicUrl(),
  /** `ALLOW_INSECURE_HTTP=on`: accept plain-http BETTER_AUTH_URL and OIDC_ISSUER in production. */
  allowInsecureHttp: onOff("ALLOW_INSECURE_HTTP", false),
  port: int("PORT", 3010),
  hocuspocusPort: int("HOCUSPOCUS_PORT", 3011),
  syncTokenTtlSeconds: int("SYNC_TOKEN_TTL_SECONDS", 600),
  compactionThreshold: int("COMPACTION_THRESHOLD", 50),
  /** Quiet time after a note's last edit before a version is captured.
   *  Lower it locally to test the history panel without the 10-minute wait. */
  versionIdleMs: int("VERSION_IDLE_MS", 10 * 60_000),
  invitationExpiresInSeconds: 48 * 60 * 60, // 48h per spec 04 §2
  // ---- Vault sync engine (spec 05) ----
  /** Redis connection string. Unset ⇒ in-memory pub/sub, single instance.
   *  Set ⇒ Redis fanout so N server instances share the vault feed (HA). */
  redisUrl: optional("REDIS_URL"),
  /** Max docs backfilled concurrently to a freshly-connected vault subscriber. */
  backfillConcurrency: int("BACKFILL_CONCURRENCY", 6),
  /** WebSocket path for the vault replication channel. */
  vaultSyncPath: required("VAULT_SYNC_PATH", "/vault-sync"),
  /**
   * Outbound bound for ONE vault-channel connection: how many bytes may sit in
   * its socket queue before the server stops producing frames for it (backfill
   * parks *before* its Postgres read; live updates fold into a pending
   * full-state resend). The channel keeps no second userland queue, so
   * `ws.bufferedAmount` is the connection's whole outbound footprint and this is
   * a real bound, not a watermark on part of it. Peak per connection is this cap
   * plus the frames the concurrently-admitted backfill loads hand over (at most
   * `backfillConcurrency` of them — a WebSocket frame is indivisible, so it is
   * always enqueued whole once its doc has been read).
   *
   * 4 MiB is ~320 ms of a 100 Mbit/s link, so producing never becomes the
   * throughput limit for a healthy client; 32 connections backfilling at once
   * total 128 MiB, which fits the headroom the 512 MB heap cap (Dockerfile
   * NODE_OPTIONS) leaves above the ~160 MB idle footprint.
   */
  vaultSendCapBytes: int("VAULT_SEND_CAP_BYTES", 4 * 1024 * 1024),
  /**
   * How long a connection may sit AT `vaultSendCapBytes` with **zero** bytes
   * leaving its socket before it is terminated. Any drain progress at all resets
   * the window, so a peer draining even a trickle is paced indefinitely and is
   * never closed for being slow; this fires only on a peer that has stopped
   * reading. 60 s matches the idle deadline `@hocuspocus/server` applies to its
   * own sockets in this same process.
   */
  vaultSendStallMs: int("VAULT_SEND_STALL_MS", 60_000),
  /**
   * Sampling period for a **blocked** connection — no timer runs for a
   * connection that is under its cap. This is how often it re-reads
   * `ws.bufferedAmount` to release parked producers and to check drain progress.
   * At 25 ms the cap can be refilled ~40×/s (≈160 MB/s at the 4 MiB default),
   * well above any real link, so sampling latency is never the bottleneck.
   */
  vaultSendPollMs: int("VAULT_SEND_POLL_MS", 25),
  /**
   * Vault-channel heartbeat period. One shared interval pings every connection
   * and terminates any that did not answer the previous tick, so a peer that
   * vanished without FIN/RST is reaped after one to two ticks (30–60 s) instead
   * of keeping its PubSub subscription — and its presence dot in every
   * teammate's sidebar — forever. Comparable to `@hocuspocus/server`'s 60 s
   * `timeout` default.
   */
  vaultHeartbeatMs: int("VAULT_HEARTBEAT_MS", 30_000),
  // ---- Google OAuth (spec 04 §7 — social sign-in) ----
  /** Google OAuth client id/secret. Both unset ⇒ Google sign-in is simply
   *  disabled and the desktop hides the button; self-host stays fully usable
   *  on email+password alone. Set only via env (never committed). */
  googleClientId: optional("GOOGLE_CLIENT_ID"),
  googleClientSecret: optional("GOOGLE_CLIENT_SECRET"),
  // ---- Workforce SSO: generic OIDC relying party (auth/oidc.ts) ----
  /** The company IdP's issuer URL, exactly as its discovery document states it.
   *  OIDC sign-in is on only when issuer, client id AND client secret are all
   *  set; a partial set is a startup error (`resolveOidcConfig`). */
  oidcIssuer: optional("OIDC_ISSUER"),
  oidcClientId: optional("OIDC_CLIENT_ID"),
  oidcClientSecret: optional("OIDC_CLIENT_SECRET"),
  /** Label for the method in `/api/auth-methods`. Default "Single sign-on". */
  oidcDisplayName: optional("OIDC_DISPLAY_NAME"),
  /** Space-separated scopes. Default "openid email profile". */
  oidcScopes: optional("OIDC_SCOPES"),
  /** `true` ⇒ a first SSO sign-in with no matching account CREATES one. Off by
   *  default: SCIM provisions workforce users, so an unknown email is refused. */
  oidcJit: optional("OIDC_JIT"),
  /** What a first SSO sign-in does when the same-email local user never
   *  verified their address: `reclaim` (default) links and strips every
   *  credential the earlier registrant could hold; `refuse` does not link. */
  oidcLinkUnverified: optional("OIDC_LINK_UNVERIFIED"),
  /**
   * The built browser app (`app/apps/desktop/dist-web`, from
   * `pnpm --filter desktop build:web`). Set ⇒ the HTTP server also serves it
   * on the same origin (static assets + an SPA fallback for `/`, `/sign-in`
   * and `/v/*`; see `http/web-app.ts`). Unset ⇒ no web app is served.
   */
  webAppDir: optional("WEB_APP_DIR"),
  /**
   * URL scheme of the desktop app this server's pages bounce into (`/open/*`,
   * `/invite/:id`, `/email-verified`, `/reset-password`). The released app
   * registers `thread`; the Staging app registers `noam-staging`, so a staging
   * server must say so or its links open whichever app grabbed `noam://` last
   * on a machine that has both installed.
   */
  deepLinkScheme: deepLinkScheme(),
  // ---- Outbound email (issue #99) ----
  /** Sender address, e.g. `Noam <no-reply@example.com>`. Required to send
   *  anything; with it and ONE transport below, password reset + sign-up
   *  verification + invitation emails switch on. Unset ⇒ email off, and every
   *  feature that needs it is simply not offered. Resolution + validation live
   *  in `email/mailer.ts` (`resolveEmailConfig`), which throws at startup on a
   *  half-configured setup rather than offering reset links that never arrive. */
  emailFrom: optional("EMAIL_FROM"),
  /** SMTP connection URL: `smtp://user:pass@host:587` or `smtps://…:465`. */
  smtpUrl: optional("SMTP_URL"),
  /** Resend API key (https://resend.com) — the HTTP alternative to SMTP. */
  resendApiKey: optional("RESEND_API_KEY"),
  /** Force a transport (`smtp` | `resend` | `log` | `memory`). Normally inferred
   *  from which credential is set; `log`/`memory` are dev/test only. */
  emailTransport: optional("EMAIL_TRANSPORT"),
  // ---- Subscription billing (Polar) ----
  /** Polar organization access token. Its presence is the ON switch for the
   *  whole billing feature (see `billingEnabled` below): unset ⇒ billing is
   *  disabled, no free-tier limits are enforced (self-host = unlimited), and
   *  every billing route except GET /api/billing/config returns 404. Set only
   *  via env, never committed. */
  polarAccessToken: optional("POLAR_ACCESS_TOKEN"),
  /** Shared secret for verifying Polar webhook signatures (Standard Webhooks). */
  polarWebhookSecret: optional("POLAR_WEBHOOK_SECRET"),
  /** Which Polar API to hit: 'sandbox' (default) or 'production'. */
  polarServer: optional("POLAR_SERVER") ?? "sandbox",
  /** Polar product ids for the monthly / yearly Pro plan (from the Polar
   *  dashboard). Checkout picks one based on the requested interval. */
  polarProductMonthlyId: optional("POLAR_PRODUCT_MONTHLY_ID"),
  polarProductYearlyId: optional("POLAR_PRODUCT_YEARLY_ID"),
  /** Free-tier caps (only enforced when billing is enabled). A user may OWN up
   *  to this many UNSUBSCRIBED vaults; each unsubscribed vault may hold
   *  up to this many members (incl. pending invitations).
   *
   *  3 × 3 since 2026-09-09 (members were 10 from 2026-08-07 to then). The
   *  member cap gates only NEW seats — invitations and join-code redemptions
   *  (`canAddMember`) — so a free vault that already holds more than the cap
   *  keeps every existing member and simply cannot add another until it goes
   *  Pro; nobody is removed or locked out by lowering this number. */
  freeMaxVaults: int("FREE_MAX_VAULTS", 3),
  freeMaxMembers: int("FREE_MAX_MEMBERS", 3),
  /** Hard ceiling on a single note-sync message / note body, in MB. Real notes
   *  are tiny (production p99 ≈ 600 kB; the largest legitimate page ≈ 7 MB), so
   *  anything past this is a runaway — most likely a forked-note feedback loop
   *  duplicating content on every bounce (2026-08-25: single updates reached
   *  17 MB and OOM-crash-looped the server). The cap is the circuit breaker. */
  maxNoteMb: int("MAX_NOTE_MB", 10),
  // ---- MCP agent tokens (ADR 0003) ----
  /** Lifetime of a newly minted or renewed AGENT token, in days. */
  mcpAgentTokenDays: int("MCP_AGENT_TOKEN_DAYS", 90),
  /** A token unused for this many days is reported `stale` to Settings. */
  mcpTokenStaleDays: int("MCP_TOKEN_STALE_DAYS", 30),
  /**
   * The date after which a `user` MCP token ("acts as you") stops
   * authenticating. Settings shows it on every user-token row from the day
   * agent tokens ship, and the migrate action (`POST /api/mcp/tokens/:id/
   * migrate`) turns one into an agent token before then. ISO date.
   */
  mcpUserTokenSunset: isoDate("MCP_USER_TOKEN_SUNSET", "2026-12-31T00:00:00Z"),
  /** Audit rows (`mcp_audit`) older than this are pruned, lazily, by the writer. */
  mcpAuditRetentionDays: int("MCP_AUDIT_RETENTION_DAYS", 180),
  /** Per-token read budget shared by `read_note`, `read_approved_note`, `list_blocks` and `search_notes`: calls per
   *  rolling minute and result bytes per rolling hour (ADR 0003 item 6). */
  mcpReadCallsPerMinute: int("MCP_READ_CALLS_PER_MINUTE", 120),
  mcpReadBytesPerHour: int("MCP_READ_BYTES_PER_HOUR", 50 * 1024 * 1024),
  // ---- Managed spaces and egress checks (S3c) ----
  /** How long a managed space an MCP credential read or wrote keeps "tainting"
   *  that credential's run, in minutes after its last touch: while live, the
   *  credential's writes outside that space are refused (`egress/policy.ts`). */
  egressRunWindowMinutes: int("EGRESS_RUN_WINDOW_MINUTES", 30),
  /** `GET /api/orgs/:orgId/activity` lists agent credentials with a tool call
   *  in the last this-many minutes as active runs. */
  activityAgentWindowMinutes: int("ACTIVITY_AGENT_WINDOW_MINUTES", 15),

  /**
   * Factories (src/factory/): the in-process worker that drains the request
   * queue. `on` (the default, dev and self-host alike) or `off` — run it on one
   * instance, several, or none; claims use FOR UPDATE SKIP LOCKED + a lease, so
   * any number of workers share one queue safely.
   */
  factoryWorker: onOff("FACTORY_WORKER", true),
  /**
   * Publish registry-stamped presence frames for AGENT writes
   * (`sync/agent-presence.ts`, migration 041). Default OFF: the desktop's
   * People panel would start listing agents and counting them in "Online now"
   * / "In this note", a visible change that waits on a picked agent-presence
   * UI. The revoke/deactivate `gone` frame is sent either way (harmless when
   * no agent chip was ever shown).
   */
  agentPresenceEnabled: onOff("AGENT_PRESENCE_ENABLED", false),
  /** Seconds an attempt holds its request before another worker may take it over. */
  factoryLeaseSeconds: int("FACTORY_LEASE_SECONDS", 120),
  /** How often an idle worker polls the queue (ms). */
  factoryPollMs: int("FACTORY_POLL_MS", 2_000),
  /** Attempts per request before it is marked failed (a manual retry grants as many again). */
  factoryMaxAttempts: int("FACTORY_MAX_ATTEMPTS", 3),
  /**
   * Freshness sweep interval in minutes (src/governance/sweep.ts); 0 = off.
   * Safe on every instance: each tick takes a Postgres advisory lock, so only
   * one instance sweeps per tick.
   */
  freshnessSweepMinutes: int("FRESHNESS_SWEEP_MINUTES", 60),
  /**
   * Factory triggers (src/factory/triggers.ts): seconds between trigger ticks;
   * 0 = off. Safe on every instance: a tick takes a Postgres advisory lock.
   */
  factoryTriggerPollSeconds: int("FACTORY_TRIGGER_POLL_SECONDS", 30),
  /**
   * Connected sources (src/sources/): seconds between schedule ticks; 0 = off
   * (manual "run now" and uploads still work). Safe on every instance: a tick
   * takes a Postgres advisory lock and every run a per-source one.
   */
  sourcesPollSeconds: int("SOURCES_POLL_SECONDS", 300),
  /**
   * Embeddings for the passage index (src/index/embedding-worker.ts, issue
   * #201). Nothing is embedded until a workspace admin turns meaning search on
   * and picks an embedder. `EMBEDDINGS_WORKER=off` stops this instance from
   * embedding (keep it on for at least one); several instances share the work
   * through a per-workspace lease.
   */
  embeddingsWorker: onOff("EMBEDDINGS_WORKER", true),
  /** How often an idle worker looks for chunks to embed (ms). */
  embeddingsPollMs: int("EMBEDDINGS_POLL_MS", 5_000),
  /** Chunks per embed call. */
  embeddingsBatchSize: int("EMBEDDINGS_BATCH_SIZE", 32),
  /** Pause between two batches of one workspace (ms): the worker's rate limit. */
  embeddingsBatchPauseMs: int("EMBEDDINGS_BATCH_PAUSE_MS", 250),
  /** Seconds a worker holds a workspace before another instance may take it over. */
  embeddingsLeaseSeconds: int("EMBEDDINGS_LEASE_SECONDS", 120),
  /** Attempts per chunk before a failure waits for a settings change. */
  embeddingsMaxAttempts: int("EMBEDDINGS_MAX_ATTEMPTS", 5),
  /** Hours the vectors are kept after meaning search is turned off. */
  embeddingsPurgeGraceHours: int("EMBEDDINGS_PURGE_GRACE_HOURS", 168),
  /**
   * `on`: an OpenAI-compatible embedding endpoint may be on a private network
   * (and, in production, on loopback): a company's own inference server.
   * Link-local and cloud metadata addresses are refused regardless.
   */
  embeddingsAllowPrivateNetworks: onOff("EMBEDDINGS_ALLOW_PRIVATE_NETWORKS", false),
  /** `off`: never use pgvector even when installed (vector search stays off). */
  embeddingsPgvector: onOff("EMBEDDINGS_PGVECTOR", true),
  /** Where the built-in embedding model's weights are kept. */
  embedCacheDir: optional("NOAM_EMBED_CACHE_DIR"),
  /** `on`: never download the built-in model's weights (air-gapped servers copy them into the cache). */
  embedOffline: onOff("NOAM_EMBED_OFFLINE", false),
  /** Let a source reach private/loopback addresses (a wiki on the LAN). Default off. */
  sourcesAllowPrivateNetworks: onOff("SOURCES_ALLOW_PRIVATE_NETWORKS", false),
  /** Cap on an uploaded export (MB). */
  sourcesUploadMaxMb: int("SOURCES_UPLOAD_MAX_MB", 50),
  /** Items one run imports at most; past it the run is `partial` and nothing is reported missing. */
  sourcesMaxItems: int("SOURCES_MAX_ITEMS", 5000),

  /**
   * The web Ask (src/ask/). The provider key (`ASK_ANTHROPIC_API_KEY`) and the
   * model (`ASK_MODEL`) are deliberately NOT here: `src/ask/provider.ts` reads
   * them once, so the key never sits in an object anything might log or return.
   */
  /** Asks per user per rolling minute. Every audited ask counts (ok, refused, error) except the rate-limit refusals themselves. */
  askRequestsPerMinute: int("ASK_REQUESTS_PER_MINUTE", 10),
  /** Longest question accepted, in characters (also each history turn). */
  askMaxQuestionChars: int("ASK_MAX_QUESTION_CHARS", 4_000),
  /** Ceiling on note text sent to the model per ask, in characters. */
  askMaxContextChars: int("ASK_MAX_CONTEXT_CHARS", 48_000),

  // ---- System health for IT (src/system/) ----
  /** Minutes between vital-sign samples (CPU, memory, storage); 0 = off. */
  systemSampleMinutes: int("SYSTEM_SAMPLE_MINUTES", 5),
  /** Samples older than this are pruned. */
  systemSampleRetentionDays: int("SYSTEM_SAMPLE_RETENTION_DAYS", 90),
  /** Problems (grouped warnings/errors/crashes) not seen for this long are pruned. */
  systemProblemRetentionDays: int("SYSTEM_PROBLEM_RETENTION_DAYS", 90),
  /** Admin audit rows older than this are pruned; never below 30 (the table refuses younger deletes). */
  adminAuditRetentionDays: Math.max(30, int("ADMIN_AUDIT_RETENTION_DAYS", 365)),
  /**
   * The storage the database may use, in GB, for "31 of 50 GB" and the
   * storage alert. Noam keeps pages, history and files in Postgres, whose disk
   * the app server cannot see, so this is the operator's number. Unset = sizes
   * and growth only, no "full in" and no storage alert.
   */
  storageLimitGb: optionalNumber("STORAGE_LIMIT_GB"),
  /**
   * Who may see SERVER-WIDE health (CPU, memory, storage, problems, /metrics
   * tokens): comma-separated emails, each also an owner or admin of a
   * workspace. Unset: any owner or admin, but only while this server holds a
   * single workspace (the usual self-host). A host with several workspaces
   * must set it, or nobody sees server health (the audit log is per
   * workspace and needs no setting).
   */
  systemAdminEmails: emailList("SYSTEM_ADMIN_EMAILS"),
  /** A fixed bearer for GET /metrics, besides tokens minted in Settings. Unset = minted tokens only. */
  metricsToken: optional("METRICS_TOKEN"),
  /** `json` (default: one JSON object per line) or `pretty` (plain text, for local dev). */
  logFormat: process.env.LOG_FORMAT === "pretty" ? ("pretty" as const) : ("json" as const),
  /** debug | info | warn | error (default info). */
  logLevel: logLevel(process.env.LOG_LEVEL),
} as const;

function optionalNumber(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Env var ${name} must be a positive number`);
  return n;
}

function emailList(name: string): string[] | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return null;
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

function logLevel(raw: string | undefined): "debug" | "info" | "warn" | "error" {
  return raw === "debug" || raw === "warn" || raw === "error" ? raw : "info";
}

/**
 * Billing is enabled iff a Polar access token is configured — mirrors the
 * `googleEnabled` env-presence pattern. When disabled, self-hosters get an
 * unlimited, unmetered product (no caps, config reports `{ enabled: false }`).
 *
 * Evaluated live from the environment (not captured at import) so the switch is
 * deterministic under test toggling; production sets it once and never changes.
 */
export function billingEnabled(): boolean {
  const t = process.env.POLAR_ACCESS_TOKEN;
  return t !== undefined && t !== "";
}

export type AppConfig = typeof config;
