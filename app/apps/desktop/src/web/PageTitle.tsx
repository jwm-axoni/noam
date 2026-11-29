// The open page's name, on its heading. It looks exactly like the plain
// heading; for someone who can edit the page it is also where the page is
// renamed: Enter or clicking away saves (the ordinary note PATCH, same folder,
// same doc id), Esc puts the name back. A name that can't be used is said in
// the app's ordinary toast, so the heading gains no new look. The name is the
// file's stem, as everywhere on the web, so a rename is never a CRDT edit.

import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { planTitleCommit, selectsWholeName } from "./pageTitleModel";

export function PageTitle({
  title,
  path,
  editable,
  onRename,
  onRefuse,
}: {
  title: string;
  /** The page's vault-relative path, which the new name replaces the stem of. */
  path: string;
  editable: boolean;
  /** Rename to `nextPath`. Resolves to why it couldn't, in plain words, or null. */
  onRename?: (nextPath: string) => Promise<string | null>;
  /** Say why a name was not saved (the app's toast). */
  onRefuse?: (message: string) => void;
}) {
  if (!editable || !onRename) return <h1 className="web-note-title">{title}</h1>;
  return <EditableTitle title={title} path={path} onRename={onRename} onRefuse={onRefuse ?? (() => {})} />;
}

function EditableTitle({
  title,
  path,
  onRename,
  onRefuse,
}: {
  title: string;
  path: string;
  onRename: (nextPath: string) => Promise<string | null>;
  onRefuse: (message: string) => void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  // The latest name from the tree, for code that runs after an await.
  const latest = useRef(title);
  latest.current = title;
  // While a rename is out the heading takes no typing, so nothing typed meanwhile can be lost.
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  // Set by Esc and by a save that already ran, so the blur that follows does nothing more.
  const skipBlur = useRef(false);

  // The text is the DOM's while the person types; React never renders it as a
  // child, so a new name from the server (a rename elsewhere) lands only while
  // the box is not being edited.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && document.activeElement !== el) el.textContent = title;
  }, [title]);

  const justFocused = useRef(false);
  const selectAll = () => {
    justFocused.current = false;
    const el = ref.current;
    if (!el || document.activeElement !== el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };

  const typed = () => ref.current?.textContent ?? "";
  const revert = () => {
    if (ref.current) ref.current.textContent = latest.current;
  };

  const commit = async (how: "enter" | "blur") => {
    if (busy.current) return;
    const plan = planTitleCommit(path, typed());
    if (plan.kind === "unchanged") {
      revert();
      if (how === "enter") leave();
      return;
    }
    if (plan.kind === "refused") {
      onRefuse(plan.message);
      // Clicking away gives up on a name that can't be saved; Enter keeps it to fix.
      if (how === "blur") revert();
      return;
    }
    busy.current = true;
    setSaving(true);
    let why: string | null;
    try {
      why = await onRename(plan.nextPath);
    } catch {
      why = "Couldn't rename the page. Try again.";
    }
    busy.current = false;
    setSaving(false);
    if (why) {
      onRefuse(why);
      // The name on screen is the one that was not saved: put back the page's real name.
      revert();
      return;
    }
    if (how === "enter") leave();
    // The tree re-read while the box still had focus: show the saved name, not the raw typing.
    if (ref.current && document.activeElement !== ref.current) revert();
  };

  const leave = () => {
    skipBlur.current = true;
    ref.current?.blur();
    skipBlur.current = false;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    // WebKit (Safari, the Mac app) sends the Enter that confirms an IME conversion as keyCode 229.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      void commit("enter");
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (busy.current) return;
      revert();
      leave();
    }
  };

  return (
    // The heading stays a heading for screen readers; the box is the text inside it.
    <h1 className="web-note-title web-note-titlebox">
      <span
        ref={ref}
        className="web-note-title-text is-editable"
        contentEditable={saving ? "false" : "plaintext-only"}
        aria-busy={saving || undefined}
        role="textbox"
        aria-label="Page title"
        aria-multiline="false"
        spellCheck={false}
        suppressContentEditableWarning
        onKeyDown={onKeyDown}
        onFocus={() => {
          // A page still called Untitled is about to be named: select the name, so typing replaces it.
          if (!selectsWholeName(title)) return;
          justFocused.current = true;
          // Keyboard focus has no mouseup to wait for.
          requestAnimationFrame(() => {
            if (justFocused.current) selectAll();
          });
        }}
        onMouseUp={() => {
          // A click places the caret after focus; select once that has happened.
          if (justFocused.current) selectAll();
        }}
        onBlur={() => {
          justFocused.current = false;
          if (skipBlur.current) return;
          void commit("blur");
        }}
      />
    </h1>
  );
}
