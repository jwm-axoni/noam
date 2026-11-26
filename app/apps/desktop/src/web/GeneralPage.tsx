import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ApiClient, AuthMethods, ScimTokenInfo, TeamAccess } from "../lib/api";
import { ICON } from "./WebChrome";
import {
  ACCESS_CHOICES,
  deleteAllowed,
  generalErrorText,
  modeSavedText,
  overrideLine,
  planModeChange,
  recheckChange,
  signInRows,
  vaultLetter,
  type ModeChange,
  type SignInRow,
} from "./generalModel";

// Vault settings → General (picked option A: one page per item). The vault's
// name and icon (read-only until something stores them), who can open notes
// by default (`/team-access`), the server's sign-in methods (read-only) and
// deleting the vault (owner only). Every decision is in `generalModel.ts`.

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; access: TeamAccess; methods: AuthMethods; tokens: ScimTokenInfo[] | null };

const ROW_ICON: Record<SignInRow["key"], ReactNode> = {
  password: ICON.mail,
  sso: ICON.key,
  google: ICON.globe,
  scim: ICON.source,
};

export function GeneralPage({
  api,
  orgId,
  vaultName,
  isOwner,
  onOpenGroups,
  onDeleted,
}: {
  api: ApiClient;
  orgId: string;
  vaultName: string;
  isOwner: boolean;
  onOpenGroups: () => void;
  onDeleted: () => void;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [status, setStatus] = useState<{ kind: "idle" | "saving" | "saved" | "error"; text: string }>({ kind: "idle", text: "" });
  const [pending, setPending] = useState<Extract<ModeChange, { kind: "confirm" }> | null>(null);
  const [deleting, setDeleting] = useState<{ typed: string; busy: boolean; error: string | null } | null>(null);
  const inFlight = useRef(false);
  const now = useMemo(() => Date.now(), [load]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getTeamAccess(orgId), api.getAuthMethods(), api.listScimTokens(orgId).catch(() => null)]).then(
      ([access, methods, tokens]) => !cancelled && setLoad({ status: "ready", access, methods, tokens }),
      (e) => !cancelled && setLoad({ status: "error", message: generalErrorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);

  const ready = load.status === "ready" ? load : null;

  const apply = async (change: Exclude<ModeChange, { kind: "none" }>) => {
    if (!ready || inFlight.current) return;
    inFlight.current = true;
    setStatus({ kind: "saving", text: "Saving…" });
    // What would be cleared may have changed since the counts were drawn:
    // re-read and re-plan, and ask again rather than clear something unseen.
    const reconfirm = (access: TeamAccess, change: Extract<ModeChange, { kind: "confirm" }>) => {
      setLoad({ ...ready, access });
      setPending(change);
      setStatus({ kind: "idle", text: "" });
    };
    try {
      const fresh = await api.getTeamAccess(orgId);
      const check = recheckChange(change, fresh);
      if (check.kind === "none") {
        setLoad({ ...ready, access: fresh });
        setPending(null);
        setStatus({ kind: "idle", text: "" });
        return;
      }
      if (check.kind === "reconfirm") return reconfirm(fresh, check.change);
      const result = await api.setTeamAccess(orgId, check.change.mode, { clearGroupGrants: check.change.clearGroupGrants });
      // The answer counts what went; the GET is what is there now.
      const access = await api.getTeamAccess(orgId);
      setLoad({ ...ready, access });
      setPending(null);
      setStatus({ kind: "saved", text: modeSavedText(result.mode, result.cleared) });
    } catch (e) {
      const code = ((e as { body?: { error?: unknown } } | null)?.body ?? {}).error;
      if (code === "group_overrides_present") {
        // A group grant landed between the re-read and the save: show its confirm.
        try {
          const access = await api.getTeamAccess(orgId);
          const next = planModeChange(access, change.mode);
          if (next.kind === "confirm") {
            reconfirm(access, next);
            setStatus({ kind: "error", text: generalErrorText(e) });
            return;
          }
        } catch {
          /* fall through to the plain error */
        }
      }
      setStatus({ kind: "error", text: generalErrorText(e) });
    } finally {
      inFlight.current = false;
    }
  };

  const pick = (mode: TeamAccess["mode"]) => {
    if (!ready) return;
    const change = planModeChange(ready.access, mode);
    if (change.kind === "none") return setPending(null);
    if (change.kind === "confirm") return setPending(change);
    void apply(change);
  };

  const remove = async () => {
    if (!deleting || deleting.busy || !deleteAllowed(vaultName, deleting.typed)) return;
    setDeleting({ ...deleting, busy: true, error: null });
    try {
      await api.deleteRemoteVault(orgId);
      onDeleted();
    } catch (e) {
      setDeleting({ ...deleting, busy: false, error: generalErrorText(e) });
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ready) return null;
  const busy = status.kind === "saving";
  const line = overrideLine(ready.access);
  const shown = pending?.mode ?? ready.access.mode;

  return (
    <div className="web-features web-admin">
      <div className="web-features-main">
        <div className="web-features-top">
          <nav className="web-features-crumb" aria-label="Breadcrumb">
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">General</span>
          </nav>
          <span className={`web-features-status is-${status.kind}`} role="status">
            {status.kind === "idle" ? "All changes saved" : status.text}
          </span>
        </div>
        <h1>General</h1>
        <p className="web-features-lede">The basics of {vaultName}: its name, what a new note is open to, and how people sign in.</p>

        <section className="web-admin-card" aria-label="Name and icon">
          <div className="web-admin-form">
            <div className="web-admin-lab">
              <label htmlFor="general-name">
                <b>Workspace name</b>
              </label>
              <small>Shown in the sidebar, on Home and in invitations.</small>
            </div>
            <div>
              <input id="general-name" className="web-admin-input" value={vaultName} readOnly aria-describedby="general-name-note" />
              <small id="general-name-note" className="web-features-muted">
                Renaming a workspace isn't available yet.
              </small>
            </div>
            <div className="web-admin-lab">
              <b>Icon</b>
              <small>A letter on a colour. Used where there's no room for the name.</small>
            </div>
            <div className="web-admin-row">
              <span className="web-vault-mono web-admin-mono" aria-label={`Icon: ${vaultLetter(vaultName)}`}>
                {vaultLetter(vaultName)}
              </span>
              <small className="web-features-muted">The first letter of the name. Picking a colour or letter isn't available yet.</small>
            </div>
          </div>
        </section>

        <section className="web-admin-card" aria-labelledby="general-access">
          <div className="web-admin-head">
            <h2 id="general-access">Who can open notes by default</h2>
            <span className="web-features-muted">Applies to the entire workspace. Folders and notes can still differ.</span>
          </div>
          <div className="web-admin-body">
            <div className="web-admin-radios" role="radiogroup" aria-labelledby="general-access">
              {ACCESS_CHOICES.map((c) => (
                <button
                  key={c.mode}
                  type="button"
                  role="radio"
                  aria-checked={shown === c.mode}
                  className={`web-admin-radio${shown === c.mode ? " is-on" : ""}`}
                  disabled={busy}
                  onClick={() => pick(c.mode)}
                >
                  <b>
                    <span className="web-admin-o" aria-hidden="true" />
                    {c.label}
                  </b>
                  <span>{c.body}</span>
                </button>
              ))}
            </div>
            {pending ? (
              <div className="web-admin-confirm" role="alertdialog" aria-labelledby="general-confirm-title">
                <b id="general-confirm-title">{pending.title}</b>
                <p>{pending.body}</p>
                <div className="web-admin-row">
                  <button type="button" className="web-btn primary-dark" disabled={busy} onClick={() => void apply(pending)}>
                    {pending.action}
                  </button>
                  <button type="button" className="web-btn" disabled={busy} onClick={() => setPending(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              line && <p className="web-admin-note">{line}</p>
            )}
          </div>
        </section>

        <section className="web-admin-card" aria-labelledby="general-signin">
          <div className="web-admin-head">
            <h2 id="general-signin">Sign-in methods</h2>
            <span className="web-admin-pill is-outline">Read-only</span>
            <span className="web-features-muted">Set by whoever runs this server, in its settings file.</span>
          </div>
          <table className="web-admin-table web-admin-signin">
            <tbody>
              {signInRows(ready.methods, ready.tokens, now).map((r) => (
                <tr key={r.key}>
                  <th scope="row">
                    <span className="web-admin-row">
                      <span className="web-admin-ic">{ROW_ICON[r.key]}</span>
                      {r.label}
                    </span>
                  </th>
                  <td>
                    <span className={`web-admin-pill is-${r.tone}`}>{r.state}</span>
                  </td>
                  <td className="web-features-muted">
                    {r.detail}
                    {r.linksToGroups && (
                      <>
                        {" · "}
                        <button type="button" className="web-admin-link" onClick={onOpenGroups}>
                          Manage in Groups &amp; departments
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="web-admin-card is-danger" aria-labelledby="general-delete">
          <div className="web-admin-head">
            <h2 id="general-delete">Delete workspace</h2>
          </div>
          <div className="web-admin-body">
            <div className="web-admin-row web-admin-danger-row">
              <span className="web-features-muted">
                Deletes every note, folder and attachment for everyone. A subscription is cancelled at the end of the billing period first.
              </span>
              {isOwner ? (
                !deleting && (
                  <button type="button" className="web-btn web-admin-danger" onClick={() => setDeleting({ typed: "", busy: false, error: null })}>
                    Delete {vaultName}…
                  </button>
                )
              ) : (
                <span className="web-features-muted">Only the workspace owner can delete it.</span>
              )}
            </div>
            {isOwner && deleting && (
              <form
                className="web-admin-confirm is-danger"
                onSubmit={(e) => {
                  e.preventDefault();
                  void remove();
                }}
              >
                <label htmlFor="general-delete-name">
                  Type <b>{vaultName}</b> to delete it for everyone. This can't be undone.
                </label>
                <input
                  id="general-delete-name"
                  className="web-admin-input"
                  autoComplete="off"
                  value={deleting.typed}
                  onChange={(e) => setDeleting({ ...deleting, typed: e.target.value, error: null })}
                />
                {deleting.error && (
                  <p className="web-features-error" role="alert">
                    {deleting.error}
                  </p>
                )}
                <div className="web-admin-row">
                  <button type="submit" className="web-btn web-admin-danger" disabled={deleting.busy || !deleteAllowed(vaultName, deleting.typed)}>
                    {deleting.busy ? "Deleting…" : "Delete forever"}
                  </button>
                  <button type="button" className="web-btn" disabled={deleting.busy} onClick={() => setDeleting(null)}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
