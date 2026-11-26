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
 * The phone's profile sheet, opened from the button at the foot of the side
 * panel. Its first page is short on purpose: your account (or Sign in), the
 * vault you're in, and a Vaults button. The Vaults page holds the switch list,
 * every way to add one (`AddVault`) and a way into Settings → Vaults. Portaled to <body> so it sits
 * over the side panel on an iPhone and over the sidebar on an iPad alike.
 */

/** "home" is the profile page (account, current vault, a way into Vaults);
 *  "vaults" holds the list and every way to add one. */
export type VaultSheetPage = "home" | "vaults";

interface VaultSheetState {
  open: boolean;
  page: VaultSheetPage;
}

const useVaultSheet = create<VaultSheetState>(() => ({ open: false, page: "home" }));

export function openVaultSheet(page: VaultSheetPage = "home"): void {
  useVaultSheet.setState({ open: true, page });
}

export function closeVaultSheet(): void {
  useVaultSheet.setState({ open: false });
}

/** Settings lives in the dialog `AccountMenu` owns; it listens for this. */
function openSettingsAt(section?: string) {
  window.dispatchEvent(new CustomEvent("noam:open-settings", { detail: section ? { section } : undefined }));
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
  const page = useVaultSheet((s) => s.page);
  const [step, setStep] = useState<AddVaultStep>("menu");

  // Every visit to the Vaults page starts on its list, not a half-done form.
  useEffect(() => {
    if (open) setStep("menu");
  }, [open, page]);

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
  const goTo = (next: VaultSheetPage) => useVaultSheet.setState({ page: next });
  const title = page === "home" ? "Profile" : "Workspaces";

  return createPortal(
    <div className="vh-scrim" onClick={closeVaultSheet}>
      <div
        className="vh-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="vh-grip" aria-hidden="true" />
        <div className={`vh-head${page === "vaults" ? " with-back" : ""}`}>
          {page === "vaults" && (
            <button type="button" className="vh-back" aria-label="Back to profile" onClick={() => goTo("home")}>
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </button>
          )}
          <span className="vh-title">{title}</span>
          <button type="button" className="vh-close" aria-label="Close" onClick={closeVaultSheet}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div className="vh-scroll">
          {page === "home" ? (
            <ProfilePage onVaults={() => goTo("vaults")} />
          ) : (
            <>
              {step === "menu" && <div className="vh-section first">Switch workspace</div>}
              {step === "menu" && <VaultList onSwitched={done} />}
              {step === "menu" && <div className="vh-section">Add a workspace</div>}
              <AddVault step={step} onStep={setStep} onDone={done} />
              {step === "menu" && <ManageRow />}
            </>
          )}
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
            <svg className="vh-check" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-label="Current workspace">
              <path d="M20 6 9 17l-5-5" />
            </svg>
          ) : null}
        </button>
      ))}
      {rows.length === 0 && <p className="vh-hint">No workspaces on this {device} yet. Add one below.</p>}
    </div>
  );
}

const ICON_SIGN_IN = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
    <path d="M10 17l5-5-5-5M15 12H3" />
  </svg>
);

const ICON_STACK = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3 3 8l9 5 9-5-9-5Z" />
    <path d="M3 13l9 5 9-5" />
  </svg>
);

const ICON_GEAR = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
  </svg>
);

/**
 * The first page: who you are (or Sign in), the vault you're in, and one
 * button into Vaults. Nothing else lives here, so it stays a glance.
 */
function ProfilePage({ onVaults }: { onVaults: () => void }) {
  const authStatus = useStore((s) => s.authStatus);
  const session = useStore((s) => s.session);
  const signedIn = authStatus === "signed-in" && session != null;

  return (
    <>
      <div className="vh-choices">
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
        ) : (
          <ChoiceRow
            icon={ICON_SIGN_IN}
            title="Sign in"
            detail="Sync your workspaces and work with your team"
            disabled={authStatus === "unknown"}
            onClick={() => {
              closeVaultSheet();
              useStore.getState().setAuthPrompt("sign-in");
            }}
          />
        )}
      </div>

      <div className="vh-section">Current workspace</div>
      <CurrentVault />

      <div className="vh-choices vh-gap">
        <ChoiceRow icon={ICON_STACK} title="Workspaces" detail="Switch, open, create or clone from GitHub" onClick={onVaults} />
        <ChoiceRow
          icon={ICON_GEAR}
          title="Settings"
          onClick={() => {
            closeVaultSheet();
            openSettingsAt();
          }}
        />
      </div>
    </>
  );
}

/** The open vault, read-only: name and where it lives. */
function CurrentVault() {
  const vault = useStore((s) => s.vault);
  const syncEnabled = useStore((s) => s.syncEnabled);
  const switching = useStore((s) => s.switchingVault);
  const link = useGithub((s) => s.link);
  const name = switching?.name ?? vault?.name ?? null;
  if (!name) return <p className="vh-hint">No workspace open. Tap Workspaces to pick or add one.</p>;
  const parts: string[] = [];
  if (switching) parts.push("Switching…");
  else if (syncEnabled) parts.push("Synced");
  else if (vault) {
    const place = vaultPlace(vault.path);
    parts.push(place === "On this device" ? `On this ${deviceNoun()}` : place);
  }
  if (!switching && link) parts.push(`GitHub ${link.owner}/${link.repo}`);
  return (
    <div className="vh-vault current vh-static" aria-label={`Current workspace: ${name}`}>
      <span className={`vh-swatch${syncEnabled ? " synced" : ""}`} aria-hidden="true">
        {name[0]?.toUpperCase() ?? "?"}
      </span>
      <span className="vh-vault-text">
        <span className="vh-vault-name">{name}</span>
        <span className="vh-vault-detail">
          <span className={`vh-dot${syncEnabled ? " synced" : ""}`} aria-hidden="true" />
          {parts.join(" · ")}
        </span>
      </span>
    </div>
  );
}

/** Rename, remove, members and sync live in Settings → Vaults. */
function ManageRow() {
  return (
    <>
      <div className="vh-section">Manage</div>
      <div className="vh-choices">
        <ChoiceRow
          icon={ICON_GEAR}
          title="Manage workspaces"
          detail="Rename, remove, members and sync"
          onClick={() => {
            closeVaultSheet();
            openSettingsAt("vaults");
          }}
        />
      </div>
    </>
  );
}
