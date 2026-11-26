import { useEffect, useState } from "react";
import * as ipc from "../lib/ipc";
import { answerDeviceFolder, useDeviceFolderRequest } from "../lib/vault/deviceFolders";

const FOLDER_PATH =
  "M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2a2 2 0 0 0 1.6.8H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z";

/**
 * "Open existing" on iPhone and iPad: the folders already on this device, as
 * a list to tap, plus the Files picker for iCloud Drive and other apps'
 * folders. Mounted
 * once per shell; `chooseDeviceFolder()` opens it.
 */
export function DeviceFolderPrompt() {
  const open = useDeviceFolderRequest((s) => s.resolve !== null);
  const [folders, setFolders] = useState<ipc.DeviceFolder[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setFolders(null);
    setError(null);
    ipc
      .listDeviceFolders()
      .then((list) => live && setFolders(list))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="modal-backdrop vault-folder-backdrop" onClick={() => answerDeviceFolder(null)}>
      <div
        className="modal vault-folder-prompt"
        role="dialog"
        aria-label="Open a workspace on this device"
        onClick={(e) => e.stopPropagation()}
      >
        <button className="icon-btn wf-close" aria-label="Close" onClick={() => answerDeviceFolder(null)}>
          ✕
        </button>
        <h2 className="wf-title">Open a workspace</h2>
        <p className="wf-desc">
          {folders && folders.length === 0
            ? "There are no workspace folders on this device yet. Pick one from Files, or create a new workspace."
            : "Workspace folders already on this device."}
        </p>
        {folders === null && !error && <p className="wf-desc">Looking…</p>}
        {folders && folders.length > 0 && (
          <div className="vault-folder-actions device-folder-list">
            {folders.map((f) => (
              <button key={f.path} className="wf-btn wf-btn-ghost" onClick={() => answerDeviceFolder(f.path)}>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d={FOLDER_PATH} />
                </svg>
                <span>{f.name}</span>
              </button>
            ))}
          </div>
        )}
        <div className="vault-folder-actions">
          <button
            className="wf-btn"
            onClick={() => {
              // iCloud Drive and other apps' folders come through the Files
              // picker, which saves the grant that keeps them reachable.
              ipc
                .pickExternalFolder()
                .then((picked) => picked && answerDeviceFolder(picked.path))
                .catch((e) => setError(e instanceof Error ? e.message : String(e)));
            }}
          >
            Browse Files and iCloud Drive…
          </button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}
