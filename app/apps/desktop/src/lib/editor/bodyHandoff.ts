/**
 * Return in a note's title renames the file, and a rename rebuilds the editor
 * (it is keyed by path). The caret was meant to land at the top of the body,
 * but the view the title widget knew about is destroyed by then, so the
 * NEXT editor for the new path claims the handoff when it is built.
 *
 * On a phone there is a second problem: the focused title input is torn down
 * with the old view, which drops the keyboard, and a script focus that is not
 * inside a tap cannot raise it again. So the Return itself (a real keypress)
 * moves focus to an invisible textarea that holds the keyboard up and catches
 * anything typed during the rebuild; the new editor takes that text over.
 */

const TTL_MS = 8000;

let pending: { path: string; at: number } | null = null;
let keeper: HTMLTextAreaElement | null = null;

function keeperEl(): HTMLTextAreaElement {
  if (keeper?.isConnected) return keeper;
  const el = document.createElement("textarea");
  el.className = "body-handoff-keeper";
  el.setAttribute("aria-hidden", "true");
  el.tabIndex = -1;
  el.autocapitalize = "sentences";
  // 16px so iOS does not zoom into it; on screen but invisible, so focusing
  // it scrolls nothing.
  Object.assign(el.style, {
    position: "fixed",
    top: "0",
    left: "0",
    width: "1px",
    height: "1px",
    opacity: "0",
    fontSize: "16px",
    border: "0",
    padding: "0",
    pointerEvents: "none",
  });
  document.body.append(el);
  keeper = el;
  return el;
}

/**
 * Call synchronously from the title's Return, with the path the rename will
 * produce. `holdKeyboard` is for touch devices, where the keyboard would
 * otherwise drop during the rebuild.
 */
export function handOffToBody(nextPath: string, holdKeyboard: boolean): void {
  pending = { path: nextPath, at: Date.now() };
  if (!holdKeyboard) return;
  const el = keeperEl();
  el.value = "";
  el.focus({ preventScroll: true });
}

/**
 * Keep the phone keyboard up across a re-render: call from inside a tap,
 * then focus the real field once it exists (moving focus between fields
 * while the keyboard is up is allowed; raising it from a later task is not).
 * Used by "Add property" on a note with no properties yet, whose name field
 * does not exist until the frontmatter it edits has been written.
 */
export function holdKeyboard(): void {
  const el = keeperEl();
  el.value = "";
  el.focus({ preventScroll: true });
}

/** Drop a `holdKeyboard` that nothing took over. */
export function releaseKeyboard(): void {
  if (keeper && document.activeElement === keeper) keeper.blur();
}

/** The rename was refused or failed: nothing will claim the handoff. */
export function cancelBodyHandoff(): void {
  pending = null;
  if (keeper && document.activeElement === keeper) keeper.blur();
  if (keeper) keeper.value = "";
}

/**
 * The editor for `path` was just built. Returns null when no handoff is
 * waiting for it, otherwise the text typed while it was being built ("" for
 * none). The caller focuses the body.
 */
export function claimBodyHandoff(path: string): string | null {
  const p = pending;
  if (!p || p.path !== path) return null;
  pending = null;
  if (Date.now() - p.at > TTL_MS) {
    cancelBodyHandoff();
    return null;
  }
  const typed = keeper?.value ?? "";
  if (keeper) keeper.value = "";
  return typed;
}
