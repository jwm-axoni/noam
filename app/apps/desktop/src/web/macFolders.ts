// What the Mac app hands the shell for its Folders section: where this
// workspace's folder is on this Mac, and a way to show one in Finder. A browser
// tab has no such host, so the section is not drawn there.
//
// `standInMacFolders` reads the folder the classic app already bound to the
// workspace (`store.ts readOrgVaults`) without opening it or starting any sync,
// so it reports "linked", never "Synced". The Save to disk work swaps it for a
// host that opens that folder and keeps it in step.

import { useEffect, useState } from "react";
import { folderExists, revealInFileManager, revealLabel } from "../lib/ipc";
import { readOrgVaults } from "../store";
import type { MacLocation } from "./macFoldersModel";

export interface MacFoldersHost {
  /** A hook: where the workspace `orgId` lives on this Mac. */
  useLocation(orgId: string | null): MacLocation;
  /** Show this absolute path in Finder. */
  reveal(absPath: string): Promise<void>;
  /** "Reveal in Finder" on a Mac. */
  revealLabel: string;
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
