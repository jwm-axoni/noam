// @vitest-environment jsdom
//
// The file card's Open button must work from the keyboard: Enter or Space on
// a focused button fires `click`, never `mousedown`.

import { describe, expect, it, vi } from "vitest";
import { FileCardWidget, fileCardFor } from "./fileCard";

describe("file card Open", () => {
  it("opens on click (keyboard activation) and not on mousedown alone", () => {
    const card = fileCardFor("[Sample pricing sheet](/attachments/sample.pdf)");
    expect(card).not.toBeNull();
    const onOpen = vi.fn();
    const el = new FileCardWidget(card!, 595, onOpen).toDOM();
    const open = el.querySelector<HTMLButtonElement>(".cm-file-card-open")!;
    open.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(onOpen).not.toHaveBeenCalled();
    open.click();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("/attachments/sample.pdf");
  });
});
