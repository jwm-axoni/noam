// "Your helper": the two places a person edits their Ask mascot. Option A is
// the Personalize window (opened from the "Personalize" chip on the mascot in
// the Ask card; portalled to <body>, a bottom sheet below 700 px); option B is
// the Your helper page under Your settings. Both edit ONE shared copy
// (`useHelperPrefs`), so a save shows at once on the floating mascot, the card
// and the other surface. Mockups + parity list in `docs/design/ask-helper/`;
// every decision is in the pure `./helperModel`.

import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { AskMascot } from "./AskMascot";
import { useHelperPrefs, useMascotTheme } from "./HelperPrefs";
import {
  HELPER_ACCESSORIES,
  HELPER_COLORS,
  HELPER_INSTRUCTIONS_MAX,
  HELPER_NAME_MAX,
  HELPER_PAGE_LEDE,
  HELPER_PAGE_NOTE,
  HELPER_PAGE_TITLE,
  HELPER_SAFETY_LINE,
  HELPER_TONES,
  HELPER_WINDOW_TITLE,
  accessoryLabel,
  canSaveHelper,
  closeDecision,
  customSource,
  cycleAccessory,
  draftError,
  draftOnLoad,
  helperLoadNotice,
  instructionsPageLabel,
  isDirty,
  mascotVars,
  pageCandidates,
  resetDraft,
  type HelperLoadStatus,
  type HelperPageCandidate,
  type HelperPrefs,
} from "./helperModel";
import type { HelperPrefsResponse } from "../lib/askTypes";
import type { WebTreeNote } from "./tree";

type SetDraft = (update: (d: HelperPrefs) => HelperPrefs) => void;

/**
 * The draft both surfaces edit. It starts from the saved copy, and each time
 * that copy changes (the first load, a retry, a save made elsewhere) an
 * untouched draft follows it (`draftOnLoad`), so a surface opened before the
 * load answered never sits on the defaults or reads as changed.
 */
function useHelperDraft(saved: HelperPrefs): [HelperPrefs, (update: (d: HelperPrefs) => HelperPrefs) => void] {
  const [draft, setDraft] = useState<HelperPrefs>(saved);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const baseRef = useRef(saved);
  useEffect(() => {
    if (baseRef.current === saved) return;
    const next = draftOnLoad(draftRef.current, baseRef.current, saved);
    baseRef.current = saved;
    if (next !== draftRef.current) setDraft(next);
  }, [saved]);
  return [draft, setDraft];
}

/** While the saved copy loads, or when it failed: a quiet line instead of saving, with Retry after a failure. */
function LoadNotice({ status, onRetry, onClose }: { status: HelperLoadStatus; onRetry: () => void; onClose?: () => void }) {
  const text = helperLoadNotice(status);
  if (!text) return null;
  if (status === "loading") {
    return (
      <p className="web-helper-hint web-helper-loadnote" role="status" data-helper-load="loading">
        {text}
      </p>
    );
  }
  return (
    <div className="web-helper-error web-helper-loadnote" role="alert" data-helper-load="failed">
      <span>{text}</span>
      <button type="button" className="web-btn" onClick={onRetry}>
        Retry
      </button>
      {onClose && (
        <button type="button" className="web-btn" onClick={onClose}>
          Close
        </button>
      )}
    </div>
  );
}

function candidatesOf(notes: readonly WebTreeNote[]): HelperPageCandidate[] {
  return notes.filter((n) => !n.hidden).map((n) => ({ docId: n.docId, label: n.label, path: n.path }));
}

/** The folders a note sits in, for the picker's second line. */
function folderOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "";
}

// ── the pieces both surfaces share ───────────────────────────────────────────

/** The live preview: the mascot in the draft's colour and accessory, alive (still under reduced motion). */
function HelperPreview({ draft, setDraft, size, arrows }: { draft: HelperPrefs; setDraft: SetDraft; size: number; arrows: boolean }) {
  const label = accessoryLabel(draft.accessory);
  return (
    <div className="web-helper-preview" data-helper-preview="">
      {arrows && (
        <button
          type="button"
          className="web-helper-arrow"
          aria-label="Previous accessory"
          data-arrow="prev"
          onClick={() => setDraft((d) => ({ ...d, accessory: cycleAccessory(d.accessory, -1) }))}
        >
          ‹
        </button>
      )}
      <span className="web-helper-preview-stage">
        <AskMascot size={size} color={draft.color} accessory={draft.accessory} wakeOnMount />
      </span>
      {arrows && (
        <button
          type="button"
          className="web-helper-arrow"
          aria-label="Next accessory"
          data-arrow="next"
          onClick={() => setDraft((d) => ({ ...d, accessory: cycleAccessory(d.accessory, 1) }))}
        >
          ›
        </button>
      )}
      <span className="web-helper-sr" aria-live="polite">
        {draft.accessory === "none" ? "No accessory" : label}
      </span>
    </div>
  );
}

function NameField({ draft, setDraft, centered, inputRef }: { draft: HelperPrefs; setDraft: SetDraft; centered?: boolean; inputRef?: Ref<HTMLInputElement> }) {
  const id = useId();
  return (
    <div className={`web-helper-field web-helper-name${centered ? " is-centered" : ""}`}>
      {/* Centered under the preview, the window draws no label (the mockup's); the input is named either way. */}
      {!centered && (
        <label className="web-helper-label" htmlFor={id}>
          Name
        </label>
      )}
      <input
        id={id}
        aria-label={centered ? "Name" : undefined}
        ref={inputRef}
        value={draft.name}
        maxLength={HELPER_NAME_MAX + 8}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          const name = e.target.value;
          setDraft((d) => ({ ...d, name }));
        }}
      />
    </div>
  );
}

function ColorField({ draft, setDraft }: { draft: HelperPrefs; setDraft: SetDraft }) {
  const theme = useMascotTheme();
  const name = useId();
  return (
    <fieldset className="web-helper-field">
      <legend className="web-helper-label">Card colors</legend>
      <div className="web-helper-swatches">
        {HELPER_COLORS.map((c) => {
          const v = mascotVars(c.id, theme);
          return (
            <label key={c.id} className={`web-helper-swatch${draft.color === c.id ? " is-on" : ""}`} data-color={c.id}>
              <input
                type="radio"
                name={name}
                value={c.id}
                checked={draft.color === c.id}
                onChange={() => setDraft((d) => ({ ...d, color: c.id }))}
              />
              <span
                className="web-helper-dot"
                aria-hidden="true"
                style={{ background: `linear-gradient(135deg, ${v["--mascot-front"]} 50%, ${v["--mascot-back"]} 50%)` }}
              />
              <span>{c.label}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function AccessoryField({ draft, setDraft }: { draft: HelperPrefs; setDraft: SetDraft }) {
  const name = useId();
  return (
    <fieldset className="web-helper-field">
      <legend className="web-helper-label">Accessory</legend>
      <div className="web-helper-tiles">
        {HELPER_ACCESSORIES.map((a) => (
          <label key={a.id} className={`web-helper-tile${draft.accessory === a.id ? " is-on" : ""}`} data-accessory={a.id}>
            <input
              type="radio"
              name={name}
              value={a.id}
              checked={draft.accessory === a.id}
              onChange={() => setDraft((d) => ({ ...d, accessory: a.id }))}
            />
            <span className="web-helper-tile-art" aria-hidden="true">
              <AskMascot size={34} color={draft.color} accessory={a.id} still />
            </span>
            <span className="web-helper-tile-label">{a.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ToneCards({ draft, setDraft }: { draft: HelperPrefs; setDraft: SetDraft }) {
  const name = useId();
  return (
    <div className="web-helper-tones" role="radiogroup" aria-label="How it talks">
      {HELPER_TONES.map((t) => (
        <label key={t.id} className={`web-helper-tone${draft.tone === t.id ? " is-on" : ""}`} data-tone={t.id}>
          <input type="radio" name={name} value={t.id} checked={draft.tone === t.id} onChange={() => setDraft((d) => ({ ...d, tone: t.id }))} />
          <strong>{t.label}</strong>
          <span>{t.description}</span>
        </label>
      ))}
    </div>
  );
}

/** "Your own": typed text (≤ 1000), or a readable page picked from this workspace. */
function CustomTone({
  draft,
  setDraft,
  notes,
  page,
  footer,
}: {
  draft: HelperPrefs;
  setDraft: SetDraft;
  notes: readonly WebTreeNote[];
  page: HelperPrefsResponse["instructionsPage"] | null;
  footer?: ReactNode;
}) {
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const textId = useId();
  const all = useMemo(() => candidatesOf(notes), [notes]);
  const hits = useMemo(() => pageCandidates(all, query), [all, query]);
  const source = customSource(draft);
  const picked = instructionsPageLabel(draft.instructionsDocId, all, page);
  const count = draft.customInstructions?.length ?? 0;

  if (source === "page" && picked && !picking) {
    return (
      <div className="web-helper-custom" data-custom="page">
        <div className={`web-helper-page${picked.usable ? "" : " is-restricted"}`}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20zM14 3.5V8h4" />
          </svg>
          <span className="web-helper-page-name" data-helper-page="">
            {picked.label}
          </span>
          <button type="button" className="web-btn" onClick={() => setPicking(true)}>
            Change
          </button>
          <button type="button" className="web-btn" onClick={() => setDraft((d) => ({ ...d, instructionsDocId: null }))}>
            Write it instead
          </button>
        </div>
        <p className="web-helper-hint">{HELPER_PAGE_NOTE}</p>
        {footer}
      </div>
    );
  }
  if (picking) {
    return (
      <div className="web-helper-custom" data-custom="picker">
        <div className="web-helper-picker" data-helper-picker="">
          <input
            type="search"
            className="web-helper-picker-search"
            aria-label="Find a page"
            placeholder="Find a page…"
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                // Close the picker, not the window.
                e.preventDefault();
                e.stopPropagation();
                setPicking(false);
              }
            }}
          />
          <ul className="web-helper-picker-list" aria-label="Pages">
            {hits.length === 0 && <li className="web-helper-hint">No page matches.</li>}
            {hits.map((n) => (
              <li key={n.docId}>
                <button
                  type="button"
                  className="web-helper-picker-row"
                  onClick={() => {
                    setDraft((d) => ({ ...d, instructionsDocId: n.docId }));
                    setPicking(false);
                    setQuery("");
                  }}
                >
                  <span>{n.label}</span>
                  {folderOf(n.path) && <span className="web-helper-hint">{folderOf(n.path)}</span>}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="web-btn" onClick={() => setPicking(false)}>
            Cancel
          </button>
        </div>
        {footer}
      </div>
    );
  }
  return (
    <div className="web-helper-custom" data-custom="text">
      <textarea
        id={textId}
        aria-label="Your own style"
        className="web-helper-text"
        rows={3}
        maxLength={HELPER_INSTRUCTIONS_MAX}
        placeholder="Keep answers short. Use bullet points for steps."
        value={draft.customInstructions ?? ""}
        onChange={(e) => {
          const text = e.target.value;
          setDraft((d) => ({ ...d, customInstructions: text }));
        }}
      />
      <div className="web-helper-custom-row">
        <button type="button" className="web-btn" onClick={() => setPicking(true)}>
          Use a page instead…
        </button>
        <span className="web-helper-count" aria-live="polite">
          {count} / {HELPER_INSTRUCTIONS_MAX}
        </span>
      </div>
      {footer}
    </div>
  );
}

// ── option A: the Personalize window ─────────────────────────────────────────

export function HelperWindow({ onClose, notes }: { onClose: () => void; notes: readonly WebTreeNote[] }) {
  const { saved, page, status, retry, save } = useHelperPrefs();
  const [draft, setDraftState] = useHelperDraft(saved);
  const setDraft: SetDraft = (update) => {
    setDraftState(update);
    setError(null);
  };
  const saveable = canSaveHelper(status);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const confirmingRef = useRef(confirming);
  confirmingRef.current = confirming;

  /** Esc or a click outside: close at once, or ask first when there are unsaved changes. */
  const requestClose = () => {
    if (busy) return;
    if (closeDecision(draftRef.current, savedRef.current) === "close") onClose();
    else setConfirming(true);
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  useEffect(() => {
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Esc inside the page picker closes the picker (its own handler), not the window.
      if (e.target instanceof Element && e.target.closest("[data-helper-picker]")) return;
      e.preventDefault();
      e.stopPropagation();
      if (confirmingRef.current) setConfirming(false);
      else requestCloseRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  const done = async () => {
    if (!saveable) return;
    const why = draftError(draft);
    if (why) {
      setError(why);
      if (why.toLowerCase().includes("name")) nameRef.current?.focus();
      return;
    }
    if (!isDirty(draft, saved)) {
      onClose();
      return;
    }
    setBusy(true);
    const r = await save(draft);
    setBusy(false);
    if (r.ok) onClose();
    else setError(r.error);
  };

  return createPortal(
    <div className="web-helper-layer">
      <div className="web-helper-scrim" aria-hidden="true" onClick={() => requestClose()} />
      <div ref={panelRef} className="web-helper-window" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <span className="web-helper-grab" aria-hidden="true" />
        <h2 id={titleId} className="web-helper-title">
          {HELPER_WINDOW_TITLE}
        </h2>
        <HelperPreview draft={draft} setDraft={setDraft} size={112} arrows />
        <NameField draft={draft} setDraft={setDraft} centered inputRef={nameRef} />
        <ColorField draft={draft} setDraft={setDraft} />
        <AccessoryField draft={draft} setDraft={setDraft} />
        <div className="web-helper-field">
          <div className="web-helper-label">How it talks</div>
          <ToneCards draft={draft} setDraft={setDraft} />
          {draft.tone === "custom" && <CustomTone draft={draft} setDraft={setDraft} notes={notes} page={page} />}
        </div>
        <LoadNotice status={status} onRetry={retry} onClose={onClose} />
        {error && (
          <p className="web-helper-error" role="alert">
            {error}
          </p>
        )}
        {confirming ? (
          <footer className="web-helper-foot is-confirm" role="alertdialog" aria-label="Discard your changes?">
            <p>Discard your changes?</p>
            <button type="button" className="web-btn" autoFocus onClick={() => setConfirming(false)}>
              Keep editing
            </button>
            <button type="button" className="web-btn primary-dark" onClick={onClose}>
              Discard
            </button>
          </footer>
        ) : (
          <footer className="web-helper-foot">
            <p>{HELPER_SAFETY_LINE}</p>
            <button type="button" className="web-btn web-helper-reset" disabled={busy} onClick={() => setDraft(() => resetDraft())}>
              Reset
            </button>
            <button type="button" className="web-btn primary-dark" disabled={busy || !saveable} onClick={() => void done()}>
              {busy ? "Saving…" : "Done"}
            </button>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ── option B: the Your helper page ───────────────────────────────────────────

/**
 * The page saves with its Save button, never on each change: the name and the
 * "Your own" text are typed, and a PUT per keystroke would replace the whole
 * row dozens of times (and fail half-typed names). Reset puts the defaults in
 * the draft; Save keeps them.
 */
export function HelperSettingsPage({ notes }: { notes: readonly WebTreeNote[] }) {
  const { saved, page, status, retry, save } = useHelperPrefs();
  const [draft, setDraftState] = useHelperDraft(saved);
  const saveable = canSaveHelper(status);
  const [state, setState] = useState<{ kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "error"; text: string }>({ kind: "idle" });
  const setDraft: SetDraft = (update) => {
    setDraftState(update);
    setState((s) => (s.kind === "saving" ? s : { kind: "idle" }));
  };
  const dirty = isDirty(draft, saved);

  const onSave = async () => {
    if (!saveable) return;
    const why = draftError(draft);
    if (why) {
      setState({ kind: "error", text: why });
      return;
    }
    setState({ kind: "saving" });
    const r = await save(draft);
    setState(r.ok ? { kind: "saved" } : { kind: "error", text: r.error });
  };

  return (
    <div className="web-features web-me web-helper-pageview">
      <div className="web-features-main">
        <div className="web-me-col">
          <h1>{HELPER_PAGE_TITLE}</h1>
          <p className="web-features-lede">{HELPER_PAGE_LEDE}</p>
          <LoadNotice status={status} onRetry={retry} />
          <section className="web-me-card web-helper-look" aria-label="How it looks">
            <div className="web-helper-two">
              <div className="web-helper-preview-box">
                <HelperPreview draft={draft} setDraft={setDraft} size={120} arrows={false} />
                <span className="web-helper-hint">Live preview</span>
              </div>
              <div className="web-helper-stack">
                <NameField draft={draft} setDraft={setDraft} />
                <ColorField draft={draft} setDraft={setDraft} />
                <AccessoryField draft={draft} setDraft={setDraft} />
              </div>
            </div>
          </section>
          <section className="web-me-card" aria-labelledby="helper-talks">
            <h2 id="helper-talks">How it talks</h2>
            <ToneCards draft={draft} setDraft={setDraft} />
            {draft.tone === "custom" && <CustomTone draft={draft} setDraft={setDraft} notes={notes} page={page} />}
            <p className="web-helper-hint web-helper-safety">{HELPER_SAFETY_LINE}</p>
          </section>
          <div className="web-helper-save">
            <p className={`web-me-status${state.kind === "error" ? " is-error" : ""}`} role="status">
              {state.kind === "saving"
                ? "Saving…"
                : state.kind === "saved" && !dirty
                  ? "Saved."
                  : state.kind === "error"
                    ? state.text
                    : dirty
                      ? "You have unsaved changes."
                      : ""}
            </p>
            <button type="button" className="web-btn" disabled={state.kind === "saving"} onClick={() => setDraft(() => resetDraft())}>
              Reset
            </button>
            <button
              type="button"
              className="web-btn primary-dark"
              disabled={state.kind === "saving" || !dirty || !saveable}
              onClick={() => void onSave()}
            >
              {state.kind === "saving" ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
