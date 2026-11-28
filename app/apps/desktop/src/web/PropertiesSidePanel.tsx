// The Properties side panel (picked option A, docs/design/relationships/): the
// open page's properties on top, then its relationships (Area, Belongs to,
// Related to, and any the page or its type adds) as cards of the pages they
// name, then the pages that link here.
//
// A relationship is an ordinary property whose values are `[[links]]`, so every
// add and remove here is one small edit of the page's properties, dispatched on
// the open editor like typing: it reaches teammates live, the `.md` and Yjs
// undo. Every decision is in the pure `relationsModel.ts`.

import { Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { PropertiesPanel } from "../components/properties/PropertiesPanel";
import type { ApiClient, PageFaceRow } from "../lib/api";
import { findFrontmatter } from "../lib/editor/frontmatter";
import type { SpanChange } from "../lib/frontmatter/edit";
import { parseFrontmatter, type PropEntry } from "../lib/frontmatter/parse";
import { shownIcon } from "./iconModel";
import { HIDDEN_PROPERTY_KEYS } from "./LiveNote";
import { PageIcon } from "./PageIcon";
import { LinkedFrom } from "./PageInfoPanel";
import { getPropertiesHandleSnapshot, subscribePropertiesHandle } from "./propertiesHandle";
import {
  cardFolder,
  cardLabel,
  isRelationEntry,
  pageTypeOf,
  pickerRows,
  planAddTarget,
  planRemoveTarget,
  relationCards,
  relationGroups,
  relationNameProblem,
  relationSlug,
  typeRelationKeys,
  type RelationGroup,
} from "./relationsModel";
import type { WebTreeNote } from "./tree";

const PAGE_GLYPH = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 3.5h7l4 4V20.5H7z" />
    <path d="M14 3.5v4h4M10 12.5h5M10 16h5" />
  </svg>
);

const LINKED_ICON = (
  <svg className="web-rel-linked-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 17 17 7M9 7h8v8" />
  </svg>
);

function readEntries(view: EditorView): { ok: true; entries: PropEntry[] } | { ok: false } {
  const fm = findFrontmatter(view.state.doc);
  if (!fm) return { ok: true, entries: [] };
  const parsed = parseFrontmatter(view.state.doc, fm);
  return parsed.ok ? { ok: true, entries: parsed.entries } : { ok: false };
}

const locked = (view: EditorView) => view.state.readOnly || !view.state.facet(EditorView.editable);

function dispatch(view: EditorView, changes: SpanChange[]): void {
  if (changes.length === 0) return;
  view.dispatch({ changes, annotations: Transaction.userEvent.of("input.properties.relation"), scrollIntoView: false });
}

export function PropertiesSidePanel({
  api,
  vaultId,
  docId,
  notes,
  types,
  onOpenNote,
  onShowSource,
}: {
  api: ApiClient;
  vaultId: string;
  docId: string;
  /** Every page this person can open (the tree's), which is what a link can name here. */
  notes: readonly WebTreeNote[];
  /** The workspace's set-up types (a type can say a property holds pages). */
  types: readonly { name: string; properties: readonly { key: string; kind: string }[] }[] | null;
  onOpenNote: (docId: string) => void;
  onShowSource: () => void;
}) {
  const snapshot = useSyncExternalStore(subscribePropertiesHandle, getPropertiesHandleSnapshot, getPropertiesHandleSnapshot);
  const view = snapshot.view;
  // Relationships named here that hold no page yet (nothing is written until the first page is added).
  const [pending, setPending] = useState<string[]>([]);
  // Which group's page search is open.
  const [adding, setAdding] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [problem, setProblem] = useState<{ key: string; text: string } | null>(null);
  const [faces, setFaces] = useState<ReadonlyMap<string, PageFaceRow>>(new Map());

  const read = view ? readEntries(view) : null;
  const entries = read?.ok ? read.entries : [];
  const offered = typeRelationKeys(types, pageTypeOf(entries));
  const readOnly = !view || locked(view);
  const groups = relationGroups(entries, offered, pending).filter((g) => !readOnly || g.targets.length > 0);
  const cards = groups.map((g) => relationCards(g, notes));

  // The icon and type of the pages the cards name, read once per page.
  const wanted = [...new Set(cards.flat().flatMap((c) => (c.note ? [c.note.docId] : [])))].sort();
  const wantedKey = wanted.join("\n");
  const facesRef = useRef(faces);
  facesRef.current = faces;
  useEffect(() => {
    const missing = wanted.filter((id) => !facesRef.current.has(id));
    if (missing.length === 0) return;
    let cancelled = false;
    api.pageFaces(vaultId, missing).then(
      (rows) => {
        if (cancelled) return;
        setFaces((prev) => {
          const next = new Map(prev);
          // A page with no answer keeps the plain icon, and is not asked for again.
          for (const id of missing) next.set(id, { docId: id, icon: null, type: null });
          for (const row of rows) next.set(row.docId, row);
          return next;
        });
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` is `wantedKey`
  }, [api, vaultId, wantedKey]);

  if (!view || !read) return <p className="muted web-props-note">Loading…</p>;
  if (!read.ok) {
    return (
      <div className="web-props">
        <p className="web-props-note">
          This page's properties are written in a way Noam won't rewrite, so they can't be changed here.
        </p>
        <button type="button" className="web-btn" onClick={onShowSource}>
          Show as YAML
        </button>
        <hr className="web-props-rule" />
        <LinkedFrom api={api} vaultId={vaultId} docId={docId} onOpenNote={onOpenNote} icon={LINKED_ICON} />
      </div>
    );
  }

  // Each edit is planned against the editor's text at the moment of the click.
  const act = (key: string, plan: (now: PropEntry[], group: RelationGroup | null) => SpanChange[] | string) => {
    if (locked(view)) {
      setProblem({ key, text: "You can't edit this page right now." });
      return false;
    }
    const now = readEntries(view);
    if (!now.ok) {
      setProblem({ key, text: "This page's properties changed and can't be edited here now." });
      return false;
    }
    const group = relationGroups(now.entries, typeRelationKeys(types, pageTypeOf(now.entries)), pending).find(
      (g) => relationSlug(g.key) === relationSlug(key),
    );
    const result = plan(now.entries, group ?? null);
    if (typeof result === "string") {
      setProblem({ key, text: result });
      return false;
    }
    setProblem(null);
    dispatch(view, result);
    return true;
  };

  const addPage = (key: string, note: WebTreeNote) =>
    act(key, (now, group) => {
      if (!group) return "That relationship is no longer on this page.";
      const planned = planAddTarget(view.state.doc, findFrontmatter(view.state.doc), now, group, note, notes);
      return planned.ok ? planned.changes : planned.reason;
    });

  const removePage = (key: string, index: number, target: string) =>
    act(key, (_now, group) => {
      // The list may have moved under us: only take out the link that was clicked.
      if (!group?.entry || group.targets[index] !== target) return "That page is no longer in this list.";
      return planRemoveTarget(view.state.doc, group.entry, index);
    });

  return (
    <div
      className="web-props"
      // Esc in a field ends that edit; it must not also close the whole panel.
      onKeyDown={(e) => {
        if (e.key === "Escape" && (e.target as HTMLElement).matches("input, textarea, select")) e.preventDefault();
      }}
    >
      <PropertiesPanel
        view={view}
        readOnly={readOnly}
        collapsed={false}
        onCollapsedChange={() => {}}
        layout="panel"
        hiddenKeys={HIDDEN_PROPERTY_KEYS}
        hideEntry={(entry, all) => isRelationEntry(entry, typeRelationKeys(types, pageTypeOf(all)))}
      />
      <hr className="web-props-rule" />
      <div className="web-rel" data-relationships="">
        {groups.length === 0 && <p className="muted web-props-note">This page has no relationships yet.</p>}
        {groups.map((group, gi) => (
          <section key={relationSlug(group.key)} className="web-rel-group" aria-label={group.label} data-relation={group.key}>
            <h3 className="web-rel-head">{group.label}</h3>
            {cards[gi]!.length > 0 && (
              <ul className="web-rel-cards">
                {cards[gi]!.map((card, i) => {
                  const face = card.note ? faces.get(card.note.docId) : undefined;
                  const label = cardLabel(card);
                  return (
                    <li key={`${i}:${card.target}`} className={`web-rel-card${card.note ? "" : " is-missing"}`}>
                      {card.note ? (
                        <button type="button" className="web-rel-open" onClick={() => onOpenNote(card.note!.docId)} title={`Open ${label}`}>
                          <PageIcon icon={shownIcon(face?.icon, face?.type)} />
                          <span className="web-rel-name">{label}</span>
                        </button>
                      ) : (
                        <span className="web-rel-open" title="No page with this name that you can open">
                          <span className="web-rel-name">{label}</span>
                          <span className="web-rel-missing">Not found</span>
                        </span>
                      )}
                      <span className="web-rel-glyph">{PAGE_GLYPH}</span>
                      {!readOnly && (
                        <button
                          type="button"
                          className="web-rel-remove"
                          aria-label={`Remove ${label} from ${group.label}`}
                          title="Remove"
                          onClick={() => removePage(group.key, i, card.target)}
                        >
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="m7 7 10 10M17 7 7 17" />
                          </svg>
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {!readOnly &&
              (adding === group.key ? (
                <PagePicker
                  label={group.label}
                  notes={notes}
                  exclude={new Set([docId, ...cards[gi]!.flatMap((c) => (c.note ? [c.note.docId] : []))])}
                  onPick={(note) => {
                    if (addPage(group.key, note)) {
                      setPending((p) => p.filter((k) => relationSlug(k) !== relationSlug(group.key)));
                      setAdding(null);
                    }
                  }}
                  onClose={() => setAdding(null)}
                />
              ) : (
                <button
                  type="button"
                  className="web-rel-add"
                  aria-label={`Add a page to ${group.label}`}
                  data-rel-add={group.key}
                  onClick={() => {
                    setProblem(null);
                    setNaming(false);
                    setAdding(group.key);
                  }}
                >
                  Add
                </button>
              ))}
            {problem?.key === group.key && (
              <p className="web-rel-problem" role="alert">
                {problem.text}
              </p>
            )}
          </section>
        ))}
        {!readOnly &&
          (naming ? (
            <RelationName
              problemFor={(name) => relationNameProblem(name, entries, groups)}
              onAdd={(name) => {
                const key = relationSlug(name);
                setPending((p) => [...p, key]);
                setNaming(false);
                setAdding(key);
              }}
              onClose={() => setNaming(false)}
            />
          ) : (
            <button
              type="button"
              className="web-btn web-rel-new"
              onClick={() => {
                setAdding(null);
                setNaming(true);
              }}
            >
              + Add relationship
            </button>
          ))}
      </div>
      <hr className="web-props-rule" />
      <LinkedFrom api={api} vaultId={vaultId} docId={docId} onOpenNote={onOpenNote} icon={LINKED_ICON} />
    </div>
  );
}

/** The "Add" box once it is open: type to find a page, arrows and Enter to pick it, Esc to close. */
function PagePicker({
  label,
  notes,
  exclude,
  onPick,
  onClose,
}: {
  label: string;
  notes: readonly WebTreeNote[];
  exclude: ReadonlySet<string>;
  onPick: (note: WebTreeNote) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const rows = pickerRows(notes, query, exclude);
  const active = Math.min(at, Math.max(0, rows.length - 1));
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length > 0) setAt((active + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const hit = rows[active];
      if (hit) onPick(hit);
    } else if (e.key === "Escape") {
      // Esc closes the search, not the whole panel.
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };
  return (
    <div
      className="web-rel-picker"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onClose();
      }}
    >
      <input
        ref={inputRef}
        className="web-rel-input"
        type="text"
        role="combobox"
        aria-label={`Find a page to add to ${label}`}
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={rows[active] ? `${listId}-${active}` : undefined}
        aria-autocomplete="list"
        placeholder="Find a page…"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setAt(0);
        }}
        onKeyDown={onKey}
      />
      <ul className="web-rel-results" id={listId} role="listbox" aria-label="Pages">
        {rows.length === 0 && (
          <li className="web-rel-none muted" role="presentation">
            {query.trim() === "" ? "No other pages to add." : "No page with that name."}
          </li>
        )}
        {rows.map((note, i) => (
          <li
            key={note.docId}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === active}
            className={`web-rel-result${i === active ? " is-active" : ""}`}
            // Keep focus in the box, so the click lands before the blur closes it.
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setAt(i)}
            onClick={() => onPick(note)}
          >
            <span className="web-rel-result-name">{note.label}</span>
            {cardFolder(note.path) && <span className="web-rel-result-folder muted">{cardFolder(note.path)}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "+ Add relationship" once it is open: a name, Enter or Add to make it, Esc to close. */
function RelationName({
  problemFor,
  onAdd,
  onClose,
}: {
  problemFor: (name: string) => string | null;
  onAdd: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  const submit = () => {
    const refused = problemFor(name);
    if (refused) setProblem(refused);
    else onAdd(name);
  };
  return (
    <form
      className="web-rel-naming"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null) && name.trim() === "") onClose();
      }}
    >
      <div className="web-rel-naming-row">
        <input
          ref={inputRef}
          className="web-rel-input"
          type="text"
          aria-label="Name the relationship"
          aria-invalid={problem ? true : undefined}
          placeholder="Name it, like Depends on"
          autoComplete="off"
          maxLength={60}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setProblem(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
        />
        <button type="submit" className="web-btn primary-soft">
          Add
        </button>
        <button type="button" className="web-btn" onClick={onClose}>
          Cancel
        </button>
      </div>
      {problem && (
        <p className="web-rel-problem" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}
