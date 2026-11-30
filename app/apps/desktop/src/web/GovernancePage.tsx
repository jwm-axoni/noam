import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { OrgGroup } from "../lib/featureTypes";
import type { GovernancePolicy, ManagedFolder, StoredGovernance } from "../lib/governanceTypes";
import type { NeedsReviewItem } from "../lib/reviewTypes";
import { ICON } from "./WebChrome";
import type { ReviewFeedState } from "./ReviewPage";
import { folderCrumb, itemLabel, reasonLines } from "./reviewModel";
import {
  addableFolders,
  addableTypes,
  addTypeRule,
  parseTypeName,
  removeTypeRule,
  setTypeRule,
  TYPE_MODES,
  typeRows,
  typeVerifierOptions,
  type TypeRow,
  addFolderRule,
  AI_MODES,
  governanceErrorText,
  intervalRows,
  parseDays,
  RECIPIENT_LABEL,
  removeFolderRule,
  reviewerFromKey,
  reviewerKey,
  reviewerOptions,
  setAiMode,
  setDefault,
  setFolderRule,
  setStale,
  sweepLine,
  toggleRecipient,
  type FolderLite,
} from "./governanceModel";

// Vault settings → Governance (picked option A, one full page): review
// intervals by folder, when a note counts as stale, and who the Needs review
// feed goes to. Every change is one full PUT; the server sweeps on save and
// the preview on the right is the caller's own refreshed feed.

type Load =
  | { status: "loading" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      stored: StoredGovernance;
      groups: OrgGroup[];
      folders: FolderLite[];
      managed: ManagedFolder[];
      /** Note types used across the org's collections, as the notes spell them. */
      knownTypes: string[];
    };

/** Bumped after every save attempt (and every save dropped while one is in
 *  flight), so a days box never keeps showing a number that was not stored. */
const SavedRevision = createContext(0);

/** Called when a days box refuses what was typed, so the page's status line
 *  stops saying "Saved" beside a number that was never stored. */
const RefusedEdit = createContext<() => void>(() => {});

/** The × on a rule's row. It only asks: the row then turns into the question (`ConfirmRuleRow`). */
function RemoveRule({ label, busy, onAsk }: { label: string; busy: boolean; onAsk: () => void }) {
  return (
    <button type="button" className="web-icon-btn" aria-label={`Remove the rule for ${label}`} disabled={busy} onClick={onAsk}>
      {ICON.close}
    </button>
  );
}

/** Picked option B (`docs/design/remove-confirm/`): the rule's row becomes the question, with
 *  Remove / Keep. Focus lands on Keep, the safe choice, and Escape keeps the rule. */
function ConfirmRuleRow({
  label,
  consequence,
  cols,
  busy,
  onKeep,
  onRemove,
}: {
  label: string;
  consequence: string;
  cols: number;
  busy: boolean;
  onKeep: () => void;
  onRemove: () => void;
}) {
  return (
    <tr className="web-gov-confirm-row">
      <td colSpan={cols}>
        <div
          className="web-gov-confirm"
          role="group"
          aria-label={`Remove the rule for ${label}?`}
          onKeyDown={(e) => {
            if (e.key === "Escape") onKeep();
          }}
        >
          <span>
            <strong>Remove the rule for {label}?</strong> <span className="web-features-muted">{consequence}</span>
          </span>
          <span className="web-gov-confirm-actions">
            <button type="button" className="web-btn is-sm web-admin-danger" aria-label={`Yes, remove the rule for ${label}`} disabled={busy} onClick={onRemove}>
              Remove
            </button>
            <button type="button" className="web-btn is-sm" autoFocus onClick={onKeep}>
              Keep
            </button>
          </span>
        </div>
      </td>
    </tr>
  );
}

/** A days box that commits on blur or Enter; empty means off where `allowEmpty`. */
function DaysField({
  value,
  min,
  label,
  allowEmpty = false,
  disabled,
  onCommit,
}: {
  value: number | null;
  min: number;
  label: string;
  allowEmpty?: boolean;
  disabled?: boolean;
  onCommit: (v: number | null) => void;
}) {
  const [text, setText] = useState(value === null ? "" : String(value));
  const [error, setError] = useState<string | null>(null);
  const revision = useContext(SavedRevision);
  const refused = useContext(RefusedEdit);
  useEffect(() => setText(value === null ? "" : String(value)), [value, revision]);
  const commit = () => {
    const r = parseDays(text, min);
    if (!r.ok || (r.value === null && !allowEmpty)) {
      setError(r.ok ? "Enter a number of days." : r.message);
      refused();
      return;
    }
    setError(null);
    if (r.value !== value) onCommit(r.value);
  };
  return (
    <span className="web-gov-days">
      <input
        type="text"
        inputMode="numeric"
        aria-label={label}
        aria-invalid={error ? true : undefined}
        value={text}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") {
            setText(value === null ? "" : String(value));
            setError(null);
          }
        }}
      />
      <span>days</span>
      {error && (
        <span className="web-features-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

export function GovernancePage({
  api,
  orgId,
  vaults,
  feed,
  reloadFeed,
  onOpenNote,
}: {
  api: ApiClient;
  orgId: string;
  /** Every collection of this org; with more than one, labels lead with the collection's name. */
  vaults: { id: string; name: string }[];
  feed: ReviewFeedState;
  reloadFeed: () => void;
  onOpenNote: (item: NeedsReviewItem) => void;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [status, setStatus] = useState<{
    kind: "idle" | "saving" | "saved" | "error";
    text: string;
  }>({ kind: "idle", text: "" });
  const [adding, setAdding] = useState(false);
  /** Which rule's Remove is asking first: `folder:<id>` or `type:<type>`. */
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [addingType, setAddingType] = useState(false);
  const [typeName, setTypeName] = useState("");
  const [typeError, setTypeError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(true);
  const inFlight = useRef(false);
  const vaultKey = JSON.stringify(vaults.map((v) => [v.id, v.name]));

  useEffect(() => {
    let cancelled = false;
    const collections = JSON.parse(vaultKey) as [string, string][];
    const names = new Map(collections);
    // Two collections can both hold "Policies": name the collection whenever there is more than one.
    const inCollection = (vaultId: string, path: string) =>
      collections.length > 1 ? `${names.get(vaultId) ?? "Another collection"}/${path}` : path;
    Promise.all([
      api.getGovernance(orgId),
      api.listOrgGroups(orgId),
      Promise.all(collections.map(([id]) => api.listFolders(id))),
      api.listManagedFolders(orgId).catch(() => [] as ManagedFolder[]),
      Promise.all(collections.map(([id]) => api.listTypes(id).catch(() => []))),
    ]).then(
      ([stored, groups, folderLists, managed, typeLists]) =>
        !cancelled &&
        setLoad({
          status: "ready",
          stored,
          groups,
          folders: folderLists.flatMap((list, i) => list.map((f) => ({ id: f.id, path: inCollection(collections[i][0], f.path) }))),
          managed: managed.map((m) => ({ ...m, path: inCollection(m.vaultId, m.path) })),
          knownTypes: typeLists.flat().map((t) => t.value),
        }),
      (e) => !cancelled && setLoad({ status: "error", message: governanceErrorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId, vaultKey]);

  const ready = load.status === "ready" ? load : null;
  const policy = ready?.stored.policy ?? null;
  const rows = useMemo(() => (ready && policy ? intervalRows(policy, ready.folders, ready.managed) : []), [ready, policy]);

  const [revision, setRevision] = useState(0);
  const onRefused = useCallback(() => setStatus((s) => (s.kind === "saved" ? { kind: "idle", text: "" } : s)), []);
  const save = async (next: GovernancePolicy) => {
    if (!ready || inFlight.current) {
      setRevision((r) => r + 1);
      return;
    }
    inFlight.current = true;
    setStatus({ kind: "saving", text: "Saving…" });
    try {
      const stored = await api.putGovernance(orgId, next);
      setLoad({ ...ready, stored });
      setStatus({ kind: "saved", text: sweepLine(stored.sweep) });
      reloadFeed();
    } catch (e) {
      setStatus({ kind: "error", text: governanceErrorText(e) });
    } finally {
      inFlight.current = false;
      setConfirmRemove(null);
      setRevision((r) => r + 1);
    }
  };

  if (load.status === "loading") return <div className="web-features web-review-quiet">Loading…</div>;
  if (load.status === "error") return <div className="web-features web-review-quiet">{load.message}</div>;
  if (!ready || !policy) return null;
  const busy = status.kind === "saving";
  const addable = addableFolders(policy, ready.folders, ready.managed);
  const tRows = typeRows(policy, ready.groups, ready.knownTypes);
  const typeSuggestions = addableTypes(policy, ready.knownTypes);
  const addType = () => {
    const r = parseTypeName(typeName, policy);
    if (!r.ok) {
      setTypeError(r.message);
      return;
    }
    setTypeError(null);
    setTypeName("");
    setAddingType(false);
    void save(addTypeRule(policy, r.type));
  };
  const items = feed.status === "ready" ? feed.items : [];
  const now = Date.now();

  const intervalCells = (days: number | null, label: string, neverLabel: string, onDays: (d: number | null) => void) => (
    <span className="web-gov-interval">
      <select
        aria-label={`${label}: how often`}
        value={days === null ? "never" : "every"}
        disabled={busy}
        onChange={(e) => onDays(e.target.value === "never" ? null : (policy.default.reviewIntervalDays ?? 90))}
      >
        <option value="every">Every</option>
        <option value="never">{neverLabel}</option>
      </select>
      {days !== null && <DaysField value={days} min={1} label={`${label}: re-review every`} disabled={busy} onCommit={(d) => onDays(d)} />}
    </span>
  );

  return (
    <SavedRevision.Provider value={revision}>
    <RefusedEdit.Provider value={onRefused}>
      <div className={`web-features${showPreview ? " has-preview" : ""}`}>
        <div className="web-features-main">
          <div className="web-features-top">
            <nav className="web-features-crumb" aria-label="Breadcrumb">
              <span>Settings</span>
              <span aria-hidden="true">/</span>
              <span aria-current="page">Governance</span>
            </nav>
            <span className={`web-features-status is-${status.kind}`} role="status">
              {status.text}
            </span>
            {!showPreview && (
              <button type="button" className="web-btn" onClick={() => setShowPreview(true)}>
                Show preview
              </button>
            )}
          </div>
          <h1>Governance</h1>
          <p className="web-features-lede">
            Keep knowledge from rotting. A page's own setting wins, then its type, then its folder. Notes that break these rules show up in
            the Needs review feed until someone re-approves, edits or confirms them.
          </p>

          <section className="web-gov-section" aria-labelledby="gov-types">
            <h2 id="gov-types">By note type</h2>
            <p className="web-features-muted">Notes match on the type property in their frontmatter.</p>
            {tRows.length > 0 && (
              <table className="web-features-table web-gov-table web-gov-types">
                <thead>
                  <tr>
                    <th scope="col">Type</th>
                    <th scope="col">How it stays accurate</th>
                    <th scope="col">Every</th>
                    <th scope="col">Verified by</th>
                    <th scope="col">
                      <span className="web-sr-only">Remove</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tRows.map((r) =>
                    confirmRemove === `type:${r.type}` ? (
                      <ConfirmRuleRow
                        key={r.type}
                        label={r.label}
                        consequence="Its pages follow their folder's rule again."
                        cols={5}
                        busy={busy}
                        onKeep={() => setConfirmRemove(null)}
                        onRemove={() => void save(removeTypeRule(policy, r.type))}
                      />
                    ) : (
                    <tr key={r.type}>
                      <th scope="row">{r.label}</th>
                      <td>
                        <select
                          aria-label={`${r.label}: how it stays accurate`}
                          value={r.mode}
                          disabled={busy}
                          onChange={(e) => void save(setTypeRule(policy, r.type, { mode: e.target.value as TypeRow["mode"] }))}
                        >
                          {TYPE_MODES.map((m) => (
                            <option key={m.value} value={m.value}>
                              {m.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>
                        {r.mode === "off" ? (
                          <span className="web-features-muted">–</span>
                        ) : (
                          <DaysField
                            value={r.days}
                            min={1}
                            allowEmpty={r.mode === "approval"}
                            label={`${r.label}: check every`}
                            disabled={busy}
                            onCommit={(d) => void save(setTypeRule(policy, r.type, { reviewIntervalDays: d }))}
                          />
                        )}
                      </td>
                      <td>
                        {r.mode === "off" ? (
                          <span className="web-features-muted">–</span>
                        ) : (
                          <select
                            aria-label={`${r.label}: verified by`}
                            value={r.verifiedBy}
                            disabled={busy}
                            onChange={(e) => void save(setTypeRule(policy, r.type, { verifiedBy: e.target.value }))}
                          >
                            {typeVerifierOptions(ready.groups, r).map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td>
                        <RemoveRule label={r.label} busy={busy} onAsk={() => setConfirmRemove(`type:${r.type}`)} />
                      </td>
                    </tr>
                    ),
                  )}
                </tbody>
              </table>
            )}
            {addingType ? (
              <form
                className="web-gov-add web-gov-add-type"
                onSubmit={(e) => {
                  e.preventDefault();
                  addType();
                }}
              >
                <input
                  autoFocus
                  type="text"
                  aria-label="Note type to add"
                  list="gov-type-suggestions"
                  placeholder="Note type, e.g. Policies"
                  value={typeName}
                  maxLength={100}
                  disabled={busy}
                  onChange={(e) => {
                    setTypeName(e.target.value);
                    setTypeError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setAddingType(false);
                      setTypeError(null);
                    }
                  }}
                />
                <datalist id="gov-type-suggestions">
                  {typeSuggestions.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
                <button type="submit" className="web-btn" disabled={busy}>
                  Add
                </button>
                <button
                  type="button"
                  className="web-btn"
                  onClick={() => {
                    setAddingType(false);
                    setTypeError(null);
                  }}
                >
                  Cancel
                </button>
                {typeError && (
                  <span className="web-features-error" role="alert">
                    {typeError}
                  </span>
                )}
              </form>
            ) : (
              <button type="button" className="web-link-btn web-gov-add" disabled={busy} onClick={() => setAddingType(true)}>
                + Add a type
              </button>
            )}
          </section>

          <section className="web-gov-section" aria-labelledby="gov-interval">
            <h2 id="gov-interval">By folder or space</h2>
            <p className="web-features-muted">How often a note must be re-reviewed. The closest folder rule wins.</p>
            <table className="web-features-table web-gov-table">
              <thead>
                <tr>
                  <th scope="col">Folder or space</th>
                  <th scope="col">Re-review</th>
                  <th scope="col">Reviewed by</th>
                  <th scope="col">
                    <span className="web-sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row" className="web-features-muted">
                    Whole workspace (default)
                  </th>
                  <td>
                    {intervalCells(
                      policy.default.reviewIntervalDays,
                      "Whole workspace",
                      "No periodic review",
                      (d) => void save(setDefault(policy, { reviewIntervalDays: d })),
                    )}
                  </td>
                  <td>
                    <select
                      aria-label="Whole workspace: reviewed by"
                      value={reviewerKey(policy.default.reviewer)}
                      disabled={busy}
                      onChange={(e) =>
                        void save(
                          setDefault(policy, {
                            reviewer: reviewerFromKey(e.target.value),
                          }),
                        )
                      }
                    >
                      {reviewerOptions(ready.groups, policy.default.reviewer).map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td />
                </tr>
                {rows.map((r) =>
                  confirmRemove === `folder:${r.folderId}` ? (
                    <ConfirmRuleRow
                      key={r.folderId}
                      label={r.label}
                      consequence="Its notes follow the next rule up again."
                      cols={4}
                      busy={busy}
                      onKeep={() => setConfirmRemove(null)}
                      onRemove={() => void save(removeFolderRule(policy, r.folderId))}
                    />
                  ) : (
                  <tr key={r.folderId}>
                    <th scope="row">
                      {r.label}
                      {r.managed && <span className="web-gov-badge">Managed</span>}
                    </th>
                    <td>
                      {intervalCells(
                        r.days,
                        r.label,
                        "Never (exempt)",
                        (d) =>
                          void save(
                            setFolderRule(policy, r.folderId, {
                              reviewIntervalDays: d,
                            }),
                          ),
                      )}
                    </td>
                    <td>
                      {r.days === null ? (
                        <span className="web-features-muted">Exempt</span>
                      ) : (
                        <select
                          aria-label={`${r.label}: reviewed by`}
                          value={reviewerKey(r.reviewer)}
                          disabled={busy}
                          onChange={(e) =>
                            void save(
                              setFolderRule(policy, r.folderId, {
                                reviewer: reviewerFromKey(e.target.value),
                              }),
                            )
                          }
                        >
                          {reviewerOptions(ready.groups, r.reviewer).map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td>
                      <RemoveRule label={r.label} busy={busy} onAsk={() => setConfirmRemove(`folder:${r.folderId}`)} />
                    </td>
                  </tr>
                  ),
                )}
              </tbody>
            </table>
            {adding ? (
              <label className="web-gov-add">
                <span className="web-sr-only">Folder to add</span>
                <select
                  autoFocus
                  defaultValue=""
                  disabled={busy}
                  onChange={(e) => {
                    if (!e.target.value) return;
                    setAdding(false);
                    void save(addFolderRule(policy, e.target.value));
                  }}
                  onBlur={() => setAdding(false)}
                >
                  <option value="" disabled>
                    Pick a folder…
                  </option>
                  {addable.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                      {f.managed ? " (managed)" : ""}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <button
                type="button"
                className="web-link-btn web-gov-add"
                disabled={busy || addable.length === 0}
                onClick={() => setAdding(true)}
              >
                + Add folder or space
              </button>
            )}
          </section>

          <section className="web-gov-section" aria-labelledby="gov-stale">
            <h2 id="gov-stale">A note is stale when</h2>
            <div className="web-gov-check">
              <input
                id="gov-noedit"
                type="checkbox"
                checked={policy.stale.afterNoEditDays !== null}
                disabled={busy}
                onChange={(e) =>
                  void save(
                    setStale(policy, {
                      afterNoEditDays: e.target.checked ? 180 : null,
                    }),
                  )
                }
              />
              <label htmlFor="gov-noedit">Nobody has edited it in</label>
              {policy.stale.afterNoEditDays !== null && (
                <DaysField
                  value={policy.stale.afterNoEditDays}
                  min={1}
                  label="Stale after no edit for"
                  disabled={busy}
                  onCommit={(d) => void save(setStale(policy, { afterNoEditDays: d }))}
                />
              )}
            </div>
            <div className="web-gov-check">
              <input
                id="gov-drift"
                type="checkbox"
                checked={policy.stale.approvalDriftDays !== null}
                disabled={busy}
                onChange={(e) =>
                  void save(
                    setStale(policy, {
                      approvalDriftDays: e.target.checked ? 7 : null,
                    }),
                  )
                }
              />
              <label htmlFor="gov-drift">Its approval is older than the live text for more than</label>
              {policy.stale.approvalDriftDays !== null && (
                <DaysField
                  value={policy.stale.approvalDriftDays}
                  min={1}
                  label="Stale after edited since approval for"
                  disabled={busy}
                  onCommit={(d) => void save(setStale(policy, { approvalDriftDays: d }))}
                />
              )}
              <span className="web-features-muted">(edited since approval)</span>
            </div>
            <div className="web-gov-check">
              <input
                id="gov-due"
                type="checkbox"
                checked={policy.stale.reviewDueCounts}
                disabled={busy}
                onChange={(e) => void save(setStale(policy, { reviewDueCounts: e.target.checked }))}
              />
              <label htmlFor="gov-due">Its review date above has passed</label>
            </div>
          </section>

          <section className="web-gov-section" aria-labelledby="gov-feed">
            <h2 id="gov-feed">Feed and enforcement</h2>
            <div className="web-gov-row">
              <span>Needs review feed goes to</span>
              <span className="web-gov-recipients" role="group" aria-label="Needs review feed goes to">
                <span className="web-features-chip">Each folder's reviewer</span>
                {(Object.keys(RECIPIENT_LABEL) as (keyof typeof RECIPIENT_LABEL)[]).map((r) => (
                  <label key={r} className="web-features-chip">
                    <input
                      type="checkbox"
                      checked={policy.feedRecipients.includes(r)}
                      disabled={busy}
                      onChange={(e) => void save(toggleRecipient(policy, r, e.target.checked))}
                    />
                    {RECIPIENT_LABEL[r]}
                  </label>
                ))}
              </span>
            </div>
            <div className="web-gov-row">
              <span>
                Flag notes under a review rule that were never approved
                <span className="web-features-muted"> A note with no approval after this many days enters the feed.</span>
              </span>
              <span className="web-gov-inline">
                {policy.stale.flagUnapprovedInManagedAfterDays !== null && (
                  <DaysField
                    value={policy.stale.flagUnapprovedInManagedAfterDays}
                    min={1}
                    label="Flag unapproved after"
                    disabled={busy}
                    onCommit={(d) =>
                      void save(
                        setStale(policy, {
                          flagUnapprovedInManagedAfterDays: d,
                        }),
                      )
                    }
                  />
                )}
                <button
                  type="button"
                  role="switch"
                  aria-checked={policy.stale.flagUnapprovedInManagedAfterDays !== null}
                  aria-label="Flag never-approved notes"
                  className="web-switch"
                  disabled={busy}
                  onClick={() =>
                    void save(
                      setStale(policy, {
                        flagUnapprovedInManagedAfterDays: policy.stale.flagUnapprovedInManagedAfterDays === null ? 3 : null,
                      }),
                    )
                  }
                />
              </span>
            </div>
            <div className="web-gov-row">
              <span>
                Stale notes and AI / MCP reads
                <span className="web-features-muted"> Also applies to automation sources.</span>
              </span>
              <select
                aria-label="Stale notes and AI reads"
                value={policy.aiStaleMode}
                disabled={busy}
                onChange={(e) => void save(setAiMode(policy, e.target.value as GovernancePolicy["aiStaleMode"]))}
              >
                {AI_MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          </section>
        </div>

        {showPreview && (
          <aside className="web-features-preview" aria-label="Needs review preview">
            <div className="web-features-preview-head">
              <h2>Needs review</h2>
              <span className="web-features-pill">Preview</span>
              <button type="button" className="web-icon-btn" aria-label="Close preview" onClick={() => setShowPreview(false)}>
                {ICON.close}
              </button>
            </div>
            {feed.status !== "ready" ? (
              <p className="web-review-quiet">{feed.status === "error" ? feed.message : "Loading…"}</p>
            ) : (
              <>
                <p className="web-features-note web-gov-preview-sum">
                  What you see with these rules. {feed.counts.total === 1 ? "1 note" : `${feed.counts.total} notes`}
                  {feed.counts.overdue > 0 ? `, ${feed.counts.overdue} overdue` : ""}.
                </p>
                {items.length === 0 ? (
                  <p className="web-features-muted">Nothing needs a check.</p>
                ) : (
                  <ul className="web-gov-preview">
                    {items.slice(0, 6).map((item) => {
                      const reason = reasonLines(item, now)[0];
                      return (
                        <li key={item.docId}>
                          <strong>{itemLabel(item)}</strong>
                          {folderCrumb(item.relPath).length > 0 && (
                            <span className="web-features-muted">{folderCrumb(item.relPath).join(" / ")}</span>
                          )}
                          {reason && <span className={`web-gov-reason is-${item.state}`}>{reason.text}</span>}
                          <button type="button" className="web-btn" onClick={() => onOpenNote(item)}>
                            Open
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </aside>
        )}
      </div>
    </RefusedEdit.Provider>
    </SavedRevision.Provider>
  );
}
