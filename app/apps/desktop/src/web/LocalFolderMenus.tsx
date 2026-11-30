// The two ways into a folder on this Mac (picked options A + C,
// docs/design/open-folder/): the Folders "+" offers "Open a folder on this
// Mac…" beside New folder, and a folder button by the person's name lists the
// recent folders and "Open a folder…". Mac app only (`MacFoldersHost.local`).

import { FolderOpen, FolderPlus, Laptop } from "lucide-react";
import type { LocalFolderEntry, MacLocalFolders } from "./macFolders";
import { MenuButton, type MenuEntry } from "./WebChrome";

/** Runs one of the host's opens and shows what it says back, if anything. */
export function runLocalOpen(job: Promise<string | null>, onMessage: (message: string) => void) {
  job.then(
    (message) => message && onMessage(message),
    () => onMessage("Couldn't open that folder. Try again."),
  );
}

/** The menu by the name: "Folders on this Mac", the recents, then "Open a folder…". */
export function localFolderEntries(
  local: MacLocalFolders,
  recents: readonly LocalFolderEntry[],
  onMessage: (message: string) => void,
  current: string | null = null,
): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (recents.length) {
    out.push({ key: "head", note: "Folders on this Mac", className: "web-localfolder-head" });
    for (const r of recents) {
      out.push({
        key: `recent:${r.path}`,
        label: r.name,
        sub: r.where,
        icon: <Laptop aria-hidden="true" className="web-localfolder-icon" />,
        disabled: r.path === current,
        onSelect: () => runLocalOpen(local.open(r.path), onMessage),
      });
    }
    out.push("separator");
  }
  out.push({
    key: "open",
    label: "Open a folder…",
    icon: <FolderOpen aria-hidden="true" />,
    onSelect: () => runLocalOpen(local.pick(), onMessage),
  });
  return out;
}

/** The folder button by the person's name (option C). */
export function LocalFolderFootButton({
  local,
  onMessage,
  current = null,
}: {
  local: MacLocalFolders;
  onMessage: (message: string) => void;
  current?: string | null;
}) {
  const recents = local.useRecents();
  return (
    <MenuButton
      label="Open local folder"
      tip="Open local folder"
      className="icon-btn web-side-icon web-localfolder-btn"
      wrapClassName="web-localfolder-wrap"
      content={<FolderPlus aria-hidden="true" />}
      align="start"
      fixed
      menuClassName="is-up web-localfolder-menu"
      items={localFolderEntries(local, recents, onMessage, current)}
    />
  );
}
