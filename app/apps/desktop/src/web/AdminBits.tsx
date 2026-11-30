import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ICON } from "./WebChrome";

// Small pieces the option A settings pages share: the once-only token notice,
// a side drawer, a switch, and the page head (breadcrumb + action + title).

/** A freshly minted secret, shown ONCE. It lives only in the caller's state. */
export function OnceToken({ token, children, onDone }: { token: string; children?: ReactNode; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="web-admin-once" role="status">
      <div className="web-admin-row">
        <span className="web-admin-ic">{ICON.check}</span>
        <b>Token created. Copy it now — it won't be shown again.</b>
        <button type="button" className="web-admin-link web-admin-once-done" onClick={onDone}>
          Done
        </button>
      </div>
      <div className="web-admin-row web-admin-once-tok">
        <code aria-label="New token">{token}</code>
        <button type="button" className="web-btn primary-dark" onClick={() => void copy()}>
          {ICON.copy}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {children && <div className="web-features-muted">{children}</div>}
    </div>
  );
}

/** A right-hand drawer portalled to `<body>` (the page column clips fixed children). */
export function Drawer({
  title,
  badge,
  icon,
  onClose,
  footer,
  children,
}: {
  title: string;
  badge?: ReactNode;
  icon?: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("select, input, button")?.focus();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("keydown", esc);
      prev?.focus?.();
    };
  }, []);
  return createPortal(
    <div className="web-home-edit-layer web-admin-drawer-layer">
      <div className="web-home-edit-scrim" onClick={onClose} />
      <div className="web-home-edit web-admin-drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panel}>
        <header className="web-admin-drawer-head">
          {icon && <span className="web-admin-ic">{icon}</span>}
          <h2 id={titleId}>{title}</h2>
          {badge}
          <button type="button" className="icon-btn web-admin-drawer-x" aria-label="Close" onClick={onClose}>
            {ICON.close}
          </button>
        </header>
        <div className="web-admin-drawer-body">{children}</div>
        {footer && <footer className="web-admin-drawer-foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

/** A small confirm window over a dim scrim (picked option C in `docs/design/remove-confirm/`),
 *  portalled to `<body>`; a bottom sheet below 700 px. Focus lands on Keep, the safe choice;
 *  Escape or a click on the scrim keeps; closing puts focus back where it was. */
export function ConfirmWindow({
  title,
  body,
  confirmLabel,
  busy,
  onKeep,
  onConfirm,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const keepBtn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const keep = useRef(onKeep);
  keep.current = onKeep;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    keepBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        keep.current();
      } else if (e.key === "Tab" && panel.current) {
        const btns = Array.from(panel.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        if (btns.length === 0) return;
        const first = btns[0];
        const last = btns[btns.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (prev && prev.isConnected) prev.focus?.();
    };
  }, []);
  return createPortal(
    <div className="web-confirm-layer">
      <div className="web-confirm-scrim" onClick={onKeep} />
      <div className="web-confirm-window" role="alertdialog" aria-modal="true" aria-labelledby={titleId} ref={panel}>
        <h2 id={titleId}>{title}</h2>
        <p className="web-confirm-body">{body}</p>
        <div className="web-confirm-actions">
          <button type="button" className="web-btn" ref={keepBtn} onClick={onKeep}>
            Keep
          </button>
          <button type="button" className="web-btn web-admin-danger" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`web-admin-sw${on ? " is-on" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!on)}
    />
  );
}

export function AdminTop({ page, action, status }: { page: string; action?: ReactNode; status?: ReactNode }) {
  return (
    <div className="web-features-top">
      <nav className="web-features-crumb" aria-label="Breadcrumb">
        <span>Settings</span>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{page}</span>
      </nav>
      {status}
      {action}
    </div>
  );
}
