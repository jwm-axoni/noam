/**
 * iOS moves an app's data to a new `…/Application/<UUID>/` container on every
 * reinstall and App Store update, so an absolute path saved by the previous
 * install points at a folder this one cannot reach. Rust re-roots its own
 * config (`commands.rs rebase_config_paths`); this is the same rule for the
 * paths the UI keeps in localStorage. Keep the two in step.
 */
const MARK = "/Application/";

/** `…/Application/<UUID>` of a path inside an app container, else null. */
export function containerOf(path: string): string | null {
  const i = path.indexOf(MARK);
  if (i < 0) return null;
  const end = path.indexOf("/", i + MARK.length);
  return end < 0 ? path : path.slice(0, end);
}

/**
 * A vault folder as a person would name it: an iOS container path becomes
 * "this device › …" (the Files app calls it "On My iPhone › Noam"), and a
 * home directory becomes `~`.
 */
export function displayVaultPath(path: string): string {
  const icloud = iCloudRest(path);
  if (icloud != null) return icloud ? `iCloud Drive › ${icloud.replace(/\//g, " › ")}` : "iCloud Drive";
  const container = containerOf(path);
  if (container) {
    const rest = path.slice(container.length).replace(/^\/Documents\/?/, "");
    return rest ? `this device › ${rest.replace(/\//g, " › ")}` : "this device";
  }
  const m = path.match(/^(\/Users\/[^/]+|\/home\/[^/]+|C:\\Users\\[^\\]+)(.*)$/);
  return m ? "~" + m[2] : path;
}

/** The same path under `container`; null when there is nothing to move. */
export function rebaseIntoContainer(path: string, container: string): string | null {
  const own = containerOf(path);
  if (!own || own === container) return null;
  return container + path.slice(own.length);
}

const MOBILE_DOCUMENTS = "/Mobile Documents/";

/** The part of an iCloud Drive path after the drive itself ("" for the drive),
 *  or null when `path` is not in iCloud Drive. An app's own iCloud folder
 *  (`iCloud~md~obsidian/Documents/…`, where Obsidian keeps iCloud vaults) is
 *  shown under the app's name, the way the Files app shows it. */
function iCloudRest(path: string): string | null {
  const i = path.indexOf(MOBILE_DOCUMENTS);
  if (i < 0) return null;
  const [container = "", ...rest] = path.slice(i + MOBILE_DOCUMENTS.length).split("/");
  if (container === "com~apple~CloudDocs") return rest.join("/");
  if (!container.startsWith("iCloud~")) return null;
  const app = container.split("~").pop() ?? "";
  const label = app.charAt(0).toUpperCase() + app.slice(1);
  const inner = rest[0] === "Documents" ? rest.slice(1) : rest;
  return [label, ...inner].filter(Boolean).join("/");
}

/** Where a local vault lives, in a few words for its row in a vault list. */
export function vaultPlace(path: string): "iCloud Drive" | "On this device" | "Files" {
  if (iCloudRest(path) != null) return "iCloud Drive";
  // An app's own storage (ours, or another app's "On My iPhone" folder) and
  // every desktop path are on this device; anything else on a phone is a
  // Files location from a storage provider (Dropbox, a server, a drive).
  if (containerOf(path) || !path.includes("/var/mobile/")) return "On this device";
  return "Files";
}
