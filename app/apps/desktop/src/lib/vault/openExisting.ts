import * as ipc from "../ipc";
import { useStore } from "../../store";
import { onMobileDevice } from "../shellMode";
import { chooseDeviceFolder } from "./deviceFolders";

/** Pick an existing folder and adopt the vault Rust opened for it. */
export async function openExistingVault(): Promise<boolean> {
  if (onMobileDevice()) {
    // No folder dialog on iOS: Rust's stand-in used to open `Documents/Noam`
    // every time, which named every phone vault "Noam". Pick from the folders
    // the app already has instead.
    const path = await chooseDeviceFolder();
    if (!path) return false;
    await useStore.getState().openLocalVault(path);
    return true;
  }
  const vault = await ipc.pickVault();
  if (!vault) return false;
  // No seed flag: a folder the user picked stays exactly as it is.
  await useStore.getState().adoptOpenedVault(vault);
  return true;
}
