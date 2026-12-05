use serde::Serialize;
use tauri::{AppHandle, Runtime};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPreferences {
  pub supported: bool,
  pub close_to_tray: bool,
}

#[cfg(desktop)]
mod desktop {
  use std::path::PathBuf;
  use std::sync::atomic::{AtomicBool, Ordering};
  use std::sync::Mutex;

  use clinavat_daemon::private_io::{read_existing_private_string, write_private_file};
  use serde::{Deserialize, Serialize};
  use tauri::{AppHandle, Manager, Runtime};

  use super::DesktopPreferences;
  use crate::hub::HubState;
  use crate::{navigation, MAIN_WINDOW};

  const PREFERENCES_FILE_NAME: &str = "preferences.json";

  #[derive(Debug, Clone, Serialize, Deserialize)]
  #[serde(rename_all = "camelCase")]
  struct PersistedPreferences {
    #[serde(default = "default_close_to_tray")]
    close_to_tray: bool,
  }

  fn default_close_to_tray() -> bool {
    true
  }

  pub struct DesktopPreferencesState {
    close_to_tray: AtomicBool,
    store_path: Mutex<Option<PathBuf>>,
    write_lock: Mutex<()>,
  }

  impl Default for DesktopPreferencesState {
    fn default() -> Self {
      Self {
        close_to_tray: AtomicBool::new(default_close_to_tray()),
        store_path: Mutex::new(None),
        write_lock: Mutex::new(()),
      }
    }
  }

  impl DesktopPreferencesState {
    pub fn close_to_tray(&self) -> bool {
      self.close_to_tray.load(Ordering::Acquire)
    }

    fn init(&self, path: Option<PathBuf>) {
      let loaded = path.as_ref().and_then(|file| load_persisted(file));
      if let Ok(mut guard) = self.store_path.lock() {
        *guard = path;
      }
      if let Some(prefs) = loaded {
        self.close_to_tray.store(prefs.close_to_tray, Ordering::Release);
      }
    }

    fn store_path(&self) -> Option<PathBuf> {
      self.store_path.lock().ok().and_then(|guard| guard.clone())
    }
  }

  fn load_persisted(path: &PathBuf) -> Option<PersistedPreferences> {
    let raw = match read_existing_private_string(path, PREFERENCES_FILE_NAME) {
      Ok(Some(text)) => text,
      Ok(None) => return None,
      Err(err) => {
        eprintln!("warning: failed to read desktop preferences {}: {err}", path.display());
        return None;
      }
    };
    if raw.trim().is_empty() {
      return None;
    }
    match serde_json::from_str::<PersistedPreferences>(&raw) {
      Ok(parsed) => Some(parsed),
      Err(err) => {
        eprintln!("warning: failed to parse desktop preferences {}: {err}", path.display());
        None
      }
    }
  }

  fn persist_preferences(path: Option<&PathBuf>, prefs: &PersistedPreferences) -> Result<(), String> {
    let Some(path) = path else { return Ok(()) };
    let bytes = serde_json::to_vec_pretty(prefs).map_err(|err| format!("序列化桌面偏好失败: {err}"))?;
    write_private_file(path, &bytes).map_err(|err| format!("保存桌面偏好失败: {err}"))
  }

  pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<DesktopPreferencesState>() else { return };
    let path = app.path().app_local_data_dir().ok().map(|dir| dir.join(PREFERENCES_FILE_NAME));
    state.init(path);
  }

  pub fn close_to_tray<R: Runtime>(app: &AppHandle<R>) -> bool {
    app
      .try_state::<DesktopPreferencesState>()
      .map(|state| state.close_to_tray())
      .unwrap_or(true)
  }

  pub fn snapshot<R: Runtime>(app: &AppHandle<R>) -> DesktopPreferences {
    DesktopPreferences { supported: true, close_to_tray: close_to_tray(app) }
  }

  pub fn set_close_to_tray<R: Runtime>(app: &AppHandle<R>, enabled: bool) -> Result<DesktopPreferences, String> {
    apply_close_to_tray(app, Some(enabled))
  }

  pub fn toggle_close_to_tray_async<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
      if let Err(err) = apply_close_to_tray(&app, None) {
        eprintln!("warning: failed to toggle close_to_tray: {err}");
      }
    });
  }

  fn apply_close_to_tray<R: Runtime>(app: &AppHandle<R>, target: Option<bool>) -> Result<DesktopPreferences, String> {
    let Some(state) = app.try_state::<DesktopPreferencesState>() else {
      return Err("桌面偏好状态未初始化".into());
    };
    let _guard = state.write_lock.lock().map_err(|_| "桌面偏好状态锁异常".to_string())?;
    let current = state.close_to_tray();
    let next = target.unwrap_or(!current);
    let path = state.store_path();
    if let Err(err) = persist_preferences(path.as_ref(), &PersistedPreferences { close_to_tray: next }) {
      // Revert any native CheckMenuItem auto-toggle when persistence fails.
      sync_native_check_items(app, current);
      return Err(err);
    }
    state.close_to_tray.store(next, Ordering::Release);
    drop(_guard);

    sync_native_check_items(app, next);
    sync_local_hub_list(app, next);
    Ok(DesktopPreferences { supported: true, close_to_tray: next })
  }

  fn sync_native_check_items<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    crate::tray::sync_close_to_tray(app, enabled);
    #[cfg(target_os = "macos")]
    crate::menu::sync_close_to_tray(app, enabled);
  }

  /// Dispatches live preference updates strictly when the main window is on the bundled local Hub list page.
  fn sync_local_hub_list<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
    let Some(hub_state) = app.try_state::<HubState>() else { return };
    if hub_state.current().is_some() {
      return;
    }
    let Some(main) = app.get_webview_window(MAIN_WINDOW) else { return };
    let is_home = main.url().ok().is_some_and(|url| navigation::same_origin(&url, hub_state.home()));
    if !is_home {
      return;
    }
    let enabled_literal = if enabled { "true" } else { "false" };
    let script = format!(
      "window.dispatchEvent(new CustomEvent('clinavat:preferences', {{ detail: {{ supported: true, closeToTray: {enabled_literal} }} }}));"
    );
    let _ = main.eval(&script);
  }
}

#[cfg(desktop)]
pub use desktop::{close_to_tray, init, toggle_close_to_tray_async, DesktopPreferencesState};

#[tauri::command]
pub fn get_desktop_preferences<R: Runtime>(app: AppHandle<R>) -> DesktopPreferences {
  #[cfg(desktop)]
  {
    desktop::snapshot(&app)
  }
  #[cfg(mobile)]
  {
    let _ = app;
    DesktopPreferences { supported: false, close_to_tray: false }
  }
}

#[tauri::command]
pub async fn set_close_to_tray<R: Runtime>(app: AppHandle<R>, enabled: bool) -> Result<DesktopPreferences, String> {
  #[cfg(desktop)]
  {
    tauri::async_runtime::spawn_blocking(move || desktop::set_close_to_tray(&app, enabled))
      .await
      .map_err(|err| format!("保存桌面偏好任务异常: {err}"))?
  }
  #[cfg(mobile)]
  {
    let _ = (app, enabled);
    Ok(DesktopPreferences { supported: false, close_to_tray: false })
  }
}
