use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
#[cfg(target_os = "macos")]
use std::time::Instant;

use clinavat_daemon::private_io::write_private_file;
use tauri::webview::{PageLoadEvent, PageLoadPayload};
use tauri::{AppHandle, Manager, Runtime, Url, WebviewWindow};

pub const MIN_ZOOM: f64 = 0.5;
pub const MAX_ZOOM: f64 = 2.0;
pub const ZOOM_STEP: f64 = 0.1;

/// Sentinel hosts intercepted in `on_new_window` so zoom actions never trigger a top-level navigation.
pub const ZOOM_IN_HOST: &str = "zoom-in.clinavat.invalid";
pub const ZOOM_OUT_HOST: &str = "zoom-out.clinavat.invalid";
pub const ZOOM_RESET_HOST: &str = "zoom-reset.clinavat.invalid";
pub const ZOOM_SET_HOST: &str = "zoom-set.clinavat.invalid";

const ZOOM_FILE_NAME: &str = "zoom-level.txt";
/// Deduplication window when both a native macOS menu accelerator and webview keydown fire for one keypress.
#[cfg(target_os = "macos")]
const ZOOM_DEDUP_WINDOW: Duration = Duration::from_millis(80);
/// Brief yield used only by the legacy `on_navigation` fallback so `SetZoomFactor` never races a cancelled navigation.
const LEGACY_NAV_DEFER: Duration = Duration::from_millis(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoomSource {
  #[cfg(target_os = "macos")]
  Menu,
  Script,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ZoomAction {
  In,
  Out,
  Reset,
  Set(f64),
}

struct ZoomInner {
  level: f64,
  #[cfg(target_os = "macos")]
  last: Option<(ZoomSource, ZoomAction, Instant)>,
}

impl Default for ZoomInner {
  fn default() -> Self {
    Self {
      level: 1.0,
      #[cfg(target_os = "macos")]
      last: None,
    }
  }
}

#[derive(Default)]
pub struct ZoomState {
  inner: Mutex<ZoomInner>,
  store_path: Mutex<Option<PathBuf>>,
}

impl ZoomState {
  fn init(&self, path: Option<PathBuf>) {
    let loaded = path.as_ref().and_then(|file| load_persisted_zoom(file));
    if let Ok(mut guard) = self.store_path.lock() {
      *guard = path;
    }
    if let Some(level) = loaded {
      if let Ok(mut guard) = self.inner.lock() {
        guard.level = level;
      }
    }
  }

  fn current(&self) -> f64 {
    self.inner.lock().map(|guard| guard.level).unwrap_or(1.0)
  }

  fn store_path(&self) -> Option<PathBuf> {
    self.store_path.lock().ok().and_then(|guard| guard.clone())
  }

  fn compute_next(&self, action: ZoomAction, _source: ZoomSource) -> Option<(f64, bool)> {
    let Ok(mut guard) = self.inner.lock() else { return None };
    #[cfg(target_os = "macos")]
    let now = Instant::now();
    #[cfg(target_os = "macos")]
    if let Some((prev_source, prev_action, prev_at)) = guard.last {
      if prev_source != _source && prev_action == action && now.duration_since(prev_at) < ZOOM_DEDUP_WINDOW {
        return None;
      }
    }
    let next = match action {
      ZoomAction::In => round_zoom(guard.level + ZOOM_STEP),
      ZoomAction::Out => round_zoom(guard.level - ZOOM_STEP),
      ZoomAction::Reset => 1.0,
      ZoomAction::Set(target) => round_zoom(target),
    };
    let clamped = next.clamp(MIN_ZOOM, MAX_ZOOM);
    let changed = (clamped - guard.level).abs() >= 0.005;
    guard.level = clamped;
    #[cfg(target_os = "macos")]
    {
      guard.last = Some((_source, action, now));
    }
    Some((clamped, changed))
  }
}

fn round_zoom(value: f64) -> f64 {
  (value * 100.0).round() / 100.0
}

fn load_persisted_zoom(path: &PathBuf) -> Option<f64> {
  let raw = fs::read_to_string(path).ok()?;
  let parsed = raw.trim().parse::<f64>().ok()?;
  if !parsed.is_finite() {
    return None;
  }
  Some(round_zoom(parsed.clamp(MIN_ZOOM, MAX_ZOOM)))
}

fn persist_zoom(path: Option<PathBuf>, level: f64) {
  let Some(path) = path else { return };
  if let Some(parent) = path.parent() {
    if let Err(err) = fs::create_dir_all(parent) {
      eprintln!("warning: failed to create zoom config dir {}: {err}", parent.display());
      return;
    }
  }
  let payload = format!("{level:.2}\n");
  if let Err(err) = write_private_file(&path, payload.as_bytes()) {
    eprintln!("warning: failed to persist zoom level {}: {err}", path.display());
  }
}

/// Initializes persisted zoom preference from the app local data directory.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
  let Some(state) = app.try_state::<ZoomState>() else { return };
  let path = app.path().app_local_data_dir().ok().map(|dir| dir.join(ZOOM_FILE_NAME));
  state.init(path);
}

pub fn current_zoom<R: Runtime>(app: &AppHandle<R>) -> f64 {
  app.try_state::<ZoomState>().map(|state| state.current()).unwrap_or(1.0)
}

/// Returns the zoom metadata object embedded into frozen `window.__CLINAVAT_CLIENT__`.
pub fn client_zoom_config() -> serde_json::Value {
  serde_json::json!({
    "min": MIN_ZOOM,
    "max": MAX_ZOOM,
    "step": ZOOM_STEP,
    "inUrl": format!("https://{ZOOM_IN_HOST}/"),
    "outUrl": format!("https://{ZOOM_OUT_HOST}/"),
    "resetUrl": format!("https://{ZOOM_RESET_HOST}/"),
    "setUrl": format!("https://{ZOOM_SET_HOST}/"),
  })
}

/// Parses desktop zoom sentinel URLs (`zoom-in`, `zoom-out`, `zoom-reset`, `zoom-set?level=...`).
pub fn parse_sentinel_url(url: &Url) -> Option<ZoomAction> {
  match url.host_str()? {
    ZOOM_IN_HOST => Some(ZoomAction::In),
    ZOOM_OUT_HOST => Some(ZoomAction::Out),
    ZOOM_RESET_HOST => Some(ZoomAction::Reset),
    ZOOM_SET_HOST => {
      let raw = url.query_pairs().find_map(|(k, v)| (k == "level").then_some(v))?;
      let parsed = raw.trim().parse::<f64>().ok()?;
      if !parsed.is_finite() {
        return None;
      }
      Some(ZoomAction::Set(round_zoom(parsed.clamp(MIN_ZOOM, MAX_ZOOM))))
    }
    _ => None,
  }
}

/// Applies the persisted zoom level to a freshly built window when non-default.
pub fn apply_initial_zoom<R: Runtime>(window: &WebviewWindow<R>) {
  let level = current_zoom(window.app_handle());
  if (level - 1.0).abs() >= f64::EPSILON {
    if let Err(err) = window.set_zoom(level) {
      eprintln!("warning: failed to apply initial zoom on {}: {err}", window.label());
    }
  }
}

/// Re-applies zoom and syncs live state into the page once each document finishes loading.
pub fn handle_page_load<R: Runtime>(window: WebviewWindow<R>, payload: PageLoadPayload<'_>) {
  if payload.event() != PageLoadEvent::Finished {
    return;
  }
  let app = window.app_handle().clone();
  let label = window.label().to_string();
  let level = current_zoom(&app);
  // Runs asynchronously off the WebView callback stack to avoid WebView2 COM re-entrancy.
  tauri::async_runtime::spawn(async move {
    let Some(target) = app.get_webview_window(&label) else { return };
    if (level - 1.0).abs() >= f64::EPSILON {
      let _ = target.set_zoom(level);
    }
    sync_window_zoom_state(&target, level);
  });
}

/// Updates global zoom across all open desktop windows and broadcasts live zoom state to each webview.
pub fn apply<R: Runtime>(app: &AppHandle<R>, action: ZoomAction, source: ZoomSource) {
  apply_with_delay(app, action, source, None);
}

/// Legacy `on_navigation` fallback: waits briefly for WebView2 to finish cancelling `NavigationStarting`.
pub fn apply_deferred<R: Runtime>(app: &AppHandle<R>, action: ZoomAction, source: ZoomSource) {
  apply_with_delay(app, action, source, Some(LEGACY_NAV_DEFER));
}

fn apply_with_delay<R: Runtime>(
  app: &AppHandle<R>,
  action: ZoomAction,
  source: ZoomSource,
  delay: Option<Duration>,
) {
  let Some(state) = app.try_state::<ZoomState>() else { return };
  let Some((_next, changed)) = state.compute_next(action, source) else { return };
  let store_path = changed.then(|| state.store_path()).flatten();
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    if let Some(wait) = delay {
      let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(wait)).await;
    }
    // Re-read the latest level so overlapping rapid zoom steps never apply out of order.
    let level = current_zoom(&app);
    for window in app.webview_windows().values() {
      if let Err(err) = window.set_zoom(level) {
        eprintln!("warning: failed to set zoom on {}: {err}", window.label());
      }
      sync_window_zoom_state(window, level);
    }
    if changed {
      let latest = current_zoom(&app);
      let _ = tauri::async_runtime::spawn_blocking(move || persist_zoom(store_path, latest)).await;
    }
  });
}

fn sync_window_zoom_state<R: Runtime>(window: &WebviewWindow<R>, level: f64) {
  let script = format!(
    "(() => {{ window.__CLINAVAT_ZOOM__ = {level:.2}; \
     window.dispatchEvent(new CustomEvent('clinavat:zoom', {{ detail: {{ level: {level:.2} }} }})); }})();"
  );
  let _ = window.eval(&script);
}
