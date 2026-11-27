// Adding, renaming and deleting a knowledge base's sections on its front page
// (picked option A "On the front page", mockups + parity list in
// docs/design/kb-sections/). People who manage the knowledge base get a dashed
// "Add section" card after the last section and a ⋯ menu on each card; everyone
// else sees the page as it was. A section IS a folder right under the knowledge
// base, so each write is an ordinary folder write and every refusal is the
// server's. Decisions are in the pure kbHomeModel.ts.

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Ellipsis, Pencil, Plus, X } from "lucide-react";
import { SECTION_NAME_MAX, deleteSectionBlock, sectionError, sectionNameProblem, type KbSection } from "./kbHomeModel";
import { useDialog } from "./RowMenu";
import { MenuButton, type MenuEntry } from "./WebChrome";

/** The three section writes. Each resolves once the change is saved and throws the server's refusal. */
export interface SectionActions {
  add: (name: string) => Promise<void>;
  rename: (folderId: string, name: string) => Promise<void>;
  remove: (folderId: string) => Promise<void>;
}

/** The dashed card after the last section: a click opens a name box in place. */
export function AddSectionCard({ taken, onAdd }: { taken: readonly string[]; onAdd: (name: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) inputRef.current?.focus();
    else if (wasOpen.current) openerRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  const close = () => {
    setOpen(false);
    setName("");
    setError(null);
  };
  const save = async () => {
    if (busy) return;
    const problem = sectionNameProblem(name, taken);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await onAdd(name.trim());
      close();
    } catch (e) {
      setError(sectionError("add", e));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button ref={openerRef} type="button" className="web-kbhome-card is-add" onClick={() => setOpen(true)}>
        <Plus aria-hidden="true" />
        Add section
      </button>
    );
  }
  return (
    <form
      className="web-kbhome-card is-add is-open"
      aria-label="New section"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className="web-kbhome-add-head">
        <Plus aria-hidden="true" />
        New section
      </div>
      <label className="web-kbhome-add-box">
        <BookOpen aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={name}
          maxLength={SECTION_NAME_MAX}
          placeholder="Section name"
          aria-label="Section name"
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
      </label>
      {error && (
        <p className="web-me-status is-error" role="alert">
          {error}
        </p>
      )}
      <div className="web-kbhome-add-actions">
        <button type="submit" className="web-btn primary-soft" disabled={busy}>
          {busy ? "Adding…" : "Add section"}
        </button>
        <button type="button" className="web-btn" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** A section card's ⋯: Rename, and Delete once the section is empty. */
export function SectionMenu({ section, onRename, onDelete }: { section: KbSection; onRename: () => void; onDelete: () => void }) {
  const blocked = deleteSectionBlock(section.count);
  const items: MenuEntry[] = [
    { key: "rename", label: "Rename", icon: <Pencil />, onSelect: onRename },
    "separator",
    { key: "delete", label: "Delete section", icon: <X />, disabled: blocked !== null, onSelect: onDelete },
  ];
  if (blocked) items.push({ key: "why", note: blocked, className: "web-kbhome-menu-why" });
  return (
    <MenuButton
      label={`More for ${section.name}`}
      className="icon-btn web-kbhome-card-more"
      content={<Ellipsis aria-hidden="true" />}
      items={items}
      menuClassName="web-kbhome-menu"
    />
  );
}

export function RenameSectionDialog({
  section,
  taken,
  onRename,
  onClose,
}: {
  section: KbSection;
  taken: readonly string[];
  onRename: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(section.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useDialog(onClose, inputRef);
  useEffect(() => inputRef.current?.select(), []);

  const save = async () => {
    if (busy) return;
    if (name.trim() === section.name) return onClose();
    const problem = sectionNameProblem(name, taken, section.name);
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await onRename(name.trim());
      onClose();
    } catch (e) {
      setError(sectionError("rename", e));
      setBusy(false);
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="web-move"
        role="dialog"
        aria-modal="true"
        aria-labelledby="web-kbsection-rename-title"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h2 id="web-kbsection-rename-title">Rename section</h2>
        <input
          ref={inputRef}
          className="web-rowmenu-input"
          type="text"
          value={name}
          maxLength={SECTION_NAME_MAX}
          aria-label="Section name"
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button type="button" className="web-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="web-btn primary-soft" disabled={busy}>
            {busy ? "Renaming…" : "Rename"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

export function DeleteSectionDialog({
  section,
  onDelete,
  onClose,
}: {
  section: KbSection;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useDialog(onClose, cancelRef);

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete();
      onClose();
    } catch (e) {
      setError(sectionError("delete", e));
      setBusy(false);
    }
  };

  return createPortal(
    <div className="web-quick-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="web-move"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="web-kbsection-delete-title"
        aria-describedby="web-kbsection-delete-body"
      >
        <h2 id="web-kbsection-delete-title">Delete the "{section.name}" section?</h2>
        <p id="web-kbsection-delete-body" className="web-features-muted">
          It has no pages, so nothing else goes with it. You can add it again later.
        </p>
        {error && (
          <p className="web-me-status is-error" role="alert">
            {error}
          </p>
        )}
        <div className="web-me-actions">
          <button ref={cancelRef} type="button" className="web-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="web-btn web-admin-danger" disabled={busy} onClick={() => void remove()}>
            {busy ? "Deleting…" : "Delete section"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
