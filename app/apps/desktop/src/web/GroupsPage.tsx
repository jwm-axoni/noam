import { useEffect, useMemo, useState } from "react";
import type { ApiClient, GroupAccessOverride, Member, ScimTokenInfo } from "../lib/api";
import type { OrgGroup } from "../lib/featureTypes";
import { colorForUser } from "../lib/presence/color";
import { Initials } from "./MembersPage";
import { ICON } from "./WebChrome";
import {
  accessChips,
  addSteward,
  chipsShown,
  groupDetail,
  groupLists,
  nameIndex,
  peopleById,
  pickGroup,
  possessive,
  removeSteward,
  stewardErrorText,
  syncBanner,
  type NameIndex,
} from "./groupsModel";

// Vault settings → Groups & departments (picked option A: the list beside the
// open group; below 700 px the list and the group are two steps, as in the
// phone mockup). Groups and departments come from the identity provider over
// SCIM, so membership is read-only here; a department's stewards are edited
// through `PUT …/groups/:id/stewards`. Every decision is in `groupsModel.ts`.

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      groups: OrgGroup[];
      members: Member[];
      overrides: GroupAccessOverride[];
      names: NameIndex;
      tokens: ScimTokenInfo[] | null;
    };

export function GroupsPage({
  api,
  orgId,
  vaultIds,
  routeGroupId,
  onOpenGroup,
}: {
  api: ApiClient;
  orgId: string;
  vaultIds: readonly string[];
  routeGroupId: string | null;
  onOpenGroup: (groupId: string | null) => void;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useMemo(() => Date.now(), [load]);
  const vaultKey = vaultIds.join(",");

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.listOrgGroups(orgId),
      api.listMembers(orgId),
      api.getTeamAccess(orgId),
      Promise.all(vaultKey.split(",").filter(Boolean).map((id) => api.listAccessTree(id).catch(() => ({ folders: [], notes: [] })))),
      api.listScimTokens(orgId).catch(() => null),
    ]).then(
      ([groups, members, access, trees, tokens]) =>
        !cancelled &&
        setLoad({ status: "ready", groups, members, overrides: access.groupOverrides ?? [], names: nameIndex(trees), tokens }),
      (e) => !cancelled && setLoad({ status: "error", message: stewardErrorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, vaultKey]);

  const ready = load.status === "ready" ? load : null;
  const lists = useMemo(() => groupLists(ready?.groups ?? []), [ready]);
  const people = useMemo(() => peopleById(ready?.members ?? []), [ready]);
  const openId = ready ? pickGroup(ready.groups, routeGroupId) : null;
  const group = ready?.groups.find((g) => g.id === openId) ?? null;
  const detail = group ? groupDetail(group, people) : null;
  const chips = group && ready ? chipsShown(accessChips(group.id, ready.overrides, ready.names)) : { shown: [], more: 0 };

  useEffect(() => {
    setPicker(false);
    setError(null);
  }, [openId]);

  const saveStewards = async (userIds: string[]) => {
    if (!ready || !group || saving) return;
    setSaving(true);
    setError(null);
    try {
      const stewards = await api.setGroupStewards(orgId, group.id, userIds);
      setLoad({ ...ready, groups: ready.groups.map((g) => (g.id === group.id ? { ...g, stewards } : g)) });
      setPicker(false);
    } catch (e) {
      setError(stewardErrorText(e));
    } finally {
      setSaving(false);
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ready) return null;
  const banner = syncBanner(ready.groups, ready.tokens, now);
  const listRow = (r: { id: string; name: string; count: string }) => (
    <li key={r.id}>
      <button
        type="button"
        className={`web-admin-list-item${r.id === openId ? " is-sel" : ""}`}
        aria-current={r.id === openId ? "true" : undefined}
        onClick={() => onOpenGroup(r.id)}
      >
        <span className="web-features-dot" style={{ background: colorForUser(r.id) }} aria-hidden="true" />
        <span className="web-admin-list-name">{r.name}</span>
        <span className="n">{r.count}</span>
      </button>
    </li>
  );

  return (
    <div className={`web-features web-admin web-groups${routeGroupId ? " has-open" : ""}`}>
      <div className="web-features-main">
        <div className="web-features-top web-groups-top">
          <nav className="web-features-crumb" aria-label="Breadcrumb">
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Groups &amp; departments</span>
          </nav>
        </div>
        <button type="button" className="web-groups-back" onClick={() => onOpenGroup(null)}>
          <span className="web-settings-back">{ICON.chevron}</span>
          Groups &amp; departments
        </button>
        <div className="web-groups-intro">
          <h1>Groups &amp; departments</h1>
          <p className="web-features-lede">
            Share folders with a group instead of person by person. A person is in at most one department and any number of groups.
          </p>
          {banner && (
            <div className="web-admin-banner" role="note">
              <span className="web-admin-ic">{ICON.source}</span>
              <span>
                <b>Synced with your identity provider</b> · {banner}. Departments and their members come from there, so they're read-only
                here.
              </span>
            </div>
          )}
        </div>

        {ready.groups.length === 0 ? (
          <p className="web-features-muted">
            No groups or departments yet. They arrive from your identity provider once account sync is set up.
          </p>
        ) : (
          <div className="web-admin-split">
            <div className="web-admin-card web-groups-list">
              {lists.departments.length > 0 && (
                <>
                  <div className="web-side-label">Departments</div>
                  <ul>{lists.departments.map(listRow)}</ul>
                </>
              )}
              {lists.groups.length > 0 && (
                <>
                  <div className="web-side-label">Groups</div>
                  <ul>{lists.groups.map(listRow)}</ul>
                </>
              )}
            </div>

            {detail && group && (
              <section className="web-admin-card web-groups-detail" aria-labelledby="group-name">
                <div className="web-admin-head is-plain">
                  <span className="web-groups-swatch" style={{ background: colorForUser(group.id) }} aria-hidden="true" />
                  <h2 id="group-name">{detail.name}</h2>
                  <span className="web-admin-pill">{detail.kindLabel}</span>
                  {detail.provisioned && (
                    <span className="web-admin-pill is-blue web-groups-prov">
                      {ICON.source}
                      Provisioned from your identity provider
                    </span>
                  )}
                </div>
                <div className="web-admin-body">
                  <div className="web-groups-box">
                    <dl className="web-admin-kv">
                      <dt>Has access to</dt>
                      <dd>
                        {chips.shown.length === 0 ? (
                          <span className="web-features-muted">Nothing is shared with {detail.name} yet.</span>
                        ) : (
                          <>
                            {chips.shown.map((c) => (
                              <span key={c.key} className="web-admin-chip" title={c.permission === "view" ? "Can view" : "Can edit"}>
                                {c.kind === "note" ? ICON.file : ICON.folder}
                                {c.label}
                              </span>
                            ))}
                            {chips.more > 0 && <span className="web-features-muted">+{chips.more}</span>}
                          </>
                        )}
                      </dd>
                    </dl>

                    {detail.kind === "department" && (
                      <>
                        <div className="web-admin-row web-groups-stewards-head">
                          <h3>Stewards</h3>
                          <span className="web-features-muted web-groups-stewards-why">
                            can share {possessive(detail.name)} folders on its behalf, up to what {detail.name} itself has
                          </span>
                        </div>
                        <div className="web-admin-row web-groups-stewards">
                          {detail.stewards.map((s) => (
                            <span key={s.userId} className="web-admin-chip is-person">
                              <Initials id={s.userId} name={s.name} size={20} />
                              {s.name}
                              <button
                                type="button"
                                className="web-admin-x"
                                aria-label={`Remove ${s.name} as steward`}
                                disabled={saving}
                                onClick={() => void saveStewards(removeSteward(group.stewards ?? [], s.userId))}
                              >
                                {ICON.close}
                              </button>
                            </span>
                          ))}
                          {detail.stewardCandidates.length > 0 && (
                            <button type="button" className="web-btn is-sm" disabled={saving} aria-expanded={picker} onClick={() => setPicker(!picker)}>
                              {ICON.plus}
                              Add steward
                            </button>
                          )}
                          {detail.stewards.length === 0 && detail.stewardCandidates.length === 0 && (
                            <span className="web-features-muted">Nobody in {detail.name} yet.</span>
                          )}
                        </div>
                        {picker && (
                          <ul className="web-admin-picker" aria-label="Pick a steward">
                            {detail.stewardCandidates.map((p) => (
                              <li key={p.userId}>
                                <button type="button" disabled={saving} onClick={() => void saveStewards(addSteward(group.stewards ?? [], p.userId))}>
                                  <Initials id={p.userId} name={p.name} size={20} />
                                  {p.name}
                                  <small>{p.email}</small>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                        {error && (
                          <p className="web-features-error" role="alert">
                            {error}
                          </p>
                        )}
                      </>
                    )}
                  </div>

                  <div className="web-admin-row web-groups-members-head">
                    <h3>Members · {detail.members.length}</h3>
                    <span className="web-features-muted">{detail.membersNote}</span>
                  </div>
                  <ul className="web-groups-members">
                    {detail.members.map((m) => (
                      <li key={m.userId}>
                        <Initials id={m.userId} name={m.name} size={24} />
                        <span className="web-groups-member">
                          <b>{m.name}</b>
                          <small>{m.email}</small>
                        </span>
                        {m.steward && <span className="web-admin-pill is-violet">Steward</span>}
                      </li>
                    ))}
                    {detail.members.length === 0 && <li className="web-features-muted">Nobody yet.</li>}
                  </ul>
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
