//! Local AI agents for the Ask panel: Claude Code, Codex and Pi, run as the
//! person's own installed CLIs so they answer on that person's subscription
//! login instead of an API key.
//!
//! Detection searches the LOGIN shell's PATH, not this process's. A macOS app
//! launched from Finder or the Dock inherits launchd's bare PATH
//! (`/usr/bin:/bin:/usr/sbin:/sbin`), so `claude` installed through npm, nvm,
//! Homebrew or `~/.local/bin` is invisible to a plain `which`. The same merged
//! PATH is handed to the child, because an npm-installed CLI is a
//! `#!/usr/bin/env node` script that also needs `node` on it.
//!
//! The webview never chooses argv. It names an agent and passes the prompt; the
//! flags are fixed here and every one of them takes tools away: Claude Code
//! runs with `--tools ""`, Pi with `--no-tools`, Codex in its read-only
//! sandbox, each in an empty scratch directory. The agents answer in text and
//! the Ask panel turns any proposed edit into a suggestion the person reviews,
//! exactly like the API backend's tool calls. No agent writes a note.

use crate::error::{AppError, AppResult};
use once_cell::sync::Lazy;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// Every agent Noam knows how to drive: (id, display name, binary name).
pub const KNOWN_AGENTS: &[(&str, &str, &str)] = &[
    ("claude", "Claude Code", "claude"),
    ("codex", "Codex", "codex"),
    ("pi", "Pi", "pi"),
];

const SHELL_PATH_TIMEOUT: Duration = Duration::from_secs(6);
const VERSION_TIMEOUT: Duration = Duration::from_secs(8);
const STDERR_TAIL_BYTES: usize = 8 * 1024;
const PATH_START: &str = "__NOAM_PATH_START__";
const PATH_END: &str = "__NOAM_PATH_END__";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgent {
    pub id: String,
    pub name: String,
    pub path: String,
    /// First line of `--version`, when the CLI answered it in time.
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentExit {
    pub code: Option<i32>,
    pub cancelled: bool,
    /// The last few KB of stderr, for an error message when the run failed.
    pub stderr: String,
    /// Codex writes its final answer to a file (`-o`); this is that file.
    pub last_message: Option<String>,
}

// ---- PATH discovery ---------------------------------------------------------

/// Pull the PATH out of the shell's stdout. The markers matter: an interactive
/// shell's rc files may print banners, `nvm` notices or MOTD text around it.
pub fn parse_marked_path(stdout: &str) -> Option<String> {
    let start = stdout.rfind(PATH_START)? + PATH_START.len();
    let end = stdout[start..].find(PATH_END)? + start;
    let path = stdout[start..end].trim();
    (!path.is_empty()).then(|| path.to_string())
}

#[cfg(unix)]
fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "/bin/zsh"
            } else {
                "/bin/bash"
            }
            .to_string()
        });
    // `-l` reads the profile files, `-i` the rc files (nvm, pnpm and most
    // installers append to .zshrc / .bashrc, not the profile). stdin is closed
    // so nothing in them can wait for input; the timeout covers the rest.
    let script = format!("printf '{PATH_START}%s{PATH_END}' \"$PATH\"");
    let mut cmd = Command::new(&shell);
    cmd.args(["-l", "-i", "-c", &script])
        .env("DISABLE_AUTO_UPDATE", "true")
        .env("ZSH_DISABLE_COMPFIX", "true");
    let (_, stdout, _) = run_with_timeout(cmd, None, SHELL_PATH_TIMEOUT)?;
    parse_marked_path(&String::from_utf8_lossy(&stdout))
}

#[cfg(not(unix))]
fn login_shell_path() -> Option<String> {
    None
}

/// Where these CLIs install themselves when nothing put that on the PATH yet
/// (or the shell probe failed). Order is lowest priority last.
fn fallback_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = home {
        for rel in [
            ".local/bin",
            ".claude/local",
            ".npm-global/bin",
            ".bun/bin",
            ".volta/bin",
            ".cargo/bin",
            ".yarn/bin",
            "Library/pnpm",
            ".local/share/pnpm",
            "bin",
        ] {
            dirs.push(home.join(rel));
        }
        // nvm keeps one bin per installed node; newest name sorts last.
        if let Ok(entries) = std::fs::read_dir(home.join(".nvm/versions/node")) {
            let mut bins: Vec<PathBuf> = entries.flatten().map(|e| e.path().join("bin")).collect();
            bins.sort();
            bins.reverse();
            dirs.extend(bins);
        }
        if cfg!(windows) {
            dirs.push(home.join("AppData/Roaming/npm"));
        }
    }
    for abs in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] {
        dirs.push(PathBuf::from(abs));
    }
    dirs
}

/// The login shell's PATH first, then this process's, then the well-known
/// install locations, de-duplicated in that order.
pub fn merge_search_path(
    login: Option<&str>,
    process: Option<&OsString>,
    extra: Vec<PathBuf>,
) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            out.push(p);
        }
    };
    if let Some(login) = login {
        for p in std::env::split_paths(login) {
            push(p);
        }
    }
    if let Some(process) = process {
        for p in std::env::split_paths(process) {
            push(p);
        }
    }
    for p in extra {
        push(p);
    }
    out
}

static SEARCH_PATH: Lazy<Mutex<Option<Vec<PathBuf>>>> = Lazy::new(|| Mutex::new(None));

/// The merged search path, probed once and cached; `refresh` probes again
/// (the person just installed a CLI and pressed Scan again).
pub fn search_path(refresh: bool) -> Vec<PathBuf> {
    if !refresh {
        if let Some(p) = SEARCH_PATH.lock().unwrap().clone() {
            return p;
        }
    }
    let home = home_dir();
    let merged = merge_search_path(
        login_shell_path().as_deref(),
        std::env::var_os("PATH").as_ref(),
        fallback_dirs(home.as_deref()),
    );
    *SEARCH_PATH.lock().unwrap() = Some(merged.clone());
    merged
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// First `bin` on `dirs`, like `which`.
pub fn find_binary(bin: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) {
        vec![format!("{bin}.exe"), format!("{bin}.cmd"), bin.to_string()]
    } else {
        vec![bin.to_string()]
    };
    dirs.iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| is_executable(p))
}

/// First non-empty line of `--version` output, trimmed and capped.
pub fn first_line(out: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(out);
    let line = text.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(line.chars().take(80).collect())
}

fn joined_path(dirs: &[PathBuf]) -> Option<OsString> {
    std::env::join_paths(dirs).ok()
}

/// Detect every known agent on the merged search path, probing versions in
/// parallel so one slow CLI doesn't serialise the others.
pub fn detect(refresh: bool) -> Vec<LocalAgent> {
    let dirs = search_path(refresh);
    let path_env = joined_path(&dirs);
    let handles: Vec<_> = KNOWN_AGENTS
        .iter()
        .filter_map(|(id, name, bin)| {
            let path = find_binary(bin, &dirs)?;
            let path_env = path_env.clone();
            Some(thread::spawn(move || {
                let mut cmd = Command::new(&path);
                cmd.arg("--version");
                if let Some(p) = &path_env {
                    cmd.env("PATH", p);
                }
                let version =
                    run_with_timeout(cmd, None, VERSION_TIMEOUT).and_then(|(status, out, err)| {
                        if status.success() {
                            first_line(&out).or_else(|| first_line(&err))
                        } else {
                            None
                        }
                    });
                LocalAgent {
                    id: id.to_string(),
                    name: name.to_string(),
                    path: path.to_string_lossy().into_owned(),
                    version,
                }
            }))
        })
        .collect();
    handles.into_iter().filter_map(|h| h.join().ok()).collect()
}

/// Run a command to completion with a deadline. Output is drained on threads
/// so a chatty child can never fill a pipe and stall; on timeout it is killed.
fn run_with_timeout(
    mut cmd: Command,
    input: Option<Vec<u8>>,
    timeout: Duration,
) -> Option<(ExitStatus, Vec<u8>, Vec<u8>)> {
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
        thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
        });
    }
    let mut out = child.stdout.take()?;
    let mut err = child.stderr.take()?;
    let out_t = thread::spawn(move || {
        let mut v = Vec::new();
        let _ = out.read_to_end(&mut v);
        v
    });
    let err_t = thread::spawn(move || {
        let mut v = Vec::new();
        let _ = err.read_to_end(&mut v);
        v
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    Some((
        status,
        out_t.join().unwrap_or_default(),
        err_t.join().unwrap_or_default(),
    ))
}

// ---- Running an agent -------------------------------------------------------

/// The fixed argv for one agent, and the text its stdin gets. Codex has no
/// system-prompt flag, so its instructions lead the stdin instead.
pub fn agent_invocation(
    agent: &str,
    system: &str,
    prompt: &str,
    last_message: &Path,
) -> Option<(Vec<String>, String)> {
    let s = |v: &str| v.to_string();
    match agent {
        "claude" => Some((
            vec![
                s("-p"),
                s("--output-format"),
                s("stream-json"),
                s("--verbose"),
                s("--include-partial-messages"),
                s("--tools"),
                s(""),
                s("--strict-mcp-config"),
                s("--no-session-persistence"),
                s("--system-prompt"),
                s(system),
            ],
            prompt.to_string(),
        )),
        "codex" => Some((
            vec![
                s("exec"),
                s("--json"),
                s("--color"),
                s("never"),
                s("--sandbox"),
                s("read-only"),
                s("--skip-git-repo-check"),
                s("--ephemeral"),
                s("-o"),
                last_message.to_string_lossy().into_owned(),
                s("-"),
            ],
            format!("<instructions>\n{system}\n</instructions>\n\n{prompt}"),
        )),
        "pi" => Some((
            vec![
                s("-p"),
                s("--mode"),
                s("json"),
                s("--no-session"),
                s("--no-tools"),
                s("--no-skills"),
                s("--no-prompt-templates"),
                s("--no-context-files"),
                s("--system-prompt"),
                s(system),
            ],
            prompt.to_string(),
        )),
        _ => None,
    }
}

/// Run ids name a scratch directory and key the cancel map, so they are kept
/// to a short, path-safe alphabet.
pub fn valid_run_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

struct Run {
    child: Mutex<Child>,
    cancelled: AtomicBool,
    /// Set under the `child` lock once the process is reaped, so a late cancel
    /// never signals a pid (or process group) the OS has since reused.
    exited: AtomicBool,
}

static RUNS: Lazy<Mutex<HashMap<String, Arc<Run>>>> = Lazy::new(|| Mutex::new(HashMap::new()));

/// Keep the tail of a byte stream: enough for an error line, never unbounded.
fn push_tail(buf: &mut Vec<u8>, chunk: &[u8]) {
    buf.extend_from_slice(chunk);
    if buf.len() > STDERR_TAIL_BYTES {
        let cut = buf.len() - STDERR_TAIL_BYTES;
        buf.drain(..cut);
    }
}

/// Spawn the agent, stream each stdout line to `on_line`, and wait for it.
/// Blocking: call from a blocking task.
pub fn run(
    run_id: &str,
    agent: &str,
    system: &str,
    prompt: &str,
    mut on_line: impl FnMut(String),
) -> AppResult<AgentExit> {
    if !valid_run_id(run_id) {
        return Err(AppError::new("invalid run id"));
    }
    let (_, _, bin) = KNOWN_AGENTS
        .iter()
        .find(|(id, _, _)| *id == agent)
        .ok_or_else(|| AppError::new(format!("unknown agent: {agent}")))?;
    let dirs = search_path(false);
    let exe = find_binary(bin, &dirs)
        .ok_or_else(|| AppError::new(format!("{bin} is no longer installed")))?;

    // An empty, private working directory: nothing for an agent to read, and
    // nowhere it could write that matters.
    let scratch = std::env::temp_dir().join(format!("noam-ask-{run_id}"));
    std::fs::create_dir_all(&scratch)?;
    let last_message_file = scratch.join("last-message.txt");
    let (args, input) = agent_invocation(agent, system, prompt, &last_message_file)
        .ok_or_else(|| AppError::new(format!("unknown agent: {agent}")))?;

    let mut cmd = Command::new(&exe);
    cmd.args(&args)
        .current_dir(&scratch)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NO_COLOR", "1");
    if let Some(p) = joined_path(&dirs) {
        cmd.env("PATH", p);
    }
    // Its own process group, so Stop takes down whatever the CLI spawned too
    // (Codex's npm shim execs a native binary underneath).
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&scratch);
            return Err(AppError::new(format!("couldn't start {bin}: {e}")));
        }
    };
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let entry = Arc::new(Run {
        child: Mutex::new(child),
        cancelled: AtomicBool::new(false),
        exited: AtomicBool::new(false),
    });
    RUNS.lock()
        .unwrap()
        .insert(run_id.to_string(), entry.clone());

    if let Some(mut stdin) = stdin {
        let bytes = input.into_bytes();
        thread::spawn(move || {
            let _ = stdin.write_all(&bytes);
            // Dropping stdin closes it: every agent reads to EOF before it starts.
        });
    }
    let err_t = stderr.map(|mut err| {
        thread::spawn(move || {
            let mut tail = Vec::new();
            let mut chunk = [0u8; 4096];
            while let Ok(n) = err.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                push_tail(&mut tail, &chunk[..n]);
            }
            tail
        })
    });
    if let Some(out) = stdout {
        for line in BufReader::new(out).lines() {
            match line {
                Ok(l) if !l.trim().is_empty() => on_line(l),
                Ok(_) => {}
                Err(_) => break,
            }
        }
    }
    // Poll rather than block in `wait()`: holding the child lock across a
    // blocking wait would leave a Stop pressed now waiting on that same lock.
    let status = loop {
        let mut child = entry.child.lock().unwrap();
        match child.try_wait() {
            Ok(Some(status)) => {
                entry.exited.store(true, Ordering::SeqCst);
                break Some(status);
            }
            Ok(None) => {}
            Err(_) => {
                entry.exited.store(true, Ordering::SeqCst);
                break None;
            }
        }
        drop(child);
        thread::sleep(Duration::from_millis(25));
    };
    RUNS.lock().unwrap().remove(run_id);
    let stderr_tail = err_t.and_then(|t| t.join().ok()).unwrap_or_default();
    let last_message = std::fs::read_to_string(&last_message_file)
        .ok()
        .filter(|s| !s.trim().is_empty());
    let _ = std::fs::remove_dir_all(&scratch);
    Ok(AgentExit {
        code: status.and_then(|s| s.code()),
        cancelled: entry.cancelled.load(Ordering::SeqCst),
        stderr: String::from_utf8_lossy(&stderr_tail).into_owned(),
        last_message,
    })
}

/// Stop a run started by [`run`]. Unknown ids (already finished) are a no-op.
pub fn cancel(run_id: &str) {
    let Some(entry) = RUNS.lock().unwrap().get(run_id).cloned() else {
        return;
    };
    entry.cancelled.store(true, Ordering::SeqCst);
    let mut child = entry.child.lock().unwrap();
    if entry.exited.load(Ordering::SeqCst) {
        return;
    }
    #[cfg(unix)]
    {
        // Negative pid = the whole process group set up at spawn.
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{}", child.id())])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

// ---- Tauri commands ---------------------------------------------------------

/// Which agents are installed. `refresh` re-reads the login shell's PATH.
#[tauri::command]
pub async fn detect_local_agents(refresh: bool) -> AppResult<Vec<LocalAgent>> {
    tauri::async_runtime::spawn_blocking(move || detect(refresh))
        .await
        .map_err(|e| AppError::new(format!("agent scan failed: {e}")))
}

/// Run one Ask request through a local agent. Each stdout line (the CLI's own
/// JSON event stream) goes to `on_line`; the UI parses it.
#[tauri::command]
pub async fn run_local_agent(
    run_id: String,
    agent: String,
    system: String,
    prompt: String,
    on_line: tauri::ipc::Channel<String>,
) -> AppResult<AgentExit> {
    tauri::async_runtime::spawn_blocking(move || {
        run(&run_id, &agent, &system, &prompt, |line| {
            let _ = on_line.send(line);
        })
    })
    .await
    .map_err(|e| AppError::new(format!("agent run failed: {e}")))?
}

#[tauri::command]
pub fn cancel_local_agent(run_id: String) {
    cancel(&run_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_path_between_markers_despite_rc_noise() {
        let out = format!("Welcome!\nnvm: using node 22\n{PATH_START}/a/bin:/b/bin{PATH_END}\n");
        assert_eq!(parse_marked_path(&out).as_deref(), Some("/a/bin:/b/bin"));
        assert_eq!(parse_marked_path("no markers"), None);
        assert_eq!(
            parse_marked_path(&format!("{PATH_START}  {PATH_END}")),
            None
        );
    }

    #[test]
    fn merges_login_path_first_and_dedupes() {
        let process = OsString::from("/usr/bin:/bin");
        let merged = merge_search_path(
            Some("/opt/me/.nvm/versions/node/v22/bin:/usr/bin"),
            Some(&process),
            vec![PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/bin")],
        );
        let as_str: Vec<_> = merged
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            as_str,
            [
                "/opt/me/.nvm/versions/node/v22/bin",
                "/usr/bin",
                "/bin",
                "/opt/homebrew/bin"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn finds_only_executable_files() {
        use std::os::unix::fs::PermissionsExt;
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let plain = a.path().join("claude");
        std::fs::write(&plain, "not executable").unwrap();
        let exe = b.path().join("claude");
        std::fs::write(&exe, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        let dirs = vec![a.path().to_path_buf(), b.path().to_path_buf()];
        assert_eq!(find_binary("claude", &dirs), Some(exe));
        assert_eq!(find_binary("codex", &dirs), None);
    }

    #[test]
    fn every_invocation_removes_tools() {
        let f = Path::new("/tmp/x/last.txt");
        let (claude, input) = agent_invocation("claude", "SYS", "Q", f).unwrap();
        let i = claude.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(claude[i + 1], "");
        assert_eq!(input, "Q");
        let (codex, input) = agent_invocation("codex", "SYS", "Q", f).unwrap();
        let i = codex.iter().position(|a| a == "--sandbox").unwrap();
        assert_eq!(codex[i + 1], "read-only");
        assert!(!codex.iter().any(|a| a.contains("dangerously")));
        assert!(input.starts_with("<instructions>\nSYS\n</instructions>") && input.ends_with("Q"));
        let (pi, _) = agent_invocation("pi", "SYS", "Q", f).unwrap();
        assert!(pi.contains(&"--no-tools".to_string()));
        assert!(agent_invocation("bash", "SYS", "Q", f).is_none());
    }

    #[test]
    fn run_ids_are_path_safe() {
        assert!(valid_run_id("ask-k3j2-1"));
        assert!(!valid_run_id(""));
        assert!(!valid_run_id("../etc"));
        assert!(!valid_run_id("a/b"));
        assert!(!valid_run_id(&"x".repeat(65)));
    }

    #[test]
    fn stderr_tail_is_bounded() {
        let mut buf = Vec::new();
        push_tail(&mut buf, &vec![b'a'; STDERR_TAIL_BYTES]);
        push_tail(&mut buf, b"END");
        assert_eq!(buf.len(), STDERR_TAIL_BYTES);
        assert!(buf.ends_with(b"END"));
    }

    #[test]
    fn version_is_the_first_non_empty_line() {
        assert_eq!(
            first_line(b"\n  2.1.0 (Claude Code)\nmore").as_deref(),
            Some("2.1.0 (Claude Code)")
        );
        assert_eq!(first_line(b"   \n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn run_streams_stdout_lines_and_reports_exit() {
        // A fake `claude` on the cached search path that echoes stdin back.
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("claude");
        std::fs::write(&exe, "#!/bin/sh\necho start\ncat\necho oops >&2\nexit 3\n").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        *SEARCH_PATH.lock().unwrap() = Some(vec![
            dir.path().to_path_buf(),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/bin"),
        ]);
        let mut lines = Vec::new();
        let exit = run("t-1", "claude", "SYS", "hello\nworld", |l| lines.push(l)).unwrap();
        assert_eq!(lines, ["start", "hello", "world"]);
        assert_eq!(exit.code, Some(3));
        assert!(!exit.cancelled);
        assert_eq!(exit.stderr.trim(), "oops");
        assert!(!std::env::temp_dir().join("noam-ask-t-1").exists());
        *SEARCH_PATH.lock().unwrap() = None;
    }
}
