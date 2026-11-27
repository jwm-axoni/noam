// The icon picker (picked "Outline icons with a color you pick", mockups +
// parity list in docs/design/sidebar-v2/): a search box, a scrolling grid of
// outline icons by subject and seven colours. It opens from a row's "Change icon" and from the
// icon beside a page's title. Each click saves at once; the page keeps its
// type's icon until a person picks another. Decisions are in iconModel.ts.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Search } from "lucide-react";
import { findIcons, ICON_COLORS, ICON_GROUPS, iconLabel, pickerChoice, type IconColor, type ShownIcon } from "./iconModel";
import { ALL_ICON_NAMES, Glyph, tintStyle } from "./PageIcon";
import { menuPosition } from "./rowMenuModel";

export function IconPicker({
  label,
  current,
  at,
  busy,
  error,
  onPick,
  onReset,
  onClose,
}: {
  /** The page's name, for screen readers. */
  label: string;
  current: ShownIcon;
  /** Where to open (viewport px); below 700 px it is a bottom sheet. */
  at: { x: number; y: number };
  busy: boolean;
  /** Why the last save was refused, in plain words. */
  error: string | null;
  onPick: (choice: { icon: string; color: IconColor }) => void;
  /** Back to the type's icon; null when the page has no icon of its own. */
  onReset: (() => void) | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [query, setQuery] = useState("");
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos(menuPosition(at.x, at.y, { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight }));
  }, [at.x, at.y]);

  const findRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    // What had focus when the picker opened gets it back on close. Read here, not at render: a row
    // menu that is closing hands focus back to its row first, and only then does the box take it.
    const back = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (back?.isConnected) back.focus();
    };
  }, []);

  // The search box takes focus once the picker is placed: until then it is hidden, and a hidden
  // element cannot be focused.
  const placed = pos !== null;
  useEffect(() => {
    if (!placed) return;
    findRef.current?.focus();
    // The page's icon may sit in a lower group: bring it into the list's view, so the picker never
    // opens with nothing marked.
    ref.current?.querySelector(".web-iconpick-icon.is-on")?.scrollIntoView({ block: "nearest" });
  }, [placed]);

  const searching = query.trim() !== "";
  const found = searching ? findIcons(query, ALL_ICON_NAMES) : [];
  const cell = (id: string) => (
    <button
      key={id}
      type="button"
      className={`web-iconpick-icon${current.id === id ? " is-on web-icon-tint" : ""}`}
      aria-label={iconLabel(id)}
      aria-pressed={current.id === id}
      title={iconLabel(id)}
      disabled={busy}
      style={current.id === id ? tintStyle(current.color) : undefined}
      onClick={() => onPick(pickerChoice(current, { id }))}
    >
      <Glyph id={id} />
    </button>
  );

  return createPortal(
    <div className="web-rowmenu-backdrop web-iconpick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        className="web-iconpick"
        role="dialog"
        aria-modal="true"
        aria-label={`Icon for ${label}`}
        style={pos ? { left: pos.left, top: pos.top } : { left: at.x, top: at.y, visibility: "hidden" }}
      >
        <label className="web-iconpick-find">
          <Search aria-hidden="true" />
          <input
            ref={findRef}
            type="search"
            value={query}
            placeholder="Find an icon…"
            aria-label="Find an icon"
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <p className="web-iconpick-h" id="web-iconpick-icons">
          Icon
        </p>
        {searching && found.length === 0 ? (
          <p className="web-iconpick-none">No icon is called “{query.trim()}”.</p>
        ) : (
          <div className="web-iconpick-scroll" role="group" aria-labelledby="web-iconpick-icons">
            {searching ? (
              <div className="web-iconpick-grid">{found.map(cell)}</div>
            ) : (
              ICON_GROUPS.map((g, n) => (
                <div key={g.label} role="group" aria-label={g.label}>
                  {/* The first group is the short set the picker opens on; it needs no second heading. */}
                  {n > 0 && <p className="web-iconpick-sub">{g.label}</p>}
                  <div className="web-iconpick-grid">{g.icons.map(cell)}</div>
                </div>
              ))
            )}
          </div>
        )}
        <p className="web-iconpick-h" id="web-iconpick-colors">
          Color
        </p>
        <div className="web-iconpick-colors" role="group" aria-labelledby="web-iconpick-colors">
          {ICON_COLORS.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`web-iconpick-color web-icon-tint${current.color === c.id ? " is-on" : ""}`}
              aria-label={c.label}
              aria-pressed={current.color === c.id}
              title={c.label}
              disabled={busy}
              style={tintStyle(c.id)}
              onClick={() => onPick(pickerChoice(current, { color: c.id }))}
            />
          ))}
        </div>
        {error && (
          <p className="web-iconpick-error" role="alert">
            {error}
          </p>
        )}
        <p className="web-iconpick-note">
          New pages start with their type's icon and color.
          {onReset && (
            <>
              {" "}
              <button type="button" className="web-link-btn" disabled={busy} onClick={onReset}>
                Use the type's icon
              </button>
            </>
          )}
        </p>
      </div>
    </div>,
    document.body,
  );
}
