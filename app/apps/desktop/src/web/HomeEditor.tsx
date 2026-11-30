// "Edit home": the side panel an owner/admin edits the Home page in (picked
// option B). Banner / Links / Featured / News tabs (Featured and News picked
// option A) over one draft, saved in one PUT (the server replaces Home in
// full, and refuses with 409 when Home changed since it was read, e.g. an
// agent posted news meanwhile). Decisions live in homeEditModel.ts.

import { SHIELD_FILLED } from "./VerifiedShield";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ApiClient } from "../lib/api";
import type { OrgHome } from "../lib/homeTypes";
import { MEGAPHONE, useCoverImages } from "./HomeSections";
import { noteLabel } from "../lib/notePath";
import {
  COLOR_COUNT,
  EDIT_ICONS,
  addFeatured,
  applyPostForm,
  emptyPostForm,
  featuredSuggestions,
  moveFeatured,
  postFormEmpty,
  postFormDirty,
  postFormFor,
  POST_FORM_BUSY,
  type PostForm,
  EDIT_TABS,
  LIMITS,
  draftChanged,
  draftToHome,
  emptyGroup,
  emptyLink,
  deadLinkIds,
  homeToDraft,
  markDeadLinks,
  saveErrorText,
  type EditTab,
  type GroupDraft,
  type HomeDraft,
  type LinkDraft,
  type NoteChoice,
} from "./homeEditModel";
import { tileTint } from "./homeModel";

export function HomeEditor({
  api,
  orgId,
  vaultId,
  vaultName,
  home,
  notes,
  initialTab,
  iconFor,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  orgId: string;
  vaultId: string;
  vaultName: string;
  home: OrgHome | null;
  notes: readonly NoteChoice[];
  initialTab: EditTab;
  iconFor: (icon: string) => ReactNode;
  onClose: () => void;
  onSaved: () => void;
}) {
  const loaded = useMemo(() => homeToDraft(home), [home]);
  const [draft, setDraft] = useState<HomeDraft>(loaded);
  // The Home the draft was made from: a save says it was based on this one, even
  // if the page reads a newer Home while the panel is open.
  const [baseUpdatedAt] = useState<string | null>(home?.updatedAt ?? null);
  const [tab, setTab] = useState<EditTab>(initialTab);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [picker, setPicker] = useState<string | null>(null);
  const titleId = useId();
  const listId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<PostForm>(emptyPostForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    let cancelled = false;
    api.listOrgGroups(orgId).then(
      (gs) => !cancelled && setTeams(gs.map((g) => ({ id: g.id, name: g.name })).sort((a, b) => a.name.localeCompare(b.name))),
      (e) => console.warn("[home] teams unavailable", e),
    );
    return () => {
      cancelled = true;
    };
  }, [api, orgId]);
  const teamName = (id: string | null) =>
    id ? (teams.find((t) => t.id === id)?.name ?? home?.news.find((n) => n.group?.id === id)?.group?.name ?? null) : null;
  const thumbs = useCoverImages(api, draft.featured);
  const suggestions = useMemo(() => featuredSuggestions(query, notes, draft), [query, notes, draft]);
  const changed = draftChanged(draft, loaded) || !postFormEmpty(form);
  /** Every change the person makes clears the last problem shown. */
  const edit = (next: (d: HomeDraft) => HomeDraft) => {
    setError(null);
    setDraft(next);
  };

  // Names a note can be picked by: its stem, or its path where two share one.
  const noteNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of notes) counts.set(noteLabel(n.path).toLowerCase(), (counts.get(noteLabel(n.path).toLowerCase()) ?? 0) + 1);
    return notes
      .map((n) => ((counts.get(noteLabel(n.path).toLowerCase()) ?? 0) > 1 ? n.path.replace(/\.md$/i, "") : noteLabel(n.path)))
      .sort((a, b) => a.localeCompare(b));
  }, [notes]);

  const requestClose = () => {
    if (saving) return;
    if (changed) setConfirmDiscard(true);
    else onClose();
  };

  // Give focus back to whatever opened the panel when it closes. Declared
  // before the autofocus below, because effects run in order and this one
  // must see the opener, not the panel's first field. After a save the edit
  // buttons are re-drawn once the new Home is read back, so a detached opener
  // is found again by its data-home-edit name for a few seconds.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const name = opener?.dataset.homeEdit ?? null;
    return () => {
      if (opener?.isConnected) return opener.focus();
      if (!name) return;
      const until = Date.now() + 3000;
      const find = () => {
        const again = document.querySelector<HTMLElement>(`[data-home-edit="${name}"]`);
        if (again) again.focus();
        else if (Date.now() < until) requestAnimationFrame(find);
      };
      requestAnimationFrame(find);
    };
  }, []);
  // Focus the first field when the panel opens; Escape closes (or asks first).
  useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>("input, textarea")?.focus();
  }, [tab]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (picker) setPicker(null);
      else if (confirmDiscard) setConfirmDiscard(false);
      else requestClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const setGroup = (gi: number, next: (g: GroupDraft) => GroupDraft) =>
    edit((d) => ({ ...d, groups: d.groups.map((g, i) => (i === gi ? next(g) : g)) }));
  const setLink = (gi: number, li: number, patch: Partial<LinkDraft>) =>
    setGroup(gi, (g) => ({ ...g, links: g.links.map((l, i) => (i === li ? { ...l, ...patch, dead: false } : l)) }));

  const save = async () => {
    setError(null);
    if (!postFormEmpty(form)) {
      setTab("news");
      setError(form.editing ? "Save the post you're editing, or discard it, first." : "Add the post in the box, or discard it, first.");
      return;
    }
    const result = draftToHome(draft, notes, vaultId);
    if (!result.ok) {
      setTab(result.tab);
      setError(result.message);
      return;
    }
    setSaving(true);
    try {
      await api.putOrgHome(orgId, result.home, baseUpdatedAt);
      onSaved();
      onClose();
    } catch (e) {
      const dead = markDeadLinks(draft, deadLinkIds(e));
      if (dead.names.length > 0) {
        setDraft(dead.draft);
        setTab(dead.tab ?? "links");
        setError(
          `${dead.names.map((n) => `"${n}"`).join(", ")} ${dead.names.length === 1 ? "points" : "point"} at a page that was deleted. Remove it, or pick another page, then save.`,
        );
        return;
      }
      const why = saveErrorText(e);
      if (why.tab) setTab(why.tab);
      setError(why.message);
    } finally {
      setSaving(false);
    }
  };

  const textField = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    opts: { multiline?: boolean; max: number; hint?: string; placeholder?: string },
  ) => (
    <label className="web-home-edit-field">
      <span>{label}</span>
      {opts.multiline ? (
        <textarea value={value} maxLength={opts.max} placeholder={opts.placeholder} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input value={value} maxLength={opts.max} placeholder={opts.placeholder} onChange={(e) => onChange(e.target.value)} />
      )}
      {opts.hint && <small>{opts.hint}</small>}
    </label>
  );

  // Portalled to <body>: the page column clips fixed children.
  return createPortal(
    <div className="web-home-edit-layer">
      <div className="web-home-edit-scrim" onClick={requestClose} />
      <div className="web-home-edit" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panelRef}>
        <header className="web-home-edit-head">
          <h2 id={titleId}>Edit home</h2>
          <p>Everyone in {vaultName} sees this page. Changes show as soon as you save.</p>
          <fieldset className="web-home-edit-lock" disabled={saving}>
          <div className="web-home-edit-tabs" role="tablist" aria-label="Part of Home">
            {EDIT_TABS.map((t) => (
              <button
                key={t.tab}
                type="button"
                role="tab"
                aria-selected={tab === t.tab}
                className={tab === t.tab ? "is-active" : undefined}
                onClick={() => {
                  setTab(t.tab);
                  setPicker(null);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
          </fieldset>
        </header>

        <fieldset className="web-home-edit-body web-home-edit-lock" role="tabpanel" disabled={saving}>
          {tab === "banner" && (
            <>
              {textField("Title", draft.banner.title, (v) => edit((d) => ({ ...d, banner: { ...d.banner, title: v } })), {
                max: LIMITS.title,
                placeholder: `Welcome to ${vaultName}`,
              })}
              {textField("Message", draft.banner.body, (v) => edit((d) => ({ ...d, banner: { ...d.banner, body: v } })), {
                multiline: true,
                max: LIMITS.body,
                hint: "Plain text, up to 1,000 characters. Leave both empty to hide the banner.",
              })}
            </>
          )}

          {tab === "featured" && (
            <>
              <p className="web-home-edit-hint">
                Pick the pages everyone should see. The first three show on Home, <strong>See all</strong> shows every one. Each card
                uses the page's own cover picture.
              </p>
              <div className="web-home-edit-search">
                <span className="web-home-edit-search-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round">
                    <circle cx="11" cy="11" r="6" />
                    <path d="m16 16 4 4" />
                  </svg>
                </span>
                <input
                  aria-label="Add a page"
                  value={query}
                  placeholder={draft.featured.length >= LIMITS.featured ? `Home features ${LIMITS.featured} pages. Remove one to add another.` : "Add a page… type its name"}
                  disabled={draft.featured.length >= LIMITS.featured}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || suggestions.length === 0) return;
                    e.preventDefault();
                    const next = addFeatured(draft, suggestions[0], vaultId);
                    if (next) edit(() => next);
                    setQuery("");
                  }}
                />
                {suggestions.length > 0 && (
                  <ul className="web-home-edit-suggest" role="listbox" aria-label="Pages">
                    {suggestions.map((n) => (
                      <li key={n.docId}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={false}
                          onClick={() => {
                            const next = addFeatured(draft, n, vaultId);
                            if (next) edit(() => next);
                            setQuery("");
                          }}
                        >
                          <strong>{noteLabel(n.path)}</strong>
                          <span>{n.path.replace(/\.md$/i, "")}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="web-home-edit-count">
                On Home now · {draft.featured.length} of {LIMITS.featured}
              </div>
              {draft.featured.length === 0 ? (
                <p className="web-home-edit-quiet">Nothing featured yet. Type a page's name above.</p>
              ) : (
                <ol className="web-home-edit-featured">
                  {draft.featured.map((f, i) => {
                    const name = f.title ?? "A page you can't open";
                    const img = thumbs.get(f.docId);
                    return (
                      <li
                        key={f.key}
                        className={`web-home-edit-feat${f.dead ? " is-dead" : ""}${dragFrom === i ? " is-dragging" : ""}`}
                        draggable
                        onDragStart={(e) => {
                          setDragFrom(i);
                          e.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={() => setDragFrom(null)}
                        onDragOver={(e) => {
                          if (dragFrom === null) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          if (dragFrom !== null) edit((d) => moveFeatured(d, dragFrom, i));
                          setDragFrom(null);
                        }}
                      >
                        <span className="web-home-edit-grip" aria-hidden="true">
                          ⋮⋮
                        </span>
                        <span className="web-home-edit-num">{i + 1}</span>
                        <span
                          className="web-home-edit-thumb"
                          style={f.cover.kind === "preset" ? { background: f.cover.background } : undefined}
                          aria-hidden="true"
                        >
                          {img && <img src={img} alt="" />}
                        </span>
                        <span className="web-home-edit-feat-text">
                          <strong className={f.title ? undefined : "is-muted"}>{name}</strong>
                          <span className="web-home-edit-feat-meta">
                            {f.dead ? (
                              <span className="web-home-edit-dead">This page was deleted.</span>
                            ) : (
                              <>
                                {f.team && <span>{f.team}</span>}
                                {f.team && f.verified !== null && <span aria-hidden="true">·</span>}
                                {f.verified === true && (
                                  <span className="web-home-verified">
                                    {SHIELD_FILLED}
                                    Verified
                                  </span>
                                )}
                                {f.verified === false && <span className="web-home-unverified">Not verified</span>}
                              </>
                            )}
                          </span>
                        </span>
                        <span className="web-home-edit-feat-acts">
                          <button
                            type="button"
                            className="web-home-edit-x"
                            aria-label={`Move ${name} up`}
                            disabled={i === 0}
                            onClick={() => edit((d) => moveFeatured(d, i, i - 1))}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="web-home-edit-x"
                            aria-label={`Move ${name} down`}
                            disabled={i === draft.featured.length - 1}
                            onClick={() => edit((d) => moveFeatured(d, i, i + 1))}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="web-home-edit-x"
                            aria-label={`Take ${name} off Home`}
                            onClick={() => edit((d) => ({ ...d, featured: d.featured.filter((_, j) => j !== i) }))}
                          >
                            ✕
                          </button>
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
              <p className="web-home-edit-hint">
                Drag to reorder. A page someone can't open is never shown to them. A page with no cover gets a plain colour.
              </p>
            </>
          )}

          {tab === "news" && (
            <>
              <p className="web-home-edit-hint">
                Short posts for everyone, newest first. Home shows the latest three, <strong>All news</strong> shows every post.
              </p>
              <datalist id={listId}>
                {noteNames.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
              <section className="web-home-edit-post" aria-label={form.editing ? "Edit post" : "New post"}>
                <h3>{form.editing ? "Edit post" : "New post"}</h3>
                {textField("Title", form.title, (v) => (setFormError(null), setForm((f) => ({ ...f, title: v }))), {
                  max: LIMITS.title,
                  placeholder: "Office closed Friday",
                })}
                {textField("Short text", form.body, (v) => (setFormError(null), setForm((f) => ({ ...f, body: v }))), {
                  multiline: true,
                  max: LIMITS.body,
                })}
                <label className="web-home-edit-field">
                  <span>From</span>
                  <select
                    value={form.groupId ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, groupId: e.target.value === "" ? null : e.target.value }))}
                  >
                    <option value="">No team</option>
                    {form.groupId && !teams.some((t) => t.id === form.groupId) && (
                      <option value={form.groupId}>{teamName(form.groupId) ?? "A team that no longer exists"}</option>
                    )}
                    {teams.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="web-home-edit-field">
                  <span>Opens (optional)</span>
                  <input
                    list={listId}
                    value={form.target}
                    placeholder="A page, or https://…"
                    onChange={(e) => (setFormError(null), setForm((f) => ({ ...f, target: e.target.value })))}
                  />
                </label>
                <small className="web-home-edit-post-hint">
                  Plain text, up to 1,000 characters. "From" is a team from Settings, Groups.
                </small>
                {formError && (
                  <p className="web-home-edit-error" role="alert">
                    {formError}
                  </p>
                )}
                <div className="web-home-edit-post-acts">
                  <button
                    type="button"
                    className="web-btn"
                    disabled={postFormEmpty(form) && !form.editing}
                    onClick={() => {
                      setForm(emptyPostForm());
                      setFormError(null);
                    }}
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    className="web-btn primary-dark"
                    onClick={() => {
                      const r = applyPostForm(draft, form, notes, vaultId);
                      if (!r.ok) return setFormError(r.message);
                      edit(() => r.draft);
                      setForm(emptyPostForm());
                      setFormError(null);
                    }}
                  >
                    {form.editing ? "Save post" : "Add post"}
                  </button>
                </div>
              </section>
              {draft.news.length === 0 ? (
                <p className="web-home-edit-quiet">No posts yet.</p>
              ) : (
                <ul className="web-home-edit-posts">
                  {draft.news.map((n) => (
                    <li key={n.key} className={`${n.dead ? "is-dead" : ""}${form.editing === n.key ? " is-editing" : ""}`}>
                      <span className="web-home-edit-post-icon" aria-hidden="true">
                        {MEGAPHONE}
                      </span>
                      <span className="web-home-edit-feat-text">
                        <strong>{n.title}</strong>
                        <span className="web-home-edit-feat-meta">
                          {n.dead ? (
                            <span className="web-home-edit-dead">It opens a page that was deleted.</span>
                          ) : (
                            [teamName(n.groupId), n.posted ?? "Not saved yet"].filter(Boolean).join(" · ")
                          )}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="web-home-edit-link-btn"
                        aria-label={`Edit ${n.title}`}
                        onClick={() => {
                          // The post already in the box keeps what was typed; another post waits
                          // until the box is added or discarded, so nothing typed is lost.
                          if (form.editing !== n.key) {
                            if (postFormDirty(form, draft.news)) return setFormError(POST_FORM_BUSY);
                            setForm(postFormFor(n));
                            setFormError(null);
                          }
                          panelRef.current?.querySelector<HTMLElement>(".web-home-edit-post input")?.focus();
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="web-home-edit-x"
                        aria-label={`Remove ${n.title}`}
                        onClick={() => {
                          edit((d) => ({ ...d, news: d.news.filter((x) => x.key !== n.key) }));
                          if (form.editing === n.key) setForm(emptyPostForm());
                        }}
                      >
                        ✕
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}

          {tab === "links" && (
            <>
              <datalist id={listId}>
                {noteNames.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
              {draft.groups.length === 0 && (
                <p className="web-home-edit-quiet">No links yet. Add a group, then the notes and pages people look for most.</p>
              )}
              {draft.groups.map((g, gi) => (
                <section key={g.key} className="web-home-edit-group">
                  <div className="web-home-edit-group-head">
                    <input
                      aria-label="Group name"
                      className="web-home-edit-group-title"
                      value={g.title}
                      maxLength={LIMITS.groupTitle}
                      placeholder="Group name, like Getting started"
                      onChange={(e) => setGroup(gi, (x) => ({ ...x, title: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="web-home-edit-x"
                      aria-label={`Remove group ${g.title || gi + 1}`}
                      onClick={() => edit((d) => ({ ...d, groups: d.groups.filter((_, i) => i !== gi) }))}
                    >
                      ✕
                    </button>
                  </div>
                  <div className="web-home-edit-cols" aria-hidden="true">
                    <span />
                    <span>Name</span>
                    <span>Opens</span>
                    <span />
                  </div>
                  {g.links.map((l, li) => {
                    const tint = tileTint(l.color);
                    const name = l.label.trim() || `link ${li + 1}`;
                    return (
                      <div key={l.key} className={`web-home-edit-link${l.dead ? " is-dead" : ""}`}>
                        <div className="web-home-edit-icon-wrap">
                          <button
                            type="button"
                            className="web-home-edit-icon"
                            style={{ background: tint.bg, color: tint.fg }}
                            aria-label={`Icon and colour for ${name}`}
                            aria-expanded={picker === l.key}
                            onClick={() => setPicker((p) => (p === l.key ? null : l.key))}
                          >
                            {iconFor(l.icon)}
                          </button>
                          {picker === l.key && (
                            <div className="web-home-edit-picker" role="group" aria-label={`Icon and colour for ${name}`}>
                              <div className="web-home-edit-picker-icons">
                                {EDIT_ICONS.map((ic) => (
                                  <button
                                    key={ic.icon}
                                    type="button"
                                    aria-label={ic.label}
                                    title={ic.label}
                                    aria-pressed={l.icon === ic.icon}
                                    onClick={() => setLink(gi, li, { icon: ic.icon })}
                                  >
                                    {iconFor(ic.icon)}
                                  </button>
                                ))}
                              </div>
                              <div className="web-home-edit-picker-colors">
                                {Array.from({ length: COLOR_COUNT }, (_, c) => (
                                  <button
                                    key={c}
                                    type="button"
                                    aria-label={`Colour ${c + 1}`}
                                    aria-pressed={l.color === c}
                                    style={{ background: tileTint(c).bg, borderColor: tileTint(c).fg }}
                                    onClick={() => setLink(gi, li, { color: c })}
                                  />
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                        <input
                          aria-label={`Name of link ${li + 1} in ${g.title || "this group"}`}
                          value={l.label}
                          maxLength={LIMITS.label}
                          placeholder="Your first week"
                          onChange={(e) => setLink(gi, li, { label: e.target.value })}
                        />
                        <input
                          aria-label={`What ${name} opens`}
                          list={listId}
                          value={l.target}
                          placeholder="A note, or https://…"
                          onChange={(e) => setLink(gi, li, { target: e.target.value })}
                        />
                        <button
                          type="button"
                          className="web-home-edit-x"
                          aria-label={`Remove ${name}`}
                          onClick={() => setGroup(gi, (x) => ({ ...x, links: x.links.filter((_, i) => i !== li) }))}
                        >
                          ✕
                        </button>
                        {l.dead && <small className="web-home-edit-dead">This note was deleted.</small>}
                      </div>
                    );
                  })}
                  {g.links.length < LIMITS.linksPerGroup && (
                    <button
                      type="button"
                      className="web-home-edit-add"
                      onClick={() => setGroup(gi, (x) => ({ ...x, links: [...x.links, emptyLink(x.links.length)] }))}
                    >
                      + Add link
                    </button>
                  )}
                </section>
              ))}
              {draft.groups.length < LIMITS.groups && (
                <button
                  type="button"
                  className="web-home-edit-add"
                  onClick={() => edit((d) => ({ ...d, groups: [...d.groups, emptyGroup()] }))}
                >
                  + Add group
                </button>
              )}
            </>
          )}
        </fieldset>

        <footer className="web-home-edit-foot">
          {error && (
            <p className="web-home-edit-error" role="alert">
              {error}
            </p>
          )}
          {confirmDiscard ? (
            <div className="web-home-edit-acts">
              <span className="web-home-edit-ask">Discard your changes?</span>
              <button type="button" className="web-btn" onClick={() => setConfirmDiscard(false)}>
                Keep editing
              </button>
              <button type="button" className="web-btn primary-dark" onClick={onClose}>
                Discard
              </button>
            </div>
          ) : (
            <div className="web-home-edit-acts">
              <button type="button" className="web-btn" onClick={requestClose} disabled={saving}>
                Cancel
              </button>
              <button type="button" className="web-btn primary-dark" onClick={() => void save()} disabled={saving || !changed}>
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
