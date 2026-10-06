import { useStore } from "../store";
import { holdKeyboard, releaseKeyboard } from "./keyboardHold";
import { onMobileDevice } from "./shellMode";

/**
 * Make a note from a tap. On an iPhone or iPad the keyboard is held up inside
 * the tap so the new note's title can take it once it mounts (`keyboardHold`).
 */
export function createNoteFromTap(dir: string): void {
  const touch = onMobileDevice();
  if (touch) holdKeyboard();
  void useStore.getState().createNoteIn(dir).then((path) => {
    if (touch && !path) releaseKeyboard();
  });
}
