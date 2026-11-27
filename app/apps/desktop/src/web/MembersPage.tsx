import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient, AuthMethods, Invitation, Member, SignedInMember } from "../lib/api";
import type { OrgGroup } from "../lib/featureTypes";
import { buildInviteLink } from "../lib/inviteLink";
import { colorForUser, textOn } from "../lib/presence/color";
import { ICON } from "./WebChrome";
import { useWebHost } from "./host";
import {
  departmentOptions,
  filterRows,
  initials,
  INVITE_ROLES,
  inviteErrorText,
  inviteFieldError,
  inviteSummary,
  invitationRows,
  memberErrorText,
  memberRows,
  parseInviteEmails,
  roleLabel,
  type InviteOutcome,
  type MemberRow,
  type RoleFilter,
} from "./membersModel";

// Vault settings → Members (picked option A). Invite by email, the join code,
// then the people (role, department, last active) and pending invitations.
// Every decision is in `membersModel.ts`.

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      members: Member[];
      groups: OrgGroup[];
      invitations: Invitation[];
      sessions: SignedInMember[] | null;
      methods: AuthMethods;
    };

export function Initials({ id, name, size = 28 }: { id: string; name: string; size?: number }) {
  const bg = colorForUser(id);
  return (
    <span
      className="web-admin-avatar"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4), background: bg, color: textOn(bg) }}
    >
      {initials(name)}
    </span>
  );
}

export function MembersPage({
  api,
  orgId,
  vaultName,
  selfId,
  callerRole,
}: {
  api: ApiClient;
  orgId: string;
  vaultName: string;
  selfId: string;
  callerRole: string;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const webHost = useWebHost();
  const [tab, setTab] = useState<"members" | "invitations">("members");
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<RoleFilter>("all");
  const [dept, setDept] = useState("all");
  const [menu, setMenu] = useState<{ userId: string; confirmRemove: boolean } | null>(null);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "idle" | "error" | "saved"; text: string }>({ kind: "idle", text: "" });
  const [invite, setInvite] = useState({ text: "", role: "member" as "member" | "admin", error: null as string | null, busy: false });
  const [outcomes, setOutcomes] = useState<InviteOutcome[]>([]);
  const [code, setCode] = useState<{ value: string | null; error: string | null; copied: boolean }>({ value: null, error: null, copied: false });
  const inviteRef = useRef<HTMLInputElement>(null);
  const now = useMemo(() => Date.now(), [load]);

  const reload = useCallback(async () => {
    const [members, groups, invitations, sessions, methods] = await Promise.all([
      api.listMembers(orgId),
      api.listOrgGroups(orgId),
      api.listInvitations(orgId),
      api.listSignedInMembers(orgId).catch(() => null),
      api.getAuthMethods(),
    ]);
    setLoad({ status: "ready", members, groups, invitations, sessions, methods });
  }, [api, orgId]);

  useEffect(() => {
    let cancelled = false;
    reload().catch((e) => !cancelled && setLoad({ status: "error", message: memberErrorText(e) }));
    // Read by the vault's id: switching the session's active vault first raced
    // with every other tab and request that reads the active vault.
    api
      .getOrgJoinCode(orgId)
      .then(
        (value) => !cancelled && setCode({ value, error: null, copied: false }),
        (e) => !cancelled && setCode({ value: null, error: memberErrorText(e), copied: false }),
      );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, reload]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest?.(".web-admin-menu, .web-admin-menu-btn")) setMenu(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [menu]);

  const ready = load.status === "ready" ? load : null;
  const rows = useMemo(
    () => (ready ? memberRows({ members: ready.members, groups: ready.groups, sessions: ready.sessions, selfId, callerRole, now }) : []),
    [ready, selfId, callerRole, now],
  );
  const shown = useMemo(() => filterRows(rows, query, role, dept), [rows, query, role, dept]);
  const pending = useMemo(() => (ready ? invitationRows(ready.invitations, now) : []), [ready, now]);

  const changeRole = async (row: MemberRow, next: "member" | "admin") => {
    if (next === row.role || rowBusy) return;
    setRowBusy(row.userId);
    setMenu(null);
    try {
      await api.updateMemberRole(orgId, row.userId, next);
      await reload();
      setStatus({ kind: "saved", text: `${row.name} is now ${next === "admin" ? "an admin" : "a member"}.` });
    } catch (e) {
      setStatus({ kind: "error", text: memberErrorText(e) });
    } finally {
      setRowBusy(null);
    }
  };

  const remove = async (row: MemberRow) => {
    if (rowBusy) return;
    setRowBusy(row.userId);
    setMenu(null);
    try {
      await api.removeMember(orgId, row.userId);
      await reload();
      setStatus({ kind: "saved", text: `${row.name} was removed from ${vaultName}.` });
    } catch (e) {
      setStatus({ kind: "error", text: memberErrorText(e) });
    } finally {
      setRowBusy(null);
    }
  };

  const send = async () => {
    if (!ready || invite.busy) return;
    const error = inviteFieldError(invite.text, rows.map((r) => r.email));
    if (error) return setInvite({ ...invite, error });
    setInvite({ ...invite, busy: true, error: null });
    const results: InviteOutcome[] = [];
    for (const email of parseInviteEmails(invite.text).emails) {
      try {
        const inv = await api.inviteMember({ email, role: invite.role, organizationId: orgId });
        let emailed = false;
        if (ready.methods.invitationEmail) {
          emailed = await api.sendInvitationEmail(inv.id).then(
            () => true,
            () => false,
          );
        }
        results.push({ email, ok: true, emailed, link: emailed ? null : buildInviteLink(webHost.publicOrigin(), inv.id) });
      } catch (e) {
        results.push({ email, ok: false, emailed: false, link: null, error: inviteErrorText(e) });
      }
    }
    setOutcomes(results);
    setInvite((prev) => ({ ...prev, text: results.every((r) => r.ok) ? "" : prev.text, busy: false }));
    await reload().catch(() => {});
  };

  const cancelInvitation = async (id: string) => {
    if (rowBusy) return;
    setRowBusy(id);
    try {
      await api.cancelInvitation(id);
      await reload();
    } catch (e) {
      setStatus({ kind: "error", text: memberErrorText(e) });
    } finally {
      setRowBusy(null);
    }
  };

  const copy = async (text: string, onDone?: () => void) => {
    try {
      await navigator.clipboard.writeText(text);
      onDone?.();
    } catch {
      setStatus({ kind: "error", text: "Couldn't copy. Select the text and copy it yourself." });
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ready) return null;
  const isOwner = callerRole === "owner";

  return (
    <div className="web-features web-admin">
      <div className="web-features-main">
        <div className="web-features-top">
          <nav className="web-features-crumb" aria-label="Breadcrumb">
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Members</span>
          </nav>
          <span className={`web-features-status is-${status.kind}`} role="status">
            {status.text}
          </span>
          <button type="button" className="web-btn primary-dark" onClick={() => inviteRef.current?.focus()}>
            {ICON.plus}
            Invite people
          </button>
        </div>
        <h1>Members</h1>
        <p className="web-features-lede">
          Everyone who can sign in to {vaultName}. Owners and admins manage settings; members just use the workspace.
        </p>

        <div className="web-admin-grid2">
          <section className="web-admin-card" aria-labelledby="members-invite">
            <div className="web-admin-body">
              <h3 id="members-invite">Invite by email</h3>
              <form
                className="web-admin-row web-admin-invite"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
              >
                <input
                  ref={inviteRef}
                  className="web-admin-input"
                  type="text"
                  inputMode="email"
                  aria-label="Email addresses to invite"
                  placeholder="name@example.com, another@example.com"
                  value={invite.text}
                  disabled={invite.busy}
                  onChange={(e) => setInvite({ ...invite, text: e.target.value, error: null })}
                />
                <select
                  aria-label="Role for the invitation"
                  value={invite.role}
                  disabled={invite.busy}
                  onChange={(e) => setInvite({ ...invite, role: e.target.value as "member" | "admin" })}
                >
                  {INVITE_ROLES.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </select>
                <button type="submit" className="web-btn" disabled={invite.busy}>
                  {invite.busy ? "Sending…" : "Send"}
                </button>
              </form>
              {invite.error ? (
                <p className="web-features-error" role="alert">
                  {invite.error}
                </p>
              ) : (
                <p className="web-features-muted web-admin-hint">Invitations expire after 48 hours.</p>
              )}
              {outcomes.length > 0 && (
                <div className="web-admin-outcome" role="status">
                  <p>{inviteSummary(outcomes)}</p>
                  {outcomes
                    .filter((o) => o.ok && o.link)
                    .map((o) => (
                      <div key={o.email} className="web-admin-row web-admin-link-row">
                        <code title={o.link ?? ""}>{o.link}</code>
                        <button type="button" className="web-btn is-sm" onClick={() => void copy(o.link ?? "")}>
                          {ICON.copy}
                          Copy link
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </div>
          </section>
          <section className="web-admin-card" aria-labelledby="members-code">
            <div className="web-admin-body">
              <h3 id="members-code">Join code</h3>
              {code.value ? (
                <div className="web-admin-row">
                  <code className="web-admin-code">{code.value}</code>
                  <button
                    type="button"
                    className="web-btn is-sm"
                    onClick={() => void copy(code.value ?? "", () => setCode((c) => ({ ...c, copied: true })))}
                  >
                    {code.copied ? ICON.check : ICON.copy}
                    {code.copied ? "Copied" : "Copy"}
                  </button>
                </div>
              ) : (
                <p className="web-features-muted">{code.error ?? "Loading…"}</p>
              )}
              <p className="web-features-muted web-admin-hint">Anyone with the code joins as a member.</p>
            </div>
          </section>
        </div>

        <div className="web-admin-tabs" role="tablist" aria-label="People">
          <button type="button" role="tab" aria-selected={tab === "members"} className={tab === "members" ? "is-on" : ""} onClick={() => setTab("members")}>
            Members <span className="n">{rows.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "invitations"}
            className={tab === "invitations" ? "is-on" : ""}
            onClick={() => setTab("invitations")}
          >
            Invitations <span className="n">{pending.length}</span>
          </button>
        </div>

        {tab === "members" ? (
          <>
            <div className="web-admin-row web-admin-filters">
              <label className="web-admin-search">
                {ICON.search}
                <input type="search" placeholder="Search members" aria-label="Search members" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
              <select aria-label="Filter by role" value={role} onChange={(e) => setRole(e.target.value as RoleFilter)}>
                <option value="all">All roles</option>
                <option value="owner">Owner</option>
                <option value="admin">Admin</option>
                <option value="member">Member</option>
              </select>
              <select aria-label="Filter by department" value={dept} onChange={(e) => setDept(e.target.value)}>
                {departmentOptions(ready.groups).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="web-admin-card web-admin-tablecard">
              <table className="web-admin-table web-admin-members">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Role</th>
                    <th scope="col">Department</th>
                    <th scope="col">Last active</th>
                    <th scope="col">
                      <span className="web-sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.userId}>
                      <td>
                        <span className="web-admin-who">
                          <Initials id={r.userId} name={r.name} />
                          <span>
                            <b>
                              {r.name}
                              {r.isSelf && <span className="web-features-muted"> (you)</span>}
                            </b>
                            <small>{r.email}</small>
                          </span>
                        </span>
                      </td>
                      <td data-label="Role">
                        {r.manageable ? (
                          <select
                            className="is-plain"
                            aria-label={`Role of ${r.name}`}
                            value={r.role}
                            disabled={rowBusy !== null}
                            onChange={(e) => void changeRole(r, e.target.value as "member" | "admin")}
                          >
                            {INVITE_ROLES.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="web-features-muted">{roleLabel(r.role)}</span>
                        )}
                      </td>
                      <td data-label="Department">
                        {r.department ? (
                          <span className="web-admin-chip">
                            <span className="web-features-dot" style={{ background: colorForUser(r.department.id) }} aria-hidden="true" />
                            {r.department.name}
                          </span>
                        ) : (
                          <span className="web-features-muted">—</span>
                        )}
                      </td>
                      <td data-label="Last active" className="web-features-muted">
                        {r.lastActive ?? "Not signed in"}
                      </td>
                      <td className="web-admin-actions">
                        {r.manageable && (
                          <span className="web-admin-menu-wrap">
                            <button
                              type="button"
                              className="web-icon-btn web-admin-menu-btn"
                              aria-label={`Actions for ${r.name}`}
                              aria-expanded={menu?.userId === r.userId}
                              disabled={rowBusy !== null}
                              onClick={() => setMenu(menu?.userId === r.userId ? null : { userId: r.userId, confirmRemove: false })}
                            >
                              {ICON.more}
                            </button>
                            {menu?.userId === r.userId && (
                              <div className="web-admin-menu" role="menu">
                                <div className="web-admin-menu-head">
                                  {r.name} · {roleLabel(r.role)}
                                </div>
                                {menu.confirmRemove ? (
                                  <>
                                    <p className="web-admin-menu-text">Remove {r.name}? They lose access to every note at once.</p>
                                    <button type="button" role="menuitem" className="is-danger" onClick={() => void remove(r)}>
                                      Yes, remove
                                    </button>
                                    <button type="button" role="menuitem" onClick={() => setMenu(null)}>
                                      Cancel
                                    </button>
                                  </>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      role="menuitem"
                                      onClick={() => void changeRole(r, r.role === "admin" ? "member" : "admin")}
                                    >
                                      {r.role === "admin" ? "Make member" : "Make admin"}
                                    </button>
                                    <button
                                      type="button"
                                      role="menuitem"
                                      className="is-danger"
                                      onClick={() => setMenu({ userId: r.userId, confirmRemove: true })}
                                    >
                                      Remove from workspace
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={5} className="web-features-muted">
                        Nobody matches.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {!isOwner && <p className="web-features-muted">Only the owner can change an admin's role or remove an admin.</p>}
          </>
        ) : (
          <div className="web-admin-card web-admin-tablecard">
            <table className="web-admin-table">
              <tbody>
                {pending.map((i) => (
                  <tr key={i.id}>
                    <td>
                      <span className="web-admin-who">
                        <Initials id={i.email} name={i.email} />
                        <span>
                          <b>{i.email}</b>
                          <small>{i.expires}</small>
                        </span>
                      </span>
                    </td>
                    <td className="web-features-muted">{i.role}</td>
                    <td className="web-admin-actions">
                      <button
                        type="button"
                        className="web-btn is-sm"
                        onClick={() => void copy(buildInviteLink(webHost.publicOrigin(), i.id) ?? "")}
                      >
                        {ICON.copy}
                        Copy link
                      </button>
                      <button type="button" className="web-btn is-sm" disabled={rowBusy !== null} onClick={() => void cancelInvitation(i.id)}>
                        Cancel
                      </button>
                    </td>
                  </tr>
                ))}
                {pending.length === 0 && (
                  <tr>
                    <td className="web-features-muted">No invitations are waiting.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
