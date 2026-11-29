// The open page's name, on its heading. It looks exactly like the plain
// heading; for someone who can edit the page it is also where the page is
// renamed: Enter or clicking away saves (the ordinary note PATCH, same folder,
// same doc id), Esc puts the name back. The name is the file's stem, as
// everywhere on the web, so a rename is never a CRDT edit.

import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { planTitleCommit, selectsWholeName } from "./pageTitleModel";

export function PageTitle({
  title,
  path,
  editable,
  onRename,
}: {
  title: string;
  /** The page's vault-relative path, which the new name replaces the stem of. */
  path: string;
  editable: boolean;
  /** Rename to `nextPath`. Resolves to why it couldn't, in plain words, or null. */
  onRename?: (nextPath: string) => Promise<string | null>;
}) {
  if (!editable || !onRename) return <h1 className="web-note-title">{title}</h1>;
  return <EditableTitle title={title} path={path} onRename={onRename} />;
}

function EditableTitle({
  title,
  path,
  onRename,
}: {
  title: string;
  path: string;
  onRename: (nextPath: string) => Promise<string | null>;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState<string | null>(null);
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
    if (ref.current) ref.current.textContent = title;
  };

  const commit = async (how: "enter" | "blur") => {
    if (busy.current) return;
    const plan = planTitleCommit(path, typed());
    if (plan.kind === "unchanged") {
      revert();
      setError(null);
      if (how === "enter") leave();
      return;
    }
    if (plan.kind === "refused") {
      setError(plan.message);
      // Clicking away gives up on a name that can't be saved; Enter keeps it to fix.
      if (how === "blur") revert();
      return;
    }
    busy.current = true;
    setError(null);
    const why = await onRename(plan.nextPath);
    busy.current = false;
    if (why) {
      setError(why);
      if (how === "blur") revert();
      return;
    }
    if (how === "enter") leave();
  };

  const leave = () => {
    skipBlur.current = true;
    ref.current?.blur();
    skipBlur.current = false;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLHeadingElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void commit("enter");
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      revert();
      setError(null);
      leave();
    }
  };

  return (
    <div className="web-note-titlebox">
      <h1
        ref={ref}
        className="web-note-title is-editable"
        contentEditable="plaintext-only"
        role="textbox"
        aria-label="Page title"
        aria-multiline="false"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "web-note-title-error" : undefined}
        spellCheck={false}
        suppressContentEditableWarning
        onKeyDown={onKeyDown}
        onFocus={() => {
          setError(null);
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
      {error && (
        <p id="web-note-title-error" className="web-note-title-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
