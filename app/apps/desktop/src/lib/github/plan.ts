/**
 * The three-way planner for GitHub vault sync. Pure: three maps of
 * `path → git blob sha` in, one action per path out.
 *
 *   base   — what both sides agreed on at the end of the last sync
 *   local  — what is on disk now
 *   remote — what the branch head holds now
 *
 * A side "changed" a path when its sha differs from base (absent counts as a
 * value). The rules, in order:
 *
 *   local == remote            → nothing to move; base just catches up
 *   only remote changed        → pull (or trash the local copy if it was deleted)
 *   only local changed         → push (or delete it on GitHub)
 *   both changed, one deleted  → the edit wins over the delete
 *   both changed, both present → merge (text) or keep both (binary / no base)
 *
 * Nothing here ever deletes a path base never saw, so the first sync of a
 * newly linked vault (empty base) can only add files, on either side.
 */

export type ShaMap = ReadonlyMap<string, string>;

export type SyncAction =
  /** Both sides already agree; `sha` is the new base (undefined = forget it). */
  | { kind: "same"; path: string; sha: string | undefined }
  /** Write GitHub's version over the local file (`local` = the CAS guard). */
  | { kind: "pull"; path: string; remote: string; local: string | undefined }
  /** Upload the local file. */
  | { kind: "push"; path: string; local: string }
  /** Move the local file to `.context/trash`. */
  | { kind: "deleteLocal"; path: string; local: string }
  /** Remove the file from the branch. */
  | { kind: "deleteRemote"; path: string }
  /** Both edited it: try a three-way merge (base may be absent → keep both). */
  | { kind: "merge"; path: string; base: string | undefined; local: string; remote: string };

export interface SyncPlan {
  actions: SyncAction[];
  deleteLocal: number;
  deleteRemote: number;
}

export function planSync(base: ShaMap, local: ShaMap, remote: ShaMap): SyncPlan {
  const paths = new Set<string>([...base.keys(), ...local.keys(), ...remote.keys()]);
  const actions: SyncAction[] = [];
  let deleteLocal = 0;
  let deleteRemote = 0;
  for (const path of [...paths].sort()) {
    const b = base.get(path);
    const l = local.get(path);
    const r = remote.get(path);
    if (l === r) {
      actions.push({ kind: "same", path, sha: l });
    } else if (l === b) {
      // Only GitHub moved.
      if (r === undefined) {
        actions.push({ kind: "deleteLocal", path, local: l! });
        deleteLocal++;
      } else {
        actions.push({ kind: "pull", path, remote: r, local: l });
      }
    } else if (r === b) {
      // Only this device moved.
      if (l === undefined) {
        actions.push({ kind: "deleteRemote", path });
        deleteRemote++;
      } else {
        actions.push({ kind: "push", path, local: l });
      }
    } else if (l === undefined) {
      // Deleted here, edited on GitHub: keep the edit.
      actions.push({ kind: "pull", path, remote: r!, local: undefined });
    } else if (r === undefined) {
      // Deleted on GitHub, edited here: keep the edit.
      actions.push({ kind: "push", path, local: l });
    } else {
      actions.push({ kind: "merge", path, base: b, local: l, remote: r });
    }
  }
  return { actions, deleteLocal, deleteRemote };
}

/**
 * How many deletes one pass may make on one side before the whole pass stops
 * and asks. An unmounted folder, a botched clone or a force-push that emptied
 * the branch all look exactly like "the user deleted everything"; the Noam
 * sync server's disk-delete guard uses the same shape (`max(5, 20%)`).
 */
export function deleteCap(baseCount: number): number {
  return Math.max(5, Math.ceil(baseCount * 0.2));
}

/** `Note.md` → `Note (GitHub conflict).md`, numbered past any that exist. */
export function conflictCopyPath(path: string, taken: (p: string) => boolean): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? " (GitHub conflict)" : ` (GitHub conflict ${n})`;
    const candidate = `${dir}${stem}${suffix}${ext}`;
    if (!taken(candidate)) return candidate;
  }
}
