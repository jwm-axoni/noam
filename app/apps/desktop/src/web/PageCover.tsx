// A page's cover on the web (picked option A, "full-width banner": edge to
// edge across the page column, 220 px; mockups + parity list in
// docs/design/cover/). The cover is the page's own
// frontmatter (`coverModel.ts`): this component only draws what `readCover`
// found and hands each choice back to LiveNote, which writes it to the bound
// editor as one transaction. Readers without edit access see the card and
// nothing else; an editor gets the hover buttons (one "Cover" button and a
// bottom sheet below 700 px), the picker (Gallery / Upload / Link) and
// drag-to-reposition with Save position.

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { CoverPreset } from "@noam/contracts/covers";
import {
  COVER_GALLERY,
  checkCoverLink,
  checkCoverUpload,
  dragPosition,
  objectPosition,
  storedCoverPath,
  type Cover,
} from "./coverModel";
import { UNAVAILABLE_ASSET } from "./blobAssets";

/** What LiveNote does for the cover. Each write returns a plain-words refusal, or null. */
export interface CoverActions {
  set: (value: string) => string | null;
  position: (y: number) => string | null;
  remove: () => string | null;
  /** Store a chosen file; resolves to its rooted `src` (`/attachments/cover-…`). */
  upload: (bytes: Uint8Array, ext: string) => Promise<string>;
  /** Have the server store its own copy of a web image; resolves to its rooted `src`. */
  importLink: (url: string) => Promise<string>;
  /** Uploaded covers in this vault, for the gallery's "Used in this vault" row. */
  recent: () => Promise<string[]>;
  /** The loadable URL of a stored cover path ("" while loading, `data:,` when unavailable). */
  imageUrl: (path: string) => string;
}

const svg = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);
const ICON = {
  image: svg(
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m4 17 5-4.5 3.5 3 3-2.5L20 17" />
    </>,
  ),
  move: svg(<path d="M12 3v18M3 12h18M12 3 9.5 5.5M12 3l2.5 2.5M12 21l-2.5-2.5M12 21l2.5-2.5M3 12l2.5-2.5M3 12l2.5 2.5M21 12l-2.5-2.5M21 12l-2.5 2.5" />),
  close: svg(<path d="M6 6l12 12M18 6 6 18" />),
  plus: svg(<path d="M12 5v14M5 12h14" />),
};

/** Below 700 px the hover buttons fold into one "Cover" button and the picker is a bottom sheet. */
function usePhone(): boolean {
  const query = "(max-width: 699px)";
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

type Tab = "gallery" | "upload" | "link";

/**
 * Drawn twice by LiveNote: `slot="banner"` across the note column above the
 * head (only when there is a cover), `slot="add"` inside the head, where the
 * quiet "Add cover" sits above the title (only when there is none).
 */
export function PageCover({
  slot,
  cover,
  editable,
  actions,
}: {
  slot: "banner" | "add";
  cover: Cover | null;
  editable: boolean;
  actions: CoverActions;
}) {
  const phone = usePhone();
  const [picker, setPicker] = useState<{ tab: Tab; anchor: HTMLElement } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moving, setMoving] = useState<number | null>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  // A change from elsewhere (a teammate, the YAML source) ends a reposition.
  const coverKey = cover ? `${cover.value}|${cover.y}` : "";
  useEffect(() => setMoving(null), [coverKey]);
  // The cover appearing or going (a pick, Remove, Ctrl+Z, a teammate) closes this
  // slot's picker and clears its message: the other slot owns the page now, and a
  // picker left open here would reopen later, anchored to a button that is gone.
  const hasCover = cover !== null;
  useEffect(() => {
    setPicker(null);
    setError(null);
  }, [hasCover]);
  // Losing edit access closes everything that could write.
  useEffect(() => {
    if (!editable) {
      setPicker(null);
      setMoving(null);
    }
  }, [editable]);

  const run = (write: () => string | null) => {
    const refused = write();
    setError(refused);
    return refused === null;
  };

  if (slot === "add" ? cover !== null : cover === null) return null;
  if (!cover) {
    if (!editable) return null;
    return (
      <div className="web-cover-add-row">
        <button
          type="button"
          className="web-cover-add"
          onClick={(e) => setPicker({ tab: "gallery", anchor: e.currentTarget })}
        >
          {ICON.plus}
          Add cover
        </button>
        {error && (
          <p className="web-cover-error" role="alert">
            {error}
          </p>
        )}
        {picker && (
          <CoverPicker
            cover={null}
            initialTab={picker.tab}
            anchor={picker.anchor}
            phone={phone}
            actions={actions}
            onChoose={(v) => run(() => actions.set(v))}
            onRemove={() => {}}
            onReposition={null}
            onClose={() => setPicker(null)}
          />
        )}
      </div>
    );
  }

  const image = cover.kind === "image" ? actions.imageUrl(cover.path) : null;
  const unavailable = image === UNAVAILABLE_ASSET;
  const y = moving ?? cover.y;

  const overflow = (): number => {
    const frame = frameRef.current;
    const img = imgRef.current;
    if (!frame || !img || !img.naturalWidth) return 0;
    const rendered = (frame.clientWidth * img.naturalHeight) / img.naturalWidth;
    return Math.max(0, rendered - frame.clientHeight);
  };

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (moving === null || e.button !== 0) return;
    e.preventDefault();
    // preventDefault also stops the click focusing the frame; focus it so the
    // arrow keys, Enter and Escape work right after a drag.
    e.currentTarget.focus({ preventScroll: true });
    const start = moving;
    const startY = e.clientY;
    const over = overflow();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => setMoving(dragPosition(start, ev.clientY - startY, over));
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };

  const savePosition = () => {
    if (moving === null) return;
    if (run(() => actions.position(moving))) setMoving(null);
  };

  const canMove = cover.kind === "image" && !unavailable;
  const label = cover.alt || (cover.kind === "preset" ? `${cover.preset.label} cover` : "Page cover");

  return (
    <div className="web-cover-wrap">
      <div
        ref={frameRef}
        className="web-cover"
        data-kind={cover.kind}
        data-moving={moving !== null ? "true" : undefined}
        data-editable={editable ? "true" : undefined}
        role="img"
        aria-label={label}
        style={cover.kind === "preset" ? { background: cover.preset.background } : undefined}
        onPointerDown={startDrag}
        tabIndex={moving !== null ? 0 : undefined}
        onKeyDown={(e) => {
          // Only the frame's own keys: Enter on Cancel / Save position must press that button.
          if (moving === null || e.target !== e.currentTarget) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            setMoving(dragPosition(moving, e.key === "ArrowDown" ? 40 : -40, 400));
          } else if (e.key === "Enter") {
            e.preventDefault();
            savePosition();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setMoving(null);
          }
        }}
      >
        {image && !unavailable && (
          <img
            ref={imgRef}
            src={image || undefined}
            alt=""
            draggable={false}
            style={{ objectPosition: objectPosition({ x: cover.x, y }) }}
          />
        )}
        {unavailable && <span className="web-cover-missing">This cover image isn't available.</span>}
        {editable && moving === null && (
          <div className="web-cover-actions">
            {phone ? (
              <button
                type="button"
                className="web-cover-btn"
                onClick={(e) => setPicker({ tab: "gallery", anchor: e.currentTarget })}
              >
                {ICON.image}
                Cover
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="web-cover-btn"
                  aria-expanded={picker ? true : undefined}
                  data-active={picker ? "true" : undefined}
                  onClick={(e) => setPicker(picker ? null : { tab: "gallery", anchor: e.currentTarget })}
                >
                  {ICON.image}
                  Change cover
                </button>
                {canMove && (
                  <button type="button" className="web-cover-btn" onClick={() => setMoving(cover.y)}>
                    {ICON.move}
                    Reposition
                  </button>
                )}
                <button type="button" className="web-cover-btn" onClick={() => run(actions.remove)}>
                  {ICON.close}
                  Remove
                </button>
              </>
            )}
          </div>
        )}
        {moving !== null && (
          <div className="web-cover-moving">
            <span className="web-cover-hint">Drag the image to reposition</span>
            <span className="web-cover-moving-btns">
              <button type="button" className="web-cover-btn" onPointerDown={(e) => e.stopPropagation()} onClick={() => setMoving(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="web-cover-btn is-primary"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={savePosition}
              >
                Save position
              </button>
            </span>
          </div>
        )}
      </div>
      {error && (
        <p className="web-cover-error" role="alert">
          {error}
        </p>
      )}
      {picker && (
        <CoverPicker
          cover={cover}
          initialTab={picker.tab}
          anchor={picker.anchor}
          phone={phone}
          actions={actions}
          onChoose={(v) => run(() => actions.set(v))}
          onRemove={() => {
            if (run(actions.remove)) setPicker(null);
          }}
          onReposition={
            canMove
              ? () => {
                  setPicker(null);
                  setMoving(cover.y);
                }
              : null
          }
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

function CoverPicker({
  cover,
  initialTab,
  anchor,
  phone,
  actions,
  onChoose,
  onRemove,
  onReposition,
  onClose,
}: {
  cover: Cover | null;
  initialTab: Tab;
  anchor: HTMLElement;
  phone: boolean;
  actions: CoverActions;
  /** Returns whether the page took it. */
  onChoose: (value: string) => boolean;
  onRemove: () => void;
  onReposition: (() => void) | null;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const [recent, setRecent] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [link, setLink] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;
  const alive = useRef(true);
  useEffect(() => {
    // Set here as well as in useRef: StrictMode runs cleanup then setup again.
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // Each upload or link import takes a number; a newer choice (another upload, a
  // gallery pick, Remove) moves it on, so a slow job that finishes later is dropped.
  const jobSeq = useRef(0);

  useLayoutEffect(() => {
    const place = () => {
      // Under the button that opened it, starting at its left edge, kept on screen.
      const r = anchor.getBoundingClientRect();
      const width = Math.min(470, window.innerWidth - 24);
      const left = Math.max(12, Math.min(Math.round(r.left), window.innerWidth - width - 12));
      // Kept inside the window: it scrolls inside itself, and moves up if the button is low.
      const top = Math.min(Math.round(r.bottom + 10), Math.max(12, window.innerHeight - 420));
      setPos({ top, left, maxHeight: window.innerHeight - top - 12 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      back?.focus?.();
    };
  }, []);

  const askedRecent = useRef(false);
  useEffect(() => {
    if (tab !== "gallery" || askedRecent.current) return;
    askedRecent.current = true;
    actions.recent().then(
      (r) => alive.current && setRecent(r),
      () => alive.current && setRecent([]),
    );
  }, [tab, actions]);

  const store = async (job: () => Promise<string>, what: string) => {
    const seq = ++jobSeq.current;
    const current = () => alive.current && jobSeq.current === seq;
    setBusy(what);
    setProblem(null);
    try {
      const src = await job();
      if (!current()) return;
      const path = storedCoverPath(src);
      if (!path) throw new Error("bad path");
      if (onChoose(path)) onClose();
    } catch (e) {
      if (!current()) return;
      const msg = e instanceof Error ? e.message : "";
      setProblem(
        what === "link"
          ? "Noam couldn't use that link. Make sure it opens a JPG, PNG, WebP or GIF image on a public site."
          : msg && !/^bad path$/.test(msg) && msg.length < 140
            ? `Couldn't upload that image: ${msg}`
            : "Couldn't upload that image. Try again.",
      );
    } finally {
      if (current()) setBusy(null);
    }
  };

  const takeFile = (file: File | undefined) => {
    if (!file) return;
    const check = checkCoverUpload(file);
    if (!check.ok) {
      setProblem(check.message);
      return;
    }
    void store(async () => actions.upload(new Uint8Array(await file.arrayBuffer()), check.ext), "upload");
  };

  const useLink = () => {
    const check = checkCoverLink(link);
    if (!check.ok) {
      setProblem(check.message);
      return;
    }
    void store(() => actions.importLink(check.url), "link");
  };

  const pick = (value: string) => {
    jobSeq.current++;
    setBusy(null);
    setProblem(null);
    onChoose(value);
  };

  const selected = cover?.value ?? null;
  const preset = (p: CoverPreset, wide: boolean) => (
    <button
      key={p.id}
      type="button"
      className={`web-cover-swatch${wide ? " is-tile" : ""}${p.dark ? " is-dark" : ""}`}
      style={{ background: p.background }}
      aria-pressed={selected === `preset:${p.id}`}
      aria-label={wide ? undefined : p.label}
      title={p.label}
      onClick={() => pick(`preset:${p.id}`)}
    >
      {wide && <span>{p.label}</span>}
    </button>
  );

  const linkField = (
    <div className="web-cover-link">
      <div className="web-cover-link-row">
        <input
          type="url"
          inputMode="url"
          placeholder="https://…/team-offsite.jpg"
          aria-label="Image link"
          value={link}
          data-autofocus={tab === "link" ? "" : undefined}
          onChange={(e) => setLink(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              useLink();
            }
          }}
          disabled={busy !== null}
        />
        <button type="button" className="web-btn primary-dark" onClick={useLink} disabled={busy !== null}>
          {busy === "link" ? "Saving…" : "Use image"}
        </button>
      </div>
      <p className="web-cover-note">Noam keeps its own copy, so the cover never breaks.</p>
    </div>
  );

  return createPortal(
    <div className="web-cover-layer">
      <div className="web-cover-scrim" onPointerDown={onClose} aria-hidden="true" />
      <div
        className="web-cover-picker"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={panelRef}
        style={pos && !phone ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : undefined}
      >
        <span className="web-share-grab" aria-hidden="true" />
        <h2 id={titleId} className="web-sr-only">
          {cover ? "Change cover" : "Add cover"}
        </h2>
        <div className="web-cover-picker-head">
          <div className="web-cover-tabs" role="tablist" aria-label="Cover">
            {(["gallery", "upload", "link"] as const).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={tab === t}
                className={tab === t ? "is-active" : undefined}
                data-autofocus={t === tab && t !== "link" ? "" : undefined}
                onClick={() => {
                  setTab(t);
                  setProblem(null);
                }}
              >
                {t === "gallery" ? "Gallery" : t === "upload" ? "Upload" : "Link"}
              </button>
            ))}
          </div>
          {cover && !phone && (
            <button type="button" className="web-cover-text-btn" onClick={onRemove}>
              Remove
            </button>
          )}
          {phone && (
            <button type="button" className="web-icon-btn" aria-label="Close" onClick={onClose}>
              {ICON.close}
            </button>
          )}
        </div>
        <div className="web-cover-picker-body">
          {tab === "gallery" &&
            COVER_GALLERY.map((g) => (
              <section key={g.kind} className="web-cover-group">
                <h3>{g.title}</h3>
                <div className={`web-cover-grid is-${g.kind}`}>{g.items.map((p) => preset(p, g.kind !== "colors"))}</div>
              </section>
            ))}
          {tab === "gallery" && recent && recent.length > 0 && (
            <section className="web-cover-group">
              <h3>Used in this workspace</h3>
              <div className="web-cover-grid is-recent">
                {recent.map((path) => {
                  const url = actions.imageUrl(path);
                  return (
                    <button
                      key={path}
                      type="button"
                      className="web-cover-swatch is-tile is-image"
                      aria-pressed={selected === path}
                      aria-label={`Cover image ${path.slice(path.lastIndexOf("/") + 1)}`}
                      onClick={() => pick(path)}
                    >
                      {url && url !== UNAVAILABLE_ASSET && <img src={url} alt="" draggable={false} />}
                    </button>
                  );
                })}
              </div>
            </section>
          )}
          {tab === "upload" && (
            <>
              <div
                className="web-cover-drop"
                data-over={dragOver ? "true" : undefined}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  takeFile(e.dataTransfer.files[0]);
                }}
              >
                {busy === "upload" ? (
                  <p>
                    <strong>Uploading…</strong>
                  </p>
                ) : (
                  <p>
                    <strong>Drop an image here</strong> or{" "}
                    <button type="button" className="web-cover-choose" onClick={() => fileRef.current?.click()}>
                      choose a file
                    </button>
                  </p>
                )}
                <p className="web-cover-note">JPG, PNG, WebP or GIF, up to 10 MB. Wide images look best (1500 × 500).</p>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  hidden
                  onChange={(e) => {
                    takeFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
              </div>
              <h3 className="web-cover-or">Or paste a link</h3>
              {linkField}
            </>
          )}
          {tab === "link" && linkField}
          {problem && (
            <p className="web-cover-error" role="alert">
              {problem}
            </p>
          )}
        </div>
        {phone && cover && (
          <div className="web-cover-sheet-actions">
            {onReposition && (
              <button type="button" className="web-btn" onClick={onReposition}>
                {ICON.move}
                Reposition
              </button>
            )}
            <button type="button" className="web-btn" onClick={onRemove}>
              {ICON.close}
              Remove cover
            </button>
          </div>
        )}
        {cover && (
          <footer className="web-cover-foot">
            Saved in the page as <code>noam_cover: {cover.value}</code>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}
