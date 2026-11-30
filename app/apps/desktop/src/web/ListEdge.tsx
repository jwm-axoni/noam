// The page list's edge tab (picked option A "Edge tab", mockups + parity list in
// docs/design/list-collapse/, listFold.ts). A thin hover zone on the seam between
// the list (or, once tucked away, the sidebar) and the page: hovering it draws a
// soft line and a small round tab; a click tucks the list away or pops it back.
// Nothing shows at rest, so the top of the page stays clean.

import { ChevronLeft, ChevronRight } from "lucide-react";
import { HIDE_LIST_LABEL, showListLabel } from "./listFold";

export function ListEdge({
  side,
  title = "",
  tip,
  tipHandlers,
  onClick,
}: {
  /** "hide" sits on the list's right edge; "show" on the page's left edge while the list is tucked away. */
  side: "hide" | "show";
  /** The list's name, for the "show" tab's label ("Show Guides"). */
  title?: string;
  /** The hover name with its shortcut. */
  tip: string;
  tipHandlers: Record<string, (e: never) => void>;
  onClick: () => void;
}) {
  const label = side === "hide" ? HIDE_LIST_LABEL : showListLabel(title);
  return (
    <div className={`web-list-edge is-${side}`}>
      <button
        type="button"
        className={side === "hide" ? "web-list-hide" : "web-list-show"}
        aria-label={label}
        aria-keyshortcuts={"Control+Shift+\\ Meta+Shift+\\"}
        data-tip={tip}
        {...tipHandlers}
        onClick={onClick}
      >
        {side === "hide" ? <ChevronLeft aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
      </button>
    </div>
  );
}
