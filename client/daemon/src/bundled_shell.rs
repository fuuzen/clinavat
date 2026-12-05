use std::path::{Path, PathBuf};

#[cfg(windows)]
use std::fs::{self, File};
#[cfg(windows)]
use std::io::Read;
#[cfg(windows)]
use std::process::{Command, Stdio};

#[cfg(windows)]
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
#[cfg(windows)]
use base64::Engine;
#[cfg(windows)]
use serde::Deserialize;
#[cfg(windows)]
use sha2::{Digest, Sha256};

#[cfg(windows)]
use crate::shell::{has_system_git_bash, register_bundled_git_bash_root, wants_bundled_shell_override};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const MIN_GNU_BASH_BYTES: u64 = 512 * 1024;

#[cfg(windows)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MinGitManifest {
    version: String,
    archive: String,
    sha256: String,
}

/// Ensures the bundled Windows MinGit runtime is extracted (when needed) and registered with `crate::shell`.
///
/// To keep startup instant and disk usage zero for machines that already have Git for Windows installed,
/// extraction is skipped when system Git Bash is present (unless `CLINAVAT_WINDOWS_SHELL=bundled` is set
/// or the bundled version is already extracted on disk).
pub fn prepare_bundled_git_bash(resource_dir: &Path, runtime_base_dir: &Path) -> Result<Option<PathBuf>, String> {
    #[cfg(not(windows))]
    {
        let _ = (resource_dir, runtime_base_dir);
        Ok(None)
    }

    #[cfg(windows)]
    {
        prepare_bundled_git_bash_windows(resource_dir, runtime_base_dir)
    }
}

#[cfg(windows)]
fn prepare_bundled_git_bash_windows(resource_dir: &Path, runtime_base_dir: &Path) -> Result<Option<PathBuf>, String> {
    let runtime_res = resource_dir.join("runtime");
    let manifest_path = runtime_res.join("mingit.json");
    if !manifest_path.is_file() {
        return Ok(None);
    }
    let manifest_raw = fs::read_to_string(&manifest_path)
        .map_err(|e| format!("failed to read bundled MinGit manifest: {e}"))?;
    let manifest: MinGitManifest = serde_json::from_str(&manifest_raw)
        .map_err(|e| format!("invalid bundled MinGit manifest: {e}"))?;
    validate_manifest(&manifest)?;

    let archive_path = runtime_res.join(&manifest.archive);
    if !archive_path.is_file() {
        return Ok(None);
    }

    let git_bash_root = runtime_base_dir.join("git-bash");
    let target_dir = git_bash_root.join(&manifest.version);

    if is_ready_installation(&target_dir, &manifest.sha256) {
        ensure_bash_alias(&target_dir)?;
        return Ok(register_bundled_git_bash_root(target_dir));
    }

    if has_system_git_bash() && !wants_bundled_shell_override() {
        return Ok(None);
    }

    verify_sha256(&archive_path, &manifest.sha256)?;
    fs::create_dir_all(&git_bash_root)
        .map_err(|e| format!("failed to create bundled runtime directory: {e}"))?;

    let staging_dir = git_bash_root.join(format!(".staging-{}-{}", manifest.version, std::process::id()));
    let _ = fs::remove_dir_all(&staging_dir);
    fs::create_dir_all(&staging_dir)
        .map_err(|e| format!("failed to create staging directory: {e}"))?;

    let extract_res = (|| -> Result<(), String> {
        extract_zip(&archive_path, &staging_dir)?;
        ensure_bash_alias(&staging_dir)?;
        if !has_shell_binary(&staging_dir) {
            return Err("extracted MinGit archive does not contain usr/bin/bash.exe or usr/bin/sh.exe".into());
        }
        fs::write(staging_dir.join(".ready"), format!("{}\n", manifest.sha256.to_ascii_lowercase()))
            .map_err(|e| format!("failed to write runtime ready marker: {e}"))?;
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&staging_dir);
        return Err(err);
    }

    if target_dir.exists() {
        if is_ready_installation(&target_dir, &manifest.sha256) {
            let _ = fs::remove_dir_all(&staging_dir);
            return Ok(register_bundled_git_bash_root(target_dir));
        }
        let _ = fs::remove_dir_all(&target_dir);
    }

    if let Err(rename_err) = fs::rename(&staging_dir, &target_dir) {
        let _ = fs::remove_dir_all(&staging_dir);
        if is_ready_installation(&target_dir, &manifest.sha256) {
            return Ok(register_bundled_git_bash_root(target_dir));
        }
        return Err(format!("failed to finalize bundled MinGit directory: {rename_err}"));
    }

    cleanup_old_versions(&git_bash_root, &manifest.version);
    Ok(register_bundled_git_bash_root(target_dir))
}

#[cfg(windows)]
fn validate_manifest(manifest: &MinGitManifest) -> Result<(), String> {
    let valid_version = !manifest.version.is_empty()
        && manifest.version.len() <= 64
        && manifest.version.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if !valid_version {
        return Err(format!("invalid MinGit version in manifest: {}", manifest.version));
    }
    let valid_archive = !manifest.archive.is_empty()
        && manifest.archive.len() <= 128
        && !manifest.archive.contains(['/', '\\', ':', '\0'])
        && manifest.archive != "."
        && manifest.archive != "..";
    if !valid_archive {
        return Err(format!("invalid MinGit archive name in manifest: {}", manifest.archive));
    }
    let valid_sha = manifest.sha256.len() == 64 && manifest.sha256.bytes().all(|b| b.is_ascii_hexdigit());
    if !valid_sha {
        return Err("invalid MinGit sha256 in manifest".into());
    }
    Ok(())
}

#[cfg(windows)]
fn is_ready_installation(dir: &Path, expected_sha256: &str) -> bool {
    let marker = dir.join(".ready");
    let Ok(recorded) = fs::read_to_string(marker) else { return false; };
    recorded.trim().eq_ignore_ascii_case(expected_sha256) && has_shell_binary(dir)
}

#[cfg(windows)]
fn has_shell_binary(root: &Path) -> bool {
    root.join("bin").join("bash.exe").is_file()
        || root.join("usr").join("bin").join("bash.exe").is_file()
        || root.join("usr").join("bin").join("sh.exe").is_file()
}

/// MinGit ships GNU Bash as `usr\bin\sh.exe` without a `bash.exe` copy.
/// Creating `usr\bin\bash.exe` ensures `argv[0]` invokes full Bash mode rather than POSIX-restricted `sh` mode.
#[cfg(windows)]
fn ensure_bash_alias(root: &Path) -> Result<(), String> {
    let usr_bin = root.join("usr").join("bin");
    let bash_exe = usr_bin.join("bash.exe");
    if bash_exe.is_file() {
        return Ok(());
    }
    let sh_exe = usr_bin.join("sh.exe");
    let Ok(meta) = fs::metadata(&sh_exe) else { return Ok(()); };
    if !meta.is_file() || meta.len() < MIN_GNU_BASH_BYTES {
        return Ok(());
    }
    if fs::hard_link(&sh_exe, &bash_exe).is_err() {
        fs::copy(&sh_exe, &bash_exe)
            .map_err(|e| format!("failed to materialize usr/bin/bash.exe from sh.exe: {e}"))?;
    }
    Ok(())
}

#[cfg(windows)]
fn verify_sha256(path: &Path, expected_hex: &str) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| format!("failed to open bundled MinGit archive: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("failed to read bundled MinGit archive: {e}"))?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut actual = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut actual, "{b:02x}");
    }
    if !actual.eq_ignore_ascii_case(expected_hex) {
        return Err(format!("bundled MinGit archive SHA256 mismatch (expected {expected_hex}, got {actual})"));
    }
    Ok(())
}

#[cfg(windows)]
fn extract_zip(archive_path: &Path, destination: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let sys_root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let tar_exe = sys_root.join("System32").join("tar.exe");
    if tar_exe.is_file() {
        let output = Command::new(&tar_exe)
            .args(["-xf"])
            .arg(archive_path)
            .arg("-C")
            .arg(destination)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        if let Ok(out) = output {
            if out.status.success() {
                return Ok(());
            }
        }
    }

    let ps_exe = sys_root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    let script = "Expand-Archive -LiteralPath $env:CLINAVAT_ARCHIVE_PATH -DestinationPath $env:CLINAVAT_STAGE_DIR -Force";
    let mut utf16 = Vec::with_capacity(script.len() * 2);
    for u in script.encode_utf16() {
        utf16.extend_from_slice(&u.to_le_bytes());
    }
    let encoded = BASE64_STANDARD.encode(&utf16);
    let output = Command::new(if ps_exe.is_file() { ps_exe.as_os_str() } else { std::ffi::OsStr::new("powershell.exe") })
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .env("CLINAVAT_ARCHIVE_PATH", archive_path)
        .env("CLINAVAT_STAGE_DIR", destination)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("failed to spawn extractor for MinGit archive: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("failed to extract bundled MinGit archive: {}", stderr.trim()));
    }
    Ok(())
}

#[cfg(windows)]
fn cleanup_old_versions(git_bash_root: &Path, keep_version: &str) {
    let Ok(entries) = fs::read_dir(git_bash_root) else { return; };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == keep_version {
            continue;
        }
        let _ = fs::remove_dir_all(entry.path());
    }
}
