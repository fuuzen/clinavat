use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use tokio::process::Command;

use crate::path_guard::ClientPlatform;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellKind {
    GitBash,
    PowerShell,
    Cmd,
    Posix,
}

#[derive(Debug, Clone)]
pub struct BundledGitBash {
    pub root: PathBuf,
    pub bash_exe: PathBuf,
}

#[derive(Debug, Clone)]
pub struct ResolvedShell {
    pub executable: String,
    pub kind: ShellKind,
    pub prepend_path: Vec<PathBuf>,
    pub append_path: Vec<PathBuf>,
}

static BUNDLED_GIT_BASH: RwLock<Option<BundledGitBash>> = RwLock::new(None);

/// Registers an extracted bundled MinGit runtime root so shell detection can use it as fallback.
pub fn register_bundled_git_bash_root(root: PathBuf) -> Option<PathBuf> {
    let bash_exe = find_bash_in_git_root(&root)?;
    if let Ok(mut guard) = BUNDLED_GIT_BASH.write() {
        *guard = Some(BundledGitBash { root, bash_exe: bash_exe.clone() });
    }
    Some(bash_exe)
}

pub fn bundled_git_bash() -> Option<BundledGitBash> {
    if let Ok(guard) = BUNDLED_GIT_BASH.read() {
        if let Some(found) = guard.as_ref() {
            if found.bash_exe.is_file() {
                return Some(found.clone());
            }
        }
    }
    let env_root = std::env::var_os("CLINAVAT_BUNDLED_GIT_BASH_ROOT")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())?;
    let bash_exe = find_bash_in_git_root(&env_root)?;
    Some(BundledGitBash { root: env_root, bash_exe })
}

pub fn has_system_git_bash() -> bool {
    #[cfg(windows)]
    { crate::windows_shell::find_system_git_bash().is_some() }
    #[cfg(not(windows))]
    { false }
}

pub fn wants_bundled_shell_override() -> bool {
    std::env::var("CLINAVAT_WINDOWS_SHELL")
        .ok()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("bundled"))
}

pub fn classify_shell(platform: ClientPlatform, executable: &str) -> ShellKind {
    if platform != ClientPlatform::Windows {
        return ShellKind::Posix;
    }
    let norm = executable.trim().replace('/', "\\").to_ascii_lowercase();
    let leaf = norm.rsplit('\\').next().unwrap_or(norm.as_str());
    match leaf {
        "cmd" | "cmd.exe" => ShellKind::Cmd,
        "pwsh" | "pwsh.exe" | "powershell" | "powershell.exe" => ShellKind::PowerShell,
        "bash" | "bash.exe" | "sh" | "sh.exe" => ShellKind::GitBash,
        _ => ShellKind::Posix,
    }
}

pub fn resolve_default_shell(platform: ClientPlatform) -> ResolvedShell {
    if platform == ClientPlatform::Windows {
        return resolve_default_windows_shell();
    }
    let exe = std::env::var("SHELL")
        .ok()
        .filter(|s| !s.trim().is_empty() && Path::new(s).exists())
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") && Path::new("/bin/zsh").exists() {
                "/bin/zsh".into()
            } else if Path::new("/bin/bash").exists() {
                "/bin/bash".into()
            } else {
                "/bin/sh".into()
            }
        });
    ResolvedShell { executable: exe, kind: ShellKind::Posix, prepend_path: Vec::new(), append_path: Vec::new() }
}

pub fn resolve_requested_shell(platform: ClientPlatform, requested: Option<&str>) -> Result<ResolvedShell, String> {
    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(resolve_default_shell(platform));
    };
    if raw.contains(['\0', '\r', '\n']) {
        return Err("invalid shell executable".into());
    }
    if platform == ClientPlatform::Windows {
        let lower = raw.to_ascii_lowercase();
        if matches!(lower.as_str(), "bash" | "bash.exe" | "git-bash" | "sh" | "sh.exe") {
            if let Some(git_bash) = find_preferred_git_bash() {
                return Ok(git_bash);
            }
            if lower == "git-bash" {
                return Err("Git Bash is not installed and no bundled runtime is available".into());
            }
        } else if lower == "bundled" {
            if let Some(bundled) = bundled_git_bash() {
                return Ok(resolved_from_git_root(&bundled.root, bundled.bash_exe));
            }
            return Err("bundled Git Bash runtime is not available".into());
        } else if lower == "pwsh" || lower == "pwsh.exe" {
            let exe = find_in_path("pwsh.exe")
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "pwsh.exe".into());
            return Ok(ResolvedShell { executable: exe, kind: ShellKind::PowerShell, prepend_path: Vec::new(), append_path: Vec::new() });
        } else if lower == "powershell" || lower == "powershell.exe" {
            let exe = find_windows_powershell()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "powershell.exe".into());
            return Ok(ResolvedShell { executable: exe, kind: ShellKind::PowerShell, prepend_path: Vec::new(), append_path: Vec::new() });
        } else if lower == "cmd" || lower == "cmd.exe" {
            return Ok(ResolvedShell {
                executable: windows_comspec(),
                kind: ShellKind::Cmd,
                prepend_path: Vec::new(),
                append_path: Vec::new(),
            });
        }
        let kind = classify_shell(platform, raw);
        let (prepend_path, append_path) = if kind == ShellKind::GitBash {
            git_paths_for_executable(Path::new(raw))
        } else {
            (Vec::new(), Vec::new())
        };
        return Ok(ResolvedShell { executable: raw.to_string(), kind, prepend_path, append_path });
    }
    Ok(ResolvedShell { executable: raw.to_string(), kind: ShellKind::Posix, prepend_path: Vec::new(), append_path: Vec::new() })
}

/// Returns `git` when present on `PATH`, or falls back to the bundled MinGit `cmd\git.exe` on Windows.
pub fn resolve_git_binary() -> String {
    #[cfg(windows)]
    {
        if find_in_path("git.exe").is_some() {
            return "git".into();
        }
        if let Some(bundled) = bundled_git_bash() {
            let bundled_git = bundled.root.join("cmd").join("git.exe");
            if bundled_git.is_file() {
                return bundled_git.to_string_lossy().into_owned();
            }
        }
    }
    "git".into()
}

pub fn build_exec_command(resolved: &ResolvedShell, command: &str) -> Result<Command, String> {
    let mut cmd = Command::new(&resolved.executable);
    match resolved.kind {
        ShellKind::GitBash | ShellKind::Posix => {
            cmd.args(["-c", command]);
        }
        ShellKind::PowerShell => {
            let encoded = encode_powershell_utf8_command(command);
            cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded]);
        }
        ShellKind::Cmd => {
            if command.contains(['\r', '\n']) {
                return Err("cmd.exe does not support multiline commands; use bash or powershell".into());
            }
            #[cfg(windows)]
            {
                // Rust's `.arg()` applies MSVCRT `\"` escaping which breaks `cmd.exe /C`.
                // `/D` disables AutoRun and `/S` strips strictly the single outer pair of quotes.
                cmd.raw_arg("/D")
                    .raw_arg("/S")
                    .raw_arg("/C")
                    .raw_arg(format!("\"{command}\""));
            }
            #[cfg(not(windows))]
            {
                cmd.args(["/C", command]);
            }
        }
    }
    Ok(cmd)
}

/// Computes environment variables for non-interactive exec or interactive PTY shells.
/// Caller-provided `extra_env` overrides defaults, while bundled/MSYS2 `PATH` adjustments preserve user tools.
pub fn build_shell_env(
    platform: ClientPlatform,
    resolved: &ResolvedShell,
    extra_env: &[(String, String)],
    interactive_pty: bool,
) -> Vec<(String, String)> {
    let has_key = |needle: &str| {
        extra_env.iter().any(|(k, _)| {
            if platform == ClientPlatform::Windows { k.eq_ignore_ascii_case(needle) } else { k == needle }
        })
    };
    let mut out = Vec::with_capacity(extra_env.len() + 8);
    if !has_key("PYTHONUTF8") { out.push(("PYTHONUTF8".into(), "1".into())); }
    if !has_key("PYTHONIOENCODING") { out.push(("PYTHONIOENCODING".into(), "utf-8".into())); }
    if resolved.kind == ShellKind::GitBash {
        if !has_key("LANG") { out.push(("LANG".into(), "C.UTF-8".into())); }
        if !has_key("LC_ALL") { out.push(("LC_ALL".into(), "C.UTF-8".into())); }
        if !has_key("CHERE_INVOKING") { out.push(("CHERE_INVOKING".into(), "1".into())); }
        if interactive_pty && !has_key("MSYSTEM") && std::env::var_os("MSYSTEM").is_none() {
            out.push(("MSYSTEM".into(), "MINGW64".into()));
        }
    }
    if interactive_pty {
        if !has_key("TERM") { out.push(("TERM".into(), "xterm-256color".into())); }
        if !has_key("COLORTERM") { out.push(("COLORTERM".into(), "truecolor".into())); }
    }

    let mut extra_path: Option<(String, String)> = None;
    for (k, v) in extra_env {
        if (platform == ClientPlatform::Windows && k.eq_ignore_ascii_case("PATH")) || k == "PATH" {
            extra_path = Some((k.clone(), v.clone()));
        } else {
            out.push((k.clone(), v.clone()));
        }
    }

    if !resolved.prepend_path.is_empty() || !resolved.append_path.is_empty() {
        let base = extra_path.as_ref().map(|(_, v)| v.clone())
            .or_else(|| std::env::var("PATH").ok())
            .unwrap_or_default();
        let merged = merge_path_env(platform, &resolved.prepend_path, &base, &resolved.append_path);
        let key = extra_path.map(|(k, _)| k).unwrap_or_else(|| "PATH".into());
        out.push((key, merged));
    } else if let Some((k, v)) = extra_path {
        out.push((k, v));
    }

    out
}

/// Decodes child process stdout/stderr bytes: strict UTF-8 first, then Windows OEM/ANSI codepage fallback.
pub fn decode_process_output(raw: &[u8]) -> String {
    if let Ok(valid) = std::str::from_utf8(raw) {
        return valid.to_string();
    }
    #[cfg(windows)]
    {
        if let Some(decoded) = crate::windows_shell::decode_windows_codepage(raw, 1) {
            return decoded;
        }
        if let Some(decoded) = crate::windows_shell::decode_windows_codepage(raw, 0) {
            return decoded;
        }
    }
    String::from_utf8_lossy(raw).into_owned()
}

fn encode_powershell_utf8_command(command: &str) -> String {
    const PRELUDE: &str = "$__clinavat_utf8 = [System.Text.UTF8Encoding]::new($false); \
        try { [Console]::InputEncoding = $__clinavat_utf8; [Console]::OutputEncoding = $__clinavat_utf8 } catch {}; \
        $OutputEncoding = $__clinavat_utf8\n";
    let mut script = String::with_capacity(PRELUDE.len() + command.len());
    script.push_str(PRELUDE);
    script.push_str(command);
    let mut utf16_le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16_le.extend_from_slice(&unit.to_le_bytes());
    }
    BASE64_STANDARD.encode(&utf16_le)
}

fn resolve_default_windows_shell() -> ResolvedShell {
    if let Ok(override_raw) = std::env::var("CLINAVAT_WINDOWS_SHELL") {
        let trimmed = override_raw.trim();
        if !trimmed.is_empty() && !trimmed.contains(['\0', '\r', '\n']) {
            if let Ok(resolved) = resolve_requested_shell(ClientPlatform::Windows, Some(trimmed)) {
                return resolved;
            }
        }
    }
    if let Some(git_bash) = find_preferred_git_bash() {
        return git_bash;
    }
    if let Some(pwsh) = find_in_path("pwsh.exe") {
        return ResolvedShell {
            executable: pwsh.to_string_lossy().into_owned(),
            kind: ShellKind::PowerShell,
            prepend_path: Vec::new(),
            append_path: Vec::new(),
        };
    }
    if let Some(powershell) = find_windows_powershell() {
        return ResolvedShell {
            executable: powershell.to_string_lossy().into_owned(),
            kind: ShellKind::PowerShell,
            prepend_path: Vec::new(),
            append_path: Vec::new(),
        };
    }
    ResolvedShell {
        executable: windows_comspec(),
        kind: ShellKind::Cmd,
        prepend_path: Vec::new(),
        append_path: Vec::new(),
    }
}

fn find_preferred_git_bash() -> Option<ResolvedShell> {
    #[cfg(windows)]
    if let Some(system) = crate::windows_shell::find_system_git_bash() {
        return Some(system);
    }
    if let Some(bundled) = bundled_git_bash() {
        return Some(resolved_from_git_root(&bundled.root, bundled.bash_exe));
    }
    None
}

pub(crate) fn find_bash_in_git_root(root: &Path) -> Option<PathBuf> {
    let bin_bash = root.join("bin").join("bash.exe");
    if bin_bash.is_file() {
        return Some(bin_bash);
    }
    let usr_bash = root.join("usr").join("bin").join("bash.exe");
    if usr_bash.is_file() {
        return Some(usr_bash);
    }
    let usr_sh = root.join("usr").join("bin").join("sh.exe");
    if usr_sh.is_file() {
        return Some(usr_sh);
    }
    None
}

pub(crate) fn resolved_from_git_root(root: &Path, bash_exe: PathBuf) -> ResolvedShell {
    let mut prepend_path = Vec::new();
    let mut append_path = Vec::new();
    let usr_bin = root.join("usr").join("bin");
    // Only prepend `usr\bin` when invoking `usr\bin\{bash,sh}.exe` directly; `bin\bash.exe` sets its own MSYS2 PATH.
    let uses_direct_usr_bin = bash_exe.parent().is_some_and(|p| p == usr_bin);
    if uses_direct_usr_bin && usr_bin.is_dir() {
        prepend_path.push(usr_bin);
        let cmd_dir = root.join("cmd");
        if cmd_dir.is_dir() {
            append_path.push(cmd_dir);
        }
    }
    ResolvedShell {
        executable: bash_exe.to_string_lossy().into_owned(),
        kind: ShellKind::GitBash,
        prepend_path,
        append_path,
    }
}

fn git_paths_for_executable(exe: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let Some(parent) = exe.parent() else { return (Vec::new(), Vec::new()); };
    let parent_name = parent.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let grand = parent.parent();
    let grand_name = grand.and_then(|p| p.file_name()).and_then(|s| s.to_str()).unwrap_or("");
    if parent_name.eq_ignore_ascii_case("bin") && grand_name.eq_ignore_ascii_case("usr") {
        let mut prepend = vec![parent.to_path_buf()];
        let mut append = Vec::new();
        if let Some(root) = grand.and_then(|p| p.parent()) {
            let cmd_dir = root.join("cmd");
            if cmd_dir.is_dir() {
                append.push(cmd_dir);
            }
        }
        if !parent.is_dir() { prepend.clear(); }
        return (prepend, append);
    }
    (Vec::new(), Vec::new())
}

fn merge_path_env(platform: ClientPlatform, prepend: &[PathBuf], base: &str, append: &[PathBuf]) -> String {
    let sep = if platform == ClientPlatform::Windows { ';' } else { ':' };
    let mut seen = HashSet::new();
    let mut parts = Vec::new();
    let mut push_unique = |raw: &str| {
        let trimmed = raw.trim();
        if trimmed.is_empty() { return; }
        let key = if platform == ClientPlatform::Windows {
            trimmed.trim_end_matches(['\\', '/']).to_ascii_lowercase()
        } else {
            trimmed.trim_end_matches('/').to_string()
        };
        if seen.insert(key) {
            parts.push(trimmed.to_string());
        }
    };
    for dir in prepend { push_unique(&dir.to_string_lossy()); }
    for seg in base.split(sep) { push_unique(seg); }
    for dir in append { push_unique(&dir.to_string_lossy()); }
    parts.join(&sep.to_string())
}

fn windows_comspec() -> String {
    std::env::var("COMSPEC").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "cmd.exe".into())
}

fn find_windows_powershell() -> Option<PathBuf> {
    if let Some(found) = find_in_path("powershell.exe") {
        return Some(found);
    }
    let sys_root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let fallback = sys_root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    fallback.is_file().then_some(fallback)
}

fn find_in_path(filename: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(filename);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}
