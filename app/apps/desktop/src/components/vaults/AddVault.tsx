import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as ipc from "../../lib/ipc";
import { useStore } from "../../store";
import { onMobileDevice } from "../../lib/shellMode";
import { openExistingVault } from "../../lib/vault/openExisting";
import { createVaultInFiles, makeVaultFolder, openFolderFromFiles } from "../../lib/vault/externalFolders";
import type { GitHubRepo } from "../../lib/github/client";
import { client, linkRepoToOpenVault, refreshAccount, signIn, useGithub } from "../../lib/github/controller";
import { DeviceCode } from "../settings/GithubSettings";
import "./vaults.css";

/**
 * Every way to get another vault onto this device, as one list of choices:
 * a new vault (here, in iCloud Drive / Files, or synced with a team), a folder
 * that's already a vault, a GitHub repo, or a team's join code. The phone's
 * vault sheet and Settings → Vaults both show it.
 *
 * Each choice is a step inside the same box rather than a dialog of its own,
 * because on a phone a dialog over a sheet over a side panel is three layers
 * for one form.
 */

export type AddVaultStep = "menu" | "new" | "open" | "github" | "join";

/** "iPhone", "iPad", or "device": what the copy calls this machine. */
export function deviceNoun(): string {
  if (typeof navigator === "undefined") return "device";
  if (/iPhone|iPod/.test(navigator.userAgent)) return "iPhone";
  if (onMobileDevice()) return "iPad";
  return "computer";
}

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const ICON_PLUS = <path d="M12 5v14M5 12h14" />;
const ICON_FOLDER = (
  <path d="M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
);
const ICON_GITHUB = (
  <path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21" />
);
const ICON_HASH = <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />;
const ICON_CLOUD = <path d="M7 18a4.5 4.5 0 0 1-.6-9A6 6 0 0 1 18 8.5a4.5 4.5 0 0 1-.5 9.5z" />;
const ICON_DEVICE = (
  <>
    <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
    <path d="M11 18.5h2" />
  </>
);
const ICON_TEAM = (
  <>
    <circle cx="9" cy="8" r="3.2" />
    <path d="M3 20a6 6 0 0 1 12 0M16 4.5a3.2 3.2 0 0 1 0 6.3M18 14a6 6 0 0 1 3 6" />
  </>
);
const ICON_BACK = <path d="M15 18l-6-6 6-6" />;
const ICON_CHEVRON = <path d="M9 6l6 6-6 6" />;

/** One tappable choice: icon, title, a line saying what it does, chevron. */
export function ChoiceRow({
  icon,
  title,
  detail,
  onClick,
  selected,
  disabled,
  trailing,
}: {
  icon: ReactNode;
  title: string;
  detail?: string;
  onClick: () => void;
  selected?: boolean;
  disabled?: boolean;
  trailing?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`vh-choice${selected ? " selected" : ""}`}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
    >
      <span className="vh-choice-icon">{icon}</span>
      <span className="vh-choice-text">
        <span className="vh-choice-title">{title}</span>
        {detail && <span className="vh-choice-detail">{detail}</span>}
      </span>
      {trailing ?? (
        <span className="vh-choice-chevron">
          <Glyph>{ICON_CHEVRON}</Glyph>
        </span>
      )}
    </button>
  );
}

function StepHead({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="vh-step-head">
      <button type="button" className="vh-back" aria-label="Back" onClick={onBack}>
        <Glyph>{ICON_BACK}</Glyph>
      </button>
      <span className="vh-step-title">{title}</span>
    </div>
  );
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface AddVaultProps {
  /** Called after a vault was added and opened (the caller closes itself). */
  onDone: () => void;
  /** Settings already has its own "New vault" (synced) and "Join with code"
   *  for the account, so it hides those two here. */
  accountActions?: boolean;
  /** Controlled step, so the sheet can hide its vault list while a step runs. */
  step: AddVaultStep;
  onStep: (step: AddVaultStep) => void;
}

export function AddVault({ onDone, accountActions = true, step, onStep }: AddVaultProps) {
  const signedIn = useStore((s) => s.authStatus === "signed-in" && s.session != null);
  const mobile = onMobileDevice();
  const device = deviceNoun();
  const [error, setError] = useState<string | null>(null);

  // Desktop has a real folder dialog: "Open folder" goes straight to it.
  const openDesktopFolder = async () => {
    setError(null);
    try {
      if (await openExistingVault()) onDone();
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (step === "new") return <NewVaultStep onBack={() => onStep("menu")} onDone={onDone} synced={accountActions && signedIn} />;
  if (step === "open") return <OpenFolderStep onBack={() => onStep("menu")} onDone={onDone} />;
  if (step === "github") return <GithubCloneStep onBack={() => onStep("menu")} onDone={onDone} />;
  if (step === "join") return <JoinStep onBack={() => onStep("menu")} onDone={onDone} />;

  return (
    <div className="vh-choices">
      <ChoiceRow
        icon={<Glyph>{ICON_PLUS}</Glyph>}
        title="Create a workspace"
        detail={
          mobile
            ? accountActions && signedIn ? `On this ${device}, in iCloud Drive, or synced` : `On this ${device} or in iCloud Drive`
            : accountActions && signedIn
              ? "On this computer, or synced with your team"
              : "A new empty folder on this computer"
        }
        onClick={() => onStep("new")}
      />
      <ChoiceRow
        icon={<Glyph>{ICON_FOLDER}</Glyph>}
        title="Open a folder"
        detail={mobile ? "From Files or iCloud Drive, like an Obsidian vault" : "Any folder of notes on this computer"}
        onClick={() => (mobile ? onStep("open") : void openDesktopFolder())}
      />
      <ChoiceRow
        icon={<Glyph>{ICON_GITHUB}</Glyph>}
        title="Clone from GitHub"
        detail="Bring a repo's notes in as a new workspace that stays in sync"
        onClick={() => onStep("github")}
      />
      {accountActions && signedIn && (
        <ChoiceRow
          icon={<Glyph>{ICON_HASH}</Glyph>}
          title="Join with a code"
          detail="A teammate's workspace, from the code they shared"
          onClick={() => onStep("join")}
        />
      )}
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}

type Place = "device" | "files" | "synced";

function NewVaultStep({ onBack, onDone, synced }: { onBack: () => void; onDone: () => void; synced: boolean }) {
  const mobile = onMobileDevice();
  const device = deviceNoun();
  const [name, setName] = useState("");
  const [place, setPlace] = useState<Place>("device");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (place === "synced") {
        await useStore.getState().createOrganization(trimmed);
      } else if (place === "files") {
        // The picker chooses WHERE; the vault is a new folder inside it.
        if (!(await createVaultInFiles(trimmed))) return;
      } else {
        const root = await ipc.getVaultsRoot();
        const v = await ipc.createVault(root, trimmed);
        await useStore.getState().adoptOpenedVault(v, { seed: true });
      }
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vh-step">
      <StepHead title="Create a workspace" onBack={onBack} />
      <form
        className="vh-form"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <label className="vh-label" htmlFor="vh-new-name">
          Name
        </label>
        <input
          id="vh-new-name"
          className="vh-input"
          autoFocus
          placeholder="e.g. Personal, Work, Research"
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoCapitalize="words"
        />
        <div className="vh-label">Keep it</div>
        <div className="vh-choices">
          <ChoiceRow
            icon={<Glyph>{ICON_DEVICE}</Glyph>}
            title={`On this ${device}`}
            detail={mobile ? `In Files under On My ${device} › Noam` : "In your Noam workspaces folder"}
            selected={place === "device"}
            onClick={() => setPlace("device")}
            trailing={<span className="vh-radio" aria-hidden="true" />}
          />
          {mobile && (
            <ChoiceRow
              icon={<Glyph>{ICON_CLOUD}</Glyph>}
              title="In iCloud Drive or Files"
              detail="You pick the folder it goes in next"
              selected={place === "files"}
              onClick={() => setPlace("files")}
              trailing={<span className="vh-radio" aria-hidden="true" />}
            />
          )}
          {synced && (
            <ChoiceRow
              icon={<Glyph>{ICON_TEAM}</Glyph>}
              title="Synced with your team"
              detail="On your Noam server, on all your devices"
              selected={place === "synced"}
              onClick={() => setPlace("synced")}
              trailing={<span className="vh-radio" aria-hidden="true" />}
            />
          )}
        </div>
        {error && <div className="auth-error">{error}</div>}
        <button type="submit" className="primary vh-submit" disabled={busy || !name.trim()}>
          {busy ? "Creating…" : place === "files" ? "Choose where…" : "Create workspace"}
        </button>
      </form>
    </div>
  );
}

function OpenFolderStep({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const device = deviceNoun();
  const openPath = useStore((s) => s.vault?.path ?? null);
  const [folders, setFolders] = useState<ipc.DeviceFolder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    ipc
      .listDeviceFolders()
      .then((list) => live && setFolders(list))
      .catch(() => live && setFolders([]));
    return () => {
      live = false;
    };
  }, []);

  const run = async (f: () => Promise<boolean>) => {
    setBusy(true);
    setError(null);
    try {
      if (await f()) onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const others = (folders ?? []).filter((f) => f.path !== openPath);
  return (
    <div className="vh-step">
      <StepHead title="Open a folder" onBack={onBack} />
      <p className="vh-hint">
        Any folder of Markdown notes works, including an Obsidian vault. Notes stay where they are.
      </p>
      <button type="button" className="primary vh-submit" disabled={busy} onClick={() => void run(openFolderFromFiles)}>
        Browse Files and iCloud Drive…
      </button>
      {others.length > 0 && (
        <>
          <div className="vh-label">Already on this {device}</div>
          <div className="vh-choices">
            {others.map((f) => (
              <ChoiceRow
                key={f.path}
                icon={<Glyph>{ICON_FOLDER}</Glyph>}
                title={f.name}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await useStore.getState().openLocalVault(f.path);
                    return true;
                  })
                }
              />
            ))}
          </div>
        </>
      )}
      {error && <div className="auth-error">{error}</div>}
    </div>
  );
}

function JoinStep({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const join = async () => {
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await useStore.getState().joinVault(code);
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="vh-step">
      <StepHead title="Join with a code" onBack={onBack} />
      <form
        className="vh-form"
        onSubmit={(e) => {
          e.preventDefault();
          void join();
        }}
      >
        <input
          className="vh-input vh-code"
          autoFocus
          placeholder="K7MPX2RA"
          value={code}
          spellCheck={false}
          autoCapitalize="characters"
          autoCorrect="off"
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          aria-label="Join code"
        />
        {error && <div className="auth-error">{error}</div>}
        <button type="submit" className="primary vh-submit" disabled={busy || !code.trim()}>
          {busy ? "Joining…" : "Join workspace"}
        </button>
      </form>
    </div>
  );
}

function GithubCloneStep({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const { account, deviceFlow, signInError } = useGithub();
  const mobile = onMobileDevice();
  const device = deviceNoun();
  const [repos, setRepos] = useState<GitHubRepo[] | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<GitHubRepo | null>(null);
  const [name, setName] = useState("");
  const [place, setPlace] = useState<"device" | "files">("device");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The folder a failed try made, and the repo it was made for. */
  const created = useRef<{ vault: ipc.VaultInfo; repo: string } | null>(null);

  useEffect(() => {
    if (account === undefined) void refreshAccount();
  }, [account]);

  useEffect(() => {
    if (!account) return;
    let live = true;
    void (async () => {
      try {
        const gh = await client();
        const list = gh ? await gh.listRepos() : [];
        if (live) setRepos(list.filter((r) => r.canPush));
      } catch (e) {
        if (live) setError(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [account]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos ?? []).filter((r) => !q || r.fullName.toLowerCase().includes(q)).slice(0, 50);
  }, [repos, query]);

  const clone = async () => {
    if (!picked || !name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      // A retry of the SAME repo reuses the folder the first try made, instead
      // of leaving it behind and making "<name> 2". A different repo never
      // does: its first two-way sync would upload the other repo's files.
      const prior = created.current;
      let vault =
        prior && prior.repo === picked.fullName && useStore.getState().vault?.path === prior.vault.path
          ? prior.vault
          : null;
      if (!vault) {
        vault = await makeVaultFolder(place === "files" ? "files" : "device", name.trim());
        if (!vault) return;
        created.current = { vault, repo: picked.fullName };
        // No starter notes: the repo's files are the vault.
        await useStore.getState().adoptOpenedVault(vault);
      }
      await linkRepoToOpenVault(picked, vault.path);
      // The first download's failure lands in the controller's state, not as
      // a throw: show it here and keep the step open so "Clone repo" retries.
      const gh = useGithub.getState();
      if (gh.status === "error") {
        setError(gh.error ?? "The first sync with GitHub didn't finish. Try again.");
        return;
      }
      created.current = null;
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  let body: ReactNode;
  if (account === undefined) {
    body = <p className="vh-hint">Checking GitHub…</p>;
  } else if (!account) {
    body = deviceFlow ? (
      <DeviceCode code={deviceFlow.userCode} uri={deviceFlow.verificationUri} />
    ) : (
      <>
        <p className="vh-hint">
          Sign in to GitHub to pick a repo. You approve Noam on github.com, and the sign-in is saved in this{" "}
          {device}'s keychain.
        </p>
        <button type="button" className="primary vh-submit" onClick={() => void signIn()}>
          Sign in with GitHub
        </button>
        {signInError && <div className="auth-error">{signInError}</div>}
      </>
    );
  } else if (picked) {
    body = (
      <form
        className="vh-form"
        onSubmit={(e) => {
          e.preventDefault();
          void clone();
        }}
      >
        <div className="vh-repo-picked">
          <Glyph>{ICON_GITHUB}</Glyph>
          <span>{picked.fullName}</span>
          <button type="button" className="link-btn" onClick={() => setPicked(null)} disabled={busy}>
            Change
          </button>
        </div>
        <label className="vh-label" htmlFor="vh-clone-name">
          Workspace name
        </label>
        <input
          id="vh-clone-name"
          className="vh-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          spellCheck={false}
        />
        {mobile && (
          <>
            <div className="vh-label">Keep it</div>
            <div className="vh-choices">
              <ChoiceRow
                icon={<Glyph>{ICON_DEVICE}</Glyph>}
                title={`On this ${device}`}
                selected={place === "device"}
                onClick={() => setPlace("device")}
                trailing={<span className="vh-radio" aria-hidden="true" />}
              />
              <ChoiceRow
                icon={<Glyph>{ICON_CLOUD}</Glyph>}
                title="In iCloud Drive or Files"
                detail="You pick the folder it goes in next"
                selected={place === "files"}
                onClick={() => setPlace("files")}
                trailing={<span className="vh-radio" aria-hidden="true" />}
              />
            </div>
          </>
        )}
        <p className="vh-hint">
          Notes come down now and stay in sync both ways while Noam is open. Change it later in Settings › GitHub.
        </p>
        {error && <div className="auth-error">{error}</div>}
        <button type="submit" className="primary vh-submit" disabled={busy || !name.trim()}>
          {busy ? "Cloning…" : "Clone repo"}
        </button>
      </form>
    );
  } else {
    body = (
      <>
        <p className="vh-hint">Signed in as @{account.login}. Pick the repo to bring in.</p>
        <input
          className="vh-input"
          placeholder="Search your repositories"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        {repos === null && !error ? (
          <p className="vh-hint">Loading repositories…</p>
        ) : (
          <div className="vh-choices vh-repos">
            {shown.map((r) => (
              <ChoiceRow
                key={r.fullName}
                icon={<Glyph>{ICON_GITHUB}</Glyph>}
                title={r.fullName}
                detail={r.private ? "Private" : "Public"}
                onClick={() => {
                  setPicked(r);
                  setName(r.name);
                }}
              />
            ))}
            {repos && shown.length === 0 && <p className="vh-hint">No matching repositories.</p>}
          </div>
        )}
        {error && <div className="auth-error">{error}</div>}
      </>
    );
  }

  return (
    <div className="vh-step">
      <StepHead title="Clone from GitHub" onBack={onBack} />
      {body}
    </div>
  );
}
