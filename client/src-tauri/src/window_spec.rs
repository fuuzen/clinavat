use tauri::Url;

const SETTINGS_TABS: &[&str] = &[
  "account",
  "custom-api",
  "mcp",
  "usage",
  "conversation",
  "roster",
  "archived",
  "appearance",
  "system",
];

const INSPECTOR_TABS: &[&str] = &["files", "changes", "terminal"];

const ADMIN_TABS: &[&str] = &[
  "overview",
  "site",
  "host",
  "gateway",
  "workspaces",
  "connections",
  "users",
  "slots",
  "usage",
  "questions",
  "mcp",
];

#[derive(Debug, Clone)]
pub struct WindowSpec {
  pub key: String,
  pub label: String,
  pub title: String,
  pub width: f64,
  pub height: f64,
  pub min_width: f64,
  pub min_height: f64,
}

/// Returns true when the URL explicitly targets the detached multi-window query protocol.
pub fn has_window_param(url: &Url) -> bool {
  url.query_pairs().any(|(key, _)| key == "window")
}

/// Parses and validates a same-origin detached window URL against the strict `?window=` allowlist.
pub fn parse_window_request(url: &Url) -> Option<WindowSpec> {
  let mut kind_param: Option<String> = None;
  let mut project_id: Option<String> = None;
  let mut project_name: Option<String> = None;
  let mut session_id: Option<String> = None;
  let mut title_param: Option<String> = None;
  let mut file_path: Option<String> = None;
  let mut tab: Option<String> = None;
  let mut line_invalid = false;

  for (k, v) in url.query_pairs() {
    match k.as_ref() {
      "window" => kind_param = Some(v.into_owned()),
      "projectId" => project_id = Some(v.into_owned()),
      "projectName" => project_name = Some(v.into_owned()),
      "sessionId" => session_id = Some(v.into_owned()),
      "title" => title_param = Some(v.into_owned()),
      "path" => file_path = Some(v.into_owned()),
      "tab" => tab = Some(v.into_owned()),
      "line" | "endLine" => {
        if !is_valid_line_param(v.as_ref()) {
          line_invalid = true;
        }
      }
      _ => {}
    }
  }

  match kind_param.as_deref()? {
    "settings" => {
      if let Some(ref value) = tab {
        let trimmed = value.trim();
        if !trimmed.is_empty() && !SETTINGS_TABS.contains(&trimmed) {
          return None;
        }
      }
      Some(WindowSpec {
        key: "settings".into(),
        label: "win-settings".into(),
        title: "工作台设置 — Clinavat".into(),
        width: 980.0,
        height: 680.0,
        min_width: 680.0,
        min_height: 500.0,
      })
    }
    "admin" => {
      if let Some(ref value) = tab {
        let trimmed = value.trim();
        if !trimmed.is_empty() && !ADMIN_TABS.contains(&trimmed) {
          return None;
        }
      }
      Some(WindowSpec {
        key: "admin".into(),
        label: "win-admin".into(),
        title: "管理面板 — Clinavat".into(),
        width: 1200.0,
        height: 780.0,
        min_width: 720.0,
        min_height: 520.0,
      })
    }
    "memory" => {
      let pid = clean_param(project_id.as_deref(), 128)?;
      let key = format!("memory:{pid}");
      let title = clean_param(project_name.as_deref(), 120)
        .map(|name| format!("项目记忆 · {name}"))
        .unwrap_or_else(|| "项目记忆 — Clinavat".into());
      Some(WindowSpec {
        label: format!("win-mem-{:016x}", fnv1a_64(&key)),
        key,
        title,
        width: 880.0,
        height: 660.0,
        min_width: 560.0,
        min_height: 440.0,
      })
    }
    "preview" => {
      if line_invalid {
        return None;
      }
      let pid = clean_param(project_id.as_deref(), 128)?;
      let path = clean_param(file_path.as_deref(), 1024)?;
      // Keep dedup key independent of `line`/`endLine` so jumping to another line reuses the same preview window.
      let key = format!("preview:{pid}:{path}");
      let name = path.rsplit('/').next().filter(|segment| !segment.is_empty()).unwrap_or(&path);
      Some(WindowSpec {
        label: format!("win-prv-{:016x}", fnv1a_64(&key)),
        key,
        title: format!("{name} — 文件预览"),
        width: 1120.0,
        height: 760.0,
        min_width: 560.0,
        min_height: 440.0,
      })
    }
    "session" => {
      let sid = clean_param(session_id.as_deref(), 128)?;
      if let Some(ref raw_pid) = project_id {
        if !raw_pid.trim().is_empty() {
          clean_param(Some(raw_pid.as_str()), 128)?;
        }
      }
      let key = format!("session:{sid}");
      let title = clean_param(title_param.as_deref(), 160)
        .map(|name| format!("{name} — Clinavat"))
        .unwrap_or_else(|| "对话 — Clinavat".into());
      Some(WindowSpec {
        label: format!("win-ses-{:016x}", fnv1a_64(&key)),
        key,
        title,
        width: 1120.0,
        height: 780.0,
        min_width: 520.0,
        min_height: 480.0,
      })
    }
    "inspector" => {
      let pid = clean_param(project_id.as_deref(), 128)?;
      if let Some(ref value) = tab {
        let trimmed = value.trim();
        if !trimmed.is_empty() && !INSPECTOR_TABS.contains(&trimmed) {
          return None;
        }
      }
      let key = format!("inspector:{pid}");
      let title = clean_param(project_name.as_deref(), 120)
        .map(|name| format!("工作区 · {name}"))
        .unwrap_or_else(|| "工作区 — Clinavat".into());
      Some(WindowSpec {
        label: format!("win-ins-{:016x}", fnv1a_64(&key)),
        key,
        title,
        width: 920.0,
        height: 720.0,
        min_width: 420.0,
        min_height: 440.0,
      })
    }
    _ => None,
  }
}

/// Best-effort logical key used to deliver an immediate `ok: false` ack when `?window=` validation fails.
pub fn rejection_key(url: &Url) -> String {
  let mut kind = String::new();
  let mut pid = String::new();
  let mut sid = String::new();
  let mut path = String::new();
  for (k, v) in url.query_pairs() {
    match k.as_ref() {
      "window" => kind = v.trim().to_string(),
      "projectId" => pid = v.trim().to_string(),
      "sessionId" => sid = v.trim().to_string(),
      "path" => path = v.trim().to_string(),
      _ => {}
    }
  }
  match kind.as_str() {
    "settings" => "settings".into(),
    "admin" => "admin".into(),
    "memory" => format!("memory:{pid}"),
    "preview" => format!("preview:{pid}:{path}"),
    "session" => format!("session:{sid}"),
    "inspector" => format!("inspector:{pid}"),
    _ => kind,
  }
}

fn clean_param(raw: Option<&str>, max_bytes: usize) -> Option<String> {
  let trimmed = raw?.trim();
  if trimmed.is_empty() || trimmed.len() > max_bytes || trimmed.chars().any(|ch| ch.is_control()) {
    return None;
  }
  Some(trimmed.to_string())
}

fn is_valid_line_param(raw: &str) -> bool {
  let trimmed = raw.trim();
  if trimmed.is_empty() || trimmed.len() > 16 || !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
    return false;
  }
  trimmed.parse::<u64>().is_ok_and(|line| line >= 1)
}

fn fnv1a_64(input: &str) -> u64 {
  let mut hash: u64 = 0xcbf29ce484222325;
  for byte in input.as_bytes() {
    hash ^= u64::from(*byte);
    hash = hash.wrapping_mul(0x100000001b3);
  }
  hash
}
