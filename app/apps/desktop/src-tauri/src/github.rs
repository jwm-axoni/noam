//! GitHub as a vault home: the Rust half (device-flow sign-in + the vault file
//! primitives the TS sync engine in `src/lib/github/` drives).
//!
//! Why the split. Talking to `api.github.com` works from the webview (it serves
//! CORS to any origin), so the engine, the three-way planner and the merge all
//! live in TS where vitest can exercise them. Two things cannot:
//!
//! * The OAuth device flow. `github.com/login/device/code` and
//!   `/login/oauth/access_token` send no CORS headers, so the webview can't read
//!   their answers. Those two POSTs go through `reqwest` here, and the token
//!   goes into the OS keychain (`github:token`) instead of being handed back
//!   across the IPC boundary, once the UI confirms that sign-in still counts
//!   (`github_device_finish`).
//! * Disk. The UI never touches the filesystem, and the engine needs a cheap
//!   "what is on disk" answer: `github_list_files` returns every synced file
//!   with its git blob SHA-1, the same id GitHub's tree API reports, so an
//!   unchanged file is recognised without reading or uploading it.
//!
//! Writes and deletes are compare-and-swap on that blob id, taken under the
//! same `note_writes` lock the editor's egest holds. The engine read a file,
//! merged it and wants to replace it; if the editor wrote newer bytes in the
//! meantime the write is refused and the file waits for the next pass rather
//! than eating the user's last keystrokes.

use crate::commands::{raw_frame, require_vault_at};
use crate::error::{AppError, AppResult};
use crate::state::AppState;
use crate::vault::{is_allowed_file, is_ignored_name, rel_path_is_ignored, resolve_in_vault};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;
use tauri::State;

/// Keychain key for the GitHub user token (service `com.noam.app`). One GitHub
/// account per device; every linked vault uses it.
pub const TOKEN_KEY: &str = "github:token";

/// Git's object id for a blob: SHA-1 over `"blob <len>\0"` + the bytes. This is
/// what `GET /repos/{o}/{r}/git/trees/{sha}` reports per file.
pub fn git_blob_sha(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(format!("blob {}\0", bytes.len()).as_bytes());
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// Is this vault-relative path one GitHub sync may read, write or delete?
/// Exactly the files the sidebar surfaces: no ignored segment (`.context`,
/// `.git`, dotfiles, `node_modules`, …) and an extension on the file-type
/// contract. Anything else in the repo is left alone on both sides.
pub fn is_syncable_rel(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\\') {
        return false;
    }
    if rel
        .split('/')
        .any(|s| s.is_empty() || s == "." || s == "..")
    {
        return false;
    }
    if rel_path_is_ignored(rel) {
        return false;
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    is_allowed_file(name)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncFile {
    pub path: String,
    pub size: u64,
    pub sha: String,
}

/// `(size, mtime)` → blob sha, keyed by absolute path. Hashing every file on
/// every pass is the dominant cost on a big vault; a file whose size and mtime
/// are unchanged has the same bytes for our purposes.
///
/// Unless the hash was taken too close to the mtime ("racy git"): a same-size
/// edit inside the filesystem's mtime resolution (1-2 s on HFS+, FAT, some
/// shares) keeps the mtime, so an entry is trusted only when it was hashed at
/// least [`RACY_WINDOW`] after the mtime it records.
type ShaCache = HashMap<PathBuf, (u64, SystemTime, SystemTime, String)>;
static SHA_CACHE: LazyLock<Mutex<ShaCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const RACY_WINDOW: std::time::Duration = std::time::Duration::from_secs(3);

fn cached_sha(abs: &Path, size: u64, mtime: Option<SystemTime>) -> AppResult<String> {
    if let Some(mtime) = mtime {
        if let Some((s, m, hashed_at, sha)) = SHA_CACHE.lock().unwrap().get(abs) {
            let settled = hashed_at.duration_since(*m).is_ok_and(|d| d >= RACY_WINDOW);
            if *s == size && *m == mtime && settled {
                return Ok(sha.clone());
            }
        }
    }
    let bytes = std::fs::read(abs)?;
    let sha = git_blob_sha(&bytes);
    if let Some(mtime) = mtime {
        SHA_CACHE.lock().unwrap().insert(
            abs.to_path_buf(),
            (bytes.len() as u64, mtime, SystemTime::now(), sha.clone()),
        );
    }
    Ok(sha)
}

/// Walk the vault and list every syncable file with its blob sha.
pub fn list_files(vault: &Path) -> AppResult<Vec<SyncFile>> {
    let mut out = Vec::new();
    let mut placeholders = Vec::new();
    let walker = walkdir::WalkDir::new(vault)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || !is_ignored_name(&e.file_name().to_string_lossy())
                || icloud_placeholder_target(&e.file_name().to_string_lossy()).is_some()
        });
    for entry in walker {
        // A folder we can't read must fail the whole pass: skipping it would
        // list its files as gone, and the plan would delete them on GitHub.
        let entry = entry
            .map_err(|e| AppError::new(format!("couldn't read the whole vault folder: {e}")))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(vault) else {
            continue;
        };
        let rel = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        // iCloud Drive offloads a file to a hidden `.<name>.icloud` stub. The
        // note still exists, its bytes are just not on this device: report it
        // with an empty sha, which the engine leaves out of the pass, instead
        // of letting it read as deleted (and deleting it on GitHub). Kept
        // until the walk ends rather than checked against the disk now: a
        // download finishing mid-walk can leave the real file both unlisted
        // and present, and then neither would be reported.
        if let Some(target) = icloud_placeholder_target(&entry.file_name().to_string_lossy()) {
            let rel = match rel.rsplit_once('/') {
                Some((dir, _)) => format!("{dir}/{target}"),
                None => target.to_string(),
            };
            if is_syncable_rel(&rel) {
                placeholders.push(SyncFile { path: rel, size: 0, sha: String::new() });
            }
            continue;
        }
        if !is_syncable_rel(&rel) {
            continue;
        }
        let meta = entry.metadata().map_err(|e| AppError::new(e.to_string()))?;
        let sha = cached_sha(entry.path(), meta.len(), meta.modified().ok())?;
        out.push(SyncFile {
            path: rel,
            size: meta.len(),
            sha,
        });
    }
    // A placeholder whose real file the walk also listed is already covered.
    let listed: HashSet<String> = out.iter().map(|f| f.path.clone()).collect();
    out.extend(placeholders.into_iter().filter(|p| !listed.contains(&p.path)));
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// `.Note.md.icloud` → `Note.md`: the file an iCloud Drive placeholder
/// stands in for, or None for any other name.
fn icloud_placeholder_target(name: &str) -> Option<&str> {
    let inner = name.strip_prefix('.')?.strip_suffix(".icloud")?;
    (!inner.is_empty() && !inner.starts_with('.')).then_some(inner)
}

/// Whether anything between the vault root and `rel`, the file itself
/// included, is a symlink. The scan never follows one, so sync can't see a
/// path through it: writing there would land outside the vault, and the next
/// pass would read the file as deleted.
fn crosses_symlink(vault: &Path, rel: &str) -> bool {
    let mut at = vault.to_path_buf();
    for part in rel.split('/') {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => return true,
            Ok(_) => {}
            // Nothing exists from here down yet.
            Err(_) => return false,
        }
    }
    false
}

/// The blob sha of whatever is at `abs` right now, or None when nothing is.
fn current_sha(abs: &Path) -> AppResult<Option<String>> {
    match std::fs::read(abs) {
        Ok(bytes) => Ok(Some(git_blob_sha(&bytes))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Compare-and-swap write. `expected` is the blob sha the caller last saw at
/// this path, or None for "nothing should be here". Returns false (and writes
/// nothing) when the disk moved on.
pub fn write_file_if(
    vault: &Path,
    rel: &str,
    expected: Option<&str>,
    bytes: &[u8],
) -> AppResult<bool> {
    if !is_syncable_rel(rel) {
        return Err(AppError::new(format!("github: refusing to write {rel}")));
    }
    let abs = resolve_in_vault(vault, rel)?;
    if crosses_symlink(vault, rel) {
        return Ok(false);
    }
    if abs.is_dir() {
        return Err(AppError::new(format!("github: {rel} is a directory")));
    }
    if current_sha(&abs)?.as_deref() != expected {
        return Ok(false);
    }
    crate::notefile::write_atomic_fsync(&abs, bytes)?;
    Ok(true)
}

/// Compare-and-swap move into `.context/trash/<stamp>/`. Returns false when
/// the file changed (or vanished) since the caller listed it.
pub fn trash_file_if(vault: &Path, rel: &str, expected: &str, stamp: &str) -> AppResult<bool> {
    if !is_syncable_rel(rel) {
        return Err(AppError::new(format!("github: refusing to delete {rel}")));
    }
    let abs = resolve_in_vault(vault, rel)?;
    if crosses_symlink(vault, rel) {
        return Ok(false);
    }
    if current_sha(&abs)?.as_deref() != Some(expected) {
        return Ok(false);
    }
    crate::notefile::trash_note(vault, rel, stamp)?;
    Ok(true)
}

// ---- Tauri commands: disk -------------------------------------------------

#[tauri::command]
pub async fn github_list_files(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Vec<SyncFile>> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    tauri::async_runtime::spawn_blocking(move || list_files(&vault))
        .await
        .map_err(|e| AppError::new(format!("github: list files: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteMeta {
    rel_path: String,
    expected_sha: Option<String>,
    expected_epoch: Option<u64>,
}

/// Off the main thread like every raw-frame command: it reads, hashes and
/// fsyncs up to 50 MB while holding `note_writes`.
#[tauri::command(async)]
pub fn github_write_file(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> AppResult<bool> {
    let (meta, bytes) = raw_frame::<WriteMeta>(request.body())?;
    let (vault, _) = require_vault_at(&state, meta.expected_epoch)?;
    let _write_guard = state.note_writes.lock().unwrap();
    write_file_if(&vault, &meta.rel_path, meta.expected_sha.as_deref(), &bytes)
}

#[tauri::command]
pub async fn github_trash_file(
    state: State<'_, AppState>,
    path: String,
    expected_sha: String,
    stamp: String,
    expected_epoch: Option<u64>,
) -> AppResult<bool> {
    let (vault, index) = require_vault_at(&state, expected_epoch)?;
    let abs = resolve_in_vault(&vault, &path)?;
    let trashed = {
        let _write_guard = state.note_writes.lock().unwrap();
        trash_file_if(&vault, &path, &expected_sha, &stamp)?
    };
    if trashed {
        // Same as `trash_note`: release the doc_id so a file recreated here is new.
        index.lock().unwrap().remove_note(&vault, &abs)?;
    }
    Ok(trashed)
}

/// Where a vault's GitHub link + sync base live: device-local by nature (the
/// base describes THIS folder's last agreed state), and inside `.context/` so
/// nothing ever syncs or indexes it. The TS layer owns the JSON schema.
const LINK_FILE: &str = ".context/github.json";

#[tauri::command]
pub async fn github_get_link(
    state: State<'_, AppState>,
    expected_epoch: Option<u64>,
) -> AppResult<Option<String>> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    match std::fs::read_to_string(vault.join(LINK_FILE)) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// `None` removes the link (unlink keeps every file on both sides).
#[tauri::command]
pub async fn github_set_link(
    state: State<'_, AppState>,
    content: Option<String>,
    expected_epoch: Option<u64>,
) -> AppResult<()> {
    let (vault, _) = require_vault_at(&state, expected_epoch)?;
    let path = vault.join(LINK_FILE);
    match content {
        Some(c) => crate::notefile::write_atomic_fsync(&path, c.as_bytes()),
        None => match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        },
    }
}

// ---- Tauri commands: device-flow sign-in ----------------------------------

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCode {
    #[serde(alias = "device_code")]
    pub device_code: String,
    #[serde(alias = "user_code")]
    pub user_code: String,
    #[serde(alias = "verification_uri")]
    pub verification_uri: String,
    #[serde(alias = "expires_in")]
    pub expires_in: u64,
    pub interval: u64,
}

/// One poll's outcome. `status` is `done` (token held for `github_device_finish`),
/// `pending`, `slow_down` (with the new `interval`), `expired`, `denied`, or
/// `error` (with GitHub's message).
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DevicePoll {
    pub status: String,
    pub interval: Option<u64>,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenAnswer {
    access_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
    interval: Option<u64>,
}

/// Map GitHub's access-token answer to a poll outcome, and the token to store.
fn classify_poll(answer: TokenAnswer) -> (DevicePoll, Option<String>) {
    let poll = |status: &str, interval: Option<u64>, message: Option<String>| DevicePoll {
        status: status.to_string(),
        interval,
        message,
    };
    if let Some(token) = answer.access_token.filter(|t| !t.is_empty()) {
        return (poll("done", None, None), Some(token));
    }
    match answer.error.as_deref() {
        Some("authorization_pending") => (poll("pending", None, None), None),
        Some("slow_down") => (poll("slow_down", answer.interval, None), None),
        Some("expired_token") => (poll("expired", None, None), None),
        Some("access_denied") => (poll("denied", None, None), None),
        other => (
            poll(
                "error",
                None,
                Some(
                    answer
                        .error_description
                        .or_else(|| other.map(str::to_string))
                        .unwrap_or_else(|| "GitHub sent no token".to_string()),
                ),
            ),
            None,
        ),
    }
}

#[cfg(not(target_os = "android"))]
fn http() -> AppResult<reqwest::Client> {
    // reqwest is built with `rustls-no-provider` (the same build the updater
    // uses), so a process-wide provider must exist. Installing twice is an
    // Err we don't care about.
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .user_agent(concat!("Noam/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| AppError::new(format!("github: http client: {e}")))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn github_device_start(client_id: String, scope: String) -> AppResult<DeviceCode> {
    let res = http()?
        .post("https://github.com/login/device/code")
        .header("Accept", "application/json")
        .form(&[("client_id", client_id.as_str()), ("scope", scope.as_str())])
        .send()
        .await
        .map_err(|e| AppError::new(format!("github: couldn't reach github.com: {e}")))?;
    let status = res.status();
    let body = res
        .text()
        .await
        .map_err(|e| AppError::new(format!("github: device code: {e}")))?;
    serde_json::from_str::<DeviceCode>(&body).map_err(|_| {
        // A bad client id, or Device Flow not enabled on the OAuth app, comes
        // back as `{"error": …}` (sometimes with a 200).
        let msg = serde_json::from_str::<TokenAnswer>(&body)
            .ok()
            .and_then(|a| a.error_description.or(a.error))
            .unwrap_or_else(|| format!("HTTP {status}"));
        AppError::new(format!("github: sign-in couldn't start: {msg}"))
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub async fn github_device_poll(client_id: String, device_code: String) -> AppResult<DevicePoll> {
    let res = http()?
        .post("https://github.com/login/oauth/access_token")
        .header("Accept", "application/json")
        .form(&[
            ("client_id", client_id.as_str()),
            ("device_code", device_code.as_str()),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ])
        .send()
        .await
        .map_err(|e| AppError::new(format!("github: couldn't reach github.com: {e}")))?;
    let answer: TokenAnswer = res
        .json()
        .await
        .map_err(|e| AppError::new(format!("github: token answer: {e}")))?;
    let (poll, token) = classify_poll(answer);
    if let Some(token) = token {
        FINISHED
            .lock()
            .map_err(|_| AppError::new("github: sign-in state is unavailable"))?
            .insert(device_code, token);
    }
    Ok(poll)
}

/// Tokens of finished polls by device code, held until the UI says whether
/// that sign-in still counts. Saving at poll time let a sign-in cancelled or
/// replaced while GitHub answered overwrite the newer one's token, and taking
/// it out again deleted the newer one's.
static FINISHED: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Save (`keep`) or drop the token a `done` poll got for `device_code`. True
/// when a token was saved.
fn finish_sign_in(
    store: &impl crate::keychain::SecretStore,
    finished: &Mutex<HashMap<String, String>>,
    device_code: &str,
    keep: bool,
) -> AppResult<bool> {
    let token = finished
        .lock()
        .map_err(|_| AppError::new("github: sign-in state is unavailable"))?
        .remove(device_code);
    match token {
        Some(token) if keep => {
            store.set(TOKEN_KEY, &token)?;
            Ok(true)
        }
        _ => Ok(false),
    }
}

#[tauri::command]
pub async fn github_device_finish(device_code: String, keep: bool) -> AppResult<bool> {
    finish_sign_in(&crate::keychain::OsKeychain, &FINISHED, &device_code, keep)
}

// Android: no build ships yet, and rustls-platform-verifier needs JNI set-up
// there. iOS runs the real flow above.
#[cfg(target_os = "android")]
#[tauri::command]
pub async fn github_device_start(_client_id: String, _scope: String) -> AppResult<DeviceCode> {
    Err(AppError::new(
        "GitHub sign-in isn't available on this device yet",
    ))
}

#[cfg(target_os = "android")]
#[tauri::command]
pub async fn github_device_poll(_client_id: String, _device_code: String) -> AppResult<DevicePoll> {
    Err(AppError::new(
        "GitHub sign-in isn't available on this device yet",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::SecretStore;
    use tempfile::tempdir;

    #[derive(Default)]
    struct MemStore(Mutex<HashMap<String, String>>);

    impl SecretStore for MemStore {
        fn set(&self, key: &str, value: &str) -> AppResult<()> {
            self.0
                .lock()
                .unwrap()
                .insert(key.to_string(), value.to_string());
            Ok(())
        }
        fn get(&self, key: &str) -> AppResult<Option<String>> {
            Ok(self.0.lock().unwrap().get(key).cloned())
        }
        fn delete(&self, key: &str) -> AppResult<()> {
            self.0.lock().unwrap().remove(key);
            Ok(())
        }
    }

    #[test]
    fn only_the_sign_in_still_wanted_saves_its_token() {
        let store = MemStore::default();
        let finished = Mutex::new(HashMap::from([
            ("old".to_string(), "t-old".to_string()),
            ("new".to_string(), "t-new".to_string()),
        ]));
        assert!(finish_sign_in(&store, &finished, "new", true).unwrap());
        // The cancelled one answers last: dropped, and the newer token stays.
        assert!(!finish_sign_in(&store, &finished, "old", false).unwrap());
        assert_eq!(store.get(TOKEN_KEY).unwrap().as_deref(), Some("t-new"));
        assert!(finished.lock().unwrap().is_empty());
        // A code with no finished poll has nothing to save.
        assert!(!finish_sign_in(&store, &finished, "new", true).unwrap());
    }

    #[test]
    fn a_downloaded_note_is_listed_once_even_while_its_placeholder_lingers() {
        let dir = tempdir().unwrap();
        std::fs::write(dir.path().join(".Plan.md.icloud"), b"stub").unwrap();
        std::fs::write(dir.path().join("Plan.md"), b"real").unwrap();
        let files = list_files(dir.path()).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "Plan.md");
        assert_eq!(files[0].sha, git_blob_sha(b"real"));
    }

    #[test]
    fn lists_an_icloud_placeholder_as_its_note_with_no_sha() {
        let dir = tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Projects")).unwrap();
        std::fs::write(dir.path().join("Projects/.Plan.md.icloud"), b"stub").unwrap();
        std::fs::write(dir.path().join("Here.md"), b"x").unwrap();
        std::fs::write(dir.path().join(".hidden.md"), b"x").unwrap();
        let files = list_files(dir.path()).unwrap();
        let listed: Vec<(&str, &str)> = files.iter().map(|f| (f.path.as_str(), f.sha.as_str())).collect();
        assert_eq!(listed.len(), 2);
        assert!(listed.contains(&("Projects/Plan.md", "")));
        assert!(listed.iter().any(|(p, sha)| *p == "Here.md" && !sha.is_empty()));
        assert_eq!(icloud_placeholder_target(".Note.md.icloud"), Some("Note.md"));
        assert_eq!(icloud_placeholder_target(".icloud"), None);
        assert_eq!(icloud_placeholder_target("Note.md"), None);
    }

    #[test]
    fn blob_sha_matches_git() {
        // `printf 'hello\n' | git hash-object --stdin`
        assert_eq!(
            git_blob_sha(b"hello\n"),
            "ce013625030ba8dba906f756967f9e9ca394464a"
        );
        // `git hash-object /dev/null`
        assert_eq!(
            git_blob_sha(b""),
            "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
        );
    }

    #[test]
    fn syncable_paths() {
        assert!(is_syncable_rel("Note.md"));
        assert!(is_syncable_rel("a/b/Note.md"));
        assert!(!is_syncable_rel(".context/config.json"));
        assert!(!is_syncable_rel(".obsidian/app.json"));
        assert!(!is_syncable_rel("a/.git/HEAD"));
        assert!(!is_syncable_rel("node_modules/x.md"));
        assert!(!is_syncable_rel("../x.md"));
        assert!(!is_syncable_rel("/x.md"));
        assert!(!is_syncable_rel("a//x.md"));
        assert!(!is_syncable_rel("README"));
    }

    /// A scan that can't see part of the vault must fail, not come back short:
    /// a short list reads as deletes, and the next pass would push them.
    #[test]
    fn list_fails_when_part_of_the_vault_is_unreadable() {
        let dir = tempdir().unwrap();
        // The whole vault gone (an unmounted volume) used to list as empty.
        assert!(list_files(&dir.path().join("unmounted")).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let v = dir.path();
            std::fs::create_dir_all(v.join("locked")).unwrap();
            std::fs::write(v.join("locked/n.md"), "x").unwrap();
            std::fs::set_permissions(v.join("locked"), std::fs::Permissions::from_mode(0o000))
                .unwrap();
            // Root reads it anyway, so only a normal user can see this fail.
            if std::fs::read_dir(v.join("locked")).is_err() {
                assert!(list_files(v).is_err());
            }
            std::fs::set_permissions(v.join("locked"), std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
    }

    #[test]
    fn list_skips_ignored_and_hashes() {
        let dir = tempdir().unwrap();
        let v = dir.path();
        std::fs::create_dir_all(v.join("a")).unwrap();
        std::fs::create_dir_all(v.join(".context")).unwrap();
        std::fs::write(v.join("a/n.md"), "hello\n").unwrap();
        std::fs::write(v.join(".context/config.json"), "{}").unwrap();
        std::fs::write(v.join(".hidden.md"), "x").unwrap();
        let files = list_files(v).unwrap();
        assert_eq!(
            files,
            vec![SyncFile {
                path: "a/n.md".into(),
                size: 6,
                sha: "ce013625030ba8dba906f756967f9e9ca394464a".into()
            }]
        );
    }

    #[test]
    fn write_is_compare_and_swap() {
        let dir = tempdir().unwrap();
        let v = dir.path();
        // Create: only when nothing is there.
        assert!(write_file_if(v, "d/n.md", None, b"one").unwrap());
        assert!(!write_file_if(v, "d/n.md", None, b"two").unwrap());
        let one = git_blob_sha(b"one");
        assert!(!write_file_if(v, "d/n.md", Some("deadbeef"), b"two").unwrap());
        assert!(write_file_if(v, "d/n.md", Some(&one), b"two").unwrap());
        assert_eq!(std::fs::read(v.join("d/n.md")).unwrap(), b"two");
        assert!(write_file_if(v, ".context/x.md", None, b"x").is_err());
    }

    #[test]
    fn trash_is_compare_and_swap() {
        let dir = tempdir().unwrap();
        let v = dir.path();
        std::fs::write(v.join("n.md"), "body").unwrap();
        assert!(!trash_file_if(v, "n.md", "deadbeef", "s1").unwrap());
        assert!(v.join("n.md").exists());
        assert!(trash_file_if(v, "n.md", &git_blob_sha(b"body"), "s1").unwrap());
        assert!(!v.join("n.md").exists());
        assert!(v.join(".context/trash/s1/n.md").exists());
    }

    /// The scan never follows a symlink, so a path through one is a file sync
    /// can't see: writing it would land outside the vault, and the next pass
    /// would read it as deleted and remove it from GitHub.
    #[cfg(unix)]
    #[test]
    fn never_writes_or_trashes_through_a_symlink() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().unwrap();
        let v = dir.path().join("vault");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&v).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        symlink(&outside, v.join("linked")).unwrap();

        assert!(!write_file_if(&v, "linked/new.md", None, b"x").unwrap());
        assert!(!write_file_if(&v, "linked/deeper/new.md", None, b"x").unwrap());
        assert!(!outside.join("new.md").exists());
        assert!(!outside.join("deeper").exists());

        std::fs::write(outside.join("old.md"), "y").unwrap();
        let y = git_blob_sha(b"y");
        assert!(!trash_file_if(&v, "linked/old.md", &y, "s1").unwrap());
        assert!(outside.join("old.md").exists());

        symlink(outside.join("old.md"), v.join("note.md")).unwrap();
        assert!(!write_file_if(&v, "note.md", Some(&y), b"z").unwrap());
        assert!(!trash_file_if(&v, "note.md", &y, "s1").unwrap());
        assert_eq!(std::fs::read(outside.join("old.md")).unwrap(), b"y");
        assert!(v.join("note.md").exists());
    }

    #[test]
    fn poll_answers() {
        let a = |json: &str| classify_poll(serde_json::from_str(json).unwrap());
        assert_eq!(
            a(r#"{"access_token":"t","token_type":"bearer"}"#)
                .1
                .as_deref(),
            Some("t")
        );
        assert_eq!(
            a(r#"{"error":"authorization_pending"}"#).0.status,
            "pending"
        );
        let slow = a(r#"{"error":"slow_down","interval":10}"#).0;
        assert_eq!(
            (slow.status.as_str(), slow.interval),
            ("slow_down", Some(10))
        );
        assert_eq!(a(r#"{"error":"expired_token"}"#).0.status, "expired");
        assert_eq!(a(r#"{"error":"access_denied"}"#).0.status, "denied");
        let bad = a(r#"{"error":"incorrect_client_credentials","error_description":"nope"}"#).0;
        assert_eq!(
            (bad.status.as_str(), bad.message.as_deref()),
            ("error", Some("nope"))
        );
    }
}
