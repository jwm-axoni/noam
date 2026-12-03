import { describe, expect, it } from "vitest";
import type { EmbeddingSettings, EmbeddingStatus, PassageIndexStatus, PassageIndexVault } from "../../lib/api";
import {
  backfillErrorText,
  codeOf,
  confirmText,
  currentChoice,
  daysUntil,
  draftFrom,
  errorText,
  firstRunNote,
  graceBanner,
  graceLength,
  isServerAdminRefusal,
  keyPlaceholder,
  keyWillBeDropped,
  localNote,
  pgvectorNote,
  planSave,
  progressFooter,
  progressHeadline,
  progressPct,
  reindexResult,
  shouldPoll,
  statStrip,
  statusBadge,
  vaultRows,
  type ProviderDraft,
} from "../searchIndexModel";

const NOW = new Date("2026-12-01T12:00:00Z");
const inDays = (d: number) => new Date(NOW.getTime() + d * 86_400_000).toISOString();

const LOCAL_MODELS = [
  { model: "Xenova/all-MiniLM-L6-v2", dim: 384, label: "all-MiniLM-L6-v2 (English, 23 MB)" },
  { model: "Xenova/bge-small-en-v1.5", dim: 384, label: "bge-small-en-v1.5 (English, 34 MB)" },
];

const settings = (over: Partial<EmbeddingSettings> = {}): EmbeddingSettings => ({
  enabled: false,
  adapter: "none",
  model: null,
  baseUrl: null,
  hasApiKey: false,
  apiKeyUnreadable: false,
  dim: null,
  fingerprint: null,
  isExternal: false,
  vectorsPurgeAfter: null,
  pgvectorAvailable: true,
  reembedRequired: false,
  lastError: null,
  updatedAt: null,
  localModels: LOCAL_MODELS,
  localModelSupported: true,
  purgeGraceHours: 168,
  ...over,
});

const LOCAL_ON = settings({ enabled: true, adapter: "local", model: "Xenova/all-MiniLM-L6-v2", dim: 384, fingerprint: "local:Xenova/all-MiniLM-L6-v2:384", updatedAt: inDays(-3) });
const EXT_ON = settings({
  enabled: true,
  adapter: "openai",
  model: "text-embed-3",
  baseUrl: "https://embed.example.test/v1",
  hasApiKey: true,
  isExternal: true,
  dim: 64,
  fingerprint: "openai:text-embed-3:64@abc",
  updatedAt: inDays(-3),
});

const draft = (s: EmbeddingSettings, over: Partial<ProviderDraft> = {}): ProviderDraft => ({ ...draftFrom(s), ...over });

describe("the status pill", () => {
  it("names each state the owner listed", () => {
    expect(statusBadge(settings(), NOW)).toEqual({ text: "Not configured", tone: "off" });
    expect(statusBadge(LOCAL_ON, NOW)).toEqual({ text: "Active · pgvector", tone: "ok" });
    expect(statusBadge({ ...LOCAL_ON, reembedRequired: true }, NOW)).toEqual({ text: "Re-indexing", tone: "warn" });
    // An endpoint whose size is not learned yet has no fingerprint: it is still getting ready.
    expect(statusBadge({ ...EXT_ON, fingerprint: null, dim: null }, NOW).text).toBe("Re-indexing");
    expect(statusBadge({ ...LOCAL_ON, pgvectorAvailable: false }, NOW)).toEqual({ text: "Keyword only · no pgvector", tone: "warn" });
    expect(statusBadge({ ...LOCAL_ON, enabled: false, vectorsPurgeAfter: inDays(5) }, NOW)).toEqual({ text: "Paused · 5d grace", tone: "warn" });
    expect(statusBadge({ ...LOCAL_ON, enabled: false }, NOW)).toEqual({ text: "Off", tone: "off" });
    expect(statusBadge({ ...EXT_ON, lastError: "unauthorized" }, NOW)).toEqual({ text: "Needs attention", tone: "bad" });
  });

  it("an error from before it was turned off does not colour the paused pill", () => {
    expect(statusBadge({ ...LOCAL_ON, enabled: false, lastError: "model_failed", vectorsPurgeAfter: inDays(2) }, NOW).text).toBe("Paused · 2d grace");
  });

  it("counts a part day as a day and never goes below zero", () => {
    expect(daysUntil(new Date(NOW.getTime() + 3_600_000).toISOString(), NOW)).toBe(1);
    expect(daysUntil(inDays(-1), NOW)).toBe(0);
    expect(daysUntil("nonsense", NOW)).toBe(0);
  });
});

describe("the selector and the form", () => {
  it("shows the stored provider, and a paused one as Off", () => {
    expect(currentChoice(settings())).toBe("off");
    expect(currentChoice(LOCAL_ON)).toBe("local");
    expect(currentChoice(EXT_ON)).toBe("external");
    expect(currentChoice({ ...EXT_ON, enabled: false })).toBe("off");
  });

  it("fills the form without ever holding the key", () => {
    expect(draftFrom(EXT_ON)).toEqual({ choice: "external", localModel: LOCAL_MODELS[0].model, baseUrl: "https://embed.example.test/v1", model: "text-embed-3", apiKey: "", clearKey: false });
    expect(draftFrom({ ...LOCAL_ON, model: LOCAL_MODELS[1].model }).localModel).toBe(LOCAL_MODELS[1].model);
  });

  it("says a stored key is kept, and when a new address drops it", () => {
    expect(keyPlaceholder(EXT_ON)).toBe("Key stored encrypted · blank keeps it");
    expect(keyPlaceholder(settings())).toMatch(/needs no key/);
    expect(keyWillBeDropped(EXT_ON, draft(EXT_ON, { model: "other" }))).toBe(false);
    expect(keyWillBeDropped(EXT_ON, draft(EXT_ON, { baseUrl: "https://embed.example.test/v2" }))).toBe(false);
    expect(keyWillBeDropped(EXT_ON, draft(EXT_ON, { baseUrl: "https://other.example.test/v1" }))).toBe(true);
    expect(keyWillBeDropped(EXT_ON, draft(EXT_ON, { baseUrl: "https://other.example.test/v1", apiKey: "k2" }))).toBe(false);
  });

  it("explains the built-in model, or why it can't run here", () => {
    expect(localNote(settings())).toEqual({ text: expect.stringMatching(/CPU.*air-gapped.*every managed space/), unavailable: false });
    expect(localNote(settings({ localModelSupported: false }))).toEqual({ text: expect.stringMatching(/Alpine/), unavailable: true });
  });
});

describe("what Save sends", () => {
  it("first run: picking the built-in model turns it on, no confirm (nothing to lose)", () => {
    const s = settings();
    expect(planSave(s, draft(s))).toEqual({ kind: "none" });
    expect(planSave(s, draft(s, { choice: "local" }))).toEqual({
      kind: "save",
      patch: { enabled: true, adapter: "local", model: LOCAL_MODELS[0].model },
      confirm: null,
      external: false,
    });
  });

  it("refuses the built-in model where it can't run", () => {
    const s = settings({ localModelSupported: false });
    expect(planSave(s, draft(s, { choice: "local" }))).toEqual({ kind: "problem", text: expect.stringMatching(/Alpine/) });
  });

  it("an external endpoint needs an address and a model, and sends the key only when typed", () => {
    const s = settings();
    expect(planSave(s, draft(s, { choice: "external" })).kind).toBe("problem");
    expect(planSave(s, draft(s, { choice: "external", baseUrl: "ftp://x" }))).toEqual({ kind: "problem", text: errorText("invalid_url") });
    expect(planSave(s, draft(s, { choice: "external", baseUrl: "https://e.test/v1" }))).toEqual({ kind: "problem", text: errorText("model_required") });
    expect(planSave(s, draft(s, { choice: "external", baseUrl: " https://e.test/v1/ ", model: " m1 " }))).toEqual({
      kind: "save",
      patch: { adapter: "openai", baseUrl: "https://e.test/v1", model: "m1", enabled: true },
      confirm: null,
      external: true,
    });
    expect(planSave(s, draft(s, { choice: "external", baseUrl: "https://e.test/v1", model: "m1", apiKey: " k1 " }))).toMatchObject({
      patch: { apiKey: "k1" },
    });
  });

  it("nothing changed is nothing to save; a new key or removing it is a save with no confirm", () => {
    expect(planSave(EXT_ON, draft(EXT_ON))).toEqual({ kind: "none" });
    expect(planSave(LOCAL_ON, draft(LOCAL_ON))).toEqual({ kind: "none" });
    expect(planSave(EXT_ON, draft(EXT_ON, { apiKey: "k2" }))).toEqual({ kind: "save", patch: { apiKey: "k2" }, confirm: null, external: true });
    expect(planSave(EXT_ON, draft(EXT_ON, { clearKey: true }))).toEqual({ kind: "save", patch: { apiKey: null }, confirm: null, external: true });
  });

  it("switching provider, model or endpoint while vectors exist asks first", () => {
    expect(planSave(LOCAL_ON, draft(LOCAL_ON, { localModel: LOCAL_MODELS[1].model }))).toMatchObject({ confirm: "switch", patch: { adapter: "local", model: LOCAL_MODELS[1].model } });
    expect(planSave(EXT_ON, draft(EXT_ON, { model: "text-embed-4" }))).toMatchObject({ confirm: "switch" });
    expect(planSave(EXT_ON, draft(EXT_ON, { baseUrl: "https://other.example.test/v1" }))).toMatchObject({ confirm: "switch" });
    expect(planSave(LOCAL_ON, draft(LOCAL_ON, { choice: "external", baseUrl: "https://e.test/v1", model: "m" }))).toMatchObject({ confirm: "switch", external: true });
    // Paused inside the grace period: the vectors are still at stake.
    const paused = { ...LOCAL_ON, enabled: false, vectorsPurgeAfter: inDays(4) };
    expect(planSave(paused, draft(paused, { choice: "local" }))).toEqual({ kind: "save", patch: { enabled: true }, confirm: null, external: false });
    expect(planSave(paused, draft(paused, { choice: "local", localModel: LOCAL_MODELS[1].model }))).toMatchObject({ confirm: "switch" });
    // Off with the vectors already gone: nothing to lose.
    const gone = { ...LOCAL_ON, enabled: false };
    expect(planSave(gone, draft(gone, { choice: "local", localModel: LOCAL_MODELS[1].model }))).toMatchObject({ confirm: null });
  });

  it("after the endpoint's vectors changed size, an unchanged form can still save, asking the server to learn the size again", () => {
    const mismatched = { ...EXT_ON, lastError: "dimension_mismatch" };
    expect(planSave(mismatched, draft(mismatched))).toEqual({ kind: "save", patch: { dim: null }, confirm: null, external: true });
    // A new key goes along with it.
    expect(planSave(mismatched, draft(mismatched, { apiKey: "k2" }))).toMatchObject({ patch: { apiKey: "k2", dim: null } });
    // Any other error, or a changed endpoint (which re-probes anyway), sends no dim.
    expect(planSave({ ...EXT_ON, lastError: "unavailable" }, draft(EXT_ON))).toEqual({ kind: "none" });
    expect(planSave(mismatched, draft(mismatched, { model: "other" })).kind === "save" && "dim" in (planSave(mismatched, draft(mismatched, { model: "other" })) as { patch: object }).patch).toBe(false);
    // Paused: nothing to re-probe.
    expect(planSave({ ...mismatched, enabled: false }, draft(mismatched, { choice: "off" }))).toEqual({ kind: "none" });
  });

  it("turning off asks first, and only when it is on", () => {
    expect(planSave(LOCAL_ON, draft(LOCAL_ON, { choice: "off" }))).toEqual({ kind: "save", patch: { enabled: false }, confirm: "off", external: false });
    const paused = { ...LOCAL_ON, enabled: false, vectorsPurgeAfter: inDays(4) };
    expect(planSave(paused, draft(paused))).toEqual({ kind: "none" });
  });
});

describe("the confirms and notices", () => {
  it("the off confirm names the grace period the server keeps", () => {
    expect(confirmText("off", LOCAL_ON, draft(LOCAL_ON)).body).toBe(
      "Embedding pauses now. The stored vectors are deleted after 7 days unless you turn meaning search back on before then. Keyword search keeps working.",
    );
    expect(confirmText("off", { ...LOCAL_ON, purgeGraceHours: 24 }, draft(LOCAL_ON)).body).toMatch(/after 1 day unless/);
    expect(confirmText("off", { ...LOCAL_ON, purgeGraceHours: 0 }, draft(LOCAL_ON)).body).toMatch(/deleted right away/);
    expect(confirmText("off", { ...LOCAL_ON, purgeGraceHours: undefined }, draft(LOCAL_ON)).body).toMatch(/after 7 days/);
    expect(graceLength(5)).toBe("5 hours");
  });

  it("never rounds the grace period up", () => {
    expect(graceLength(12)).toBe("12 hours");
    expect(graceLength(24)).toBe("1 day");
    expect(graceLength(36)).toBe("36 hours");
    expect(graceLength(168)).toBe("7 days");
    expect(graceLength(1)).toBe("1 hour");
    expect(graceLength(0.5)).toBe("less than an hour");
    expect(graceLength(0)).toBe("right away");
    expect(confirmText("off", { ...LOCAL_ON, purgeGraceHours: 36 }, draft(LOCAL_ON)).body).toMatch(/deleted after 36 hours unless/);
  });

  it("the switch confirm says search is keyword-only meanwhile, and where text goes", () => {
    const local = confirmText("switch", LOCAL_ON, draft(LOCAL_ON, { localModel: LOCAL_MODELS[1].model }));
    expect(local.body).toBe("Every passage is embedded again with the new model. Until that finishes, search uses keywords only.");
    const ext = confirmText("switch", LOCAL_ON, draft(LOCAL_ON, { choice: "external", baseUrl: "https://embed.corp.test:8443/v1", model: "m" }));
    expect(ext.body).toMatch(/sent to embed\.corp\.test:8443, except pages in managed spaces that don't allow this model\.$/);
    expect(ext.action).toBe("Switch and re-embed");
  });

  it("first run, grace period and pgvector", () => {
    expect(firstRunNote(settings())).toMatch(/Nothing is embedded until an admin picks a provider/);
    expect(firstRunNote(LOCAL_ON)).toBeNull();
    expect(firstRunNote({ ...LOCAL_ON, enabled: false })).toBeNull();
    expect(graceBanner({ ...LOCAL_ON, enabled: false, vectorsPurgeAfter: inDays(6) }, NOW)).toBe(
      "Meaning search is paused. The stored vectors are deleted in 6 days unless you resume.",
    );
    expect(graceBanner({ ...LOCAL_ON, enabled: false, vectorsPurgeAfter: inDays(0.5) }, NOW)).toMatch(/in 1 day unless/);
    expect(graceBanner({ ...LOCAL_ON, enabled: false, vectorsPurgeAfter: inDays(-1) }, NOW)).toMatch(/due for deletion/);
    expect(graceBanner(LOCAL_ON, NOW)).toBeNull();
    expect(pgvectorNote({ pgvectorAvailable: false })).toMatch(/Keyword search stays on/);
    expect(pgvectorNote({ pgvectorAvailable: true })).toBeNull();
  });
});

describe("errors in plain words", () => {
  it("every known code has words, and nothing shows a raw code", () => {
    for (const code of ["unauthorized", "unavailable", "rate_limited", "bad_request", "bad_response", "dimension_mismatch", "model_not_cached", "model_failed", "invalid_endpoint", "api_key_unreadable", "https_required", "private_address", "credentials_in_url", "link_local_address", "invalid_api_key", "invalid_model"]) {
      const t = errorText(code);
      expect(t).not.toContain(code);
      expect(t).toMatch(/^[A-Z].+\.$/);
    }
    expect(errorText("worker_error")).toBe("Embedding stopped with an unexpected problem. The server log has the details.");
    expect(errorText("TypeError: x at y.js:12")).not.toMatch(/TypeError/);
    expect(errorText(null)).toMatch(/Try again/);
  });

  it("reads the code off a refusal and spots the server-admin one", () => {
    const refusal = { status: 403, body: { error: "system_admin_required", reason: "…" } };
    expect(codeOf(refusal)).toBe("system_admin_required");
    expect(isServerAdminRefusal(refusal)).toBe(true);
    expect(isServerAdminRefusal({ status: 403, body: { error: "not_admin" } })).toBe(false);
    expect(isServerAdminRefusal(new Error("x"))).toBe(false);
    expect(codeOf(null)).toBeNull();
  });

  it("a backfill reason is plain words", () => {
    expect(backfillErrorText(null)).toBeNull();
    expect(backfillErrorText("chunk_failed:ECONNRESET")).toMatch(/couldn't be split into passages/);
    expect(backfillErrorText("something")).toMatch(/server log/);
  });
});

const chunks = (over: Partial<EmbeddingStatus["chunks"]> = {}): EmbeddingStatus["chunks"] => ({ total: 1500, embedded: 1280, pending: 190, egressBlocked: 30, failed: 0, retrying: 0, ...over });

const status = (over: Partial<EmbeddingStatus> = {}): EmbeddingStatus => ({
  enabled: true,
  provider: { adapter: "local", model: "m", dim: 384, fingerprint: "f", isExternal: false },
  pgvectorAvailable: true,
  semanticReady: false,
  semanticReason: "reembed_in_progress",
  reembedRequired: true,
  vectorsPurgeAfter: null,
  chunks: chunks(),
  progress: 0.87,
  worker: { leaseHeld: true, leaseExpiresAt: null, lastRunAt: null, nextRunAt: null, embeddedTotal: 1280, lastError: null },
  lastError: null,
  lastErrorAt: null,
  ...over,
});

const vault = (over: Partial<PassageIndexVault> = {}): PassageIndexVault => ({
  vaultId: "v1",
  notes: 210,
  liveChunked: 210,
  approvedNotes: 0,
  approvedChunked: 0,
  chunks: 1500,
  embeddedChunks: 1280,
  backfill: null,
  ...over,
});

const passages = (vaults: PassageIndexVault[], over: Partial<PassageIndexStatus> = {}): PassageIndexStatus => ({
  chunkerVersion: 1,
  notes: 0,
  liveChunked: 0,
  pending: 0,
  approvedNotes: 0,
  approvedChunked: 0,
  chunks: 0,
  embeddedChunks: 0,
  status: "current",
  vaults,
  ...over,
});

describe("progress", () => {
  it("the headline, the bar and the footer", () => {
    expect(progressHeadline(chunks())).toBe("1,280 / 1,500 passages (85%)");
    expect(progressHeadline(chunks({ total: 1, embedded: 1 }))).toBe("1 / 1 passage (100%)");
    expect(progressPct(1499, 1500)).toBe(99);
    expect(progressPct(0, 0)).toBe(0);
    expect(progressFooter(chunks())).toBe("190 pending · 30 keyword-only (egress) · 0 errors");
    expect(progressFooter(chunks({ failed: 1 }))).toBe("190 pending · 30 keyword-only (egress) · 1 error");
  });

  it("the four stats", () => {
    expect(statStrip(status())).toEqual([
      { label: "Embedded", value: "1,280" },
      { label: "Pending", value: "190" },
      { label: "Egress-skipped", value: "30" },
      { label: "Vector store", value: "pgvector", tone: "ok" },
    ]);
    expect(statStrip(status({ pgvectorAvailable: false }))[3]).toEqual({ label: "Vector store", value: "Missing", tone: "bad" });
  });

  it("keeps reading only while something moves", () => {
    const settled = settings({ enabled: true, adapter: "local", model: "m", fingerprint: "f", reembedRequired: false });
    expect(shouldPoll(settled, status(), passages([vault()]))).toBe(true);
    expect(shouldPoll(settled, status({ reembedRequired: false, chunks: chunks({ pending: 0 }) }), passages([vault()]))).toBe(false);
    expect(shouldPoll(settled, status({ enabled: false }), passages([vault()]))).toBe(false);
    expect(shouldPoll(settled, status({ pgvectorAvailable: false }), passages([vault()]))).toBe(false);
    expect(shouldPoll(settled, null, passages([vault()], { status: "running" }))).toBe(true);
    expect(shouldPoll(settled, null, passages([vault({ backfill: { status: "pending", total: 0, processed: 0, chunked: 0, failed: 0, lastError: null, startedAt: null, finishedAt: null, updatedAt: NOW.toISOString() } })]))).toBe(true);
    expect(shouldPoll(settled, null, null)).toBe(false);
    expect(shouldPoll(null, null, null)).toBe(false);
  });

  it("keeps reading while failed passages have a retry scheduled", () => {
    const settled = settings({ enabled: true, adapter: "local", model: "m", fingerprint: "f", reembedRequired: false });
    const quiet = status({ reembedRequired: false, chunks: chunks({ pending: 0, failed: 3, retrying: 0 }) });
    expect(shouldPoll(settled, quiet, passages([vault()]))).toBe(false);
    expect(shouldPoll(settled, { ...quiet, chunks: chunks({ pending: 0, failed: 3, retrying: 2 }) }, passages([vault()]))).toBe(true);
  });

  it("follows the settings when the counts are hidden (a workspace admin on a shared server)", () => {
    // The status and passage reads answered 403 system_admin_required: both are null.
    expect(shouldPoll({ ...EXT_ON, reembedRequired: true }, null, null)).toBe(true);
    // An endpoint whose size is not learned yet is still getting ready.
    expect(shouldPoll({ ...EXT_ON, fingerprint: null }, null, null)).toBe(true);
    expect(shouldPoll({ ...EXT_ON, reembedRequired: false }, null, null)).toBe(false);
    expect(shouldPoll({ ...EXT_ON, enabled: false, reembedRequired: true }, null, null)).toBe(false);
  });

  it("the per-collection table", () => {
    const job = (status: "pending" | "running" | "done" | "failed", extra = {}) => ({ status, total: 200, processed: 50, chunked: 50, failed: 0, lastError: null, startedAt: null, finishedAt: null, updatedAt: NOW.toISOString(), ...extra });
    const rows = vaultRows(
      passages([
        vault(),
        vault({ vaultId: "v2", backfill: job("running") }),
        vault({ vaultId: "v3", backfill: job("pending") }),
        vault({ vaultId: "v4", backfill: job("failed", { lastError: "chunk_failed:EIO" }) }),
        vault({ vaultId: "v5", liveChunked: 3, chunks: 1, notes: 1 }),
      ]),
      { v1: "Demo Workspace" },
    );
    expect(rows.map((r) => [r.name, r.chip.text])).toEqual([
      ["Demo Workspace", "Indexed"],
      ["Collection 2", "Indexing 25%"],
      ["Collection 3", "Queued"],
      ["Collection 4", "Failed"],
      ["Collection 5", "Indexed"],
    ]);
    expect(rows[0].counts).toBe("1,500 passages · 210 pages");
    expect(rows[4].counts).toBe("1 passage · 1 page");
    expect(rows[3].error).toMatch(/couldn't be split/);
    expect(rows[0].error).toBeNull();
    expect(vaultRows(passages([vault({ liveChunked: 10 })]), {})[0]).toMatchObject({ name: "This workspace", chip: { text: "Not indexed", tone: "off" } });
  });

  it("a finished backfill reads as indexed only when every page made it (#253)", () => {
    const done = (extra = {}) => ({ status: "done" as const, total: 210, processed: 210, chunked: 207, failed: 0, lastError: null, startedAt: null, finishedAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...extra });
    const withFailures = vaultRows(passages([vault({ liveChunked: 207, backfill: done({ failed: 3, lastError: "chunk_failed:EIO" }) })]), {})[0];
    expect(withFailures.chip).toEqual({ text: "Failed", tone: "bad" });
    expect(withFailures.error).toBe("3 pages couldn't be split into passages. Re-index to try them again.");
    const oneFailure = vaultRows(passages([vault({ backfill: done({ failed: 1, lastError: "chunk_failed" }) })]), {})[0];
    expect(oneFailure.chip.text).toBe("Failed");
    expect(oneFailure.error).toBe("1 page couldn't be split into passages. Re-index to try them again.");
    const incomplete = vaultRows(passages([vault({ liveChunked: 200, backfill: done() })]), {})[0];
    expect(incomplete.chip).toEqual({ text: "Not indexed", tone: "off" });
    expect(incomplete.error).toBeNull();
    const complete = vaultRows(passages([vault({ backfill: done({ chunked: 210 }) })]), {})[0];
    expect(complete.chip).toEqual({ text: "Indexed", tone: "ok" });
    expect(complete.error).toBeNull();
  });

  it("says what Re-index did", () => {
    expect(reindexResult(0)).toMatch(/Already indexing/);
    expect(reindexResult(1)).toBe("Re-indexing 1 collection.");
    expect(reindexResult(3)).toBe("Re-indexing 3 collections.");
  });
});
