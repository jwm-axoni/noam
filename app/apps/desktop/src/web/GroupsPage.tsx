import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient, GroupAccessOverride, Member, ScimTokenInfo } from "../lib/api";
import type { GroupPlacement, OrgGroup, PlacementChangeBody } from "../lib/featureTypes";
import { colorForUser } from "../lib/presence/color";
import { Initials } from "./MembersPage";
import { ICON } from "./WebChrome";
import { OnceToken } from "./AdminBits";
import {
  accessChips,
  addSteward,
  chipsShown,
  groupDetail,
  groupLists,
  nameIndex,
  peopleById,
  pickGroup,
  placementErrorText,
  placementPick,
  placementReset,
  placementRows,
  possessive,
  removeSteward,
  scimTokenName,
  scimTokenRows,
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
  onTeamTreeChanged,
}: {
  api: ApiClient;
  orgId: string;
  vaultIds: readonly string[];
  routeGroupId: string | null;
  onOpenGroup: (groupId: string | null) => void;
  /** A Part of / Lead fix was saved: the space switcher's team tree is stale. */
  onTeamTreeChanged?: () => void;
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
  const openId = ready ? pickGroup(ready.groups, routeGroupId, ready.overrides) : null;
  const group = ready?.groups.find((g) => g.id === openId) ?? null;
  const detail = group ? groupDetail(group, people) : null;
  const chips = group && ready ? chipsShown(accessChips(group.id, ready.overrides, ready.names)) : { shown: [], more: 0 };

  useEffect(() => {
    setPicker(false);
    setError(null);
  }, [openId]);

  // Part of + Lead (picked option A: pickers in place). Read per open team; a
  // caller the route refuses (not owner/admin) simply gets no pickers.
  const [placement, setPlacement] = useState<{ groupId: string; view: GroupPlacement } | null>(null);
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  // What is being saved, drawn in its picker until the answer lands.
  const [pending, setPending] = useState<{ groupId: string; field: "parent" | "lead"; value: string } | null>(null);
  // The open team now: a save that answers after the admin opened another team is dropped.
  const openRef = useRef(openId);
  openRef.current = openId;
  useEffect(() => {
    setPlaceError(null);
    if (!openId) return;
    let cancelled = false;
    api.getGroupPlacement(orgId, openId).then(
      (view) => !cancelled && setPlacement({ groupId: openId, view }),
      () => !cancelled && setPlacement(null),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, openId]);
  const placeView = placement && placement.groupId === openId ? placement.view : null;
  // Lead choices are the team's members who are still in the workspace.
  const place =
    placeView && ready && detail ? placementRows(placeView, ready.groups, detail.members.filter((m) => people.has(m.userId))) : null;
  const shown = (field: "parent" | "lead") =>
    pending && pending.groupId === openId && pending.field === field ? pending.value : (place?.[field].value ?? "");
  // The face is the saved lead's, so it steps aside while another lead is being saved.
  const leadFace = !!place?.lead.value && !(pending && pending.groupId === openId && pending.field === "lead");

  const savePlacement = async (change: PlacementChangeBody, pickedName: string | null, picked?: { field: "parent" | "lead"; value: string }) => {
    if (!group || placing) return;
    const groupId = group.id;
    const teamName = group.name;
    setPlacing(true);
    setPlaceError(null);
    setPending(picked ? { groupId, ...picked } : null);
    try {
      const view = await api.setGroupPlacement(orgId, groupId, change);
      onTeamTreeChanged?.();
      if (openRef.current === groupId) setPlacement({ groupId, view });
    } catch (e) {
      if (openRef.current === groupId) setPlaceError(placementErrorText(e, teamName, pickedName));
    } finally {
      setPlacing(false);
      setPending(null);
    }
  };
  const pick = (field: "parent" | "lead", value: string) => {
    if (!place) return;
    const change = placementPick(field, value, place);
    if (!change) return;
    void savePlacement(change, place[field].options.find((o) => o.value === value)?.label ?? null, { field, value });
  };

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
            Share folders with a group instead of person by person. Teams sit inside each other the way your directory says.
          </p>
          {banner && (
            <div className="web-admin-banner" role="note">
              <span className="web-admin-ic">{ICON.source}</span>
              <span>
                <b>Synced with your identity provider</b> · {banner}. Members, managers and who leads each team come from there.{" "}
                <a className="web-admin-link" href="#sync-tokens">
                  Sync tokens
                </a>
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
                  {place && (
                    <div className="web-groups-place">
                      <dl className="web-admin-kv">
                        <dt>
                          <label htmlFor="group-part-of">Part of</label>
                        </dt>
                        <dd>
                          <select
                            id="group-part-of"
                            value={shown("parent")}
                            disabled={placing}
                            aria-describedby="group-part-of-note"
                            onChange={(e) => pick("parent", e.target.value)}
                          >
                            {place.parent.options.map((o) => (
                              <option key={o.value || "top"} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                          <PlaceNote
                            id="group-part-of-note"
                            fixed={place.parent.fixed}
                            resetLabel={place.parent.resetLabel}
                            busy={placing}
                            onReset={() => void savePlacement(placementReset("parent"), null)}
                          />
                        </dd>
                        <dt>
                          <label htmlFor="group-lead">Lead</label>
                        </dt>
                        <dd>
                          <span className={`web-groups-lead${leadFace ? " has-face" : ""}`}>
                            {leadFace && (
                              <Initials id={place.lead.value} name={place.lead.leadName ?? ""} size={22} />
                            )}
                            <select
                              id="group-lead"
                              value={shown("lead")}
                              disabled={placing}
                              aria-describedby="group-lead-note"
                              onChange={(e) => pick("lead", e.target.value)}
                            >
                              {place.lead.options.map((o) => (
                                <option key={o.value || "none"} value={o.value}>
                                  {o.label}
                                </option>
                              ))}
                            </select>
                          </span>
                          <PlaceNote
                            id="group-lead-note"
                            fixed={place.lead.fixed}
                            resetLabel={place.lead.resetLabel}
                            busy={placing}
                            onReset={() => void savePlacement(placementReset("lead"), null)}
                          />
                        </dd>
                      </dl>
                      {placeError && (
                        <p className="web-features-error" role="alert">
                          {placeError}
                        </p>
                      )}
                    </div>
                  )}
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

        {ready.tokens !== null && (
          <SyncTokens
            api={api}
            orgId={orgId}
            tokens={ready.tokens}
            now={now}
            onChange={(tokens) => setLoad({ ...ready, tokens })}
          />
        )}
      </div>
    </div>
  );
}

/** "From your directory", or "Fixed by an admin" with the way back to what the directory says. */
function PlaceNote({
  id,
  fixed,
  resetLabel,
  busy,
  onReset,
}: {
  id: string;
  fixed: boolean;
  resetLabel: string | null;
  busy: boolean;
  onReset: () => void;
}) {
  if (!fixed)
    return (
      <span id={id} className="web-features-muted web-groups-place-note">
        From your directory
      </span>
    );
  return (
    <span id={id} className="web-groups-place-note">
      <span className="web-groups-fixed">Fixed by an admin</span>
      {resetLabel && (
        <button type="button" className="web-admin-link" disabled={busy} onClick={onReset}>
          {resetLabel}
        </button>
      )}
    </span>
  );
}

/**
 * The identity provider's SCIM tokens (`/api/orgs/:orgId/scim-tokens`): mint
 * (the plaintext is shown once, in this component's state only), list by
 * prefix and revoke. Revoking stops account sync with that token at once.
 */
function SyncTokens({
  api,
  orgId,
  tokens,
  now,
  onChange,
}: {
  api: ApiClient;
  orgId: string;
  tokens: ScimTokenInfo[];
  now: number;
  onChange: (tokens: ScimTokenInfo[]) => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const rows = scimTokenRows(tokens, now);

  const mint = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const made = await api.mintScimToken(orgId, scimTokenName(name));
      setMinted(made.token);
      setName("");
      onChange(await api.listScimTokens(orgId));
    } catch (e) {
      setError(stewardErrorText(e));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.revokeScimToken(orgId, id);
      setConfirm(null);
      onChange(await api.listScimTokens(orgId));
    } catch (e) {
      setError(stewardErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="web-admin-card" id="sync-tokens" aria-labelledby="sync-tokens-title">
      <div className="web-admin-head">
        <h2 id="sync-tokens-title">Sync tokens</h2>
        <span className="web-features-muted">What your identity provider signs in with to keep people and departments in step.</span>
      </div>
      <div className="web-admin-body">
        {minted && (
          <OnceToken token={minted} onDone={() => setMinted(null)}>
            Paste it into your identity provider's account sync (SCIM) settings, with this server's <code>/scim/v2</code> address.
          </OnceToken>
        )}
        <form
          className="web-admin-row"
          onSubmit={(e) => {
            e.preventDefault();
            void mint();
          }}
        >
          <input
            className="web-admin-input"
            aria-label="Name for a new sync token"
            placeholder="Identity provider"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className="web-btn" disabled={busy}>
            {ICON.key}
            Create token
          </button>
        </form>
        {error && (
          <p className="web-features-error" role="alert">
            {error}
          </p>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="web-admin-body web-features-muted">No sync tokens. Account sync is off until you create one.</p>
      ) : (
        <table className="web-admin-table web-admin-tokens">
          <thead>
            <tr>
              <th scope="col">Token</th>
              <th scope="col">Name</th>
              <th scope="col">Created</th>
              <th scope="col">Last used</th>
              <th scope="col">
                <span className="web-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <code>{r.label}</code>
                </td>
                <td data-label="Name">{r.name}</td>
                <td data-label="Created" className="web-features-muted">{r.created}</td>
                <td data-label="Last used" className="web-features-muted">{r.lastUsed}</td>
                <td className="web-admin-actions">
                  {confirm === r.id ? (
                    <>
                      <button type="button" className="web-btn is-sm web-admin-danger" disabled={busy} onClick={() => void revoke(r.id)}>
                        Yes, revoke
                      </button>
                      <button type="button" className="web-btn is-sm" disabled={busy} onClick={() => setConfirm(null)}>
                        Keep
                      </button>
                    </>
                  ) : (
                    <button type="button" className="web-btn is-sm web-admin-danger" aria-label={`Revoke ${r.label}`} onClick={() => setConfirm(r.id)}>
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
  );
}
