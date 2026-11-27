// Saved filters (picked option C "New filter window" + option C "Inside the
// View menu", mockups + parity list in docs/design/filters/): the person's own
// lists of pages. This file is the window that makes and changes one, and the
// hook that reads them. Every decision is in the pure filtersModel.ts; the
// server decides which pages match.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ListFilter, Plus, X } from "lucide-react";
import type { ApiClient } from "../lib/api";
import type { FilterField, FilterOp, FilterOptions, SavedFilter } from "../lib/sidebarTypes";
import {
  addRule,
  canSaveFilter,
  draftOf,
  fieldHasValues,
  FILTER_FIELDS,
  FILTER_NAME_MAX,
  FILTER_RULES_MAX,
  filterError,
  filterNameProblem,
  matchLine,
  opOptions,
  valueOptions,
  wireRules,
  withField,
  type FilterDraft,
} from "./filtersModel";
import { useDialog } from "./RowMenu";

/**
 * The person's saved filters in this workspace. `null` while loading or when
 * this server does not offer them (the group is then left out). `upsert` and
 * `remove` show a save or a delete at once and then read the list again; a
 * read that was already out when they ran is dropped, so it cannot undo them.
 */
export function useSavedFilters(
  api: ApiClient,
  vaultId: string | null,
): { filters: SavedFilter[] | null; upsert: (saved: SavedFilter) => void; remove: (id: string) => void } {
  const [state, setState] = useState<{ vaultId: string; filters: SavedFilter[] | null } | null>(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (!vaultId) return;
    const mine = ++seq.current;
    api.listFilters(vaultId).then(
      (filters) => mine === seq.current && setState({ vaultId, filters }),
      // A failed re-read keeps the filters already on screen.
      () => mine === seq.current && setState((s) => (s && s.vaultId === vaultId ? s : { vaultId, filters: null })),
    );
  }, [api, vaultId, tick]);
  const change = useCallback(
    (apply: (filters: SavedFilter[]) => SavedFilter[]) => {
      seq.current++;
      setState((s) => (s && s.vaultId === vaultId && s.filters ? { vaultId: s.vaultId, filters: apply(s.filters) } : s));
      setTick((n) => n + 1);
    },
    [vaultId],
  );
  const upsert = useCallback(
    (saved: SavedFilter) => change((fs) => (fs.some((f) => f.id === saved.id) ? fs.map((f) => (f.id === saved.id ? saved : f)) : [...fs, saved])),
    [change],
  );
  const remove = useCallback((id: string) => change((fs) => fs.filter((f) => f.id !== id)), [change]);
  return { filters: state && state.vaultId === vaultId ? state.filters : null, upsert, remove };
}

const COUNT_DELAY_MS = 250;

/**
 * "New filter" and "Edit filter": a name, the rules a page must all meet, and
 * how many pages match right now. Save is one request; nothing is stored
 * before it.
 */
export function FilterDialog({
  api,
  vaultId,
  filter,
  taken,
  scope,
  onSaved,
  onDeleted,
  onClose,
}: {
  api: ApiClient;
  vaultId: string;
  /** The filter to change; null makes a new one. */
  filter: SavedFilter | null;
  /** The names this person's filters already have. */
  taken: readonly string[];
  /** The space the list is narrowed to, so "N pages match" is the number the list will show. */
  scope: { teamGroupId?: string; folderId?: string; subteams?: 1 };
  onSaved: (saved: SavedFilter) => void;
  onDeleted: (id: string) => void;
  onClose: () => void;
}) {
  const [options, setOptions] = useState<FilterOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The name is typed at once; the rules wait for what there is to pick from.
  const [name, setName] = useState(filter?.name ?? "");
  const [rulesDraft, setDraft] = useState<FilterDraft | null>(null);
  const draft = rulesDraft ? { ...rulesDraft, name } : null;
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);
  useDialog(onClose, nameRef);

  const [loadTick, setLoadTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    api.filterOptions(vaultId).then(
      (o) => {
        if (cancelled) return;
        setOptions(o);
        setDraft((d) => d ?? draftOf(filter, o));
      },
      (e) => !cancelled && setLoadError(filterError("load", e)),
    );
    return () => {
      cancelled = true;
    };
    // The filter is fixed for the life of the window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, vaultId, loadTick]);

  // How many pages match, a beat after the rules stop changing; only the newest answer lands.
  const rules = draft ? wireRules(draft.rules) : [];
  const rulesKey = JSON.stringify(rules);
  const scopeKey = JSON.stringify(scope);
  const countSeq = useRef(0);
  useEffect(() => {
    const mine = ++countSeq.current;
    setTotal(null);
    const asked = JSON.parse(rulesKey) as typeof rules;
    if (asked.length === 0) return;
    const timer = window.setTimeout(() => {
      api.countFilter(vaultId, asked, JSON.parse(scopeKey)).then(
        (n) => mine === countSeq.current && setTotal(n),
        () => mine === countSeq.current && setTotal(null),
      );
    }, COUNT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [api, vaultId, rulesKey, scopeKey]);

  const edit = (next: FilterDraft) => {
    setDraft(next);
    setError(null);
  };

  const save = async () => {
    if (!draft || busy) return;
    const problem = filterNameProblem(draft.name, taken, filter?.name ?? null);
    if (problem) return setError(problem);
    if (!canSaveFilter(draft)) return;
    setBusy("save");
    setError(null);
    try {
      onSaved(await api.saveFilter(vaultId, { id: draft.id ?? undefined, name: draft.name.trim(), rules: wireRules(draft.rules) }));
    } catch (e) {
      setError(filterError("save", e));
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!filter || busy) return;
    setBusy("delete");
    setError(null);
    try {
      await api.deleteFilter(vaultId, filter.id);
      onDeleted(filter.id);
    } catch (e) {
      // Already gone is what was asked for.
      if ((e as { status?: number })?.status === 404) return onDeleted(filter.id);
      setError(filterError("delete", e));
      setBusy(null);
      setConfirmDelete(false);
    }
  };

  const title = filter ? "Edit filter" : "New filter";
  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="web-move web-filter-dlg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-filter-dlg-title"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="web-filter-dlg-title">{title}</h2>
        <label className="web-filter-label" htmlFor="web-filter-name">
          Name
        </label>
        <span className="web-filter-name">
          <ListFilter aria-hidden="true" />
          <input
            id="web-filter-name"
            ref={nameRef}
            type="text"
            value={name}
            maxLength={FILTER_NAME_MAX}
            placeholder="HR policies to review"
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
        </span>

        <p className="web-filter-label" id="web-filter-rules-label">
          Show pages where
        </p>
        {!draft || !options ? (
          loadError ? (
            <p className="web-me-status is-error" role="alert">
              {loadError}{" "}
              <button type="button" className="web-filter-link" onClick={() => setLoadTick((n) => n + 1)}>
                Try again
              </button>
            </p>
          ) : (
            <p className="web-features-muted">Loading…</p>
          )
        ) : (
          <>
            <ul className="web-filter-rules" aria-labelledby="web-filter-rules-label">
              {draft.rules.map((r, i) => {
                const values = valueOptions(r, options);
                const change = (next: typeof r) => edit({ ...draft, rules: draft.rules.map((x) => (x.key === r.key ? next : x)) });
                return (
                  <li key={r.key} className="web-filter-rule">
                    <select
                      aria-label={`Rule ${i + 1}: what to look at`}
                      value={r.field}
                      onChange={(e) => change(withField(r, e.target.value as FilterField, options))}
                    >
                      {FILTER_FIELDS.map((f) => (
                        <option key={f.value} value={f.value} disabled={f.value !== r.field && !fieldHasValues(f.value, options)}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Rule ${i + 1}: how it compares`}
                      value={r.op}
                      onChange={(e) => change({ ...r, op: e.target.value as FilterOp })}
                    >
                      {opOptions(r.field).map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Rule ${i + 1}: value`}
                      value={r.value}
                      disabled={values.length === 0}
                      onChange={(e) => change({ ...r, value: e.target.value })}
                    >
                      {values.length === 0 && <option value="">Nothing to pick yet</option>}
                      {values.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="web-icon-btn web-filter-rule-x"
                      aria-label={`Remove rule ${i + 1}`}
                      disabled={draft.rules.length === 1}
                      onClick={() => edit({ ...draft, rules: draft.rules.filter((x) => x.key !== r.key) })}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
            {draft.rules.length < FILTER_RULES_MAX && (
              <button type="button" className="web-filter-link web-filter-add" onClick={() => edit({ ...draft, rules: addRule(draft.rules, options) })}>
                <Plus aria-hidden="true" />
                Add a rule
              </button>
            )}
          </>
        )}

        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}

        {confirmDelete ? (
          <div className="web-filter-foot">
            <span className="web-filter-match">Delete this filter? No page is changed.</span>
            <span className="web-filter-actions">
              <button type="button" className="web-btn" disabled={busy !== null} onClick={() => setConfirmDelete(false)}>
                Keep it
              </button>
              <button type="button" className="web-btn web-admin-danger" disabled={busy !== null} onClick={() => void remove()}>
                {busy === "delete" ? "Deleting…" : "Delete filter"}
              </button>
            </span>
          </div>
        ) : (
          <div className="web-filter-foot">
            <span className="web-filter-match" aria-live="polite">
              {matchLine(total)}
            </span>
            <span className="web-filter-actions">
              {filter && (
                <button type="button" className="web-filter-link web-filter-delete" disabled={busy !== null} onClick={() => setConfirmDelete(true)}>
                  Delete
                </button>
              )}
              <button type="button" className="web-btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="web-btn primary-soft" disabled={!draft || busy !== null || !canSaveFilter(draft)}>
                {busy === "save" ? "Saving…" : "Save filter"}
              </button>
            </span>
          </div>
        )}
      </form>
    </div>,
    document.body,
  );
}
