// The required-update wall and the background release poll, shared by both
// Mac shells: the classic app (`App.tsx`) and the web screens it can host
// (`web/DesktopWebApp.tsx`). A shell without them never hears of a new release.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AsyncButton } from "./AsyncButton";
import { bridgeManager } from "../lib/bridge";
import { BRAND_NAME } from "../lib/brand";
import * as ipc from "../lib/ipc";
import {
  backgroundUpdateCheck,
  checkForUpdate,
  installUpdate,
  isUpdateBlocking,
  RELEASES_PAGE,
  useUpdateState,
} from "../lib/updater";

/** How often a running app re-checks for a new release (it also checks at
 *  launch). The check is one cheap GET of the release's static `latest.json`
 *  off GitHub's CDN; 15 minutes keeps a long-running app reasonably current
 *  without pinging GitHub all day. */
const UPDATE_POLL_MS = 15 * 60 * 1000;

let polling = false;

/** Check at launch and then every `UPDATE_POLL_MS`, once per app run whichever
 *  shell asks. Never in a dev build: `tauri dev` would poll production's
 *  `latest.json` and raise the wall over a `cargo run` binary. Never installs
 *  uninvited: a found release raises `UpdateGate`. */
export function startUpdatePolling(): void {
  if (polling || import.meta.env.DEV) return;
  polling = true;
  void backgroundUpdateCheck();
  setInterval(() => void backgroundUpdateCheck(), UPDATE_POLL_MS);
}

/** A version whose failed install the person waved off with "Not now". Module
 *  scope, not component state: the wall is mounted in two places (vault picker
 *  and open vault), and switching between them must not bring it back. */
let skippedUpdate: string | null = null;

/**
 * Full-screen REQUIRED-update wall. Updates are not optional: the moment a
 * newer version is discovered (at launch or by the background poll) this covers
 * the whole window and the only way forward is "Install & Restart". No "Later".
 *
 * Why a wall and not a bar: every dismissible banner left part of the fleet on
 * old builds, and old builds are exactly where the bugs we just fixed live —
 * one stale client can resurrect deleted folders for a whole team. Keeping
 * everyone on the latest version is a correctness feature here, not a nag.
 *
 * The version is LATCHED: once `available` has been seen, an install error
 * keeps the wall up with a retry. It also offers the installer download and a
 * "Not now" for this run, because a wall whose only button keeps failing
 * strands the person outside their own notes. A failed background *check*
 * (offline launch, dev build without the updater) never had an `available` to
 * latch, so it never walls anything off.
 * Local edits stay safe throughout — notes are on disk, and `installUpdate`
 * flushes the open note before relaunching.
 */
export function UpdateGate() {
  const update = useUpdateState();
  const [required, setRequired] = useState<string | null>(null);
  const [, setSkipped] = useState<string | null>(skippedUpdate);
  useEffect(() => {
    if (update.phase === "available") setRequired(update.version);
  }, [update]);

  if (!isUpdateBlocking(update) && !(update.phase === "error" && required)) {
    return null;
  }
  // "Not now" after a failed install lets the person back in for the rest of
  // this run; the 15-minute poll re-finding the same version must not re-raise
  // the wall, but a newer one (or an install they start) does.
  const shown = ("version" in update ? update.version : null) ?? required;
  if (
    skippedUpdate &&
    shown === skippedUpdate &&
    update.phase !== "downloading" &&
    update.phase !== "installing"
  ) {
    return null;
  }

  const pct =
    update.phase === "downloading" && update.total > 0
      ? Math.round((update.downloaded / update.total) * 100)
      : null;

  const version = ("version" in update ? update.version : null) ?? required;

  // Escape hatch beside the install CTA: flush the open note, then reboot the
  // webview — same as the reload shortcut. Useful when a wall raised by a
  // half-failed check would otherwise strand the window.
  const reload = async () => {
    try {
      await bridgeManager.currentBridge()?.flushEgest();
    } catch {
      // Best-effort: reload regardless, notes are already on disk.
    }
    window.location.reload();
  };

  // Portalled to <body> so no stacking context in the shell can sit above it
  // and swallow its clicks; z-index in App.css keeps it over every fixed layer.
  return createPortal(
    <div className="update-gate" role="alertdialog" aria-modal="true" aria-label="Update required">
      <div className="update-gate-card">
        <div className="update-gate-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 4v11" />
            <path d="m7 10 5 5 5-5" />
            <path d="M4 19h16" />
          </svg>
        </div>
        <div className="update-gate-heading">
          <h1>Update required</h1>
          {version && <span className="update-gate-version">v{version}</span>}
        </div>
        {update.phase === "available" && (
          <>
            <p>
              A new version of {BRAND_NAME} is ready. Installing takes a moment, and your
              notes stay right where they are — on your disk.
            </p>
            <div className="update-gate-actions">
              <AsyncButton className="primary update-gate-cta" onClick={() => installUpdate()}>
                Install Update
              </AsyncButton>
              <button className="ghost-pill lg" onClick={() => void reload()}>
                Reload
              </button>
            </div>
          </>
        )}
        {(update.phase === "downloading" || update.phase === "installing") && (
          <>
            <p role="status">
              {update.phase === "installing"
                ? "Installing — the app will restart itself…"
                : `Downloading v${update.version}${pct != null ? ` — ${pct}%` : "…"}`}
            </p>
            {/* A determinate bar when the server sent a content length, an
                indeterminate sweep when it didn't — a bar that fills to an
                unknown target and stalls is worse than one that never claimed
                to know. */}
            <div
              className={`update-progress${pct == null ? " indeterminate" : ""}`}
              role="progressbar"
              aria-valuenow={pct ?? undefined}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span
                className="update-progress-fill"
                style={pct != null ? { width: `${pct}%` } : undefined}
              />
            </div>
          </>
        )}
        {update.phase === "error" && required && (
          <>
            <p>
              The update to <strong>v{required}</strong> didn&rsquo;t finish
              {update.message ? ` — ${update.message}` : ""}. Check your connection and try
              again.
            </p>
            <div className="update-gate-actions">
              <AsyncButton
                className="primary update-gate-cta"
                onClick={async () => {
                  // Re-discover then install: the failed attempt may have died at
                  // either stage, and checkForUpdate re-arms the pending update.
                  if (await checkForUpdate()) await installUpdate();
                }}
              >
                Try again
              </AsyncButton>
              <button
                className="ghost-pill lg"
                onClick={() => void ipc.openExternal(RELEASES_PAGE).catch(() => {})}
              >
                Download installer
              </button>
              <button
                className="ghost-pill lg"
                onClick={() => {
                  skippedUpdate = required;
                  setSkipped(required);
                }}
              >
                Not now
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
