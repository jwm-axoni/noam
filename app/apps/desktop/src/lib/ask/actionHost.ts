// The production `ActionHost`: Ask's vault actions carried out through the same
// paths the sidebar uses. Pinned to the vault that was open when it was made,
// so an accept that lands after a vault switch is refused by Rust instead of
// writing into the other vault.

import { sha256Hex } from "../bridge/adapter";
import * as ipc from "../ipc";
import { syncManager } from "../sync/docSession";
import { useStore } from "../../store";
import { ActionRefusedError, type ActionHost } from "./actions";

const FROZEN = "This workspace's root is frozen, so it can only go inside a folder.";

export function createActionHost(): ActionHost {
  const epoch = useStore.getState().vault?.epoch ?? undefined;
  const sameVault = () => {
    if ((useStore.getState().vault?.epoch ?? undefined) !== epoch) throw new ActionRefusedError("A different workspace is open now.");
  };
  const rootGuard = (dir: string) => {
    if (dir === "" && useStore.getState().rootFrozen) throw new ActionRefusedError(FROZEN);
  };
  return {
    createNote: async (folder, name) => {
      sameVault();
      rootGuard(folder);
      return ipc.createNote(folder, name, epoch);
    },
    writeNote: (path, content) => ipc.writeNote(path, content, epoch),
    createFolder: async (parent, name) => {
      sameVault();
      rootGuard(parent);
      const path = await ipc.createFolder(parent, name, epoch);
      // Registered right away, like a sidebar create, so teammates see it live.
      try {
        await syncManager.registry.registerFolder(path, name);
      } catch (e) {
        console.warn("[sync] registerFolder failed", path, e);
      }
      return path;
    },
    move: async (from, to) => {
      sameVault();
      return useStore.getState().renameNoteFileExact(from, to);
    },
    read: (path) => ipc.readNote(path, epoch),
    sha256: sha256Hex,
    writeIfUnchanged: async (path, hash, contents) => (await ipc.writeNoteIfUnchanged(path, hash, contents, epoch)).ok,
    refresh: async () => {
      sameVault();
      await useStore.getState().refreshTree();
      await useStore.getState().refreshTitles();
    },
  };
}
