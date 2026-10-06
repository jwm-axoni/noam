import { useState, type ReactNode } from "react";
import { useShellMode } from "../lib/shellMode";

/**
 * A vault row's actions. On a desktop they stay inline links. On a phone only
 * `primary` (Current / Switch) stays on the row and the rest (Remove, Leave,
 * Delete) fold behind a ⋯ button that opens them under the row, the way an
 * iOS list keeps destructive actions one deliberate tap away.
 */
export function VaultRowActions({ primary, children }: { primary: ReactNode; children: ReactNode }) {
  const phone = useShellMode() === "phone-compact";
  const [open, setOpen] = useState(false);
  if (!phone) {
    return (
      <span className="vault-row-actions">
        {primary}
        {children}
      </span>
    );
  }
  return (
    <>
      <span className="vault-row-actions">
        {primary}
        <button
          type="button"
          className="vault-row-more"
          aria-label="More actions"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <circle cx="5.5" cy="12" r="1.6" fill="currentColor" />
            <circle cx="12" cy="12" r="1.6" fill="currentColor" />
            <circle cx="18.5" cy="12" r="1.6" fill="currentColor" />
          </svg>
        </button>
      </span>
      {open && <span className="vault-row-menu">{children}</span>}
    </>
  );
}
