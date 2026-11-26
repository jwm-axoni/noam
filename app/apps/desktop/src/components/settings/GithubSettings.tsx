// SPDX-License-Identifier: Apache-2.0

/* Settings → GitHub: sign in with the device flow, link this vault to a repo,
 * and watch it sync. The engine and scheduler live in lib/github. */
import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../store";
import { copyText } from "../../lib/clipboard";
import * as ipc from "../../lib/ipc";
import type { GitHubRepo } from "../../lib/github/client";
import {
  cancelSignIn,
  client,
  describeSummary,
  linkRepo,
  refreshAccount,
  signIn,
  signOut,
  syncNow,
  unlink,
  useGithub,
} from "../../lib/github/controller";
import "../../styles/github.css";

function ago(ts: number | undefined): string {
  if (!ts) return "never";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(ts).toLocaleDateString();
}

/** A repo name GitHub will accept, from the vault's name. */
export function repoNameFor(vaultName: string): string {
  const slug = vaultName
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^\.+/, "");
  return slug || "noam-vault";
}

export function GithubSettings({ isSynced }: { isSynced: boolean }) {
  const vault = useStore((s) => s.vault);
  const { account, deviceFlow, signInError, link, status, error, bulkDelete } = useGithub();
  const [, tick] = useState(0);

  useEffect(() => {
    void refreshAccount();
    // Keep "x min ago" honest while the page is open.
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  if (!vault) {
    return (
      <div className="muted perm-empty" data-setting-id="github-account" tabIndex={-1}>
        GitHub sync needs an open workspace. Create or switch to one first.
      </div>
    );
  }

  return (
    <div className="io-tab github-tab">
      <section className="io-section" data-setting-id="github-account" tabIndex={-1}>
        <h3 className="io-heading">GitHub account</h3>
        {account === undefined ? (
          <p className="io-desc">Checking…</p>
        ) : account ? (
          <div className="github-account">
            {account.avatarUrl && <img className="github-avatar" src={account.avatarUrl} alt="" />}
            <div className="github-account-name">
              <strong>{account.name ?? account.login}</strong>
              <span className="muted">@{account.login}</span>
            </div>
            <button onClick={() => void signOut()}>Sign out</button>
          </div>
        ) : deviceFlow ? (
          <DeviceCode code={deviceFlow.userCode} uri={deviceFlow.verificationUri} />
        ) : (
          <>
            <p className="io-desc">
              Keep this workspace in a GitHub repository. You approve Noam on github.com, and the
              sign-in is saved in this device's keychain.
            </p>
            <div className="io-actions">
              <button className="primary" onClick={() => void signIn()}>
                Sign in with GitHub
              </button>
            </div>
          </>
        )}
        {signInError && !deviceFlow && <div className="auth-error">{signInError}</div>}
      </section>

      {account && (
        <section className="io-section" data-setting-id="github-repo" tabIndex={-1}>
          <h3 className="io-heading">Repository</h3>
          {link ? (
            <LinkedRepo
              isSynced={isSynced}
              statusLine={
                status === "syncing"
                  ? "Syncing…"
                  : `Last synced ${ago(link.lastSyncAt)}${
                      link.lastSummary ? ` · ${describeSummary(link.lastSummary)}` : ""
                    }`
              }
              busy={status === "syncing"}
              error={status === "error" ? error : null}
              bulkDelete={bulkDelete}
            />
          ) : (
            <RepoPicker vaultName={vault.name} isSynced={isSynced} />
          )}
        </section>
      )}
    </div>
  );
}

export function DeviceCode({ code, uri }: { code: string; uri: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="github-device">
      <p className="io-desc">
        Enter this code on GitHub to finish signing in. We opened the page for you.
      </p>
      <div className="github-code" aria-label="GitHub sign-in code">
        {code}
      </div>
      <div className="io-actions">
        <button
          className="primary"
          onClick={async () => {
            setCopied(await copyText(code));
            void ipc.openExternal(uri).catch(() => {});
          }}
        >
          {copied ? "Copied. Open GitHub again" : "Copy code and open GitHub"}
        </button>
        <button onClick={cancelSignIn}>Cancel</button>
      </div>
      <p className="io-hint">Waiting for GitHub…</p>
    </div>
  );
}

function LinkedRepo({
  isSynced,
  statusLine,
  busy,
  error,
  bulkDelete,
}: {
  isSynced: boolean;
  statusLine: string;
  busy: boolean;
  error: string | null;
  bulkDelete: boolean;
}) {
  const link = useGithub((s) => s.link)!;
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const conflicts = link.lastSummary?.conflicts ?? [];
  return (
    <>
      <div className="github-linked">
        <a
          href={link.htmlUrl}
          onClick={(e) => {
            e.preventDefault();
            void ipc.openExternal(link.htmlUrl).catch(() => {});
          }}
        >
          {link.owner}/{link.repo}
        </a>
        <span className="muted"> · {link.branch}</span>
      </div>
      <p className="io-desc github-status">{statusLine}</p>
      {conflicts.length > 0 && (
        <p className="io-hint">
          Both sides changed {conflicts.join(", ")}. Your version stayed put and GitHub's is
          saved beside it as a "(GitHub conflict)" copy.
        </p>
      )}
      {error && <div className="auth-error">{error}</div>}
      <div className="io-actions">
        <button className="primary" disabled={busy} onClick={() => void syncNow()}>
          {busy ? "Syncing…" : "Sync now"}
        </button>
        {bulkDelete && (
          <button disabled={busy} onClick={() => void syncNow({ allowBulkDelete: true })}>
            Sync anyway
          </button>
        )}
        {confirmUnlink ? (
          <>
            <button disabled={busy} onClick={() => void unlink()}>
              Stop syncing
            </button>
            <button onClick={() => setConfirmUnlink(false)}>Keep</button>
          </>
        ) : (
          <button disabled={busy} onClick={() => setConfirmUnlink(true)}>
            Unlink…
          </button>
        )}
      </div>
      {confirmUnlink && (
        <p className="io-hint">
          Unlinking stops syncing. Nothing is deleted on this device or on GitHub.
        </p>
      )}
      <p className="io-hint">
        Syncs when the workspace opens, about a minute after changes, and every 5 minutes. Deleted
        files go to the workspace's trash, never straight to nowhere.
      </p>
      {isSynced && <TeamNote />}
    </>
  );
}

function TeamNote() {
  return (
    <p className="io-hint github-team-note">
      This workspace also syncs through your Noam server. Link GitHub on one device only, so the
      same change isn't pulled in twice.
    </p>
  );
}

function RepoPicker({ vaultName, isSynced }: { vaultName: string; isSynced: boolean }) {
  const [repos, setRepos] = useState<GitHubRepo[] | null>(null);
  const [query, setQuery] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState(() => repoNameFor(vaultName));

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const gh = await client();
        const list = gh ? await gh.listRepos() : [];
        if (live) setRepos(list.filter((r) => r.canPush));
      } catch (e) {
        if (live) setErr(String((e as Error)?.message ?? e));
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (repos ?? []).filter((r) => !q || r.fullName.toLowerCase().includes(q)).slice(0, 50);
  }, [repos, query]);

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="io-desc">
        Pick the repo this workspace lives in. The first sync combines both sides: files only on
        GitHub come down, files only here go up, and nothing is deleted.
      </p>
      <div className="github-create">
        <input
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          aria-label="New repository name"
          spellCheck={false}
        />
        <button
          className="primary"
          disabled={busy || !newName.trim()}
          onClick={() =>
            void run(async () => {
              const epoch = useStore.getState().vault?.epoch;
              const gh = await client();
              if (!gh) return;
              const repo = await gh.createRepo(repoNameFor(newName), `${vaultName}, synced from Noam`);
              await linkRepo(repo, epoch);
            })
          }
        >
          Create private repo
        </button>
      </div>
      <input
        className="github-search"
        placeholder="Or search your repositories"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        spellCheck={false}
      />
      {repos === null && !err ? (
        <p className="io-hint">Loading repositories…</p>
      ) : (
        <ul className="github-repos">
          {shown.map((r) => (
            <li key={r.fullName}>
              <span className="github-repo-name">
                {r.fullName}
                {r.private && <span className="github-badge">Private</span>}
              </span>
              <button disabled={busy} onClick={() => void run(() => linkRepo(r))}>
                Link
              </button>
            </li>
          ))}
          {repos && shown.length === 0 && <li className="muted">No matching repositories.</li>}
        </ul>
      )}
      {err && <div className="auth-error">{err}</div>}
      {isSynced && <TeamNote />}
    </>
  );
}
