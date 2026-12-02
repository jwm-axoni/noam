// "Your settings" (picked option B): a full page like Vault settings, for
// everyone. Profile (name; email is read-only), Appearance (Light / Dark /
// Match my system, the colour theme, Glass and the page width, all
// device-local), My notes (the person's private folder in this vault) and
// Password. Every decision lives in `mySettingsModel.ts` (the page width in
// `pageWidth.ts`, Glass in `lib/glass.ts`).

import { useId, useRef, useState, type CSSProperties } from "react";
import type { ApiClient } from "../lib/api";
import {
  GLASS_DEFAULT,
  GLASS_STOPS,
  glassAvailability,
  glassReadout,
  glassVars,
  reducedTransparencyPath,
  resetGlass,
  setGlass,
  useGlass,
  useReducedTransparency,
} from "../lib/glass";
import { THEME_PRESETS, getThemeMode, getThemePreset, setThemeMode, setThemePreset, type ThemeMode, type ThemePreset } from "../lib/theme";
import { NAME_MAX, PASSWORD_MIN, THEME_CHOICES, nameEdit, passwordEdit, passwordError } from "./mySettingsModel";
import { ICON } from "./WebChrome";
import { PAGE_WIDTH_CHOICES, setPageWidth, usePageWidth } from "./pageWidth";
import { SIDEBAR_ICONS_CHOICES, setSidebarIcons, useSidebarIcons } from "./sidebarIcons";
import { typeRowIcon } from "./iconModel";
import { nextRovingIndex } from "./drawer";
import { PageIcon } from "./PageIcon";

export function MySettingsPage({
  api,
  user,
  onNameSaved,
  myNotes,
}: {
  api: ApiClient;
  user: { name: string; email: string };
  onNameSaved: (name: string) => void;
  /** Null when the vault's features leave My notes off for this person. */
  myNotes: { count: number | null; onOpen: () => void; busy: boolean } | null;
}) {
  return (
    <div className="web-features web-me">
      <div className="web-features-main">
        <div className="web-me-col">
          <h1>Your settings</h1>
          <p className="web-features-lede">Only you see these. They follow you to every workspace.</p>
          <ProfileCard api={api} user={user} onNameSaved={onNameSaved} />
          <AppearanceCard />
          {myNotes && (
            <section className="web-me-card" aria-labelledby="me-notes">
              <h2 id="me-notes">My notes</h2>
              <p className="web-features-muted">
                A private folder in each workspace that only you can open. Admins can't see it either.
                {myNotes.count !== null && myNotes.count > 0 && ` You have ${myNotes.count} ${myNotes.count === 1 ? "note" : "notes"} here.`}
              </p>
              <button type="button" className="web-btn" disabled={myNotes.busy} onClick={myNotes.onOpen}>
                {ICON.lock}
                <span>{myNotes.busy ? "Opening…" : "Open My notes"}</span>
              </button>
            </section>
          )}
          <PasswordCard api={api} />
        </div>
      </div>
    </div>
  );
}

function ProfileCard({
  api,
  user,
  onNameSaved,
}: {
  api: ApiClient;
  user: { name: string; email: string };
  onNameSaved: (name: string) => void;
}) {
  const nameId = useId();
  const emailId = useId();
  const [draft, setDraft] = useState(user.name);
  const [state, setState] = useState<{ kind: "idle" | "saving" | "saved" } | { kind: "error"; text: string }>({ kind: "idle" });
  // One save at a time: an edit made while a save is in flight is saved after
  // it, so an older response can never overwrite a newer name.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const savedRef = useRef(user.name);
  const busy = useRef(false);
  const again = useRef(false);
  const save = async () => {
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    try {
      do {
        again.current = false;
        const typed = draftRef.current;
        const edit = nameEdit(typed, savedRef.current);
        if (!edit.ok) {
          // Nothing changed (Enter, then blur): keep "Saved." or whatever shows.
          if (edit.reason) setState({ kind: "error", text: edit.reason });
          continue;
        }
        setState({ kind: "saving" });
        try {
          await api.updateUser({ name: edit.name });
          savedRef.current = edit.name;
          onNameSaved(edit.name);
          if (draftRef.current === typed) setDraft(edit.name);
          setState({ kind: "saved" });
        } catch {
          setState({ kind: "error", text: "Couldn't save your name. Try again." });
          break;
        }
      } while (again.current);
    } finally {
      busy.current = false;
    }
  };
  return (
    <section className="web-me-card" aria-labelledby="me-profile">
      <h2 id="me-profile">Profile</h2>
      <div className="web-me-fields">
        <label className="web-me-field" htmlFor={nameId}>
          <span>Name</span>
          <input
            id={nameId}
            value={draft}
            maxLength={NAME_MAX + 20}
            autoComplete="name"
            onChange={(e) => {
              setDraft(e.target.value);
              if (state.kind !== "saving") setState({ kind: "idle" });
            }}
            onBlur={() => void save()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void save();
              }
            }}
          />
        </label>
        <label className="web-me-field" htmlFor={emailId}>
          <span>Email</span>
          <input id={emailId} value={user.email} readOnly aria-readonly="true" />
        </label>
      </div>
      <p className={`web-me-status${state.kind === "error" ? " is-error" : ""}`} role="status">
        {state.kind === "saving" ? "Saving…" : state.kind === "saved" ? "Saved." : state.kind === "error" ? state.text : ""}
      </p>
    </section>
  );
}

function AppearanceCard() {
  const [mode, setMode] = useState<ThemeMode>(getThemeMode);
  const [preset, setPreset] = useState<ThemePreset>(getThemePreset);
  return (
    <section className="web-me-card" aria-labelledby="me-appearance">
      <h2 id="me-appearance">Appearance</h2>
      <div className="web-me-themes" role="radiogroup" aria-labelledby="me-appearance">
        {THEME_CHOICES.map((c) => (
          <button
            key={c.mode}
            type="button"
            role="radio"
            aria-checked={mode === c.mode}
            className={`web-me-theme${mode === c.mode ? " is-selected" : ""}`}
            onClick={() => {
              setThemeMode(c.mode);
              setMode(c.mode);
            }}
          >
            <span className={`web-me-swatch is-${c.mode}`} aria-hidden="true" />
            <span>{c.label}</span>
          </button>
        ))}
      </div>
      <h3 className="web-me-sub" id="me-palette">Colour theme</h3>
      <div className="web-me-palettes" role="radiogroup" aria-labelledby="me-palette">
        {THEME_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={preset === p.id}
            title={p.description}
            className={`web-me-palette${preset === p.id ? " is-selected" : ""}`}
            onClick={() => {
              setThemePreset(p.id);
              setPreset(p.id);
            }}
          >
            <span className="web-me-palette-dots" aria-hidden="true">
              {p.swatches.map((c, i) => (
                <span key={i} style={{ background: c }} />
              ))}
            </span>
            <span>{p.label}</span>
          </button>
        ))}
      </div>
      <GlassChoice preset={preset} />
      <PageWidthChoice />
      <SidebarIconsChoice />
    </section>
  );
}

/** Where a level sits on the track, as the `--at` the stylesheet places by. */
const at = (level: number) => ({ "--at": level / 100 }) as CSSProperties;

/** Glass (picked option 2, a slider from Solid to Clear): how much shows
 *  through the Serenity chrome. Under another colour theme, or with Reduce
 *  transparency on, the row stays in place, off, saying why. */
function GlassChoice({ preset }: { preset: ThemePreset }) {
  const level = useGlass();
  const availability = glassAvailability(preset, useReducedTransparency());
  const on = availability === "on";
  const read = glassReadout(level, availability);
  const path = reducedTransparencyPath(typeof navigator === "undefined" ? "" : navigator.platform);
  const marks = GLASS_STOPS.slice(1, -1);
  return (
    <>
      <div className="web-me-glass-head">
        <h3 className="web-me-sub" id="me-glass">
          Glass
        </h3>
        <button type="button" className="web-me-glass-reset" disabled={!on || level === GLASS_DEFAULT} onClick={resetGlass}>
          {ICON.reset}
          <span>Reset to default</span>
        </button>
      </div>
      <p className="web-me-glass-hint" id="me-glass-hint">
        Drag to choose how much shows through the sidebar, top bar and menus. Pages and cards always stay solid.
      </p>
      {availability === "reduced-transparency" && (
        <p className="web-me-glass-note" id="me-glass-why">
          {ICON.eye}
          <span>
            Your system has <b>Reduce transparency</b> on, so every bar stays solid. Your choice comes back when you turn it
            off{path ? ` in ${path}` : ""}.
          </span>
        </p>
      )}
      {availability === "other-theme" && (
        <p className="web-me-glass-hint" id="me-glass-why">
          Glass comes with the Serenity colour theme. Choose Serenity above to use it.
        </p>
      )}
      <div className="web-me-glass-row">
        <div className={`web-me-glass-slider${on ? "" : " is-off"}`}>
          <p className="web-me-glass-read" aria-hidden="true">
            <b>{read.name}</b>
            <span>{read.detail}</span>
          </p>
          <div className="web-me-glass-track" style={{ "--glass-at": read.level / 100 } as CSSProperties}>
            {marks.map((s) => (
              <span
                key={s.level}
                className={`web-me-glass-tick${s.level === GLASS_DEFAULT ? " is-default" : ""}`}
                style={at(s.level)}
                aria-hidden="true"
              />
            ))}
            <input
              type="range"
              className="web-me-glass-range"
              min={0}
              max={100}
              step={1}
              value={read.level}
              disabled={!on}
              aria-labelledby="me-glass"
              aria-describedby={on ? "me-glass-hint" : "me-glass-hint me-glass-why"}
              aria-valuetext={read.valueText}
              onChange={(e) => setGlass(Number(e.currentTarget.value))}
            />
          </div>
          <div className="web-me-glass-ends" aria-hidden="true">
            <span>{GLASS_STOPS[0]!.name}</span>
            {marks.map((s) => (
              <span key={s.level} className={`is-mark${s.level === GLASS_DEFAULT ? " is-default" : ""}`} style={at(s.level)}>
                {s.name}
              </span>
            ))}
            <span>{GLASS_STOPS[GLASS_STOPS.length - 1]!.name}</span>
          </div>
          <p className="web-me-glass-foot">The ◆ on the track marks the default. Paper colour comes from your Colour theme above.</p>
        </div>
        <GlassPreview level={read.level} caption={read.caption} />
      </div>
    </>
  );
}

/** A small window over a wallpaper, its sidebar and top bar frosted at
 *  `level` (serenity-chrome.css works the frost out again in [data-glass-scope]). */
function GlassPreview({ level, caption }: { level: number; caption: string }) {
  return (
    <figure className="web-me-glass-preview" data-glass-scope="" style={glassVars(level) as CSSProperties}>
      <div className="web-me-glass-wall" aria-hidden="true">
        <div className="web-me-glass-win">
          <div className="web-me-glass-side">
            <span className="web-me-glass-dots">
              <i />
              <i />
              <i />
            </span>
            <b />
            <i />
            <i className="is-on" />
            <i />
            <i />
            <i />
          </div>
          <div className="web-me-glass-main">
            <div className="web-me-glass-cover">
              <i />
              <i />
            </div>
            <div className="web-me-glass-top">
              <i />
            </div>
            <div className="web-me-glass-page">
              <b />
              <i />
              <i />
              <i />
              <i />
            </div>
          </div>
        </div>
      </div>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

/** Page width (picked option A): the same setting as the note's ↔ button. */
function PageWidthChoice() {
  const width = usePageWidth();
  return (
    <>
      <h3 className="web-me-sub" id="me-width">
        Page width
      </h3>
      <div className="web-me-widths" role="radiogroup" aria-labelledby="me-width">
        {PAGE_WIDTH_CHOICES.map((c) => (
          <button
            key={c.width}
            type="button"
            role="radio"
            aria-checked={width === c.width}
            className={`web-me-width${width === c.width ? " is-selected" : ""}`}
            onClick={() => setPageWidth(c.width)}
          >
            <span className={`web-me-width-preview is-${c.width}`} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className="web-me-width-label">{c.label}</span>
            <span className="web-me-width-hint">{c.hint}</span>
          </button>
        ))}
      </div>
    </>
  );
}

/** Sidebar icons (the owner's pick): one grey, or each type's own colour. */
const ICON_PREVIEW_TYPES = ["policy", "project", "meeting"] as const;
function SidebarIconsChoice() {
  const icons = useSidebarIcons();
  return (
    <>
      <h3 className="web-me-sub" id="me-icons">
        Sidebar icons
      </h3>
      <div
        className="web-me-widths"
        role="radiogroup"
        aria-labelledby="me-icons"
        onKeyDown={(e) => {
          // A radio group: arrows move the choice, and Tab meets only the chosen one.
          const radios = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
          const next = nextRovingIndex(radios.indexOf(document.activeElement as HTMLButtonElement), radios.length, e.key);
          if (next === null) return;
          e.preventDefault();
          setSidebarIcons(SIDEBAR_ICONS_CHOICES[next].icons);
          radios[next].focus();
        }}
      >
        {SIDEBAR_ICONS_CHOICES.map((c) => (
          <button
            key={c.icons}
            type="button"
            role="radio"
            aria-checked={icons === c.icons}
            tabIndex={icons === c.icons ? 0 : -1}
            className={`web-me-width${icons === c.icons ? " is-selected" : ""}`}
            onClick={() => setSidebarIcons(c.icons)}
          >
            <span className="web-me-icons-preview" aria-hidden="true">
              {ICON_PREVIEW_TYPES.map((t) => (
                <PageIcon key={t} icon={typeRowIcon(t)} className={c.icons === "plain" ? "is-plain" : ""} />
              ))}
            </span>
            <span className="web-me-width-label">{c.label}</span>
            <span className="web-me-width-hint">{c.hint}</span>
          </button>
        ))}
      </div>
    </>
  );
}

function PasswordCard({ api }: { api: ApiClient }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [state, setState] = useState<{ kind: "idle" | "saving" | "saved" } | { kind: "error"; text: string }>({ kind: "idle" });
  const ids = { current: useId(), next: useId(), again: useId() };
  const submit = async () => {
    const check = passwordEdit(current, next, again);
    if (!check.ok) {
      setState({ kind: "error", text: check.reason });
      return;
    }
    setState({ kind: "saving" });
    try {
      await api.changePassword(current, next);
      setCurrent("");
      setNext("");
      setAgain("");
      setOpen(false);
      setState({ kind: "saved" });
    } catch (e) {
      setState({ kind: "error", text: passwordError(e) });
    }
  };
  return (
    <section className="web-me-card" aria-labelledby="me-password">
      <h2 id="me-password">Password</h2>
      {!open ? (
        <>
          <button
            type="button"
            className="web-btn"
            onClick={() => {
              setOpen(true);
              setState({ kind: "idle" });
            }}
          >
            Change password…
          </button>
          {state.kind === "saved" && (
            <p className="web-me-status" role="status">
              Password changed.
            </p>
          )}
        </>
      ) : (
        <form
          className="web-me-password"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label className="web-me-field" htmlFor={ids.current}>
            <span>Current password</span>
            <input id={ids.current} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </label>
          <label className="web-me-field" htmlFor={ids.next}>
            <span>New password</span>
            <input
              id={ids.next}
              type="password"
              autoComplete="new-password"
              minLength={PASSWORD_MIN}
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </label>
          <label className="web-me-field" htmlFor={ids.again}>
            <span>New password again</span>
            <input id={ids.again} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
          </label>
          <p className={`web-me-status${state.kind === "error" ? " is-error" : ""}`} role="status">
            {state.kind === "error" ? state.text : state.kind === "saving" ? "Saving…" : ""}
          </p>
          <div className="web-me-actions">
            <button type="submit" className="web-btn primary-dark" disabled={state.kind === "saving"}>
              Change password
            </button>
            <button
              type="button"
              className="web-btn"
              onClick={() => {
                setOpen(false);
                setCurrent("");
                setNext("");
                setAgain("");
                setState({ kind: "idle" });
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
