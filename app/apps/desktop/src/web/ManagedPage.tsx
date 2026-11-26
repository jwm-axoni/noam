import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { ApiClient } from "../lib/api";
import { colorForUser } from "../lib/presence/color";
import { AdminTop, Drawer, Switch } from "./AdminBits";
import { loadEgressContext, type EgressContext } from "./egressData";
import {
  MANAGED_RULES,
  blockedByAncestors,
  draftBody,
  draftFor,
  managedErrorText,
  managedRows,
  markableFolders,
  noneText,
  ownerNote,
  ownerOptions,
  refusalsThisWeek,
  toggle,
  usedBy,
  usedByText,
  type Allowed,
  type ManagedDraft,
} from "./managedModel";
import { ICON } from "./WebChrome";

// Vault settings → Managed spaces (picked option A: one page per item). The
// rules every managed space follows, the table of managed folders, and an
// edit drawer for one space (owning department, models and tools allowed
// there, Stop managing behind a confirm). A space inside another managed
// space is narrowed by it too, so its row says so and the drawer greys out
// what the outer space refuses. It changes where content may go, never who reads it.
// Every decision is in `managedModel.ts`.

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; ctx: EgressContext };

const RULE_ICON: Record<string, ReactNode> = { link: ICON.link, share: ICON.users, export: ICON.file, ai: ICON.sparkle };

function AllowedCell({ allowed, kind }: { allowed: Allowed; kind: "models" | "tools" }) {
  if (allowed.kind === "none") return <span className="web-features-muted">{noneText(kind)}</span>;
  return (
    <span className="web-admin-chips">
      {allowed.names.map((n) => (
        <span key={n} className="web-admin-chip">
          <code>{n}</code>
        </span>
      ))}
    </span>
  );
}

export function ManagedPage({
  api,
  orgId,
  vaultIds,
  onOpenLog,
  onOpenAllowlist,
}: {
  api: ApiClient;
  orgId: string;
  vaultIds: readonly string[];
  onOpenLog: () => void;
  onOpenAllowlist: () => void;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [draft, setDraft] = useState<ManagedDraft | null>(null);
  const [adding, setAdding] = useState<{ folderId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const vaultKey = vaultIds.join(",");
  const now = useMemo(() => Date.now(), [load]);

  const reload = useCallback(async () => {
    const ctx = await loadEgressContext(api, orgId, vaultKey.split(",").filter(Boolean));
    setLoad({ status: "ready", ctx });
  }, [api, orgId, vaultKey]);

  useEffect(() => {
    let cancelled = false;
    reload().catch((e) => !cancelled && setLoad({ status: "error", message: managedErrorText(e) }));
    return () => {
      cancelled = true;
    };
  }, [reload]);

  const ctx = load.status === "ready" ? load.ctx : null;
  const rows = useMemo(() => (ctx ? managedRows(ctx.managed, ctx.groups, ctx.allowlist, ctx.trees) : []), [ctx]);
  const used = useMemo(() => (ctx ? usedBy(ctx.identities, ctx.tokens, ctx.ask) : null), [ctx]);
  const markable = useMemo(() => (ctx ? markableFolders(ctx.trees, ctx.managed) : []), [ctx]);

  const run = async (what: () => Promise<void>, done: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await what();
      await reload();
      setDraft(null);
      setConfirmStop(false);
      setAdding(null);
      setStatus(done);
    } catch (e) {
      setError(managedErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ctx || !used) return null;
  const refusals = refusalsThisWeek(ctx.audit, now);
  const open = draft ? ctx.managed.find((m) => m.folderId === draft.folderId) ?? null : null;
  const blockedModels = open ? blockedByAncestors(open, ctx.managed, "models", ctx.allowlist) : new Map<string, string>();
  const blockedTools = open ? blockedByAncestors(open, ctx.managed, "tools", ctx.allowlist) : new Map<string, string>();
  const closeDrawer = () => {
    setDraft(null);
    setConfirmStop(false);
  };
  const openRow = draft ? rows.find((r) => r.folderId === draft.folderId) ?? null : null;
  const owners = ownerOptions(ctx.groups, draft?.ownerGroupId ?? "");
  const ownerName = draft?.ownerGroupId ? (ctx.groups.find((g) => g.id === draft.ownerGroupId)?.name ?? null) : null;

  return (
    <div className="web-features web-admin">
      <div className="web-features-main">
        <AdminTop
          page="Managed spaces"
          status={status ? <span className="web-features-status is-saved" role="status">{status}</span> : undefined}
          action={
            <button type="button" className="web-btn primary-dark" aria-expanded={!!adding} onClick={() => setAdding(adding ? null : { folderId: "" })}>
              {ICON.plus}
              Mark a folder as managed
            </button>
          }
        />
        <h1>Managed spaces</h1>
        <p className="web-features-lede">
          Folders whose content must stay inside the company. This doesn't change who can read them — it changes where their content may go.
        </p>

        {adding && (
          <form
            className="web-admin-card web-admin-body web-admin-row"
            aria-label="Mark a folder as managed"
            onSubmit={(e) => {
              e.preventDefault();
              const f = adding.folderId;
              if (!f) return setError("Pick a folder.");
              void run(() => api.putManagedFolder(orgId, f, { ownerGroupId: null, allowedModels: null, allowedTools: null }), "Saved · folder is now managed");
            }}
          >
            <label htmlFor="managed-add">Folder</label>
            <select id="managed-add" value={adding.folderId} onChange={(e) => setAdding({ folderId: e.target.value })}>
              <option value="">Pick a folder…</option>
              {markable.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
            <button type="submit" className="web-btn primary-dark" disabled={busy}>
              Mark as managed
            </button>
            <button type="button" className="web-btn" onClick={() => setAdding(null)}>
              Cancel
            </button>
            <span className="web-features-muted">It follows the egress allowlist until you narrow it.</span>
          </form>
        )}
        {error && !draft && (
          <p className="web-features-error" role="alert">
            {error}
          </p>
        )}

        <section className="web-admin-card" aria-label="What a managed space means">
          <div className="web-admin-body web-admin-rules">
            {MANAGED_RULES.map((r) => (
              <div key={r.key} className="web-admin-rule">
                <span className="web-admin-ic">{RULE_ICON[r.key]}</span>
                <div>
                  <b>{r.title}</b>
                  <div className="web-features-muted">{r.body}</div>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="web-admin-card web-admin-tablecard">
          {rows.length === 0 ? (
            <p className="web-admin-body web-features-muted">No folder is managed yet. Mark one to keep its content inside the company.</p>
          ) : (
            <table className="web-admin-table web-admin-managed">
              <thead>
                <tr>
                  <th scope="col">Folder</th>
                  <th scope="col">Owning department</th>
                  <th scope="col">Notes</th>
                  <th scope="col">Models allowed here</th>
                  <th scope="col">Tools allowed here</th>
                  <th scope="col">
                    <span className="web-sr-only">Edit</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.folderId}>
                    <td>
                      <span className="web-admin-row web-admin-nowrap">
                        <span className="web-admin-ic">{ICON.folderLock}</span>
                        <b className="web-admin-strong">{r.label}</b>
                      </span>
                      {r.within && <div className="web-features-muted web-admin-sub">Inside {r.within}, which narrows it too</div>}
                    </td>
                    <td data-label="Owning department">
                      {r.owner ? (
                        <span className="web-admin-chip">
                          <span className="web-features-dot" style={{ background: colorForUser(r.owner.id) }} aria-hidden="true" />
                          {r.owner.name}
                        </span>
                      ) : (
                        <span className="web-features-muted">None</span>
                      )}
                    </td>
                    <td data-label="Notes" className="web-features-muted">{r.notes}</td>
                    <td data-label="Models allowed here">
                      <AllowedCell allowed={r.models} kind="models" />
                    </td>
                    <td data-label="Tools allowed here">
                      <AllowedCell allowed={r.tools} kind="tools" />
                    </td>
                    <td className="web-admin-actions">
                      <button
                        type="button"
                        className="web-btn is-sm"
                        aria-label={`Edit ${r.label}`}
                        onClick={() => {
                          const m = ctx.managed.find((x) => x.folderId === r.folderId);
                          if (m) {
                            setError(null);
                            setConfirmStop(false);
                            setDraft(draftFor(m, ctx.allowlist));
                          }
                        }}
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <div className="web-admin-row web-admin-foot">
          <span className="web-features-muted">A space can only narrow the workspace's allowlist, never widen it.</span>
          <span className="web-admin-sp" />
          <span className="web-features-muted">{refusals ?? "No refusals this week"} ·</span>
          <button type="button" className="web-admin-link" onClick={onOpenLog}>
            View log
          </button>
        </div>
      </div>

      {draft && open && openRow && (
        <Drawer
          title={openRow.label}
          icon={ICON.folderLock}
          badge={<span className="web-admin-pill is-amber">Managed</span>}
          onClose={closeDrawer}
          footer={
            confirmStop ? (
              <>
                <span className="web-admin-stop-note" role="alert">
                  Public links, sharing outside its department, exports and unapproved AI will be allowed here again.
                </span>
                <button type="button" className="web-btn" disabled={busy} onClick={() => setConfirmStop(false)}>
                  Keep managing
                </button>
                <button
                  type="button"
                  className="web-btn web-admin-danger"
                  disabled={busy}
                  onClick={() => void run(() => api.deleteManagedFolder(orgId, draft.folderId), `Saved · ${openRow.label} is no longer managed`)}
                >
                  {busy ? "Saving…" : "Yes, stop managing"}
                </button>
              </>
            ) : (
              <>
                <button type="button" className="web-btn web-admin-danger web-admin-foot-start" disabled={busy} onClick={() => setConfirmStop(true)}>
                  Stop managing
                </button>
                <button type="button" className="web-btn" disabled={busy} onClick={closeDrawer}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="web-btn primary-dark"
                  disabled={busy}
                  onClick={() => void run(() => api.putManagedFolder(orgId, draft.folderId, draftBody(draft, ctx.allowlist)), `Saved · ${openRow.label}`)}
                >
                  {busy ? "Saving…" : "Save"}
                </button>
              </>
            )
          }
        >
          <label className="web-admin-label" htmlFor="managed-owner">
            Owning department
          </label>
          <select id="managed-owner" className="web-admin-wide" value={draft.ownerGroupId} onChange={(e) => setDraft({ ...draft, ownerGroupId: e.target.value })}>
            {owners.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <p className="web-admin-hint web-features-muted">{ownerNote(ownerName)}</p>

          <div className="web-admin-label">Models allowed here</div>
          {ctx.allowlist.models.length === 0 ? (
            <p className="web-features-muted">
              No model is on the egress allowlist, so AI can't read this folder.{" "}
              <button type="button" className="web-admin-link" onClick={onOpenAllowlist}>
                Add one
              </button>
            </p>
          ) : (
            <ul className="web-admin-switches">
              {ctx.allowlist.models.map((m) => (
                <li key={m}>
                  <Switch
                    on={draft.models.includes(m) && !blockedModels.has(m)}
                    disabled={blockedModels.has(m)}
                    label={`Allow ${m} here`}
                    onChange={(on) => setDraft({ ...draft, models: toggle(draft.models, m, on) })}
                  />
                  <code>{m}</code>
                  <span className="web-features-muted">{blockedModels.has(m) ? `Not allowed in ${blockedModels.get(m)}` : usedByText(used.models.get(m))}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="web-admin-hint web-features-muted">Only models already on the egress allowlist are listed.</p>

          <div className="web-admin-label">Tools allowed here</div>
          {ctx.allowlist.tools.length === 0 ? (
            <p className="web-features-muted">No tool is on the egress allowlist.</p>
          ) : (
            <ul className="web-admin-switches">
              {ctx.allowlist.tools.map((t) => (
                <li key={t}>
                  <Switch
                    on={draft.tools.includes(t) && !blockedTools.has(t)}
                    disabled={blockedTools.has(t)}
                    label={`Allow ${t} here`}
                    onChange={(on) => setDraft({ ...draft, tools: toggle(draft.tools, t, on) })}
                  />
                  <code>{t}</code>
                  <span className="web-features-muted">{blockedTools.has(t) ? `Not allowed in ${blockedTools.get(t)}` : usedByText(used.tools.get(t))}</span>
                </li>
              ))}
            </ul>
          )}
          {error && (
            <p className="web-features-error" role="alert">
              {error}
            </p>
          )}
        </Drawer>
      )}
    </div>
  );
}
