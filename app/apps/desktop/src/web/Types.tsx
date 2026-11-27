// Page types (picked option B "A type is its set of properties", mockup +
// parity list in docs/design/types/): the window that sets a type up and the
// hook that reads the workspace's types. Every decision is in the pure
// typesModel.ts; the server decides which pages count as a type.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight, Calendar, Check, CircleHelp, Hash, Plus, SquareCheck, Tag, Type, Users, X } from "lucide-react";
import type { ApiClient } from "../lib/api";
import type { PageType, TypePropertyKind } from "../lib/sidebarTypes";
import { typeRowIcon } from "./iconModel";
import { PageIcon } from "./PageIcon";
import { useDialog } from "./RowMenu";
import { typeLabel } from "./sidebarModel";
import {
  addRow,
  canSaveType,
  changeRow,
  draftOfType,
  previewLines,
  propertiesProblem,
  PROPERTY_KEY_MAX,
  removeRow,
  TYPE_KINDS,
  TYPE_NAME_MAX,
  TYPE_PROPERTIES_MAX,
  typeError,
  typeIntro,
  typeNameProblem,
  wireProperties,
  type TypeDraft,
} from "./typesModel";

/**
 * The types this workspace set up. `null` while loading or on a server without
 * them (nothing about types is then offered). `upsert` and `remove` show a save
 * or a delete at once and then read again; a read already out is dropped.
 */
export function usePageTypes(
  api: ApiClient,
  vaultId: string | null,
): { types: PageType[] | null; canEdit: boolean; upsert: (saved: PageType) => void; remove: (key: string) => void } {
  const [state, setState] = useState<{ vaultId: string; types: PageType[] | null; canEdit: boolean } | null>(null);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (!vaultId) return;
    const mine = ++seq.current;
    api.listPageTypes(vaultId).then(
      (r) => mine === seq.current && setState({ vaultId, types: r.types, canEdit: r.canEdit }),
      // A failed re-read keeps what is on screen.
      () => mine === seq.current && setState((s) => (s && s.vaultId === vaultId ? s : { vaultId, types: null, canEdit: false })),
    );
  }, [api, vaultId, tick]);
  const change = useCallback(
    (apply: (types: PageType[]) => PageType[]) => {
      seq.current++;
      setState((s) => (s && s.vaultId === vaultId && s.types ? { ...s, types: apply(s.types) } : s));
      setTick((n) => n + 1);
    },
    [vaultId],
  );
  const upsert = useCallback(
    (saved: PageType) => change((ts) => (ts.some((t) => t.key === saved.key) ? ts.map((t) => (t.key === saved.key ? saved : t)) : [...ts, saved])),
    [change],
  );
  const remove = useCallback((key: string) => change((ts) => ts.filter((t) => t.key !== key)), [change]);
  const mine = state && state.vaultId === vaultId ? state : null;
  return { types: mine?.types ?? null, canEdit: mine?.canEdit ?? false, upsert, remove };
}

const KIND_ICON: Record<TypePropertyKind, typeof Type> = {
  text: Type,
  number: Hash,
  date: Calendar,
  checkbox: SquareCheck,
  tags: Tag,
  people: Users,
  pages: ArrowUpRight,
};

const PREVIEW_DELAY_MS = 250;

/**
 * "New type" and "Edit type": the type's properties, which of them a page must
 * have to be filed under it, and what that does to the pages there are now.
 * Save is one request; nothing is stored before it, and no page is changed.
 */
export function TypeDialog({
  api,
  vaultId,
  type,
  name: fixedName,
  taken,
  onSaved,
  onDeleted,
  onClose,
}: {
  api: ApiClient;
  vaultId: string;
  /** The set-up type to change; null when nobody set it up yet. */
  type: PageType | null;
  /** The type's name when the window was opened on one pages already say; null makes a new type. */
  name: string | null;
  /** The names of the types already set up. */
  taken: readonly string[];
  onSaved: (saved: PageType) => void;
  onDeleted: (key: string) => void;
  onClose: () => void;
}) {
  const editing = type !== null || fixedName !== null;
  const [draft, setDraft] = useState<TypeDraft>(() => draftOfType(type, fixedName ?? ""));
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [counts, setCounts] = useState<{ filed: number; partial: number } | null>(null);
  const firstRef = useRef<HTMLInputElement | null>(null);
  const addedRef = useRef<number | null>(null);
  useDialog(onClose, firstRef);

  // The two "N pages" lines, a beat after the properties stop changing; only the newest answer lands.
  const props = wireProperties(draft.rows);
  const askName = draft.name.trim();
  const previewKey = JSON.stringify({ name: askName, properties: props });
  const previewSeq = useRef(0);
  useEffect(() => {
    const mine = ++previewSeq.current;
    setCounts(null);
    const asked = JSON.parse(previewKey) as { name: string; properties: typeof props };
    if (asked.name === "" || !asked.properties.some((p) => p.required) || propertiesProblem(draft.rows)) return;
    const timer = window.setTimeout(() => {
      api.previewPageType(vaultId, asked).then(
        (c) => mine === previewSeq.current && setCounts(c),
        () => mine === previewSeq.current && setCounts(null),
      );
    }, PREVIEW_DELAY_MS);
    return () => window.clearTimeout(timer);
    // The rows are in previewKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, vaultId, previewKey]);

  const edit = (next: TypeDraft) => {
    setDraft(next);
    setError(null);
  };

  const save = async () => {
    if (busy || !canSaveType(draft)) return;
    const problem = typeNameProblem(draft.name, taken, editing) ?? propertiesProblem(draft.rows);
    if (problem) return setError(problem);
    setBusy("save");
    setError(null);
    try {
      onSaved(await api.savePageType(vaultId, { name: draft.name.trim(), properties: props }));
    } catch (e) {
      setError(typeError("save", e));
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!type || busy) return;
    setBusy("delete");
    setError(null);
    try {
      await api.deletePageType(vaultId, type.key);
      onDeleted(type.key);
    } catch (e) {
      // Already gone is what was asked for.
      if ((e as { status?: number })?.status === 404) return onDeleted(type.key);
      setError(typeError("delete", e));
      setBusy(null);
      setConfirmDelete(false);
    }
  };

  const intro = typeIntro(draft.name);
  const preview = previewLines(draft.name, draft.rows, counts);
  const shownName = draft.name.trim();
  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="web-move web-filter-dlg web-type-dlg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-type-dlg-title"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {editing ? (
          <h2 id="web-type-dlg-title" className="web-type-title">
            <PageIcon icon={typeRowIcon(shownName)} />
            {typeLabel(shownName)}
          </h2>
        ) : (
          <>
            <h2 id="web-type-dlg-title">New type</h2>
            <label className="web-filter-label" htmlFor="web-type-name">
              Name
            </label>
            <span className="web-filter-name">
              <PageIcon icon={typeRowIcon(shownName)} />
              <input
                id="web-type-name"
                ref={firstRef}
                type="text"
                value={draft.name}
                maxLength={TYPE_NAME_MAX}
                placeholder="Meeting"
                onChange={(e) => edit({ ...draft, name: e.target.value })}
              />
            </span>
          </>
        )}
        <p className="web-type-intro">
          {intro.lead} <code>{intro.code}</code>
          {intro.rest}
        </p>

        <p className="web-type-h" id="web-type-props-label">
          Properties
        </p>
        <ul className="web-type-props" aria-labelledby="web-type-props-label">
          {draft.rows.map((r, i) => {
            const Icon = KIND_ICON[r.kind];
            const label = r.key.trim() || `Property ${i + 1}`;
            return (
              <li key={r.id} className="web-type-prop">
                <Icon aria-hidden="true" />
                <input
                  ref={(el) => {
                    if (editing && i === 0) firstRef.current = el;
                    if (el && addedRef.current === r.id) {
                      addedRef.current = null;
                      el.focus();
                    }
                  }}
                  type="text"
                  className="web-type-prop-name"
                  aria-label={`Property ${i + 1}: name`}
                  value={r.key}
                  maxLength={PROPERTY_KEY_MAX}
                  placeholder="Property name"
                  onChange={(e) => edit(changeRow(draft, r.id, { key: e.target.value }))}
                />
                <select
                  className="web-type-prop-kind"
                  aria-label={`${label}: what it holds`}
                  value={r.kind}
                  onChange={(e) => edit(changeRow(draft, r.id, { kind: e.target.value as TypePropertyKind }))}
                >
                  {TYPE_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={`web-type-prop-req${r.required ? " is-on" : ""}`}
                  aria-pressed={r.required}
                  aria-label={`${label}: required`}
                  onClick={() => edit(changeRow(draft, r.id, { required: !r.required }))}
                >
                  {r.required ? "required" : "optional"}
                </button>
                <button
                  type="button"
                  className="web-icon-btn web-filter-rule-x"
                  aria-label={`Remove ${label}`}
                  onClick={() => edit(removeRow(draft, r.id))}
                >
                  <X aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
        {draft.rows.length < TYPE_PROPERTIES_MAX && (
          <button
            type="button"
            className="web-filter-link web-filter-add"
            onClick={() => {
              addedRef.current = draft.nextId;
              edit(addRow(draft));
            }}
          >
            <Plus aria-hidden="true" />
            Add property
          </button>
        )}

        <div className="web-type-preview" aria-live="polite">
          {"hint" in preview ? (
            <p className="web-type-line is-hint">{preview.hint}</p>
          ) : (
            preview.lines.map((l) => (
              <p key={l.mark} className="web-type-line">
                {l.mark === "yes" ? <Check aria-hidden="true" /> : <CircleHelp aria-hidden="true" />}
                <span className="web-type-line-text">{l.text}</span>
                <span className="web-type-line-count">{l.count}</span>
              </p>
            ))
          )}
        </div>

        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}

        {confirmDelete ? (
          <div className="web-filter-foot">
            <span className="web-filter-match">Delete this type's setup? No page is changed.</span>
            <span className="web-filter-actions">
              <button type="button" className="web-btn" disabled={busy !== null} onClick={() => setConfirmDelete(false)}>
                Keep it
              </button>
              <button type="button" className="web-btn web-admin-danger" disabled={busy !== null} onClick={() => void remove()}>
                {busy === "delete" ? "Deleting…" : "Delete type"}
              </button>
            </span>
          </div>
        ) : (
          <div className="web-filter-foot">
            <span className="web-filter-match" />
            <span className="web-filter-actions">
              {type && (
                <button type="button" className="web-filter-link web-filter-delete" disabled={busy !== null} onClick={() => setConfirmDelete(true)}>
                  Delete
                </button>
              )}
              <button type="button" className="web-btn" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="web-btn primary-soft" disabled={busy !== null || !canSaveType(draft)}>
                {busy === "save" ? "Saving…" : "Save"}
              </button>
            </span>
          </div>
        )}
      </form>
    </div>,
    document.body,
  );
}
