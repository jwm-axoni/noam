import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { EgressAllowlist, EgressAuditEntry } from "../lib/egressTypes";
import { AdminTop } from "./AdminBits";
import { loadEgressContext, type EgressContext } from "./egressData";
import {
  addFormTab,
  addName,
  allowRows,
  applyDelta,
  auditRows,
  egressErrorText,
  recentRefusals,
  removeConfirmText,
  type AllowDelta,
  type AllowRow,
  type AuditNames,
  type AuditRow,
  type EgressTab,
} from "./egressModel";
import { displayPath, usedBy } from "./managedModel";
import { ICON } from "./WebChrome";

// Vault settings → Egress allowlist (picked option A: one page per item). The
// models and tools managed content may reach (default deny), each with who
// declares it and which managed spaces let it through, plus the egress log.
// Every change is ONE full `PUT …/egress-allowlist`, built by applying the
// single add or remove to a list re-read just before it (the PUT replaces the
// whole list, so building it from this tab's copy would undo another tab's
// change). Every decision is in `egressModel.ts`.

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; ctx: EgressContext };

function AuditTable({ rows, label }: { rows: AuditRow[]; label: string }) {
  return (
    <table className="web-admin-table web-admin-audit" aria-label={label}>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td className="web-features-muted web-admin-nowrap">{r.when}</td>
            <td>
              <span className={`web-admin-pill ${r.outcome === "Refused" ? "is-red" : "is-green"}`}>{r.outcome}</span>
            </td>
            <td>
              {r.lead}
              {r.code && <code>{r.code}</code>}
              {r.middle}
              <b className="web-admin-strong">{r.subject}</b>
            </td>
            <td className="web-features-muted">
              {r.who} · {r.why}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function EgressPage({
  api,
  orgId,
  vaultIds,
  initialTab,
  onOpenManaged,
}: {
  api: ApiClient;
  orgId: string;
  vaultIds: readonly string[];
  initialTab: EgressTab;
  onOpenManaged: () => void;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [tab, setTab] = useState<EgressTab>(initialTab);
  const [adding, setAdding] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const vaultKey = vaultIds.join(",");
  const now = useMemo(() => Date.now(), [load]);

  const reload = useCallback(async () => {
    setLoad({ status: "ready", ctx: await loadEgressContext(api, orgId, vaultKey.split(",").filter(Boolean)) });
  }, [api, orgId, vaultKey]);

  useEffect(() => {
    let cancelled = false;
    reload().catch((e) => !cancelled && setLoad({ status: "error", message: egressErrorText(e) }));
    return () => {
      cancelled = true;
    };
  }, [reload]);

  // Switching tabs by hand drops a half-typed add and any open confirm. "Add
  // model or tool" moves tabs itself (the Log has no form), so it must not go
  // through here, or the form it just opened would close again.
  const switchTab = (next: EgressTab) => {
    if (next === tab) return;
    setTab(next);
    setAdding(null);
    setConfirm(null);
    setError(null);
  };

  const ctx = load.status === "ready" ? load.ctx : null;
  const used = useMemo(() => (ctx ? usedBy(ctx.identities, ctx.tokens, ctx.ask) : null), [ctx]);
  const names = useMemo<AuditNames | null>(() => {
    if (!ctx) return null;
    return {
      users: new Map(ctx.members.map((m) => [m.userId, m.user?.name || m.user?.email || "A member"])),
      participants: new Map(ctx.participants.map((p) => [p.id, p.displayName])),
      identities: new Map(ctx.identities.map((i) => [i.id, i.name])),
      folders: new Map(ctx.trees.flatMap((t) => t.folders.map((f) => [f.id, displayPath(f.path)] as const))),
      notes: new Map(ctx.trees.flatMap((t) => t.notes.map((n) => [n.id, (n.relPath.split("/").pop() ?? n.relPath).replace(/\.md$/i, "")] as const))),
      groups: new Map(ctx.groups.map((g) => [g.id, g.name])),
    };
  }, [ctx]);

  const save = async (delta: AllowDelta, done: string) => {
    if (!ctx || busy) return;
    setBusy(true);
    setError(null);
    try {
      const fresh = await api.getEgressAllowlist(orgId);
      const r = applyDelta(fresh, delta);
      if (!r.ok) {
        setLoad({ status: "ready", ctx: { ...ctx, allowlist: fresh } });
        setError(r.error);
        return;
      }
      const stored: EgressAllowlist = r.changed === false ? fresh : await api.putEgressAllowlist(orgId, r.next);
      setLoad({ status: "ready", ctx: { ...ctx, allowlist: stored } });
      setAdding(null);
      setConfirm(null);
      setStatus(done);
    } catch (e) {
      setError(egressErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ctx || !used || !names) return null;
  const kind = tab === "tools" ? "tool" : "model";
  const rows = tab === "log" ? [] : allowRows(kind, ctx.allowlist, ctx.managed, used);
  const refusals: EgressAuditEntry[] = recentRefusals(ctx.audit);

  const submitAdd = () => {
    if (adding === null) return;
    const r = addName(ctx.allowlist, kind, adding);
    if (!r.ok) return setError(r.error);
    void save({ op: "add", kind, name: r.name }, `Saved · ${r.name} added`);
  };
  const remove = (row: AllowRow) => void save({ op: "remove", kind, name: row.name }, `Saved · ${row.name} removed`);

  return (
    <div className="web-features web-admin">
      <div className="web-features-main">
        <AdminTop
          page="Egress allowlist"
          status={status ? <span className="web-features-status is-saved" role="status">{status}</span> : undefined}
          action={
            <button
              type="button"
              className="web-btn primary-dark"
              onClick={() => {
                setTab(addFormTab(tab));
                setConfirm(null);
                setError(null);
                setAdding("");
              }}
            >
              {ICON.plus}
              Add model or tool
            </button>
          }
        />
        <h1>Egress allowlist</h1>
        <p className="web-features-lede">
          The AI models and outside tools that may receive content from managed spaces. Anything not on this list is refused.
        </p>

        <div className="web-admin-tabs" role="tablist" aria-label="Allowlist">
          {(
            [
              ["models", "Models", ctx.allowlist.models.length],
              ["tools", "Tools", ctx.allowlist.tools.length],
              ["log", "Log", ctx.audit.length],
            ] as const
          ).map(([key, label, n]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "is-on" : ""} onClick={() => switchTab(key)}>
              {label}
              <span className="n">{n}</span>
            </button>
          ))}
        </div>

        {adding !== null && tab !== "log" && (
          <form
            className="web-admin-card web-admin-body web-admin-row"
            aria-label={`Add a ${kind}`}
            onSubmit={(e) => {
              e.preventDefault();
              submitAdd();
            }}
          >
            <input
              className="web-admin-input"
              aria-label={kind === "model" ? "Model name" : "Tool name"}
              placeholder={kind === "model" ? "Model name, as agents declare it" : "Tool name, as agents declare it"}
              value={adding}
              maxLength={200}
              autoFocus
              onChange={(e) => {
                setAdding(e.target.value);
                setError(null);
              }}
            />
            <button type="submit" className="web-btn primary-dark" disabled={busy}>
              Add {kind}
            </button>
            <button type="button" className="web-btn" onClick={() => setAdding(null)}>
              Cancel
            </button>
          </form>
        )}
        {error && (
          <p className="web-features-error" role="alert">
            {error}
          </p>
        )}

        {tab === "log" ? (
          <section className="web-admin-card web-admin-tablecard">
            {ctx.audit.length === 0 ? (
              <p className="web-admin-body web-features-muted">Nothing has left a managed space, and nothing has been refused.</p>
            ) : (
              <AuditTable rows={auditRows(ctx.audit, names, now)} label="Egress log" />
            )}
          </section>
        ) : (
          <>
            <section className="web-admin-card web-admin-tablecard">
              {rows.length === 0 ? (
                <p className="web-admin-body web-features-muted">
                  No {kind}s yet, so managed spaces refuse every {kind}. Notes outside managed spaces aren't affected.
                </p>
              ) : (
                <table className="web-admin-table web-admin-allow">
                  <thead>
                    <tr>
                      <th scope="col">{kind === "model" ? "Model" : "Tool"}</th>
                      <th scope="col">Used by</th>
                      <th scope="col">Managed spaces that allow it</th>
                      <th scope="col">
                        <span className="web-sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => {
                      const ask = removeConfirmText(r);
                      return (
                        <tr key={r.name}>
                          <td>
                            <code className="web-admin-name">{r.name}</code>
                          </td>
                          <td data-label="Used by">
                            <span className="web-admin-chips">
                              {r.usedBy.map((u) => (
                                <span key={`${u.kind}:${u.label}`} className="web-admin-chip">
                                  {u.kind === "ask" ? ICON.sparkle : ICON.agent}
                                  {u.label}
                                </span>
                              ))}
                              {r.usedBy.length === 0 && <span className="web-features-muted">Nothing yet</span>}
                            </span>
                          </td>
                          <td data-label="Managed spaces that allow it">
                            <span className="web-admin-chips">
                              {r.spaces.map((s) => (
                                <span key={s} className="web-admin-chip">
                                  {s}
                                </span>
                              ))}
                              {r.spaces.length === 0 && <span className="web-features-muted">None</span>}
                            </span>
                          </td>
                          <td className="web-admin-actions">
                            {confirm === r.name ? (
                              <span className="web-admin-confirm-inline">
                                <span className="web-features-muted">{ask}</span>
                                <button
                                  type="button"
                                  className="web-btn is-sm web-admin-danger"
                                  aria-label={`Yes, remove ${r.name}`}
                                  disabled={busy}
                                  onClick={() => remove(r)}
                                >
                                  Remove
                                </button>
                                <button type="button" className="web-btn is-sm" onClick={() => setConfirm(null)}>
                                  Keep
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="web-btn is-sm"
                                aria-label={`Remove ${r.name}`}
                                disabled={busy}
                                onClick={() => setConfirm(r.name)}
                              >
                                Remove
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </section>
            <div className="web-admin-banner is-info" role="note">
              <span className="web-admin-ic">{ICON.info}</span>
              <span>
                Notes outside managed spaces aren't affected by this list. A managed space can narrow it further in{" "}
                <button type="button" className="web-admin-link" onClick={onOpenManaged}>
                  Managed spaces
                </button>
                .
              </span>
            </div>
            <h2 className="web-admin-h2">Recent refusals</h2>
            <section className="web-admin-card web-admin-tablecard">
              {refusals.length === 0 ? (
                <p className="web-admin-body web-features-muted">No refusals yet.</p>
              ) : (
                <AuditTable rows={auditRows(refusals, names, now)} label="Recent refusals" />
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
