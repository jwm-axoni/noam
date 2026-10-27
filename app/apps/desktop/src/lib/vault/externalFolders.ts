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

/** Make a new vault folder named `name`: in a parent folder picked from
 *  Files ("files"), or under the vaults root ("device"). Null when the
 *  picker was cancelled. The picked parent's grant covers the new folder. */
export async function makeVaultFolder(
  place: "files" | "device",
  name: string,
): Promise<ipc.VaultInfo | null> {
  if (place === "device") return ipc.createVault(await ipc.getVaultsRoot(), name);
  const parent = await ipc.pickExternalFolder();
  if (!parent) return null;
  return ipc.createVault(parent.path, name);
}

/** Show the Files picker for a PARENT folder and create a new vault inside
 *  it. False when cancelled. */
export async function createVaultInFiles(name: string): Promise<boolean> {
  const vault = await makeVaultFolder("files", name);
  if (!vault) return false;
  await useStore.getState().adoptOpenedVault(vault, { seed: true });
  return true;
}
