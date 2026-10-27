import { create } from "zustand";

/**
 * iPhone and iPad have no "choose a folder" dialog, so "Open existing" there
 * asks this instead: one sheet (`DeviceFolderPrompt`) listing the folders
 * already in the app's storage. Resolves with the chosen path, or null when
 * the sheet is dismissed.
 */
interface DeviceFolderRequest {
  resolve: ((path: string | null) => void) | null;
}

export const useDeviceFolderRequest = create<DeviceFolderRequest>(() => ({ resolve: null }));

export function chooseDeviceFolder(): Promise<string | null> {
  // A second request while one is showing answers the first with null.
  useDeviceFolderRequest.getState().resolve?.(null);
  return new Promise((resolve) => useDeviceFolderRequest.setState({ resolve }));
}

/** Answer the open request (the sheet calls this) and close the sheet. */
export function answerDeviceFolder(path: string | null): void {
  const { resolve } = useDeviceFolderRequest.getState();
  useDeviceFolderRequest.setState({ resolve: null });
  resolve?.(path);
}
