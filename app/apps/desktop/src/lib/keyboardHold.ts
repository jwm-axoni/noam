// iOS raises the keyboard only for a focus made inside the user's tap. Making a
// note is async (create, index, open, mount the title), so by the time the new
// note's title exists the tap is long gone and a script focus there takes the
// field WITHOUT a keyboard. The fix iOS allows: focus a stand-in field during
// the tap, which brings the keyboard up, then move focus to the real field once
// it mounts. Moving focus while the keyboard is already up keeps it up.

let held: HTMLInputElement | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

/** How long a stand-in may hold the keyboard waiting for its real field. */
export const KEYBOARD_HOLD_MS = 4000;

/** Call synchronously inside a tap handler that will focus a field later. */
export function holdKeyboard(doc: Document = document): void {
  releaseKeyboard();
  const input = doc.createElement("input");
  input.type = "text";
  input.setAttribute("aria-hidden", "true");
  input.tabIndex = -1;
  // 16px stops iOS zooming in on focus; off-screen but not display:none, which
  // could not take focus at all.
  input.style.cssText =
    "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;border:0;padding:0;pointer-events:none;";
  doc.body.appendChild(input);
  input.focus();
  held = input;
  timer = setTimeout(releaseKeyboard, KEYBOARD_HOLD_MS);
}

/** True while a stand-in holds the keyboard for a field that has not mounted. */
export function keyboardHeld(): boolean {
  return held != null;
}

/** Drop the stand-in. Focus the real field first, or the keyboard goes down. */
export function releaseKeyboard(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  const input = held;
  held = null;
  if (!input) return;
  if (input.ownerDocument.activeElement === input) input.blur();
  input.remove();
}
