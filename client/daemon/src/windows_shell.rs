#![cfg(windows)]

use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};

use crate::shell::{find_bash_in_git_root, resolved_from_git_root, ResolvedShell};

pub(crate) fn is_wsl_or_system_bash(path: &Path) -> bool {
    let lower = path.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    lower.contains("\\windows\\system32\\")
        || lower.contains("\\windows\\syswow64\\")
        || lower.contains("\\windows\\sysnative\\")
        || lower.contains("\\windowsapps\\")
}

pub(crate) fn find_system_git_bash() -> Option<ResolvedShell> {
    for root in registry_git_install_paths() {
        if let Some(bash) = find_bash_in_git_root(&root) {
            return Some(resolved_from_git_root(&root, bash));
        }
    }
    for root in standard_git_install_roots() {
        if let Some(bash) = find_bash_in_git_root(&root) {
            return Some(resolved_from_git_root(&root, bash));
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let git_exe = dir.join("git.exe");
            if git_exe.is_file() {
                for ancestor in [dir.parent(), dir.parent().and_then(|p| p.parent())].into_iter().flatten() {
                    if let Some(bash) = find_bash_in_git_root(ancestor) {
                        return Some(resolved_from_git_root(ancestor, bash));
                    }
                }
            }
        }
        for dir in std::env::split_paths(&path_var) {
            let bash_exe = dir.join("bash.exe");
            if bash_exe.is_file() && !is_wsl_or_system_bash(&bash_exe) {
                let has_msys = dir.join("msys-2.0.dll").is_file()
                    || dir.parent().is_some_and(|p| p.join("usr").join("bin").join("msys-2.0.dll").is_file());
                if has_msys {
                    let root = if dir.file_name().is_some_and(|n| n.eq_ignore_ascii_case("bin"))
                        && dir.parent().and_then(|p| p.file_name()).is_some_and(|n| n.eq_ignore_ascii_case("usr"))
                    {
                        dir.parent().and_then(|p| p.parent()).unwrap_or(&dir)
                    } else {
                        dir.parent().unwrap_or(&dir)
                    };
                    return Some(resolved_from_git_root(root, bash_exe));
                }
            }
        }
    }
    None
}

fn standard_git_install_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(var) {
            roots.push(PathBuf::from(base).join("Git"));
        }
    }
    if let Some(local_app) = std::env::var_os("LOCALAPPDATA") {
        roots.push(PathBuf::from(local_app).join("Programs").join("Git"));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        roots.push(PathBuf::from(profile).join("scoop").join("apps").join("git").join("current"));
    }
    if let Some(choco) = std::env::var_os("ChocolateyInstall") {
        roots.push(PathBuf::from(choco).join("lib").join("git").join("tools"));
    }
    roots
}

fn registry_git_install_paths() -> Vec<PathBuf> {
    const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
    const HKEY_LOCAL_MACHINE: isize = 0x8000_0002u32 as i32 as isize;
    let queries = [
        (HKEY_LOCAL_MACHINE, "SOFTWARE\\GitForWindows"),
        (HKEY_CURRENT_USER, "SOFTWARE\\GitForWindows"),
        (HKEY_LOCAL_MACHINE, "SOFTWARE\\WOW6432Node\\GitForWindows"),
    ];
    let mut out = Vec::new();
    for (hive, subkey) in queries {
        if let Some(val) = read_registry_string(hive, subkey, "InstallPath") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                out.push(PathBuf::from(trimmed));
            }
        }
    }
    out
}

fn read_registry_string(hive: isize, subkey: &str, value_name: &str) -> Option<String> {
    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut u8,
            pcb_data: *mut u32,
        ) -> i32;
    }

    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const RRF_RT_REG_EXPAND_SZ: u32 = 0x0000_0004;
    const ERROR_SUCCESS: i32 = 0;

    let sub: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let val: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
    let mut byte_len: u32 = 0;
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    let status = unsafe {
        RegGetValueW(hive, sub.as_ptr(), val.as_ptr(), flags, std::ptr::null_mut(), std::ptr::null_mut(), &mut byte_len)
    };
    if status != ERROR_SUCCESS || byte_len < 2 || byte_len > 16 * 1024 {
        return None;
    }
    let mut buf = vec![0u16; (byte_len as usize).div_ceil(2)];
    let status = unsafe {
        RegGetValueW(hive, sub.as_ptr(), val.as_ptr(), flags, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut byte_len)
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(OsString::from_wide(&buf[..len]).to_string_lossy().into_owned())
}

pub(crate) fn decode_windows_codepage(raw: &[u8], code_page: u32) -> Option<String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }

    const MB_ERR_INVALID_CHARS: u32 = 0x0000_0008;
    if raw.is_empty() {
        return Some(String::new());
    }
    let Ok(len) = i32::try_from(raw.len()) else { return None; };
    let wide_len = unsafe {
        MultiByteToWideChar(code_page, MB_ERR_INVALID_CHARS, raw.as_ptr(), len, std::ptr::null_mut(), 0)
    };
    if wide_len <= 0 {
        return None;
    }
    let mut wide = vec![0u16; wide_len as usize];
    let written = unsafe {
        MultiByteToWideChar(code_page, MB_ERR_INVALID_CHARS, raw.as_ptr(), len, wide.as_mut_ptr(), wide_len)
    };
    if written <= 0 {
        return None;
    }
    Some(String::from_utf16_lossy(&wide[..written as usize]))
}
