// Space settings › Knowledge base (picked option B "Plain settings", mockups +
// parity list in `docs/design/kb-settings/`). Four plain rows with the defaults
// filled in, a closed Advanced section, and one explicit Save that sends the
// whole settings (`PUT /api/knowledge-bases/:folderId/settings`). For workspace
// owners and admins and the team's leads; the server decides who that is.
// Every decision lives in `kbSettingsModel.ts`.

import { useEffect, useId, useRef, useState } from "react";
import { ApiError, type ApiClient } from "../lib/api";
import type { KbReviewer, KbSettings, KbSettingsView, KbTypeRule } from "../lib/knowledgeBaseTypes";
import {
  OVERDUE_CHOICES,
  RECHECK_UNITS,
  addReviewer,
  advancedSummary,
  checkTypeRule,
  everyText,
  isDirty,
  joinDays,
  lastChangedText,
  pageRulesText,
  pageStem,
  readChoices,
  removeFromList,
  removeReviewer,
  removeTypeRule,
  reviewerChips,
  reviewerOptions,
  saveBody,
  saveErrorText,
  sectionRows,
  showSectionsTable,
  setSectionReviewers,
  spaceName,
  splitDays,
  typeLabel,
  typeRuleDraft,
  unitLabel,
  upsertTypeRule,
  writerChoices,
  writerValue,
  type RecheckUnit,
  type SectionRow,
  type TypeRuleDraft,
} from "./kbSettingsModel";
import { ICON } from "./WebChrome";
import { SpaceSettingsTabs } from "./SpaceVerifiedPage";

type Load = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; view: KbSettingsView };

function loadErrorText(e: unknown): string {
  if (e instanceof ApiError && e.status === 403) {
    return "Only workspace owners and admins, or the team's leads, can change these settings.";
  }
  if (e instanceof ApiError && e.status === 404) return "This knowledge base isn't there any more.";
  return "Couldn't load these settings. Reload to try again.";
}

export function KnowledgeBaseSettingsPage({
  api,
  folderId,
  onOpenNote,
  onVerifiedTab = null,
  onAdminsTab = null,
}: {
  api: ApiClient;
  folderId: string;
  onOpenNote: (docId: string) => void;
  /** Opens Space settings › Verified pages (`SpaceVerifiedPage`). */
  onVerifiedTab?: (() => void) | null;
  /** Opens Space settings › Admins (`SpaceAdminsPage`), for a team's space; given the team. */
  onAdminsTab?: ((groupId: string) => void) | null;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });
    api.getKnowledgeBaseSettings(folderId).then(
      (view) => !cancelled && setLoad({ status: "ready", view }),
      (e) => !cancelled && setLoad({ status: "error", text: loadErrorText(e) }),
    );
    return () => {
      cancelled = true;
    };
  }, [api, folderId]);
  if (load.status !== "ready") {
    return (
      <div className="web-features web-review-quiet" role="status">
        {load.status === "loading" ? "Loading…" : load.text}
      </div>
    );
  }
  return (
    <SettingsForm
      key={folderId}
      api={api}
      initial={load.view}
      onOpenNote={onOpenNote}
      onVerifiedTab={onVerifiedTab}
      onAdminsTab={onAdminsTab}
    />
  );
}

function SettingsForm({
  api,
  initial,
  onOpenNote,
  onVerifiedTab,
  onAdminsTab,
}: {
  api: ApiClient;
  initial: KbSettingsView;
  onOpenNote: (docId: string) => void;
  onVerifiedTab: (() => void) | null;
  onAdminsTab: ((groupId: string) => void) | null;
}) {
  const [view, setView] = useState(initial);
  const [draft, setDraft] = useState<KbSettings>(initial.settings);
  const [recheckBad, setRecheckBad] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [state, setState] = useState<{ kind: "idle" | "saving" | "saved" } | { kind: "error"; text: string }>({
    kind: "idle",
  });
  // Each saved answer bumps this, so the re-check field re-reads the stored value.
  const [revision, setRevision] = useState(0);
  const name = spaceName(view);
  const dirty = isDirty(view.settings, draft);
  const change = (patch: Partial<KbSettings>) => {
    setDraft((d) => ({ ...d, ...patch }));
    if (state.kind !== "saving") setState({ kind: "idle" });
  };
  // The draft as it is now, so a save that answers after someone kept editing
  // leaves those later edits in place instead of putting back what it sent.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // Clearing or mistyping the re-check days leaves the draft alone but is an
  // edit too (Save is blocked while it is bad, so it was fine when Save ran).
  const recheckBadRef = useRef(recheckBad);
  recheckBadRef.current = recheckBad;
  const save = async () => {
    const sent = draft;
    setState({ kind: "saving" });
    try {
      const next = await api.putKnowledgeBaseSettings(view.knowledgeBase.folderId, saveBody(sent));
      setView(next);
      const editedSince = draftRef.current !== sent || recheckBadRef.current;
      if (!editedSince) {
        setDraft(next.settings);
        setRevision((r) => r + 1);
      }
      setState({ kind: editedSince ? "idle" : "saved" });
    } catch (e) {
      setState({ kind: "error", text: saveErrorText(e) });
    }
  };
  const ids = {
    reviewers: useId(),
    sections: useId(),
    alsoTell: useId(),
    read: useId(),
    writers: useId(),
    recheck: useId(),
    overdue: useId(),
    types: useId(),
  };
  const teamGroup = view.space.kind === "team" ? view.space.groupId : null;
  const sections = sectionRows(view, draft);
  const showSections = showSectionsTable(view, draft);
  const changed = lastChangedText(view);
  const blocked = recheckBad || ruleOpen;
  return (
    <div className="web-features web-kbs">
      <div className="web-features-main">
        <div className="web-kbs-col">
          <nav className="web-features-crumb" aria-label="Breadcrumb">
            <span>{name}</span>
            <span aria-hidden="true">/</span>
            <span aria-current="page">Space settings</span>
          </nav>
          <h1>{name} settings</h1>
          <SpaceSettingsTabs
            active="kb"
            onKnowledgeBase={null}
            onVerified={onVerifiedTab}
            onAdmins={teamGroup && onAdminsTab ? () => onAdminsTab(teamGroup) : null}
          />
          <section className="web-kbs-section" aria-labelledby="kbs-title">
            <h2 id="kbs-title">Knowledge base</h2>
            <p className="web-kbs-desc">Pages in the knowledge base are drafts until a reviewer publishes them.</p>

            <Row
              id={ids.reviewers}
              title="Reviewers"
              desc={
                showSections
                  ? "Publish and re-check pages in any section that has none of its own."
                  : "The people who publish pages and re-check them. Filled in from your company directory."
              }
            >
              <ReviewerPicker view={view} reviewers={draft.reviewers} labelledBy={ids.reviewers} onChange={(reviewers) => change({ reviewers })} />
            </Row>

            {showSections && (
              <SectionReviewers
                id={ids.sections}
                view={view}
                rows={sections}
                onChange={(folderId, reviewers) =>
                  change({ sectionReviewers: setSectionReviewers(draft.sectionReviewers, folderId, reviewers) })
                }
              />
            )}

            <Row id={ids.alsoTell} title="Also tell when pages need a check" desc="They see it in their Inbox. They can't publish.">
              <ReviewerPicker
                view={view}
                mode="list"
                reviewers={draft.alsoNotify ?? []}
                labelledBy={ids.alsoTell}
                onChange={(alsoNotify) => change({ alsoNotify: alsoNotify ?? [] })}
              />
            </Row>

            <Row
              id={ids.read}
              title="Who can read published pages"
              desc={
                view.space.kind === "team"
                  ? "Team only hides pages from everyone else's search, Ask and agents."
                  : "Everyone at the company can read what's published here."
              }
            >
              <span className="web-kbs-select-icon">
                {ICON.globe}
                <select aria-labelledby={ids.read} value={draft.readScope} onChange={() => change({ readScope: "company" })}>
                  {readChoices(view).map((c) => (
                    <option key={c.value} value={c.value} disabled={c.disabled}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </span>
            </Row>

            <Row id={ids.writers} title="Who can write drafts" desc="Drafts stay hidden from readers until they are published.">
              <select
                aria-labelledby={ids.writers}
                value={writerValue(view, draft.draftWriters)}
                onChange={(e) => change({ draftWriters: e.target.value as KbSettings["draftWriters"] })}
              >
                {writerChoices(view).map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Row>

            <Row id={ids.recheck} title="Re-check pages every" desc="Reviewers get a reminder when a page is due.">
              <RecheckField
                key={revision}
                days={draft.recheckDays}
                labelledBy={ids.recheck}
                onChange={(r) => {
                  setRecheckBad(r === null);
                  if (r !== null) change({ recheckDays: r });
                }}
              />
            </Row>

            <button
              type="button"
              className="web-kbs-advanced"
              aria-expanded={advanced}
              aria-controls="kbs-advanced"
              onClick={() => setAdvanced((a) => !a)}
            >
              <span className={`web-kbs-caret${advanced ? " is-open" : ""}`} aria-hidden="true">
                {ICON.chevron}
              </span>
              <span className="web-kbs-advanced-name">Advanced</span>
              <span className="web-kbs-advanced-sub"> · {advancedSummary(advanced)}</span>
            </button>
            {advanced && (
              <div className="web-kbs-box" id="kbs-advanced">
                <Row id={ids.overdue} title="When a page is overdue for a re-check" desc="What readers, Ask and agents get until a reviewer confirms it.">
                  <select
                    aria-labelledby={ids.overdue}
                    value={draft.overdueMode}
                    onChange={(e) => change({ overdueMode: e.target.value as KbSettings["overdueMode"] })}
                  >
                    {OVERDUE_CHOICES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </Row>
                <TypeRules
                  id={ids.types}
                  rules={draft.typeRules}
                  onEditing={setRuleOpen}
                  onChange={(typeRules) => change({ typeRules })}
                />
                <PageRules view={view} onOpenNote={onOpenNote} />
              </div>
            )}

            <div className="web-kbs-save">
              <button
                type="button"
                className="web-btn primary-dark web-kbs-save-btn"
                disabled={!dirty || blocked || state.kind === "saving"}
                onClick={() => void save()}
              >
                {state.kind === "saving" ? "Saving…" : "Save"}
              </button>
              <p className={`web-me-status${state.kind === "error" ? " is-error" : ""}`} role="status">
                {state.kind === "saved"
                  ? "Saved."
                  : state.kind === "error"
                    ? state.text
                    : ruleOpen
                      ? "Finish the rule you're editing first."
                      : dirty
                        ? "You have changes that aren't saved."
                        : changed ?? ""}
              </p>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function Row({ id, title, desc, children }: { id: string; title: string; desc: string; children: React.ReactNode }) {
  return (
    <div className="web-kbs-row">
      <div className="web-kbs-row-text">
        <h3 id={id}>{title}</h3>
        <p>{desc}</p>
      </div>
      <div className="web-kbs-row-control">{children}</div>
    </div>
  );
}

/** Count + unit. Reports the days, or null while what's typed can't be saved. */
function RecheckField({
  days,
  labelledBy,
  onChange,
}: {
  days: number;
  labelledBy: string;
  onChange: (days: number | null) => void;
}) {
  const start = splitDays(days);
  const [count, setCount] = useState(String(start.count));
  const [unit, setUnit] = useState<RecheckUnit>(start.unit);
  const [error, setError] = useState<string | null>(null);
  const report = (c: string, u: RecheckUnit) => {
    const r = joinDays(c, u);
    setError(r.ok ? null : r.message);
    onChange(r.ok ? r.days : null);
  };
  const n = Number(count);
  return (
    <span className="web-kbs-recheck">
      <span className="web-kbs-recheck-fields">
        <input
          type="text"
          inputMode="numeric"
          aria-labelledby={labelledBy}
          aria-invalid={error ? true : undefined}
          value={count}
          onChange={(e) => {
            setCount(e.target.value);
            report(e.target.value, unit);
          }}
        />
        <select
          aria-label="Unit"
          value={unit}
          onChange={(e) => {
            const u = e.target.value as RecheckUnit;
            setUnit(u);
            report(count, u);
          }}
        >
          {RECHECK_UNITS.map((u) => (
            <option key={u} value={u}>
              {unitLabel(u, Number.isFinite(n) ? n : 2)}
            </option>
          ))}
        </select>
      </span>
      {error && (
        <span className="web-kbs-field-error" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

function ReviewerPicker({
  view,
  reviewers,
  labelledBy,
  onChange,
  mode = "kb",
  autoOpen = false,
}: {
  view: KbSettingsView;
  reviewers: KbReviewer[] | null;
  labelledBy: string;
  onChange: (reviewers: KbReviewer[] | null) => void;
  /** "kb": the knowledge base's own list, where null is the default; "list": a plain list that may be empty. */
  mode?: "kb" | "list";
  /** Open the search right away (a section row's Change). */
  autoOpen?: boolean;
}) {
  const [open, setOpen] = useState(autoOpen);
  const [query, setQuery] = useState("");
  const wrap = useRef<HTMLDivElement>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);
  const chips = reviewerChips(view, reviewers);
  const options = open ? reviewerOptions(view, reviewers, query) : [];
  const close = () => {
    setOpen(false);
    setQuery("");
    addBtn.current?.focus();
  };
  return (
    <div className="web-kbs-reviewers" ref={wrap}>
      <ul className="web-kbs-chips" aria-labelledby={labelledBy}>
        {chips.map((c) => (
          <li key={c.key} className="web-kbs-chip">
            <span className="web-kbs-chip-mono" aria-hidden="true">
              {c.initials}
            </span>
            <span className="web-kbs-chip-name">{c.label}</span>
            {c.removable && c.reviewer && (
              <button
                type="button"
                className="web-kbs-chip-x"
                aria-label={`Remove ${c.label}`}
                onClick={() =>
                  onChange(mode === "list" ? removeFromList(reviewers ?? [], c.reviewer!) : removeReviewer(reviewers, c.reviewer!))
                }
              >
                {ICON.close}
              </button>
            )}
          </li>
        ))}
      </ul>
      <button
        ref={addBtn}
        type="button"
        className="web-kbs-link"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => (open ? close() : setOpen(true))}
      >
        + Add
      </button>
      {mode === "kb" && reviewers !== null && (
        <button type="button" className="web-kbs-link is-quiet" onClick={() => onChange(null)}>
          Use the default
        </button>
      )}
      {open && (
        <div
          className="web-kbs-pop"
          role="dialog"
          aria-label="Add a reviewer"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close();
            }
          }}
        >
          <input
            autoFocus
            type="search"
            placeholder="Search people and groups"
            aria-label="Search people and groups"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {reviewers === null && (
            <p className="web-kbs-pop-note">Adding someone replaces the default ({chips[0].label}).</p>
          )}
          <ul role="listbox" aria-label="People and groups">
            {options.length === 0 && <li className="web-kbs-pop-empty">Nobody else matches.</li>}
            {options.slice(0, 50).map((o) => (
              <li key={`${o.reviewer.kind}:${o.reviewer.id}`} role="option" aria-selected="false">
                <button
                  type="button"
                  onClick={() => {
                    onChange(addReviewer(reviewers, o.reviewer));
                    close();
                  }}
                >
                  <span>{o.label}</span>
                  <span className="web-kbs-pop-sub">{o.sub}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Reviewers by section: one row per section, its pages, its own reviewers or the fallback, and Change. */
function SectionReviewers({
  id,
  view,
  rows,
  onChange,
}: {
  id: string;
  view: KbSettingsView;
  rows: SectionRow[];
  onChange: (folderId: string, reviewers: KbReviewer[]) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <div className="web-kbs-sections">
      <div className="web-kbs-row-text">
        <h3 id={id}>Reviewers by section</h3>
        <p>Each section's pages go to its own reviewers. Leave one empty to use the reviewers above.</p>
      </div>
      <table className="web-kbs-sec-table" aria-labelledby={id}>
        <thead>
          <tr>
            <th scope="col">Section</th>
            <th scope="col">Pages</th>
            <th scope="col">Reviewers</th>
            <th scope="col">
              <span className="web-sr-only">Change</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const isEditing = editing === r.folderId;
            return (
              <tr key={r.folderId} className={isEditing ? "is-editing" : undefined}>
                <th scope="row" className="web-kbs-sec-name">
                  {r.name}
                </th>
                <td className="web-kbs-sec-pages">
                  <span className="web-kbs-sec-pages-n">{r.pages}</span>
                  <span className="web-kbs-sec-pages-word"> {r.pages === 1 ? "page" : "pages"}</span>
                </td>
                <td className="web-kbs-sec-who">
                  {isEditing ? (
                    <ReviewerPicker
                      view={view}
                      mode="list"
                      autoOpen={r.reviewers.length === 0}
                      reviewers={r.reviewers}
                      labelledBy={id}
                      onChange={(list) => onChange(r.folderId, list ?? [])}
                    />
                  ) : r.fallback ? (
                    <span className="web-kbs-sec-fallback">{r.fallback}</span>
                  ) : (
                    <ul className="web-kbs-chips" aria-label={`${r.name} reviewers`}>
                      {r.chips.map((c) => (
                        <li key={c.key} className="web-kbs-chip">
                          <span className="web-kbs-chip-mono" aria-hidden="true">
                            {c.initials}
                          </span>
                          <span className="web-kbs-chip-name">{c.label}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td className="web-kbs-sec-act">
                  <button
                    type="button"
                    className="web-kbs-link"
                    aria-label={isEditing ? `Done with ${r.name}` : `Change ${r.name} reviewers`}
                    onClick={() => setEditing(isEditing ? null : r.folderId)}
                  >
                    {isEditing ? "Done" : "Change"}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function TypeRules({
  id,
  rules,
  onEditing,
  onChange,
}: {
  id: string;
  rules: KbTypeRule[];
  onEditing: (open: boolean) => void;
  onChange: (rules: KbTypeRule[]) => void;
}) {
  // `editing`: the type of the row being changed, "" for a new row, null for none.
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => onEditing(editing !== null), [editing, onEditing]);
  // Closing Advanced unmounts this with a rule open: Save must not stay blocked.
  useEffect(() => () => onEditing(false), [onEditing]);
  const finish = () => setEditing(null);
  return (
    <div className="web-kbs-types">
      <div className="web-kbs-row-text">
        <h3 id={id}>Different rules for a kind of page</h3>
        <p>These win over the settings above. A page's kind is its Type property.</p>
      </div>
      <table className="web-kbs-table" aria-labelledby={id}>
        <thead>
          <tr>
            <th scope="col">Page type</th>
            <th scope="col">Re-check</th>
            <th scope="col">
              <span className="web-sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rules.map((r) =>
            editing === r.type ? (
              <RuleEditor
                key={r.type}
                rule={r}
                rules={rules}
                onCancel={finish}
                onDone={(rule) => {
                  onChange(upsertTypeRule(rules, r.type, rule));
                  finish();
                }}
                onRemove={() => {
                  onChange(removeTypeRule(rules, r.type));
                  finish();
                }}
              />
            ) : (
              <tr key={r.type}>
                <th scope="row">{typeLabel(r.type)}</th>
                <td>{everyText(r.recheckDays)}</td>
                <td className="web-kbs-table-act">
                  <button
                    type="button"
                    className="web-kbs-link is-quiet"
                    disabled={editing !== null}
                    aria-label={`Edit the ${typeLabel(r.type)} rule`}
                    onClick={() => setEditing(r.type)}
                  >
                    Edit
                  </button>
                </td>
              </tr>
            ),
          )}
          {editing === "" && (
            <RuleEditor
              rule={null}
              rules={rules}
              onCancel={finish}
              onDone={(rule) => {
                onChange(upsertTypeRule(rules, null, rule));
                finish();
              }}
            />
          )}
          {rules.length === 0 && editing === null && (
            <tr>
              <td colSpan={3} className="web-kbs-table-empty">
                No rules yet. Every page follows the settings above.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {editing === null && (
        <button type="button" className="web-kbs-link" onClick={() => setEditing("")}>
          + Add a rule
        </button>
      )}
    </div>
  );
}

function RuleEditor({
  rule,
  rules,
  onCancel,
  onDone,
  onRemove,
}: {
  rule: KbTypeRule | null;
  rules: KbTypeRule[];
  onCancel: () => void;
  onDone: (rule: KbTypeRule) => void;
  onRemove?: () => void;
}) {
  const [d, setD] = useState<TypeRuleDraft>(() => typeRuleDraft(rule));
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<TypeRuleDraft>) => {
    setD((x) => ({ ...x, ...patch }));
    setError(null);
  };
  const done = () => {
    const r = checkTypeRule(d, rules, rule ? rule.type : null, rule?.reviewersRequired ?? null);
    if (!r.ok) setError(r.message);
    else onDone(r.rule);
  };
  const n = Number(d.count);
  return (
    <tr className="web-kbs-rule-edit">
      <td colSpan={3}>
        <div
          className="web-kbs-rule-fields"
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
              e.preventDefault();
              done();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              onCancel();
            }
          }}
        >
          <label>
            <span>Page type</span>
            <input autoFocus value={d.type} placeholder="Policy" maxLength={80} onChange={(e) => set({ type: e.target.value })} />
          </label>
          <label>
            <span>Re-check</span>
            <span className="web-kbs-recheck-fields">
              {d.unit !== "never" && (
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label="How many"
                  value={d.count}
                  onChange={(e) => set({ count: e.target.value })}
                />
              )}
              <select
                aria-label={d.unit === "never" ? "Re-check" : "Unit"}
                value={d.unit}
                onChange={(e) => {
                  const unit = e.target.value as TypeRuleDraft["unit"];
                  set(unit !== "never" && d.count === "" ? { unit, count: "3" } : { unit });
                }}
              >
                {RECHECK_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {unitLabel(u, Number.isFinite(n) ? n : 2)}
                  </option>
                ))}
                <option value="never">never</option>
              </select>
            </span>
          </label>
        </div>
        {error && (
          <p className="web-kbs-field-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-kbs-rule-actions">
          <button type="button" className="web-btn primary-dark" onClick={done}>
            {rule ? "Done" : "Add rule"}
          </button>
          <button type="button" className="web-btn" onClick={onCancel}>
            Cancel
          </button>
          {onRemove && (
            <button type="button" className="web-kbs-link is-danger" onClick={onRemove}>
              Remove rule
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

function PageRules({ view, onOpenNote }: { view: KbSettingsView; onOpenNote: (docId: string) => void }) {
  const [open, setOpen] = useState(false);
  const { count, pages } = view.pageRules;
  return (
    <div className="web-kbs-row web-kbs-pages">
      <div className="web-kbs-row-text">
        <h3>Rules for a single page</h3>
        <p>{pageRulesText(count)}</p>
        {open && (
          <ul className="web-kbs-page-list">
            {pages.map((p) => (
              <li key={p.docId}>
                <button type="button" className="web-kbs-link" onClick={() => onOpenNote(p.docId)}>
                  {pageStem(p.relPath)}
                </button>
              </li>
            ))}
            {pages.length < count && <li className="web-kbs-pop-sub">and {count - pages.length} more</li>}
          </ul>
        )}
      </div>
      {count > 0 && (
        <div className="web-kbs-row-control">
          <button type="button" className="web-kbs-link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? "Hide pages" : "View pages"}
          </button>
        </div>
      )}
    </div>
  );
}
