import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { FeatureConfig, FeatureConfigPatch, OrgGroup, ResolvedFeatures } from "../lib/featureTypes";
import { colorForUser } from "../lib/presence/color";
import { ICON } from "./WebChrome";
import {
  addPreset,
  advancedRows,
  assignGroups,
  AUDIENCE_OPTIONS,
  deletePreset,
  featureErrorText,
  limitedCount,
  missingRows,
  overrideRows,
  presetCards,
  previewSections,
  previewSubtitle,
  renamePreset,
  setAudience,
  setOptIn,
  toggleFeature,
  usedByLine,
  type AudienceChoice,
  type PersonLite,
} from "./featuresModel";

// Vault settings → Features (picked option B: preset cards, an editable preset
// table and a Preview-as panel, with option A's per-feature table under
// Advanced). Every save is one PUT of the sections it changes; the server's
// answer replaces what is on screen.

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; config: FeatureConfig; groups: OrgGroup[]; members: PersonLite[] };

const EYE_OFF = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" aria-hidden="true">
    <path d="M3 3l18 18M10.6 6.2A9.6 9.6 0 0 1 12 6c5 0 8.5 4.5 9.5 6-.5.8-1.6 2.3-3.2 3.6M6.4 7.6C4.6 8.9 3.2 10.7 2.5 12c1 1.5 4.5 6 9.5 6 1.6 0 3-.4 4.2-1M9.9 9.9a3 3 0 0 0 4.2 4.2" />
  </svg>
);

const newPresetId = () => `custom-${Math.random().toString(36).slice(2, 10)}`;

export function FeaturesPage({ api, orgId, vaultName }: { api: ApiClient; orgId: string; vaultName: string }) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [status, setStatus] = useState<{ kind: "idle" | "saving" | "saved" | "error"; text: string }>({ kind: "idle", text: "" });
  const [editing, setEditing] = useState<string | null>(null);
  /** A rename draft, bound to the preset it renames. */
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [groupPicker, setGroupPicker] = useState(false);
  const [showOverrides, setShowOverrides] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  /** "Selected groups" picked with no group yet: shown, not sent. */
  const [pendingGroups, setPendingGroups] = useState<string | null>(null);
  const [previewUser, setPreviewUser] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ userId: string; data: ResolvedFeatures | null; error?: string } | null>(null);
  const inFlight = useRef(false);
  const previewSeq = useRef(0);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getFeatureConfig(orgId), api.listOrgGroups(orgId), api.listMembers(orgId)]).then(
      ([config, groups, members]) => {
        if (cancelled) return;
        setLoad({
          status: "ready",
          config,
          groups,
          members: members.map((m) => ({ userId: m.userId, name: m.user?.name || m.user?.email || "Unnamed", role: m.role })),
        });
      },
      (e) => !cancelled && setLoad({ status: "error", message: featureErrorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);

  const ready = load.status === "ready" ? load : null;
  const config = ready?.config ?? null;
  const groups = useMemo(() => ready?.groups ?? [], [ready]);
  const members = useMemo(() => ready?.members ?? [], [ready]);
  const cards = useMemo(() => (config ? presetCards(config, members, groups) : []), [config, members, groups]);
  const editId = editing && cards.some((c) => c.id === editing) ? editing : (cards[0]?.id ?? null);
  const editCard = cards.find((c) => c.id === editId) ?? null;
  const editPreset = config?.presets.find((p) => p.id === editId) ?? null;
  const columns = config ? config.presets.filter((p) => p.builtin || p.id === editId) : [];

  const refreshPreview = useCallback(
    (userId: string) => {
      // Only the newest request may land: an answer from before a save
      // would show what that save changed.
      const mine = ++previewSeq.current;
      setPreview((prev) => (prev && prev.userId === userId ? prev : { userId, data: null }));
      api.featurePreview(orgId, userId).then(
        (data) => mine === previewSeq.current && setPreview({ userId, data }),
        (e) => mine === previewSeq.current && setPreview({ userId, data: null, error: featureErrorText(e) }),
      );
    },
    [api, orgId],
  );
  useEffect(() => {
    if (previewUser) refreshPreview(previewUser);
  }, [previewUser, refreshPreview]);

  const save = async (patch: FeatureConfigPatch | null, after?: (c: FeatureConfig) => void) => {
    if (!patch || !ready || inFlight.current) return false;
    inFlight.current = true;
    setStatus({ kind: "saving", text: "Saving…" });
    try {
      const next = await api.putFeatureConfig(orgId, patch);
      setLoad({ ...ready, config: next });
      after?.(next);
      setStatus({ kind: "saved", text: "Saved · people see changes on their next launch" });
      if (previewUser) refreshPreview(previewUser);
      return true;
    } catch (e) {
      setStatus({ kind: "error", text: featureErrorText(e) });
      return false;
    } finally {
      inFlight.current = false;
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!config) return null;
  const busy = status.kind === "saving";
  const overrides = overrideRows(config, members);
  const rows = advancedRows(config);
  const previewPerson = members.find((m) => m.userId === previewUser) ?? null;
  const firstName = previewPerson?.name.split(/\s+/)[0] ?? "";

  return (
    <div className={`web-features${previewUser ? " has-preview" : ""}`}>
      <div className="web-features-main">
        <div className="web-features-top">
          <nav className="web-features-crumb" aria-label="Breadcrumb">
            <span>Settings</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Features</span>
          </nav>
          <span className={`web-features-status is-${status.kind}`} role="status">
            {status.text}
          </span>
          {!previewUser && (
            <button
              type="button"
              className="web-btn web-features-preview-btn"
              onClick={() => setPreviewUser(members.find((m) => m.role !== "owner" && m.role !== "admin")?.userId ?? members[0]?.userId ?? null)}
              disabled={members.length === 0}
            >
              Preview as…
            </button>
          )}
        </div>
        <h1>Features</h1>
        <p className="web-features-lede">Give each group a preset. A person in several groups gets every feature any of their presets turns on.</p>
        <p className="web-features-info">
          <strong>Features control what people see, not what they can access.</strong> Use Access on a folder or note to restrict
          content.
        </p>

        <ul className="web-features-cards" aria-label="Presets">
          {cards.map((c) => (
            <li key={c.id}>
            <button
              type="button"
              className={`web-features-card${c.id === editId ? " is-selected" : ""}`}
              aria-pressed={c.id === editId}
              onClick={() => {
                setEditing(c.id);
                setRenaming(null);
                setGroupPicker(false);
              }}
            >
              <span className="web-features-card-head">
                <span className="web-features-card-name">{c.name}</span>
                <span className="web-features-card-count">
                  {c.on} of {c.total}
                </span>
              </span>
              <span className="web-features-bar" aria-hidden="true">
                {c.segments.map((on, i) => (
                  <span key={i} className={on ? "is-on" : ""} />
                ))}
              </span>
              {c.groups.length > 0 && (
                <span className="web-features-chips">
                  {c.groups.map((g) => (
                    <span key={g.id} className="web-features-chip">
                      <span className="web-features-dot" style={{ background: colorForUser(g.id) }} />
                      {g.name}
                    </span>
                  ))}
                </span>
              )}
              <span className="web-features-card-people">{c.peopleLine}</span>
            </button>
            </li>
          ))}
          <li>
          <button
            type="button"
            className="web-features-card is-new"
            disabled={busy}
            onClick={() => {
              const r = addPreset(config, newPresetId(), null);
              void save(r.patch, () => {
                setEditing(r.id);
                setRenaming({ id: r.id, value: r.name });
              });
            }}
          >
            {ICON.plus}
            <span>New preset</span>
          </button>
          </li>
        </ul>

        <div className="web-features-default">
          <label>
            People in no group get{" "}
            <select
              value={config.defaultPresetId}
              disabled={busy}
              onChange={(e) => void save({ defaultPresetId: e.target.value })}
            >
              {config.presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <span className="web-features-muted">Presets do not limit owners and admins. Who sees a feature, personal overrides and their own choices still do.</span>
          {overrides.length > 0 && (
            <button type="button" className="web-link-btn" aria-expanded={showOverrides} onClick={() => setShowOverrides((v) => !v)}>
              {overrides.length === 1 ? "1 personal override" : `${overrides.length} personal overrides`}
            </button>
          )}
        </div>
        {showOverrides && overrides.length > 0 && (
          <ul className="web-features-overrides">
            {overrides.map((o, i) => (
              <li key={i}>
                <span>{o.name}</span>
                <span>
                  {o.feature} {o.enabled ? "on" : "off"}
                </span>
                <button type="button" className="web-link-btn" onClick={() => setPreviewUser(o.userId)}>
                  Preview
                </button>
              </li>
            ))}
          </ul>
        )}

        {editCard && editPreset && (
          <section className="web-features-edit" aria-label={`Edit preset ${editCard.name}`}>
            <div className="web-features-edit-bar">
              <label className="web-features-edit-pick">
                <strong>Edit preset</strong>
                <select
                  value={editId ?? ""}
                  onChange={(e) => {
                    setEditing(e.target.value);
                    setRenaming(null);
                    setGroupPicker(false);
                  }}
                >
                  {config.presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="web-link-btn web-features-usedby"
                aria-expanded={groupPicker}
                onClick={() => setGroupPicker((v) => !v)}
              >
                {usedByLine(editCard)}
                <span className="web-features-usedby-edit"> · Choose groups</span>
              </button>
              <span className="web-features-edit-actions">
                <button
                  type="button"
                  className="web-btn"
                  disabled={busy}
                  onClick={() => {
                    const r = addPreset(config, newPresetId(), editPreset.id);
                    void save(r.patch, () => setEditing(r.id));
                  }}
                >
                  Duplicate
                </button>
                <button
                  type="button"
                  className="web-btn"
                  disabled={busy}
                  onClick={() => {
                    setRenameError(null);
                    setRenaming({ id: editPreset.id, value: editPreset.name });
                  }}
                >
                  Rename
                </button>
                {!editPreset.builtin && confirmDelete !== editPreset.id && (
                  <button
                    type="button"
                    className="web-btn"
                    disabled={busy}
                    onClick={() => {
                      const r = deletePreset(config, editPreset.id);
                      if (!r.ok) setStatus({ kind: "error", text: r.message });
                      else setConfirmDelete(editPreset.id);
                    }}
                  >
                    Delete
                  </button>
                )}
                {!editPreset.builtin && confirmDelete === editPreset.id && (
                  <span className="web-features-confirm" role="group" aria-label="Confirm delete">
                    <span>
                      {editCard.groups.length > 0
                        ? `${editCard.groups.map((g) => g.name).join(", ")} move to ${config.presets.find((p) => p.id === config.defaultPresetId)?.name ?? "the default"}.`
                        : "Delete this preset?"}
                    </span>
                    <button
                      type="button"
                      className="web-btn primary-dark"
                      disabled={busy}
                      onClick={() => {
                        const r = deletePreset(config, editPreset.id);
                        setConfirmDelete(null);
                        if (!r.ok) setStatus({ kind: "error", text: r.message });
                        else void save(r.patch, () => setEditing(null));
                      }}
                    >
                      Yes, delete
                    </button>
                    <button type="button" className="web-btn" onClick={() => setConfirmDelete(null)}>
                      Keep
                    </button>
                  </span>
                )}
              </span>
            </div>
            {renaming !== null && renaming.id === editPreset.id && (
              <form
                className="web-features-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  const r = renamePreset(config, renaming.id, renaming.value);
                  if (!r.ok) return setRenameError(r.message);
                  void save(r.patch, () => setRenaming(null));
                }}
              >
                <label>
                  <span className="web-sr-only">Preset name</span>
                  <input
                    autoFocus
                    value={renaming.value}
                    maxLength={80}
                    aria-invalid={renameError ? true : undefined}
                    onChange={(e) => {
                      setRenaming({ id: renaming.id, value: e.target.value });
                      setRenameError(null);
                    }}
                    onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                  />
                </label>
                <button type="submit" className="web-btn primary-dark" disabled={busy}>
                  Save name
                </button>
                <button type="button" className="web-btn" onClick={() => setRenaming(null)}>
                  Cancel
                </button>
                {renameError && (
                  <span className="web-features-error" role="alert">
                    {renameError}
                  </span>
                )}
              </form>
            )}
            {groupPicker && (
              <fieldset className="web-features-groups" disabled={busy}>
                <legend>Groups that get {editPreset.name}</legend>
                {groups.length === 0 ? (
                  <p>No groups yet. Groups come from your identity provider or are made by an admin.</p>
                ) : (
                  groups.map((g) => {
                    const mine = editCard.groups.some((x) => x.id === g.id);
                    const other = config.assignments.find((a) => a.groupId === g.id && a.presetId !== editPreset.id);
                    const otherName = other ? config.presets.find((p) => p.id === other.presetId)?.name : null;
                    return (
                      <label key={g.id}>
                        <input
                          type="checkbox"
                          checked={mine}
                          onChange={(e) => {
                            const ids = editCard.groups.map((x) => x.id).filter((id) => id !== g.id);
                            void save(assignGroups(config, editPreset.id, e.target.checked ? [...ids, g.id] : ids));
                          }}
                        />
                        <span className="web-features-dot" style={{ background: colorForUser(g.id) }} />
                        {g.name}
                        {otherName && <span className="web-features-muted"> (now {otherName})</span>}
                      </label>
                    );
                  })
                )}
              </fieldset>
            )}
            <table className="web-features-table">
              <thead>
                <tr>
                  <th scope="col">Feature</th>
                  {columns.map((p) => (
                    <th key={p.id} scope="col" className={p.id === editId ? "is-editing" : ""}>
                      {p.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {config.catalog.features.map((f) => (
                  <tr key={f.id}>
                    <th scope="row">
                      <span>{f.label}</span>
                      <span className="web-features-muted">{f.description}</span>
                    </th>
                    {columns.map((p) => {
                      const on = p.features.includes(f.id);
                      if (p.id !== editId) {
                        return (
                          <td key={p.id} className="web-features-tick">
                            {on ? ICON.check : <span aria-hidden="true">–</span>}
                            <span className="web-sr-only">{on ? "on" : "off"}</span>
                          </td>
                        );
                      }
                      return (
                        <td key={p.id} className="is-editing">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={on}
                            aria-label={`${f.label} in ${p.name}`}
                            className="web-switch"
                            disabled={busy}
                            onClick={() => void save(toggleFeature(config, p.id, f.id, !on))}
                          />
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <section className="web-features-advanced">
          <button
            type="button"
            className="web-features-advanced-toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <span className={`web-features-caret${showAdvanced ? " is-open" : ""}`}>{ICON.caret}</span>
            Advanced
            <span className="web-features-muted">
              {" "}
              · {rows.length} features · {limitedCount(config)} set over presets
            </span>
          </button>
          {showAdvanced && (
            <table className="web-features-table web-features-adv-table">
              <thead>
                <tr>
                  <th scope="col">Feature</th>
                  <th scope="col">Who sees it</th>
                  <th scope="col">People can turn it on</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const shown: AudienceChoice = pendingGroups === r.id ? "groups" : r.audience;
                  return (
                    <tr key={r.id}>
                      <th scope="row">
                        <span>{r.label}</span>
                        <span className="web-features-muted">{r.description}</span>
                      </th>
                      <td>
                        <select
                          aria-label={`Who sees ${r.label}`}
                          value={shown}
                          disabled={busy}
                          onChange={(e) => {
                            const v = e.target.value as AudienceChoice;
                            if (v === "groups" && r.groupIds.length === 0) return setPendingGroups(r.id);
                            setPendingGroups(null);
                            void save(setAudience(config, r.id, v, r.groupIds));
                          }}
                        >
                          {AUDIENCE_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value} title={o.hint}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                        {shown === "groups" && (
                          <span className="web-features-adv-groups">
                            {groups.map((g) => {
                              const on = r.groupIds.includes(g.id);
                              return (
                                <label key={g.id} className="web-features-chip">
                                  <input
                                    type="checkbox"
                                    checked={on}
                                    disabled={busy}
                                    onChange={(e) => {
                                      const ids = e.target.checked ? [...r.groupIds, g.id] : r.groupIds.filter((x) => x !== g.id);
                                      if (ids.length === 0) return setPendingGroups(r.id);
                                      void save(setAudience(config, r.id, "groups", ids), () => setPendingGroups(null));
                                    }}
                                  />
                                  {g.name}
                                </label>
                              );
                            })}
                            {groups.length === 0 && <span className="web-features-muted">No groups yet.</span>}
                          </span>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={r.userCanOptIn}
                          aria-label={`People can turn on ${r.label} for themselves`}
                          className="web-switch"
                          disabled={busy}
                          onClick={() => void save(setOptIn(r.id, !r.userCanOptIn))}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      </div>

      {previewUser && (
        <aside className="web-features-preview" aria-label="Preview as">
          <div className="web-features-preview-head">
            <h2>Preview as</h2>
            <span className="web-features-pill">Read only</span>
            <button type="button" className="web-icon-btn" aria-label="Close preview" onClick={() => setPreviewUser(null)}>
              {ICON.close}
            </button>
          </div>
          <label className="web-features-preview-pick">
            <span className="web-sr-only">Person</span>
            <select value={previewUser} onChange={(e) => setPreviewUser(e.target.value)}>
              {members.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          {preview?.error ? (
            <p className="web-features-error">{preview.error}</p>
          ) : !preview?.data || preview.userId !== previewUser ? (
            <p className="web-review-quiet">Loading…</p>
          ) : (
            <>
              <p className="web-features-muted web-features-preview-sub">{previewSubtitle(preview.data, groups)}</p>
              <div className="web-features-mini" aria-label={`${firstName}'s sidebar`}>
                <div className="web-features-mini-vault">{vaultName}</div>
                {previewSections(preview.data).pages.map((p) => (
                  <div key={p} className="web-features-mini-row">
                    {p}
                  </div>
                ))}
                {previewSections(preview.data).sections.map((s) => (
                  <div key={s} className="web-features-mini-section">
                    {s}
                  </div>
                ))}
              </div>
              <h3>Not in {firstName}'s app</h3>
              {missingRows(preview.data, groups).length === 0 ? (
                <p className="web-features-muted">Nothing hidden. {firstName} sees every feature.</p>
              ) : (
                <ul className="web-features-missing">
                  {missingRows(preview.data, groups).map((m) => (
                    <li key={m.label}>
                      {EYE_OFF}
                      <span>{m.label}</span>
                      <span className="web-features-muted">{m.why}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="web-features-note">
                Presets change the menus, not access. {firstName} can still open any note their access allows, from search or a
                link.
              </p>
            </>
          )}
        </aside>
      )}
    </div>
  );
}
