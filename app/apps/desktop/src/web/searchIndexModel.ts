// Settings › System › Search index (picked option B, a fifth System tab, plus
// option A's Index progress bar; parity list in docs/design/meaning-search/).
// The decisions behind it: the status pill, which provider the selector shows,
// what a Save sends and what it asks first, the grace-period banner, the
// progress bar and the per-vault table, and every error code in plain words.
// Pure, so it is tested without a DOM. The server decides who may change what
// (`http/routes/embeddings.ts`); this file only turns its answers into words.

import type { EmbeddingSettings, EmbeddingSettingsPatch, EmbeddingStatus, PassageIndexStatus, PassageIndexVault } from "../lib/api";

export type Tone = "ok" | "warn" | "bad" | "off";

const DAY_MS = 86_400_000;

/** Whole days left before `iso`, never below 0 (a part day counts as one). */
export function daysUntil(iso: string, now: Date = new Date()): number {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.ceil((t - now.getTime()) / DAY_MS));
}

/** "7 days", "1 day", "36 hours", "12 hours", "right away". */
export function graceLength(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "right away";
  // Never rounds up: the confirm must not promise vectors are kept longer than the server keeps them.
  if (hours >= 24 && hours % 24 === 0) {
    const d = hours / 24;
    return `${d} day${d === 1 ? "" : "s"}`;
  }
  const h = Math.floor(hours);
  if (h < 1) return "less than an hour";
  return `${h} hour${h === 1 ? "" : "s"}`;
}

/** The pill by the heading: what meaning search is doing right now. */
export function statusBadge(s: EmbeddingSettings, now: Date = new Date()): { text: string; tone: Tone } {
  if (!s.enabled) {
    if (s.vectorsPurgeAfter && s.adapter !== "none") return { text: `Paused · ${daysUntil(s.vectorsPurgeAfter, now)}d grace`, tone: "warn" };
    return { text: s.adapter === "none" ? "Not configured" : "Off", tone: "off" };
  }
  if (s.lastError) return { text: "Needs attention", tone: "bad" };
  if (!s.pgvectorAvailable) return { text: "Keyword only · no pgvector", tone: "warn" };
  if (s.reembedRequired || !s.fingerprint) return { text: "Re-indexing", tone: "warn" };
  return { text: "Active · pgvector", tone: "ok" };
}

// ---- the provider card ------------------------------------------------------

export type ProviderChoice = "off" | "local" | "external";

export const PROVIDER_CHOICES: readonly { id: ProviderChoice; label: string }[] = [
  { id: "off", label: "Off" },
  { id: "local", label: "Built-in local" },
  { id: "external", label: "External" },
];

/** What the selector shows for the stored settings: a paused embedder reads as Off (Resume brings it back). */
export function currentChoice(s: Pick<EmbeddingSettings, "enabled" | "adapter">): ProviderChoice {
  if (!s.enabled) return "off";
  return s.adapter === "local" ? "local" : s.adapter === "openai" ? "external" : "off";
}

export interface ProviderDraft {
  choice: ProviderChoice;
  /** The built-in model picked. */
  localModel: string;
  /** The external endpoint. */
  baseUrl: string;
  model: string;
  /** Typed here only; blank keeps a stored key. */
  apiKey: string;
  /** Remove the stored key on Save. */
  clearKey: boolean;
}

/** The form as the stored settings fill it. */
export function draftFrom(s: EmbeddingSettings): ProviderDraft {
  return {
    choice: currentChoice(s),
    localModel: (s.adapter === "local" && s.model) || s.localModels[0]?.model || "",
    baseUrl: s.adapter === "openai" ? (s.baseUrl ?? "") : "",
    model: s.adapter === "openai" ? (s.model ?? "") : "",
    apiKey: "",
    clearKey: false,
  };
}

/** The scheme, host and port an address goes to, or null when it is not one. */
export function originOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** "api.example.com" for the confirm text. */
function hostOf(raw: string): string {
  try {
    return new URL(raw.trim()).host;
  } catch {
    return raw.trim();
  }
}

/** The stored key only goes to the endpoint it was given for: a new address without a new key loses it. */
export function keyWillBeDropped(s: EmbeddingSettings, d: ProviderDraft): boolean {
  if (!s.hasApiKey || d.choice !== "external" || d.clearKey || d.apiKey.trim()) return false;
  if (s.adapter !== "openai") return true;
  return originOf(d.baseUrl) !== originOf(s.baseUrl);
}

export type SavePlan =
  | { kind: "none" }
  | { kind: "problem"; text: string }
  | { kind: "save"; patch: EmbeddingSettingsPatch; confirm: "switch" | "off" | null; external: boolean };

/** Vectors that a change would throw away: on now, or paused within its grace period. */
function hasVectorsAtStake(s: EmbeddingSettings): boolean {
  return s.adapter !== "none" && (s.enabled || s.vectorsPurgeAfter !== null);
}

/**
 * What Save sends, and what it asks first. Turning off asks (the vectors go
 * after the grace period); a different embedder asks when vectors are at stake
 * (every passage is embedded again, and search is keyword-only until then).
 * The server checks everything again; this only catches what it can see.
 */
export function planSave(s: EmbeddingSettings, d: ProviderDraft): SavePlan {
  if (d.choice === "off") {
    return s.enabled ? { kind: "save", patch: { enabled: false }, confirm: "off", external: false } : { kind: "none" };
  }
  if (d.choice === "local") {
    if (!s.localModelSupported) return { kind: "problem", text: errorText("local_model_unsupported") };
    const model = d.localModel || s.localModels[0]?.model;
    if (!model) return { kind: "problem", text: errorText("unknown_local_model") };
    const same = s.adapter === "local" && s.model === model;
    if (same && s.enabled) return { kind: "none" };
    const patch: EmbeddingSettingsPatch = same ? { enabled: true } : { enabled: true, adapter: "local", model };
    return { kind: "save", patch, confirm: !same && hasVectorsAtStake(s) ? "switch" : null, external: false };
  }
  const baseUrl = d.baseUrl.trim().replace(/\/+$/, "");
  const model = d.model.trim();
  if (!baseUrl) return { kind: "problem", text: errorText("base_url_required") };
  if (!originOf(baseUrl)) return { kind: "problem", text: errorText("invalid_url") };
  if (!model) return { kind: "problem", text: errorText("model_required") };
  const key = d.apiKey.trim();
  const same = s.adapter === "openai" && s.baseUrl === baseUrl && s.model === model;
  const patch: EmbeddingSettingsPatch = same ? {} : { adapter: "openai", baseUrl, model };
  if (!s.enabled) patch.enabled = true;
  if (key) patch.apiKey = key;
  else if (d.clearKey && s.hasApiKey) patch.apiKey = null;
  // The endpoint's vectors changed size under the same name: Save asks the server to learn the size again
  // (`dim: null`) and re-embed, which is what the error banner tells the admin to do.
  if (same && s.enabled && s.lastError === "dimension_mismatch") patch.dim = null;
  if (Object.keys(patch).length === 0) return { kind: "none" };
  return { kind: "save", patch, confirm: !same && hasVectorsAtStake(s) ? "switch" : null, external: true };
}

/** The two confirms, in the words the owner picked. */
export function confirmText(kind: "switch" | "off", s: EmbeddingSettings, d: ProviderDraft): { title: string; body: string; action: string } {
  if (kind === "off") {
    const grace = graceLength(s.purgeGraceHours ?? 168);
    return {
      title: "Turn off meaning search?",
      body:
        grace === "right away"
          ? "Embedding stops and the stored vectors are deleted right away. Keyword search keeps working."
          : `Embedding pauses now. The stored vectors are deleted after ${grace} unless you turn meaning search back on before then. Keyword search keeps working.`,
      action: "Turn off",
    };
  }
  const to = d.choice === "external" ? ` Passages will be sent to ${hostOf(d.baseUrl)}, except pages in managed spaces that don't allow this model.` : "";
  return {
    title: "Switch the embedding model?",
    body: `Every passage is embedded again with the new model. Until that finishes, search uses keywords only.${to}`,
    action: "Switch and re-embed",
  };
}

/** The first-run notice: nothing is embedded until an admin picks a provider. */
export function firstRunNote(s: Pick<EmbeddingSettings, "enabled" | "adapter">): string | null {
  if (s.enabled || s.adapter !== "none") return null;
  return "Meaning search is not set up. Nothing is embedded until an admin picks a provider here and turns it on. Search uses keywords meanwhile.";
}

/** The paused banner: how long the vectors stay, with Resume beside it. */
export function graceBanner(s: EmbeddingSettings, now: Date = new Date()): string | null {
  if (s.enabled || !s.vectorsPurgeAfter || s.adapter === "none") return null;
  const days = daysUntil(s.vectorsPurgeAfter, now);
  if (new Date(s.vectorsPurgeAfter).getTime() <= now.getTime()) {
    return "Meaning search is paused and the stored vectors are due for deletion. Resuming embeds every passage again.";
  }
  return `Meaning search is paused. The stored vectors are deleted in ${days} day${days === 1 ? "" : "s"} unless you resume.`;
}

export function pgvectorNote(s: Pick<EmbeddingSettings, "pgvectorAvailable">): string | null {
  if (s.pgvectorAvailable) return null;
  return "The pgvector extension is not installed on this server's Postgres, so meaning search can't run. Keyword search stays on. Install pgvector and the vectors are built then.";
}

export function keyPlaceholder(s: Pick<EmbeddingSettings, "hasApiKey">): string {
  return s.hasApiKey ? "Key stored encrypted · blank keeps it" : "Leave blank if the endpoint needs no key";
}

/** The local model's explanation, or why it can't run here. */
export function localNote(s: Pick<EmbeddingSettings, "localModelSupported">): { text: string; unavailable: boolean } {
  return s.localModelSupported
    ? {
        text: "Runs on this server's CPU. No page text leaves the server, it works air-gapped, and it is allowed in every managed space.",
        unavailable: false,
      }
    : {
        text: "The built-in model can't run on this server's platform (for example an Alpine image). Pick an external endpoint instead.",
        unavailable: true,
      };
}

// ---- errors in plain words ------------------------------------------------

const ERRORS: Record<string, string> = {
  // Save refusals (`parsePatch`, `updateEmbeddingSettings`, `endpointProblem`).
  invalid_model: "That model name isn't valid. Use letters, numbers and . _ : / @ + - only.",
  invalid_base_url: "That endpoint address isn't valid. Use the address before /embeddings, like https://api.example.com/v1.",
  invalid_url: "That endpoint address isn't valid. Use the address before /embeddings, like https://api.example.com/v1.",
  credentials_in_url: "Take the user name and password out of the address. Put the key under API key instead.",
  https_required: "This server only calls endpoints over https.",
  private_address: "This server doesn't call addresses on a private network. EMBEDDINGS_ALLOW_PRIVATE_NETWORKS on the server allows it.",
  link_local_address: "That address is blocked: it is link-local or a cloud metadata address.",
  invalid_api_key: "That key doesn't look right. A key is one line of 8 to 500 characters, with no spaces.",
  unknown_local_model: "This server doesn't have that built-in model.",
  base_url_not_used: "The built-in model doesn't use an endpoint address.",
  local_model_unsupported: "The built-in model can't run on this server's platform (for example an Alpine image). Pick an external endpoint instead.",
  model_required: "Enter the model's name.",
  base_url_required: "Enter the endpoint's address.",
  adapter_required: "Pick a provider first.",
  // What the worker ran into (`embedding_settings.last_error`).
  rate_limited: "The endpoint is limiting requests. Embedding slows down and tries again by itself.",
  unavailable: "Couldn't reach the endpoint. Embedding tries again by itself.",
  unauthorized: "The endpoint refused the API key. Enter a new key and save.",
  bad_request: "The endpoint refused the request. Check the model's name.",
  bad_response: "The endpoint answered with something that isn't embeddings. Check the address and the model.",
  dimension_mismatch: "The endpoint's vectors changed size. Save the settings again to re-embed.",
  model_not_cached: "The built-in model isn't downloaded on this server, and downloading is turned off.",
  model_failed: "The built-in model couldn't run on this server.",
  invalid_endpoint: "This server won't call that endpoint. Check its address.",
  api_key_unreadable: "The stored key can't be read any more (the server's secret changed). Enter the key again and save.",
};

/** A server code in plain words; anything unknown gets one plain line, never the code. */
export function errorText(code: string | null | undefined): string {
  if (!code) return "Something went wrong. Try again.";
  return ERRORS[code] ?? "Embedding stopped with an unexpected problem. The server log has the details.";
}

/** The error a refused request carries (`ApiError.body.error`), else null. */
export function codeOf(err: unknown): string | null {
  const body = (err as { body?: unknown } | null)?.body;
  const code = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return typeof code === "string" ? code : null;
}

/** True when a status read was refused because this admin is not a SERVER admin. */
export function isServerAdminRefusal(err: unknown): boolean {
  return (err as { status?: unknown } | null)?.status === 403 && codeOf(err) === "system_admin_required";
}

/** What replaces the counts for a workspace admin on a shared server. */
export const COUNTS_HIDDEN_NOTE =
  "Passage counts and indexing progress cover every page on this server, so only the people listed in SYSTEM_ADMIN_EMAILS see them. You can still choose this workspace's provider.";

// ---- progress -------------------------------------------------------------

const n = (v: number) => v.toLocaleString("en-US");

/** The bar's percent, rounded down so only a finished index reads 100%. */
export function progressPct(embedded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((embedded / total) * 100)));
}

/** "1,280 / 1,500 passages (85%)". */
export function progressHeadline(c: Pick<EmbeddingStatus["chunks"], "embedded" | "total">): string {
  return `${n(c.embedded)} / ${n(c.total)} passage${c.total === 1 ? "" : "s"} (${progressPct(c.embedded, c.total)}%)`;
}

/** "190 pending · 30 keyword-only (egress) · 0 errors". */
export function progressFooter(c: Pick<EmbeddingStatus["chunks"], "pending" | "egressBlocked" | "failed">): string {
  return `${n(c.pending)} pending · ${n(c.egressBlocked)} keyword-only (egress) · ${n(c.failed)} error${c.failed === 1 ? "" : "s"}`;
}

/** The four stats under the bar. */
export function statStrip(status: EmbeddingStatus): { label: string; value: string; tone?: Tone }[] {
  return [
    { label: "Embedded", value: n(status.chunks.embedded) },
    { label: "Pending", value: n(status.chunks.pending) },
    { label: "Egress-skipped", value: n(status.chunks.egressBlocked) },
    { label: "Vector store", value: status.pgvectorAvailable ? "pgvector" : "Missing", tone: status.pgvectorAvailable ? "ok" : "bad" },
  ];
}

/**
 * Keep reading while something is moving: a re-embed, pending passages, failed
 * ones with a retry scheduled, or a running backfill. The settings alone decide
 * it when the counts are hidden (a workspace admin on a shared server), so the
 * pill and the error banner still follow the worker for them.
 */
export function shouldPoll(
  settings: Pick<EmbeddingSettings, "enabled" | "reembedRequired" | "fingerprint"> | null,
  status: EmbeddingStatus | null,
  passages: PassageIndexStatus | null,
): boolean {
  const settling = !!settings && settings.enabled && (settings.reembedRequired || !settings.fingerprint);
  const embedding =
    !!status &&
    status.enabled &&
    status.pgvectorAvailable &&
    (status.reembedRequired || status.chunks.pending > 0 || status.chunks.retrying > 0);
  const chunking = !!passages && (passages.status === "running" || passages.vaults.some((v) => v.backfill?.status === "pending"));
  return settling || embedding || chunking;
}

// ---- the per-vault table --------------------------------------------------

export interface VaultRow {
  id: string;
  name: string;
  counts: string;
  chip: { text: string; tone: Tone };
  error: string | null;
}

function vaultChip(v: PassageIndexVault): { text: string; tone: Tone } {
  const b = v.backfill;
  if (b?.status === "running") {
    const p = b.total > 0 ? Math.min(99, Math.floor((b.processed / b.total) * 100)) : 0;
    return { text: `Indexing ${p}%`, tone: "warn" };
  }
  if (b?.status === "pending") return { text: "Queued", tone: "warn" };
  // A finished job can still have left pages behind: it reads as indexed only when none failed and every page made it.
  if (b?.status === "failed" || (b?.status === "done" && b.failed > 0)) return { text: "Failed", tone: "bad" };
  if (v.liveChunked < v.notes) return { text: "Not indexed", tone: "off" };
  return { text: "Indexed", tone: "ok" };
}

/** A stored backfill reason (`chunk_failed[:code]`) in plain words. */
export function backfillErrorText(code: string | null): string | null {
  if (!code) return null;
  return code.startsWith("chunk_failed")
    ? "Some pages couldn't be split into passages. Re-index to try them again."
    : "Indexing stopped with an unexpected problem. The server log has the details.";
}

export function vaultRows(p: PassageIndexStatus, names: Readonly<Record<string, string>>): VaultRow[] {
  return p.vaults.map((v, i) => ({
    id: v.vaultId,
    name: names[v.vaultId] ?? (p.vaults.length === 1 ? "This workspace" : `Collection ${i + 1}`),
    counts: `${n(v.chunks)} passage${v.chunks === 1 ? "" : "s"} · ${n(v.notes)} page${v.notes === 1 ? "" : "s"}`,
    chip: vaultChip(v),
    error:
      v.backfill?.status === "done" && v.backfill.failed > 0
        ? `${n(v.backfill.failed)} page${v.backfill.failed === 1 ? "" : "s"} couldn't be split into passages. Re-index to try them again.`
        : backfillErrorText(v.backfill?.lastError ?? null),
  }));
}

/** The answer to Re-index: how many collections it queued. */
export function reindexResult(queued: number): string {
  return queued === 0 ? "Already indexing. It carries on where it is." : `Re-indexing ${queued} collection${queued === 1 ? "" : "s"}.`;
}
