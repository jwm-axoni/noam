// Settings › System › Search index (issue #201; picked option B, a fifth System
// tab, plus option A's Index progress bar; parity list in
// docs/design/meaning-search/). Owners and admins choose the workspace's
// embedding provider (`GET/PUT …/embeddings/settings`); the counts and the
// per-collection progress are the SERVER's, so a workspace admin on a shared
// server gets a plain note in their place (403 `system_admin_required`).
// Every decision is in the pure `searchIndexModel.ts`.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ApiClient, EmbeddingSettings, EmbeddingStatus, PassageIndexStatus } from "../lib/api";
import { ConfirmWindow } from "./AdminBits";
import {
  COUNTS_HIDDEN_NOTE,
  PROVIDER_CHOICES,
  codeOf,
  confirmText,
  draftFrom,
  errorText,
  firstRunNote,
  graceBanner,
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
} from "./searchIndexModel";

const POLL_MS = 5000;

type Counts =
  | { status: "loading" }
  | { status: "hidden" }
  | { status: "error"; message: string }
  | { status: "ready"; embedding: EmbeddingStatus; passages: PassageIndexStatus };

function plainError(e: unknown): string {
  const code = codeOf(e);
  return code ? errorText(code) : "Couldn't reach the server. Try again.";
}

export function SearchIndexTab({ api, orgId, vaultNames }: { api: ApiClient; orgId: string; vaultNames: Readonly<Record<string, string>> }) {
  const [settings, setSettings] = useState<EmbeddingSettings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [counts, setCounts] = useState<Counts>({ status: "loading" });
  const seq = useRef(0);
  // Once the server says the counts are not this admin's, re-reads ask for the settings only.
  const countsHidden = useRef(false);

  // One read of both halves; only the newest answer lands, and a re-read keeps what is on screen.
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    const [s, c] = await Promise.allSettled([
      api.embeddingSettings(orgId),
      countsHidden.current ? Promise.resolve(null) : Promise.all([api.embeddingStatus(orgId), api.passageIndex(orgId)]),
    ]);
    if (mine !== seq.current) return;
    if (s.status === "fulfilled") {
      setSettings(s.value);
      setSettingsError(null);
    } else setSettingsError(plainError(s.reason));
    if (c.status === "fulfilled") {
      if (c.value) setCounts({ status: "ready", embedding: c.value[0], passages: c.value[1] });
    } else if (isServerAdminRefusal(c.reason)) {
      countsHidden.current = true;
      setCounts({ status: "hidden" });
    } else setCounts((prev) => (prev.status === "ready" ? prev : { status: "error", message: plainError(c.reason) }));
  }, [api, orgId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const ready = counts.status === "ready" ? counts : null;
  const polling = shouldPoll(settings, ready?.embedding ?? null, ready?.passages ?? null);
  // The next read is scheduled only once the last one settled, so a slow answer is never overtaken by a tick.
  useEffect(() => {
    if (!polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(() => void tick(), POLL_MS);
    };
    timer = setTimeout(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [polling, refresh]);

  if (!settings) {
    return settingsError ? (
      <p className="web-features-error" role="alert">
        {settingsError}
      </p>
    ) : (
      <p className="web-review-quiet">Loading…</p>
    );
  }

  const badge = statusBadge(settings);
  return (
    <div className="web-search">
      <div className="web-search-head">
        <h2>Meaning search</h2>
        <span className={`web-search-badge is-${badge.tone}`} role="status">
          {badge.text}
        </span>
      </div>
      <p className="web-system-p web-search-lede">
        Finds pages by what they mean, not only the words they use. Pages are split into passages, and each passage is embedded by the provider
        you pick here.
      </p>
      <ProviderCard
        api={api}
        orgId={orgId}
        settings={settings}
        onSaved={(s) => {
          setSettings(s);
          void refresh();
        }}
      />
      {counts.status === "loading" ? (
        <p className="web-review-quiet">Loading…</p>
      ) : counts.status === "hidden" ? (
        <p className="web-features-info web-search-hidden">{COUNTS_HIDDEN_NOTE}</p>
      ) : counts.status === "error" ? (
        <p className="web-features-error" role="alert">
          {counts.message}
        </p>
      ) : (
        <Progress api={api} orgId={orgId} embedding={counts.embedding} passages={counts.passages} vaultNames={vaultNames} onQueued={() => void refresh()} />
      )}
    </div>
  );
}

// ---- the provider card ----------------------------------------------------

function ProviderCard({
  api,
  orgId,
  settings,
  onSaved,
}: {
  api: ApiClient;
  orgId: string;
  settings: EmbeddingSettings;
  onSaved: (s: EmbeddingSettings) => void;
}) {
  const [draft, setDraft] = useState<ProviderDraft>(() => draftFrom(settings));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"switch" | "off" | null>(null);
  const set = (patch: Partial<ProviderDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setError(null);
    setSaved(null);
  };

  const plan = planSave(settings, draft);
  const send = async (patch: Parameters<ApiClient["setEmbeddingSettings"]>[1], done: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.setEmbeddingSettings(orgId, patch);
      setDraft(draftFrom(next));
      setConfirm(null);
      setSaved(done);
      onSaved(next);
    } catch (e) {
      setConfirm(null);
      setError(plainError(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    if (plan.kind === "problem") return setError(plan.text);
    if (plan.kind !== "save") return;
    if (plan.confirm) return setConfirm(plan.confirm);
    void send(plan.patch, plan.patch.enabled === false ? "Meaning search is off." : "Saved. Embedding starts in the background.");
  };

  const first = firstRunNote(settings);
  const grace = graceBanner(settings);
  const pgv = pgvectorNote(settings);
  const local = localNote(settings);
  const keyDropped = keyWillBeDropped(settings, draft);
  const ids = useId();

  return (
    <section className="web-usage-card web-system-card web-search-card" aria-labelledby="web-search-provider">
      <h2 id="web-search-provider">Embedding provider</h2>
      {first && <p className="web-features-info web-search-note">{first}</p>}
      {grace && (
        <div className="web-system-banner web-search-grace" role="status">
          <span className="web-system-dot" aria-hidden="true" />
          <span className="web-system-banner-text">{grace}</span>
          <button
            type="button"
            className="web-btn primary-soft"
            disabled={busy}
            onClick={() => void send({ enabled: true }, "Resumed. Embedding carries on in the background.")}
          >
            Resume
          </button>
        </div>
      )}
      {pgv && <p className="web-features-info web-search-note">{pgv}</p>}
      {settings.enabled && settings.lastError && (
        <div className="web-system-banner is-bad web-search-error" role="alert">
          <span className="web-system-dot" aria-hidden="true" />
          <span className="web-system-banner-text">{errorText(settings.lastError)}</span>
        </div>
      )}
      <div className="web-conn-seg web-search-seg" role="radiogroup" aria-label="Embedding provider">
        {PROVIDER_CHOICES.map((c) => (
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={draft.choice === c.id}
            className={draft.choice === c.id ? "is-on" : ""}
            onClick={() => set({ choice: c.id })}
          >
            {c.label}
          </button>
        ))}
      </div>

      {draft.choice === "off" && (
        <p className="web-system-p web-search-explain">
          {settings.enabled ? "Save to stop embedding. Keyword search keeps working." : "Nothing is embedded. Search uses keywords only."}
        </p>
      )}
      {draft.choice === "local" && (
        <div className="web-search-fields">
          <p className={`web-system-p web-search-explain${local.unavailable ? " is-warn" : ""}`}>{local.text}</p>
          {!local.unavailable && settings.localModels.length > 0 && (
            <label className="web-me-field web-search-field">
              Model
              <select value={draft.localModel} onChange={(e) => set({ localModel: e.target.value })}>
                {settings.localModels.map((m) => (
                  <option key={m.model} value={m.model}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      {draft.choice === "external" && (
        <div className="web-search-fields">
          <p className="web-system-p web-search-explain">
            Any OpenAI-compatible <code>/embeddings</code> endpoint your company controls. Passage text is sent to it.
          </p>
          <label className="web-me-field web-search-field">
            Endpoint URL
            <input
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://api.example.com/v1"
              value={draft.baseUrl}
              onChange={(e) => set({ baseUrl: e.target.value })}
            />
          </label>
          <div className="web-me-field web-search-field">
            <label htmlFor={`${ids}-model`}>Model</label>
            <input
              id={`${ids}-model`}
              autoComplete="off"
              spellCheck={false}
              placeholder="text-embedding-3-small"
              aria-describedby={`${ids}-model-hint`}
              value={draft.model}
              onChange={(e) => set({ model: e.target.value })}
            />
            <small className="web-search-hint" id={`${ids}-model-hint`}>
              Checked against the Egress allowlist and each managed space. Pages where this model isn't allowed stay keyword-only.
            </small>
          </div>
          <div className="web-me-field web-search-field">
            <label htmlFor={`${ids}-key`}>API key</label>
            <input
              id={`${ids}-key`}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              placeholder={draft.clearKey ? "The stored key is removed on Save" : keyPlaceholder(settings)}
              value={draft.apiKey}
              disabled={draft.clearKey}
              onChange={(e) => set({ apiKey: e.target.value })}
            />
            {settings.hasApiKey && (
              <small className="web-search-hint">
                {settings.apiKeyUnreadable ? "The stored key can't be read any more. Enter it again. " : ""}
                <button type="button" className="web-admin-link" onClick={() => set({ clearKey: !draft.clearKey, apiKey: "" })}>
                  {draft.clearKey ? "Keep the stored key" : "Remove the stored key"}
                </button>
              </small>
            )}
            {keyDropped && <small className="web-search-hint is-warn">A new address doesn't get the stored key. Enter the key again for it.</small>}
          </div>
        </div>
      )}

      <div className="web-system-actions web-search-actions">
        <button type="button" className="web-btn primary-dark" disabled={busy || plan.kind === "none"} onClick={save}>
          {busy ? "Saving…" : "Save"}
        </button>
        {plan.kind !== "none" && (
          <button type="button" className="web-btn" disabled={busy} onClick={() => set(draftFrom(settings))}>
            Cancel
          </button>
        )}
        {saved && (
          <span className="web-features-muted" role="status">
            {saved}
          </span>
        )}
      </div>
      {error && (
        <p className="web-features-error" role="alert">
          {error}
        </p>
      )}
      {confirm && plan.kind === "save" && (
        <ConfirmWindow
          title={confirmText(confirm, settings, draft).title}
          body={confirmText(confirm, settings, draft).body}
          confirmLabel={confirmText(confirm, settings, draft).action}
          busy={busy}
          onKeep={() => setConfirm(null)}
          onConfirm={() => void send(plan.patch, confirm === "off" ? "Meaning search is off." : "Saved. Every passage is being embedded again.")}
        />
      )}
    </section>
  );
}

// ---- progress, stats and the per-collection table --------------------------

function Progress({
  api,
  orgId,
  embedding,
  passages,
  vaultNames,
  onQueued,
}: {
  api: ApiClient;
  orgId: string;
  embedding: EmbeddingStatus;
  passages: PassageIndexStatus;
  vaultNames: Readonly<Record<string, string>>;
  onQueued: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const reindex = async () => {
    setBusy(true);
    setNote(null);
    try {
      const r = await api.startPassageBackfill(orgId);
      setNote({ text: reindexResult(r.queued), bad: false });
      onQueued();
    } catch (e) {
      setNote({ text: plainError(e), bad: true });
    } finally {
      setBusy(false);
    }
  };
  const c = embedding.chunks;
  const pct = progressPct(c.embedded, c.total);
  const rows = vaultRows(passages, vaultNames);
  return (
    <>
      <section className="web-usage-card web-system-card web-search-progress" aria-labelledby="web-search-progress">
        <div className="web-search-progress-head">
          <h2 id="web-search-progress">Index progress</h2>
          <span className="web-search-count">{progressHeadline(c)}</span>
          <button type="button" className="web-btn web-search-reindex" disabled={busy} onClick={() => void reindex()}>
            {busy ? "Starting…" : "Re-index"}
          </button>
        </div>
        <div className="web-system-meter web-search-meter" role="progressbar" aria-label="Passages embedded" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <i style={{ width: `${pct}%` }} />
        </div>
        <div className="web-search-progress-foot">
          <span>{progressFooter(c)}</span>
          <span className="web-search-mcp">
            MCP: <code>get_index_health</code>
          </span>
        </div>
        {note && (
          <p className={note.bad ? "web-features-error" : "web-features-muted web-search-queued"} role={note.bad ? "alert" : "status"}>
            {note.text}
          </p>
        )}
      </section>
      <div className="web-usage-tiles web-search-stats">
        {statStrip(embedding).map((s) => (
          <div key={s.label} className="web-usage-tile">
            <small>{s.label}</small>
            <b className={s.tone ? `web-search-stat is-${s.tone}` : undefined}>{s.value}</b>
          </div>
        ))}
      </div>
      <section className="web-usage-card web-system-table-card web-search-vaults" aria-labelledby="web-search-vaults">
        <div className="web-search-vaults-head">
          <h2 id="web-search-vaults">Backfill by collection</h2>
          <button type="button" className="web-btn" disabled={busy} onClick={() => void reindex()}>
            Re-index all
          </button>
        </div>
        {rows.length === 0 ? (
          <p className="web-features-muted">No collections yet.</p>
        ) : (
          <table className="web-usage-table web-system-table web-search-table">
            <thead>
              <tr>
                <th>Collection</th>
                <th>Passages / Pages</th>
                <th>Status</th>
                <th>Last error</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="web-search-vault">{r.name}</td>
                  <td data-label="Passages">{r.counts}</td>
                  <td>
                    <span className={`web-search-badge is-${r.chip.tone}`}>{r.chip.text}</span>
                  </td>
                  <td className="web-search-err">{r.error ?? "None"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
