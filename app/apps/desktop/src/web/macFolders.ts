// What the Mac app hands the shell for its Folders section: where this
// workspace's folder is on this Mac, and a way to show one in Finder. A browser
// tab has no such host, so the section is not drawn there.
//
// `localMacFolders` is what the Mac app uses: the folder its own seam
// (`localNotes.ts useLocalVault`) opens and keeps in step, so "ready" is
// truly synced. `standInMacFolders` only reads the folder the classic app
// already bound (`store.ts readOrgVaults`) without opening it, so it reports
// "linked", never "Synced"; it stays for a shell with no folder seam.

import { useEffect, useState } from "react";
import { folderExists, revealInFileManager, revealLabel } from "../lib/ipc";
import { readOrgVaults } from "../store";
import { useLocalVault } from "./localNotes";
import { macLocationFromLocal, type MacLocation } from "./macFoldersModel";

export interface MacFoldersHost {
  /** A hook: where the workspace `orgId` lives on this Mac. */
  useLocation(orgId: string | null): MacLocation;
  /** Show this absolute path in Finder. */
  reveal(absPath: string): Promise<void>;
  /** "Reveal in Finder" on a Mac. */
  revealLabel: string;
  /**
   * Folders on this Mac outside any workspace (picked options A + C,
   * docs/design/open-folder/). Only the Mac app passes it; with none, the
   * Folders "+" is New folder alone and no folder button sits by the name.
   */
  local?: MacLocalFolders;
}

/** A folder on this Mac the person opened before, as the menus list it. */
export interface LocalFolderEntry {
  path: string;
  name: string;
  /** `~/Documents/Client notes`. */
  where: string;
}

export interface MacLocalFolders {
  /** A hook: the recent local folders, newest first (never a workspace's own). */
  useRecents(): LocalFolderEntry[];
  /** Ask for a folder in Finder and open it. Resolves to a message to show, or null. */
  pick(): Promise<string | null>;
  /** Open one of the recents. Resolves to a message to show, or null. */
  open(path: string): Promise<string | null>;
}

function useBoundFolder(orgId: string | null): MacLocation {
  const [state, setState] = useState<{ key: string | null; loc: MacLocation }>({ key: null, loc: { state: "loading" } });
  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    const path = readOrgVaults()[orgId] ?? null;
    if (!path) {
      setState({ key: orgId, loc: { state: "none" } });
      return;
    }
    folderExists(path).then(
      (yes) => !cancelled && setState({ key: orgId, loc: yes ? { state: "linked", path } : { state: "none" } }),
      () => !cancelled && setState({ key: orgId, loc: { state: "error", path, error: "The folder could not be checked." } }),
    );
    return () => {
      cancelled = true;
    };
  }, [orgId]);
  return state.key === orgId ? state.loc : { state: "loading" };
}

export function standInMacFolders(): MacFoldersHost {
  return {
    useLocation: useBoundFolder,
    reveal: (absPath) => revealInFileManager(absPath),
    revealLabel: revealLabel(),
  };
}

function useLocalLocation(orgId: string | null): MacLocation {
  const loc = macLocationFromLocal(useLocalVault(orgId));
  // Until the seam has the folder open and in step (or when it could not start
  // its sync), say what is still true: the folder the classic app bound is on
  // this Mac ("linked": the path, Reveal, never "Synced").
  const bound = useBoundFolder(orgId);
  if (loc.state === "ready") return loc;
  if (loc.state === "loading" || bound.state === "linked") return bound;
  return loc;
}

/** The Folders host over the app's folder seam (needs `LocalNotesContext`). */
export function localMacFolders(): MacFoldersHost {
  return {
    useLocation: useLocalLocation,
    reveal: (absPath) => revealInFileManager(absPath),
    revealLabel: revealLabel(),
  };
}
