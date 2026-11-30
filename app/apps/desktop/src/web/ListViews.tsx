// The table and the board a database page draws its rows as (`DatabasePage.tsx`;
// they began as a List · Table · Board switch on the middle list, #119, and
// moved onto the page). Every decision is in the pure `viewsModel.ts`; this
// file draws it.
//
// A board move is one `PUT /api/notes/:docId/property` (the page's own `.md`
// changes). The card moves at once and moves back, with the server's reason,
// if the write is refused. A page the reader cannot change shows a lock and
// cannot be picked up. Keyboard: each card is a button; `[` / `]` or
// Shift+Left/Right move it a lane, Enter opens it. On a phone the lanes are
// chips above one lane's cards, and a long press opens "Move to…".

import { SHIELD_FILLED } from "./VerifiedShield";
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { colorForUser } from "../lib/presence/color";
import { initials } from "./membersModel";
import { itemTitle } from "./sidebarModel";
import { agoFromIso } from "../components/versionFormat";
import { ICON } from "./WebChrome";
import { shownIcon } from "./iconModel";
import { PageIcon } from "./PageIcon";
import {
  cellText,
  displayValue,
  dueOf,
  keyLabel,
  laneStep,
  ownerOf,
  propertyKeys,
  valuesOf,
  verifiedCell,
  type Lane,
  type SortColumn,
  type SortState,
  type ViewItem,
  type ViewMode,
} from "./viewsModel";

const stroke = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {d}
  </svg>
);
export const VIEW_ICON: Record<ViewMode, ReactNode> = {
  list: stroke(<path d="M5 7h14M5 12h14M5 17h14" />),
  table: stroke(<path d="M4 5.5h16v13H4zM4 10h16M4 14.5h16M10 5.5v13" />),
  board: stroke(<path d="M4 5.5h16v13H4zM10 5.5v13M15 5.5v13" />),
};
const FILTER_ICON = stroke(<path d="M4 6h16l-6 7v5l-4 1.5V13z" />);
const LABEL: Record<ViewMode, string> = { list: "List", table: "Table", board: "Board" };

/** The List · Table · Board switch. `iconsOnly` in the narrow list column. */
export function ViewSwitch({
  mode,
  onChange,
  iconsOnly = false,
}: {
  mode: ViewMode;
  onChange: (mode: ViewMode) => void;
  iconsOnly?: boolean;
}) {
  return (
    <span className={`web-view-switch${iconsOnly ? " is-icons" : ""}`} role="group" aria-label="View">
      {(["list", "table", "board"] as const).map((m) => (
        <button
          key={m}
          type="button"
          className={mode === m ? "is-on" : ""}
          aria-pressed={mode === m}
          aria-label={iconsOnly ? LABEL[m] : undefined}
          title={iconsOnly ? LABEL[m] : undefined}
          onClick={() => onChange(m)}
        >
          {VIEW_ICON[m]}
          {!iconsOnly && <span>{LABEL[m]}</span>}
        </button>
      ))}
    </span>
  );
}

/** A person's initials in a colour derived from their name (cards and the Owner column). */
export function Who({ name }: { name: string }) {
  return (
    <span className="web-view-who">
      <span className="web-view-face" style={{ background: colorForUser(name) }} aria-hidden="true">
        {initials(name)}
      </span>
      <span className="web-view-who-name">{name}</span>
    </span>
  );
}

/** A status-like value as a coloured pill (the board's lane heads and the Status column). */
export function ValuePill({ value }: { value: string }) {
  return <span className={`web-view-pill tone-${toneOf(value)}`}>{value}</span>;
}

function toneOf(value: string): "plan" | "prog" | "block" | "done" | "other" {
  const v = value.toLowerCase();
  if (/^(done|complete|completed|closed|shipped|approved|accepted|published|resolved)$/.test(v)) return "done";
  if (/^(blocked|on hold|paused|waiting)$/.test(v)) return "block";
  if (/^(in progress|doing|active|started|in review|review|testing)$/.test(v)) return "prog";
  if (/^(backlog|idea|proposed|draft|not started|to do|todo|planned|open|new)$/.test(v)) return "plan";
  return "other";
}

/** Keys whose values read as statuses get pills in the table. */
const PILL_KEYS = new Set(["status", "state", "stage", "phase"]);

// ---- Table -----------------------------------------------------------------------

export type TableColumn = { kind: "property"; key: string } | { kind: "team" } | { kind: "verified" } | { kind: "updated" };

export function TableView({
  items,
  columns,
  sort,
  onSort,
  selectedDocId,
  onOpen,
  onNew,
  newBusy,
  newLabel = "+ New page",
  now,
}: {
  /** What the line under the last row says. */
  newLabel?: string;
  items: ViewItem[];
  columns: TableColumn[];
  sort: SortState;
  onSort: (column: SortColumn) => void;
  selectedDocId: string | null;
  onOpen: (docId: string) => void;
  onNew: (() => void) | null;
  newBusy: boolean;
  now: number;
}) {
  const arrow = (c: SortColumn) => {
    const same =
      sort.column.kind === c.kind && (c.kind !== "property" || (sort.column.kind === "property" && sort.column.key === c.key));
    return same ? (sort.dir === "asc" ? " ↑" : " ↓") : "";
  };
  const header = (label: string, c: SortColumn | null) =>
    c ? (
      <button type="button" className="web-view-th" onClick={() => onSort(c)}>
        {label}
        {arrow(c)}
      </button>
    ) : (
      <span className="web-view-th">{label}</span>
    );
  return (
    <div className="web-view-table-wrap">
      <table className="web-view-table">
        <thead>
          <tr>
            <th scope="col" className="is-name">{header("Name", { kind: "name" })}</th>
            {columns.map((c) => (
              <th scope="col" key={colKey(c)}>
                {c.kind === "property"
                  ? header(keyLabel(c.key), { kind: "property", key: c.key })
                  : c.kind === "updated"
                    ? header("Updated", { kind: "updated" })
                    : header(c.kind === "team" ? "Team" : "Verified", null)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.docId} className={it.docId === selectedDocId ? "is-selected" : ""}>
              <td className="is-name">
                <button type="button" className="web-view-open" onClick={() => onOpen(it.docId)}>
                  <PageIcon icon={shownIcon(it.icon, it.type)} />
                  <span>{itemTitle(it.relPath)}</span>
                </button>
              </td>
              {columns.map((c) => (
                <td key={colKey(c)}>{cell(it, c, now)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {onNew && (
        <button type="button" className="web-view-add" disabled={newBusy} onClick={onNew}>
          {newBusy ? "Creating…" : newLabel}
        </button>
      )}
    </div>
  );
}

function colKey(c: TableColumn): string {
  return c.kind === "property" ? `p:${c.key}` : c.kind;
}

function cell(it: ViewItem, c: TableColumn, now: number): ReactNode {
  if (c.kind === "team") return it.team ? <span className="web-list-tag">{it.team}</span> : <span className="web-view-none">—</span>;
  if (c.kind === "updated") return <span className="web-view-muted">{it.updatedAt ? agoFromIso(it.updatedAt, now) : "—"}</span>;
  if (c.kind === "verified") {
    const v = verifiedCell(it, now);
    if (v.tone === "none") return <span className="web-view-none">—</span>;
    return (
      <span className={`web-view-verified is-${v.tone}`}>
        {v.tone === "verified" ? SHIELD_FILLED : <span className="web-view-dot" aria-hidden="true" />}
        {v.text}
      </span>
    );
  }
  return <PropertyValue item={it} propKey={c.key} now={now} />;
}

/** One property of a page as a table cell or a list row draws it: a status pill, a person, tags as chips, a short date. */
export function PropertyValue({ item, propKey, now, blank = true }: { item: ViewItem; propKey: string; now: number; blank?: boolean }) {
  const text = cellText(item, propKey);
  if (text === null) return blank ? <span className="web-view-none">—</span> : null;
  const key = propKey.toLowerCase();
  if (PILL_KEYS.has(key) && !text.includes(",")) return <ValuePill value={text} />;
  if (key === "owner") return <Who name={text} />;
  if (key === "tags") {
    return (
      <span className="web-view-chips">
        {(valuesOf(item, propKey) ?? []).map((t) => (
          <span key={t} className="web-list-tag">
            {t}
          </span>
        ))}
      </span>
    );
  }
  return <span>{displayValue(text, now)}</span>;
}

/** The Columns menu: every property key these rows carry, ticked when shown. */
export function ColumnsMenu({
  items,
  shown,
  onChange,
  label = "Columns",
  offered,
  max,
}: {
  items: ViewItem[];
  shown: string[];
  onChange: (next: string[]) => void;
  /** The button's word (a database page says "Properties"). */
  label?: string;
  /** The keys to offer, in order; absent = every property these rows carry. */
  offered?: readonly string[];
  /** The most that can be shown at once; at the limit the unticked ones wait for one to be unticked. */
  max?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useOutside(ref, open, () => setOpen(false));
  const keys = offered ? [...offered] : propertyKeys(items);
  const full = max !== undefined && shown.length >= max;
  return (
    <span className="web-view-menu" ref={ref}>
      <button type="button" className="web-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {label}
      </button>
      {open && (
        <div className="web-view-pop" role="group" aria-label={label}>
          {keys.length === 0 ? (
            <p className="web-view-muted">These pages have no properties yet.</p>
          ) : (
            keys.map((k) => (
              <label key={k} className="web-view-check">
                <input
                  type="checkbox"
                  checked={shown.includes(k)}
                  disabled={full && !shown.includes(k)}
                  onChange={(e) => onChange(e.target.checked ? keys.filter((x) => x === k || shown.includes(x)) : shown.filter((x) => x !== k))}
                />
                {keyLabel(k)}
              </label>
            ))
          )}
          {full && keys.length > shown.length && <p className="web-view-muted">{max} at most. Untick one to show another.</p>}
        </div>
      )}
    </span>
  );
}

/** Filter: a button that turns into a text box. */
export function FilterBox({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(value !== "");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  if (!open) {
    return (
      <button type="button" className="web-btn web-view-filter-btn" onClick={() => setOpen(true)}>
        {FILTER_ICON}
        Filter
      </button>
    );
  }
  return (
    <span className="web-view-filter">
      {FILTER_ICON}
      <input
        ref={input}
        type="search"
        value={value}
        placeholder="Filter by name or property"
        aria-label="Filter pages"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            onChange("");
            setOpen(false);
          }
        }}
        onBlur={() => value === "" && setOpen(false)}
      />
    </span>
  );
}

function useOutside(ref: { current: HTMLElement | null }, active: boolean, close: () => void) {
  useEffect(() => {
    if (!active) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const key = (e: globalThis.KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [ref, active, close]);
}

// ---- Board -----------------------------------------------------------------------

export function BoardView({
  lanes,
  groupKey,
  phone,
  onMove,
  onOpen,
  onNew,
  newBusy,
  onAddLane,
  now,
}: {
  lanes: Lane[];
  groupKey: string;
  phone: boolean;
  onMove: (item: ViewItem, to: string | null) => void;
  onOpen: (docId: string) => void;
  /** Make a page in this lane; null when the list cannot make pages. */
  onNew: ((lane: string | null) => void) | null;
  newBusy: boolean;
  onAddLane: (name: string) => void;
  now: number;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [moveSheet, setMoveSheet] = useState<ViewItem | null>(null);
  const [phoneLane, setPhoneLane] = useState(0);
  const [adding, setAdding] = useState(false);
  const [laneName, setLaneName] = useState("");
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());
  const press = useRef<number | null>(null);
  const cancelPress = () => {
    if (press.current !== null) window.clearTimeout(press.current);
    press.current = null;
  };
  // A card moved by keyboard keeps focus when it lands in its new lane, and
  // again if the write is refused and it goes back (both remount it).
  const refocus = useRef<{ docId: string; until: number } | null>(null);
  useEffect(() => {
    const r = refocus.current;
    if (!r) return;
    if (Date.now() > r.until) {
      refocus.current = null;
      return;
    }
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    cardRefs.current.get(r.docId)?.focus();
  });
  useEffect(() => {
    if (phoneLane >= lanes.length) setPhoneLane(Math.max(0, lanes.length - 1));
  }, [lanes.length, phoneLane]);

  const laneOf = (docId: string) => lanes.findIndex((l) => l.items.some((it) => it.docId === docId));
  const itemById = (docId: string) => lanes.flatMap((l) => l.items).find((it) => it.docId === docId) ?? null;

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, item: ViewItem) => {
    let delta: -1 | 1 | 0 = 0;
    if (e.key === "[" || (e.shiftKey && e.key === "ArrowLeft")) delta = -1;
    if (e.key === "]" || (e.shiftKey && e.key === "ArrowRight")) delta = 1;
    if (delta === 0) return;
    e.preventDefault();
    const to = laneStep(lanes, laneOf(item.docId), delta);
    if (to === null) return;
    refocus.current = { docId: item.docId, until: Date.now() + 15_000 };
    onMove(item, lanes[to]!.value);
  };

  const drop = (e: DragEvent, laneIndex: number) => {
    e.preventDefault();
    const docId = e.dataTransfer.getData("text/x-noam-doc") || dragging;
    setOver(null);
    setDragging(null);
    const item = docId ? itemById(docId) : null;
    if (item) onMove(item, lanes[laneIndex]!.value);
  };

  const card = (item: ViewItem) => {
    const owner = ownerOf(item);
    const due = dueOf(item, now);
    const locked = !item.canEdit;
    return (
      <button
        key={item.docId}
        type="button"
        ref={(el) => {
          if (el) cardRefs.current.set(item.docId, el);
          else cardRefs.current.delete(item.docId);
        }}
        className={`web-card${dragging === item.docId ? " is-dragging" : ""}${locked ? " is-locked" : ""}`}
        draggable={!locked && !phone}
        aria-label={`${itemTitle(item.relPath)}${locked ? ", read only" : ""}`}
        aria-keyshortcuts={locked ? undefined : "[ ]"}
        onDragStart={(e) => {
          e.dataTransfer.setData("text/x-noam-doc", item.docId);
          e.dataTransfer.effectAllowed = "move";
          setDragging(item.docId);
        }}
        onDragEnd={() => {
          setDragging(null);
          setOver(null);
        }}
        onKeyDown={(e) => onKey(e, item)}
        onPointerDown={() => {
          if (!phone || locked) return;
          cancelPress();
          press.current = window.setTimeout(() => {
            press.current = null;
            setMoveSheet(item);
          }, 500);
        }}
        onPointerUp={cancelPress}
        onPointerLeave={cancelPress}
        onPointerCancel={cancelPress}
        onContextMenu={(e) => {
          if (!phone || locked) return;
          e.preventDefault();
          setMoveSheet(item);
        }}
        onClick={() => {
          if (moveSheet) return;
          onOpen(item.docId);
        }}
      >
        <span className="web-card-title">
          {itemTitle(item.relPath)}
          {locked && <span className="web-card-lock" title="You can read this page but not change it">{ICON.lock}</span>}
        </span>
        <span className="web-card-meta">
          {owner ? <Who name={owner} /> : <span />}
          {/* A card is the page's name, its owner and its date. Whether the page is due a review is the
              page's own business: "Overdue" beside a due date read as the work being late. */}
          <span className="web-card-right">{due && <span>{due}</span>}</span>
        </span>
      </button>
    );
  };

  const laneColumn = (lane: Lane, i: number) => (
    <section
      key={lane.value ?? "\u0000none"}
      className={`web-lane${over === i && dragging && laneOf(dragging) !== i ? " is-over" : ""}`}
      aria-label={`${lane.label}, ${lane.items.length}`}
      onDragOver={(e) => {
        if (!dragging) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (over !== i) setOver(i);
      }}
      onDragLeave={(e) => {
        if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setOver((o) => (o === i ? null : o));
      }}
      onDrop={(e) => drop(e, i)}
    >
      {!phone && (
        <h3 className="web-lane-head">
          {lane.value === null ? <span className="web-view-pill tone-other">{lane.label}</span> : <ValuePill value={lane.label} />}
          <span className="web-lane-count">{lane.items.length}</span>
        </h3>
      )}
      {lane.items.map(card)}
      {over === i && dragging && laneOf(dragging) !== i && <div className="web-lane-drop" aria-hidden="true" />}
      {onNew && (
        <button type="button" className="web-lane-new" disabled={newBusy} onClick={() => onNew(lane.value)}>
          + New
        </button>
      )}
    </section>
  );

  return (
    <div className={`web-board${phone ? " is-phone" : ""}`} aria-label={`Board grouped by ${keyLabel(groupKey)}`}>
      {phone ? (
        <>
          <div className="web-board-chips" role="tablist" aria-label={keyLabel(groupKey)}>
            {lanes.map((lane, i) => (
              <button
                key={lane.value ?? "\u0000none"}
                type="button"
                role="tab"
                aria-selected={i === phoneLane}
                className={`web-view-pill tone-${lane.value === null ? "other" : toneOf(lane.label)}${i === phoneLane ? " is-current" : ""}`}
                onClick={() => setPhoneLane(i)}
              >
                {lane.label} {lane.items.length}
              </button>
            ))}
          </div>
          {lanes[phoneLane] && laneColumn(lanes[phoneLane]!, phoneLane)}
          <p className="web-board-hint">Long-press a card to move it.</p>
        </>
      ) : (
        <>
          {lanes.map(laneColumn)}
          <div className="web-lane-add">
            {adding ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = laneName.trim();
                  if (name) onAddLane(name);
                  setAdding(false);
                  setLaneName("");
                }}
              >
                <input
                  autoFocus
                  value={laneName}
                  maxLength={60}
                  placeholder={`New ${keyLabel(groupKey).toLowerCase()}`}
                  aria-label={`New ${keyLabel(groupKey).toLowerCase()} name`}
                  onChange={(e) => setLaneName(e.target.value)}
                  onBlur={() => {
                    if (!laneName.trim()) setAdding(false);
                  }}
                  onKeyDown={(e) => e.key === "Escape" && setAdding(false)}
                />
              </form>
            ) : (
              <button type="button" className="web-lane-new" onClick={() => setAdding(true)}>
                + Add a {keyLabel(groupKey).toLowerCase()}
              </button>
            )}
          </div>
        </>
      )}
      {moveSheet && (
        <div className="web-move-sheet-scrim" onClick={() => setMoveSheet(null)}>
          <div className="web-move-sheet" role="dialog" aria-label="Move to" onClick={(e) => e.stopPropagation()}>
            <h3>Move “{itemTitle(moveSheet.relPath)}” to…</h3>
            {lanes.map((lane) => (
              <button
                key={lane.value ?? "\u0000none"}
                type="button"
                className="web-move-option"
                disabled={lane.items.some((it) => it.docId === moveSheet.docId)}
                onClick={() => {
                  const item = moveSheet;
                  setMoveSheet(null);
                  onMove(item, lane.value);
                }}
              >
                {lane.value === null ? lane.label : <ValuePill value={lane.label} />}
              </button>
            ))}
            <button type="button" className="web-btn" onClick={() => setMoveSheet(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
