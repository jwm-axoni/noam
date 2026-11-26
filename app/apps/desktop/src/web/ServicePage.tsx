import { useCallback, useEffect, useMemo, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { MintedServiceToken } from "../lib/egressTypes";
import { textOn } from "../lib/presence/color";
import { AdminTop, OnceToken } from "./AdminBits";
import { loadEgressContext, type EgressContext } from "./egressData";
import { displayPath } from "./managedModel";
import {
  identityRows,
  mintError,
  mintedNotice,
  modelHint,
  newIdentityError,
  pickIdentity,
  reachHint,
  serviceErrorText,
  tokenRows,
  type NewIdentityDraft,
} from "./serviceModel";
import { ICON } from "./WebChrome";

// Vault settings → Service identities (picked option A: one page per item).
// The agents table, the open agent's tokens with Create token (its plaintext
// is shown ONCE, held only in this page's state) and Revoke, Revoke identity,
// and a New service identity form. Every decision is in `serviceModel.ts`.

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; ctx: EgressContext };

const EMPTY_DRAFT: NewIdentityDraft = { name: "", maxPermission: "view", groupId: "", folderIds: [] };

function Badge({ name, color, size }: { name: string; color: string; size: number }) {
  return (
    <span
      className="web-admin-avatar"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4), background: color, color: textOn(color) }}
    >
      {name}
    </span>
  );
}

export function ServicePage({ api, orgId, vaultIds }: { api: ApiClient; orgId: string; vaultIds: readonly string[] }) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [openId, setOpenId] = useState<string | null>(null);
  const [minted, setMinted] = useState<(MintedServiceToken & { identityId: string }) | null>(null);
  const [mint, setMint] = useState<{ model: string; tool: string } | null>(null);
  const [creating, setCreating] = useState<NewIdentityDraft | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const vaultKey = vaultIds.join(",");
  const now = useMemo(() => Date.now(), [load]);

  const reload = useCallback(async () => {
    setLoad({ status: "ready", ctx: await loadEgressContext(api, orgId, vaultKey.split(",").filter(Boolean)) });
  }, [api, orgId, vaultKey]);

  useEffect(() => {
    let cancelled = false;
    reload().catch((e) => !cancelled && setLoad({ status: "error", message: serviceErrorText(e) }));
    return () => {
      cancelled = true;
    };
  }, [reload]);

  const ctx = load.status === "ready" ? load.ctx : null;
  const folderPaths = useMemo(() => new Map((ctx?.trees ?? []).flatMap((t) => t.folders.map((f) => [f.id, f.path] as const))), [ctx]);
  const rows = useMemo(() => (ctx ? identityRows(ctx.identities, ctx.tokens, ctx.groups, folderPaths, now, ctx.grants) : []), [ctx, folderPaths, now]);
  const colors = useMemo(() => new Map((ctx?.participants ?? []).map((p) => [p.id, p.color])), [ctx]);
  const selected = pickIdentity(rows, openId);
  const row = rows.find((r) => r.id === selected) ?? null;
  const tokens = ctx && row ? tokenRows(ctx.tokens.get(row.id) ?? [], now) : [];

  const act = async (what: () => Promise<void>) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await what();
      await reload();
      return true;
    } catch (e) {
      setError(serviceErrorText(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ctx) return null;
  const colorOf = (participantId: string) => colors.get(participantId) ?? "#047e67";
  const folderChoices = ctx.trees
    .flatMap((t) => t.folders.map((f) => ({ id: f.id, label: displayPath(f.path) })))
    .sort((a, b) => a.label.localeCompare(b.label));
  const createErr = creating ? newIdentityError(creating, ctx.participants.filter((p) => p.kind === "agent").map((p) => p.displayName)) : null;
  const mintErr = mint ? mintError(mint.model, mint.tool) : null;

  return (
    <div className="web-features web-admin">
      <div className="web-features-main">
        <AdminTop
          page="Service identities"
          action={
            <button type="button" className="web-btn primary-dark" aria-expanded={!!creating} onClick={() => setCreating(creating ? null : EMPTY_DRAFT)}>
              {ICON.plus}
              New service identity
            </button>
          }
        />
        <h1>Service identities</h1>
        <p className="web-features-lede">
          Agents that work for the company rather than for one person. Each has its own tokens, reaches only the folders you give it and what it is given in a page's Access
          panel, and shows up by name in history.
        </p>

        {creating && (
          <form
            className="web-admin-card"
            aria-label="New service identity"
            onSubmit={(e) => {
              e.preventDefault();
              if (createErr) return setError(createErr);
              void act(async () => {
                const made = await api.createServiceIdentity(orgId, {
                  name: creating.name.trim(),
                  maxPermission: creating.maxPermission,
                  groupId: creating.groupId || null,
                  folderIds: creating.folderIds,
                });
                setCreating(null);
                setOpenId(made.id);
              });
            }}
          >
            <div className="web-admin-head">
              <h2>New service identity</h2>
            </div>
            <div className="web-admin-form">
              <div className="web-admin-lab">
                <label htmlFor="svc-name">
                  <b>Name</b>
                </label>
                <small>Shown in history and on the notes it writes.</small>
              </div>
              <div>
                <input id="svc-name" className="web-admin-input" value={creating.name} maxLength={200} onChange={(e) => setCreating({ ...creating, name: e.target.value })} />
              </div>
              <div className="web-admin-lab">
                <label htmlFor="svc-max">
                  <b>At most</b>
                </label>
                <small>Caps everything it is given.</small>
              </div>
              <div>
                <select id="svc-max" value={creating.maxPermission} onChange={(e) => setCreating({ ...creating, maxPermission: e.target.value === "edit" ? "edit" : "view" })}>
                  <option value="view">View</option>
                  <option value="edit">Edit</option>
                </select>
              </div>
              <div className="web-admin-lab">
                <label htmlFor="svc-group">
                  <b>Acts as a member of</b>
                </label>
                <small>It gets what that group or department can open.</small>
              </div>
              <div>
                <select id="svc-group" value={creating.groupId} onChange={(e) => setCreating({ ...creating, groupId: e.target.value })}>
                  <option value="">No group</option>
                  {[...ctx.groups]
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                </select>
              </div>
              <div className="web-admin-lab">
                <b>Folders it can reach</b>
                <small>Never anyone's My notes.</small>
              </div>
              <div>
                <select
                  aria-label="Add a folder it can reach"
                  value=""
                  onChange={(e) => {
                    const id = e.target.value;
                    if (id && !creating.folderIds.includes(id)) setCreating({ ...creating, folderIds: [...creating.folderIds, id] });
                  }}
                >
                  <option value="">Add a folder…</option>
                  {folderChoices
                    .filter((f) => !creating.folderIds.includes(f.id))
                    .map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                </select>
                <div className="web-admin-chips web-admin-hint">
                  {creating.folderIds.map((id) => (
                    <span key={id} className="web-admin-chip">
                      {ICON.folder}
                      {displayPath(folderPaths.get(id) ?? id)}
                      <button
                        type="button"
                        className="web-admin-x"
                        aria-label={`Remove ${displayPath(folderPaths.get(id) ?? id)}`}
                        onClick={() => setCreating({ ...creating, folderIds: creating.folderIds.filter((f) => f !== id) })}
                      >
                        {ICON.close}
                      </button>
                    </span>
                  ))}
                </div>
                {reachHint(creating) && <small className="web-features-muted">{reachHint(creating)}</small>}
              </div>
            </div>
            <div className="web-admin-body web-admin-row">
              <button type="submit" className="web-btn primary-dark" disabled={busy}>
                Create
              </button>
              <button type="button" className="web-btn" onClick={() => setCreating(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
        {error && (
          <p className="web-features-error" role="alert">
            {error}
          </p>
        )}

        <section className="web-admin-card web-admin-tablecard">
          {rows.length === 0 ? (
            <p className="web-admin-body web-features-muted">No service identities yet.</p>
          ) : (
            <table className="web-admin-table web-admin-agents">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Model and tools</th>
                  <th scope="col">Can reach</th>
                  <th scope="col">At most</th>
                  <th scope="col">Tokens</th>
                  <th scope="col">Last used</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={r.id === selected ? "is-sel" : ""}>
                    <td>
                      <button
                        type="button"
                        className="web-admin-who web-admin-rowbtn"
                        aria-current={r.id === selected ? "true" : undefined}
                        onClick={() => {
                          setOpenId(r.id);
                          setMint(null);
                          setConfirm(null);
                        }}
                      >
                        <Badge name={r.initials} color={colorOf(r.participantId)} size={28} />
                        <span>
                          <b>{r.name}</b>
                        </span>
                      </button>
                    </td>
                    <td data-label="Model and tools">
                      <span className="web-admin-chips">
                        {r.models.map((m) => (
                          <span key={m} className="web-admin-chip">
                            <code>{m}</code>
                          </span>
                        ))}
                        {r.tools.map((t) => (
                          <span key={t} className="web-admin-chip">
                            <code>{t}</code>
                          </span>
                        ))}
                        {r.models.length === 0 && <span className="web-features-muted">No tokens</span>}
                      </span>
                    </td>
                    <td data-label="Can reach">
                      <span className="web-admin-chips">
                        {r.reach.map((c) => (
                          <span key={c.key} className="web-admin-chip" title={c.access}>
                            {c.kind === "group" ? ICON.users : c.kind === "note" ? ICON.file : c.kind === "vault" ? ICON.globe : ICON.folder}
                            {c.label}
                            {c.access && <span className="web-sr-only"> ({c.access})</span>}
                          </span>
                        ))}
                        {r.reachIncomplete && <span className="web-features-muted">Couldn't load its Access grants</span>}
                        {r.reach.length === 0 && !r.reachIncomplete && <span className="web-features-muted">Nothing yet</span>}
                      </span>
                    </td>
                    <td data-label="At most">
                      <span className={`web-admin-pill ${r.atMost === "Edit" ? "is-violet" : "is-blue"}`}>{r.atMost}</span>
                    </td>
                    <td data-label="Tokens" className="web-features-muted">{r.tokens}</td>
                    <td data-label="Last used" className="web-features-muted">{r.lastUsed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        {row && (
          <section className="web-admin-card" aria-labelledby="svc-tokens">
            <div className="web-admin-head is-plain">
              <Badge name={row.initials} color={colorOf(row.participantId)} size={24} />
              <h2 id="svc-tokens">{row.name} · tokens</h2>
              <span className="web-admin-sp" />
              <button type="button" className="web-btn" aria-expanded={!!mint} onClick={() => setMint(mint ? null : { model: ctx.allowlist.models[0] ?? "", tool: "" })}>
                {ICON.key}
                Create token
              </button>
              {confirm === `identity:${row.id}` ? (
                <>
                  <button
                    type="button"
                    className="web-btn web-admin-danger"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await api.revokeServiceIdentity(orgId, row.id);
                        setConfirm(null);
                        setMinted(null);
                        setOpenId(null);
                      })
                    }
                  >
                    Yes, revoke {row.name}
                  </button>
                  <button type="button" className="web-btn" onClick={() => setConfirm(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <button type="button" className="web-btn web-admin-danger" onClick={() => setConfirm(`identity:${row.id}`)}>
                  Revoke identity
                </button>
              )}
            </div>
            {confirm === `identity:${row.id}` && (
              <p className="web-admin-body web-features-muted">Every token stops working at once and {row.name} leaves the workspace. This can't be undone.</p>
            )}
            {(mint || (minted && minted.identityId === row.id)) && (
              <div className="web-admin-body">
                {minted && minted.identityId === row.id && (
                  <OnceToken token={minted.token} onDone={() => setMinted(null)}>
                    Declared model: <code>{mintedNotice(minted).declared}</code> · Paste it into the agent's settings as its connection token.
                  </OnceToken>
                )}
                {mint && (
                  <form
                    className="web-admin-row"
                    aria-label="Create token"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (mintErr) return setError(mintErr);
                      void act(async () => {
                        const made = await api.mintServiceToken(orgId, row.id, { model: mint.model.trim(), tool: mint.tool.trim() || null });
                        setMinted({ ...made, identityId: row.id });
                        setMint(null);
                      });
                    }}
                  >
                    <input
                      className="web-admin-input"
                      aria-label="Model it sends content to"
                      placeholder="Model"
                      list="svc-models"
                      value={mint.model}
                      onChange={(e) => setMint({ ...mint, model: e.target.value })}
                    />
                    <datalist id="svc-models">
                      {ctx.allowlist.models.map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                    <input
                      className="web-admin-input"
                      aria-label="Tool it uses (optional)"
                      placeholder="Tool (optional)"
                      list="svc-tools"
                      value={mint.tool}
                      onChange={(e) => setMint({ ...mint, tool: e.target.value })}
                    />
                    <datalist id="svc-tools">
                      {ctx.allowlist.tools.map((t) => (
                        <option key={t} value={t} />
                      ))}
                    </datalist>
                    <button type="submit" className="web-btn primary-dark" disabled={busy}>
                      Create
                    </button>
                    <button type="button" className="web-btn" onClick={() => setMint(null)}>
                      Cancel
                    </button>
                    {modelHint(mint.model, ctx.allowlist.models) && <small className="web-features-muted">{modelHint(mint.model, ctx.allowlist.models)}</small>}
                  </form>
                )}
              </div>
            )}
            {tokens.length === 0 ? (
              <p className="web-admin-body web-features-muted">No live tokens. Create one to connect the agent.</p>
            ) : (
              <table className="web-admin-table web-admin-tokens">
                <thead>
                  <tr>
                    <th scope="col">Token</th>
                    <th scope="col">Model</th>
                    <th scope="col">Tool</th>
                    <th scope="col">Created</th>
                    <th scope="col">Last used</th>
                    <th scope="col">
                      <span className="web-sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <code>{t.label}</code>
                      </td>
                      <td data-label="Model">
                        <code>{t.model}</code>
                      </td>
                      <td data-label="Tool" className="web-features-muted">{t.tool}</td>
                      <td data-label="Created" className="web-features-muted">{t.created}</td>
                      <td data-label="Last used" className="web-features-muted">{t.lastUsed}</td>
                      <td className="web-admin-actions">
                        {confirm === t.id ? (
                          <>
                            <button
                              type="button"
                              className="web-btn is-sm web-admin-danger"
                              disabled={busy}
                              onClick={() =>
                                void act(async () => {
                                  await api.revokeServiceToken(orgId, row.id, t.id);
                                  setConfirm(null);
                                })
                              }
                            >
                              Yes, revoke
                            </button>
                            <button type="button" className="web-btn is-sm" onClick={() => setConfirm(null)}>
                              Keep
                            </button>
                          </>
                        ) : (
                          <button type="button" className="web-btn is-sm web-admin-danger" aria-label={`Revoke ${t.label}`} onClick={() => setConfirm(t.id)}>
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}
        <p className="web-admin-row web-features-muted">
          <span className="web-admin-ic">{ICON.info}</span>
          Can reach includes what an agent is given in a page's Access panel. An agent never reaches anyone's My notes, and a token whose model isn't approved can't touch managed spaces.
        </p>
      </div>
    </div>
  );
}
