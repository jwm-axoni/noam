import * as ipc from "../ipc";
import { remapOrgVaultPaths, useStore } from "../../store";

/**
 * Folders picked from the Files app on iPhone and iPad (iCloud Drive, another
 * app's "On My iPhone" folder). The grant that lets Noam into them is saved
 * and re-opened natively at launch (`plugins/folder-access`); this side only
 * follows a folder iOS found in a new place and opens what the picker returns.
 */

/** Re-point saved paths at folders iOS resolved somewhere new. Best effort:
 *  a failure leaves the old path, which the recents list then drops. */
export async function followMovedExternalFolders(): Promise<void> {
  let moved: { from: string; to: string }[] = [];
  try {
    moved = await ipc.movedExternalFolders();
  } catch {
    return;
  }
  for (const { from, to } of moved) {
    await ipc.remapVaultPath(from, to).catch(() => {});
    remapOrgVaultPaths(from, to);
  }
}

/** Show the Files picker and open the folder chosen as a vault. False when
 *  the picker was cancelled. */
export async function openFolderFromFiles(): Promise<boolean> {
  const picked = await ipc.pickExternalFolder();
  if (!picked) return false;
  await useStore.getState().openLocalVault(picked.path);
  return true;
}

/** Show the Files picker for a PARENT folder and create a new vault inside
 *  it. False when cancelled. The parent's grant covers the new folder. */
export async function createVaultInFiles(name: string): Promise<boolean> {
  const picked = await ipc.pickExternalFolder();
  if (!picked) return false;
  const vault = await ipc.createVault(picked.path, name);
  await useStore.getState().adoptOpenedVault(vault, { seed: true });
  return true;
}
