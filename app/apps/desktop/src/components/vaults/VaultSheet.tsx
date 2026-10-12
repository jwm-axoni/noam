import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { readOrgVaults, useStore } from "../../store";
import { recentVaultRows, type VaultRow } from "../../lib/vaultRows";
import { vaultPlace } from "../../lib/containerPath";
import { useGithub } from "../../lib/github/controller";
import { useLocalVaults, useRecentVaults } from "../useVaultLists";
import { LazyAvatar } from "../Face";
import { AddVault, ChoiceRow, deviceNoun, type AddVaultStep } from "./AddVault";
import "./vaults.css";

/**
 * The phone's vault switcher: every vault this device or account knows, one
 * tap to switch, and every way to add another (`AddVault`). Opened from the
 * vault button at the foot of the side panel. Portaled to <body> so it sits
 * over the side panel on an iPhone and over the sidebar on an iPad alike.
 */

interface VaultSheetState {
  open: boolean;
}

const useVaultSheet = create<VaultSheetState>(() => ({ open: false }));

export function openVaultSheet(): void {
  useVaultSheet.setState({ open: true });
}

export function closeVaultSheet(): void {
  useVaultSheet.setState({ open: false });
}

/** Settings lives in the dialog `AccountMenu` owns; it listens for this. */
function openSettingsAt(section: string) {
  window.dispatchEvent(new CustomEvent("noam:open-settings", { detail: { section } }));
}

/** The row's second line: where this vault lives, in plain words. */
function rowDetail(row: VaultRow, device: string, githubRepo: string | null): string {
  const parts: string[] = [];
  if (row.kind === "synced") {
    parts.push("Synced");
  } else {
    const place = vaultPlace(row.path);
    parts.push(place === "On this device" ? `On this ${device}` : place);
  }
  if (row.current && githubRepo) parts.push(`GitHub ${githubRepo}`);
  return parts.join(" · ");
}

export function VaultSheet({ onSwitched }: { onSwitched?: () => void }) {
  const open = useVaultSheet((s) => s.open);
  const [step, setStep] = useState<AddVaultStep>("menu");

  // Every time it opens, it opens on the list.
  useEffect(() => {
    if (open) setStep("menu");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeVaultSheet();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;

  const done = () => {
    closeVaultSheet();
    onSwitched?.();
  };

  return createPortal(
    <div className="vh-scrim" onClick={closeVaultSheet}>
      <div
        className="vh-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Vaults"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="vh-grip" aria-hidden="true" />
        <div className="vh-head">
          <span className="vh-title">Vaults</span>
          <button type="button" className="vh-close" aria-label="Close" onClick={closeVaultSheet}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div className="vh-scroll">
          {step === "menu" && <VaultList onSwitched={done} />}
          {step === "menu" && <div className="vh-section">Add a vault</div>}
          <AddVault step={step} onStep={setStep} onDone={done} />
          {step === "menu" && <SheetFooter />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function VaultList({ onSwitched }: { onSwitched: () => void }) {
  const signedIn = useStore((s) => s.authStatus === "signed-in" && s.session != null);
  const organizations = useStore((s) => s.organizations);
  const openPath = useStore((s) => s.vault?.path) ?? null;
  const link = useGithub((s) => s.link);
  const recents = useRecentVaults();
  const locals = useLocalVaults();
  const device = deviceNoun();

  const rows = useMemo(
    () =>
      recentVaultRows({
        organizations: signedIn ? organizations : [],
        locals,
        orgVaults: readOrgVaults(),
        openedAt: Object.fromEntries(recents.map((r) => [r.path, r.openedAt])),
        openPath,
        budget: 100,
      }),
    [signedIn, organizations, locals, recents, openPath],
  );

  const pick = (row: VaultRow) => {
    if (!row.current) {
      // Fire-and-forget like the desktop switcher: the sidebar header shows
      // the switch in progress, and the sheet shouldn't sit open through it.
      if (row.kind === "synced") void useStore.getState().setActiveOrganization(row.orgId);
      else void useStore.getState().openLocalVault(row.path);
    }
    onSwitched();
  };

  return (
    <div className="vh-list" role="list">
      {rows.map((row) => (
        <button
          key={row.key}
          type="button"
          role="listitem"
          className={`vh-vault${row.current ? " current" : ""}`}
          aria-current={row.current ? "true" : undefined}
          onClick={() => pick(row)}
        >
          <span className={`vh-swatch${row.kind === "synced" ? " synced" : ""}`} aria-hidden="true">
            {row.name[0]?.toUpperCase() ?? "?"}
          </span>
          <span className="vh-vault-text">
            <span className="vh-vault-name">{row.name}</span>
            <span className="vh-vault-detail">
              <span className={`vh-dot${row.kind === "synced" ? " synced" : ""}`} aria-hidden="true" />
              {rowDetail(row, device, link ? `${link.owner}/${link.repo}` : null)}
            </span>
          </span>
          {row.current ? (
            <svg className="vh-check" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-label="Current vault">
              <path d="M20 6 9 17l-5-5" />
            </svg>
          ) : null}
        </button>
      ))}
      {rows.length === 0 && <p className="vh-hint">No vaults on this {device} yet. Add one below.</p>}
    </div>
  );
}

/** Who you are (or sign in to bring your synced vaults), and the full list. */
function SheetFooter() {
  const authStatus = useStore((s) => s.authStatus);
  const session = useStore((s) => s.session);
  const signedIn = authStatus === "signed-in" && session != null;

  return (
    <div className="vh-foot">
      {signedIn ? (
        <ChoiceRow
          icon={<LazyAvatar label={session.user.name || session.user.email} image={session.user.image} />}
          title={session.user.name || session.user.email}
          detail={session.user.name ? session.user.email : "Your account"}
          onClick={() => {
            closeVaultSheet();
            openSettingsAt("profile");
          }}
        />
      ) : authStatus !== "unknown" ? (
        <ChoiceRow
          icon={
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
              <path d="M10 17l5-5-5-5M15 12H3" />
            </svg>
          }
          title="Sign in"
          detail="See your synced vaults and work with your team"
          onClick={() => {
            closeVaultSheet();
            useStore.getState().setAuthPrompt("sign-in");
          }}
        />
      ) : null}
      <button
        type="button"
        className="link-btn vh-manage"
        onClick={() => {
          closeVaultSheet();
          openSettingsAt("vaults");
        }}
      >
        Manage vaults
      </button>
    </div>
  );
}
