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

/** The same path under `container`; null when there is nothing to move. */
export function rebaseIntoContainer(path: string, container: string): string | null {
  const own = containerOf(path);
  if (!own || own === container) return null;
  return container + path.slice(own.length);
}
