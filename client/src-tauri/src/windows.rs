use std::collections::HashSet;
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::hub::HubState;
pub use crate::window_spec::has_window_param;
use crate::window_spec::{parse_window_request, rejection_key};
use crate::{downloads, navigation, zoom, MAIN_WINDOW};

/// Caps concurrent detached Hub windows to prevent runaway popup creation from a remote page.
const MAX_CHILD_WINDOWS: usize = 16;

#[derive(Default)]
struct ManagerState {
  in_flight: HashSet<String>,
  hub_epoch: u64,
  hidden_children: Vec<String>,
  hidden_to_tray: bool,
  #[cfg(target_os = "macos")]
  pending_fullscreen_hide: HashSet<String>,
}

#[derive(Default)]
pub struct WindowManager {
  state: Mutex<ManagerState>,
}

enum ReserveOutcome {
  Reserved(u64),
  AlreadyOpening,
  LimitReached,
}

impl WindowManager {
  fn reserve(&self, label: &str, live_children: &HashSet<String>) -> ReserveOutcome {
    let Ok(mut guard) = self.state.lock() else {
      return ReserveOutcome::LimitReached;
    };
    if guard.in_flight.contains(label) {
      return ReserveOutcome::AlreadyOpening;
    }
    let pending_new = guard.in_flight.iter().filter(|item| !live_children.contains(*item)).count();
    if live_children.len() + pending_new >= MAX_CHILD_WINDOWS {
      return ReserveOutcome::LimitReached;
    }
    guard.in_flight.insert(label.to_string());
    ReserveOutcome::Reserved(guard.hub_epoch)
  }

  fn finish_open(&self, label: &str) -> u64 {
    if let Ok(mut guard) = self.state.lock() {
      guard.in_flight.remove(label);
      return guard.hub_epoch;
    }
    0
  }

  fn record_hidden_children(&self, labels: Vec<String>) {
    if let Ok(mut guard) = self.state.lock() {
      if guard.hidden_to_tray {
        for label in labels {
          if !guard.hidden_children.contains(&label) {
            guard.hidden_children.push(label);
          }
        }
      } else {
        guard.hidden_children = labels;
        guard.hidden_to_tray = true;
      }
    }
  }

  fn note_hidden_child(&self, label: String) {
    if let Ok(mut guard) = self.state.lock() {
      if guard.hidden_to_tray && !guard.hidden_children.contains(&label) {
        guard.hidden_children.push(label);
      }
    }
  }

  fn take_hidden_children(&self) -> Vec<String> {
    if let Ok(mut guard) = self.state.lock() {
      guard.hidden_to_tray = false;
      return std::mem::take(&mut guard.hidden_children);
    }
    Vec::new()
  }

  fn is_hidden_to_tray(&self) -> bool {
    self.state.lock().map(|guard| guard.hidden_to_tray).unwrap_or(false)
  }

  fn reset_for_hub_change(&self) {
    if let Ok(mut guard) = self.state.lock() {
      guard.hub_epoch = guard.hub_epoch.wrapping_add(1);
      guard.hidden_children.clear();
      guard.hidden_to_tray = false;
      #[cfg(target_os = "macos")]
      guard.pending_fullscreen_hide.clear();
    }
  }

  #[cfg(target_os = "macos")]
  fn mark_pending_fullscreen_hide(&self, label: &str) -> bool {
    self
      .state
      .lock()
      .map(|mut guard| guard.pending_fullscreen_hide.insert(label.to_string()))
      .unwrap_or(false)
  }

  #[cfg(target_os = "macos")]
  fn is_pending_fullscreen_hide(&self, label: &str) -> bool {
    self
      .state
      .lock()
      .map(|guard| guard.pending_fullscreen_hide.contains(label))
      .unwrap_or(false)
  }

  #[cfg(target_os = "macos")]
  fn take_pending_fullscreen_hide(&self, label: &str) -> bool {
    self
      .state
      .lock()
      .map(|mut guard| guard.pending_fullscreen_hide.remove(label))
      .unwrap_or(false)
  }

  #[cfg(target_os = "macos")]
  fn clear_pending_fullscreen_hide(&self) {
    if let Ok(mut guard) = self.state.lock() {
      guard.pending_fullscreen_hide.clear();
    }
  }
}

struct InFlightGuard<R: Runtime> {
  app: AppHandle<R>,
  label: String,
  released: bool,
}

impl<R: Runtime> InFlightGuard<R> {
  fn release(mut self) -> u64 {
    self.released = true;
    self.app.try_state::<WindowManager>().map(|m| m.finish_open(&self.label)).unwrap_or(0)
  }
}

impl<R: Runtime> Drop for InFlightGuard<R> {
  fn drop(&mut self) {
    if !self.released {
      if let Some(manager) = self.app.try_state::<WindowManager>() {
        let _ = manager.finish_open(&self.label);
      }
    }
  }
}

/// Validates and asynchronously opens or focuses a detached Hub window.
/// Always called from `on_new_window` before returning `NewWindowResponse::Deny` to avoid WebView2 deadlocks.
pub fn open_if_allowed<R: Runtime>(app: &AppHandle<R>, source_label: &str, url: &Url, expected_hub: &Url) {
  let app = app.clone();
  let source = source_label.to_string();
  let url = url.clone();
  let expected_hub = expected_hub.clone();

  let Some(spec) = parse_window_request(&url) else {
    let key = rejection_key(&url);
    tauri::async_runtime::spawn(async move {
      notify_window_ack(&app, &source, &key, false);
    });
    return;
  };

  tauri::async_runtime::spawn(async move {
    let still_trusted = app
      .try_state::<HubState>()
      .and_then(|state| state.current())
      .is_some_and(|current| navigation::same_origin(&current, &expected_hub) && navigation::same_origin(&url, &current));
    if !still_trusted {
      notify_window_ack(&app, &source, &spec.key, false);
      return;
    }

    if let Some(existing) = app.get_webview_window(&spec.label) {
      let _ = existing.unminimize();
      let _ = existing.show();
      let _ = existing.set_focus();
      notify_window_ack(&app, &source, &spec.key, true);
      return;
    }

    let Some(manager) = app.try_state::<WindowManager>() else {
      notify_window_ack(&app, &source, &spec.key, false);
      return;
    };

    let live_children: HashSet<String> = app
      .webview_windows()
      .keys()
      .filter(|label| label.as_str() != MAIN_WINDOW)
      .cloned()
      .collect();

    let reserved_epoch = match manager.reserve(&spec.label, &live_children) {
      ReserveOutcome::Reserved(epoch) => epoch,
      ReserveOutcome::AlreadyOpening => {
        notify_window_ack(&app, &source, &spec.key, true);
        return;
      }
      ReserveOutcome::LimitReached => {
        notify_window_ack(&app, &source, &spec.key, false);
        return;
      }
    };
    let guard = InFlightGuard { app: app.clone(), label: spec.label.clone(), released: false };

    // Acknowledge immediately once preflight & reservation succeed so slow WebView creation never triggers modal fallback.
    notify_window_ack(&app, &source, &spec.key, true);

    let built = WebviewWindowBuilder::new(&app, &spec.label, WebviewUrl::External(url))
      .title(&spec.title)
      .inner_size(spec.width, spec.height)
      .min_inner_size(spec.min_width, spec.min_height)
      .disable_drag_drop_handler()
      .initialization_script(navigation::child_client_script(&app))
      .on_navigation(navigation::child_policy(app.clone(), spec.label.clone()))
      .on_download(downloads::handle)
      .on_new_window(navigation::new_window(app.clone(), spec.label.clone()))
      .on_page_load(zoom::handle_page_load)
      .build();

    let current_epoch = guard.release();
    let hub_unchanged = app
      .try_state::<HubState>()
      .and_then(|state| state.current())
      .is_some_and(|current| navigation::same_origin(&current, &expected_hub));
    let main_alive = app.get_webview_window(MAIN_WINDOW).is_some();

    match built {
      Ok(window) => {
        if current_epoch != reserved_epoch || !hub_unchanged || !main_alive {
          let _ = window.destroy();
        } else {
          zoom::apply_initial_zoom(&window);
          if manager.is_hidden_to_tray() {
            let _ = window.hide();
            manager.note_hidden_child(spec.label.clone());
          } else {
            let _ = window.set_focus();
          }
        }
      }
      Err(err) => {
        eprintln!("failed to build detached window {}: {err}", spec.label);
        notify_window_ack(&app, &source, &spec.key, false);
      }
    }
  });
}

fn notify_window_ack<R: Runtime>(app: &AppHandle<R>, source_label: &str, key: &str, ok: bool) {
  let Some(source) = app.get_webview_window(source_label) else { return };
  let Ok(serialized_key) = serde_json::to_string(key) else { return };
  let ok_literal = if ok { "true" } else { "false" };
  let script = format!(
    "window.dispatchEvent(new CustomEvent('clinavat:window-ack', {{ detail: {{ key: {serialized_key}, ok: {ok_literal} }} }}));"
  );
  let _ = source.eval(&script);
}

/// Closes and destroys a single detached child window; `"main"` is never closed through this hook.
pub fn close_window<R: Runtime>(app: &AppHandle<R>, label: &str) {
  if label == MAIN_WINDOW {
    return;
  }
  let app = app.clone();
  let label = label.to_string();
  tauri::async_runtime::spawn(async move {
    if let Some(window) = app.get_webview_window(&label) {
      let _ = window.destroy();
    }
  });
}

/// Brings the main workbench window out of minimization and focuses it.
pub fn focus_main<R: Runtime>(app: &AppHandle<R>) {
  #[cfg(target_os = "macos")]
  clear_pending_fullscreen_hide_for(app, MAIN_WINDOW);
  let app = app.clone();
  tauri::async_runtime::spawn(async move {
    if let Some(main) = app.get_webview_window(MAIN_WINDOW) {
      let _ = main.unminimize();
      let _ = main.show();
      let _ = main.set_focus();
    }
  });
}

/// Hides a single window to the tray. On macOS, native fullscreen windows must exit their fullscreen
/// Space before `orderOut:` (`hide`), otherwise macOS leaves the user stranded on a black Space.
fn hide_window_to_tray<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>) {
  #[cfg(target_os = "macos")]
  if matches!(window.is_fullscreen(), Ok(true)) {
    let label = window.label().to_string();
    let newly_pending = app
      .try_state::<WindowManager>()
      .is_some_and(|manager| manager.mark_pending_fullscreen_hide(&label));
    let _ = window.set_fullscreen(false);
    if newly_pending {
      let app = app.clone();
      tauri::async_runtime::spawn_blocking(move || {
        // Fallback in case macOS completes the fullscreen exit without emitting Resized/Moved.
        for _ in 0..30 {
          std::thread::sleep(Duration::from_millis(100));
          let Some(manager) = app.try_state::<WindowManager>() else { return };
          if !manager.is_pending_fullscreen_hide(&label) {
            return;
          }
          if !manager.is_hidden_to_tray() {
            let _ = manager.take_pending_fullscreen_hide(&label);
            return;
          }
          let Some(target) = app.get_webview_window(&label) else {
            let _ = manager.take_pending_fullscreen_hide(&label);
            return;
          };
          if matches!(target.is_fullscreen(), Ok(false)) {
            if manager.take_pending_fullscreen_hide(&label) && manager.is_hidden_to_tray() {
              let _ = target.hide();
            }
            return;
          }
        }
        if let Some(manager) = app.try_state::<WindowManager>() {
          let _ = manager.take_pending_fullscreen_hide(&label);
        }
      });
    }
    return;
  }
  #[cfg(not(target_os = "macos"))]
  let _ = app;
  let _ = window.hide();
}

/// Completes a deferred tray hide once macOS finishes exiting native fullscreen for `window`.
#[cfg(target_os = "macos")]
pub fn complete_pending_fullscreen_hide<R: Runtime>(window: &tauri::Window<R>) {
  let app = window.app_handle();
  let Some(manager) = app.try_state::<WindowManager>() else { return };
  if !manager.is_pending_fullscreen_hide(window.label()) {
    return;
  }
  if matches!(window.is_fullscreen(), Ok(false)) {
    if manager.take_pending_fullscreen_hide(window.label()) && manager.is_hidden_to_tray() {
      let _ = window.hide();
    }
  }
}

#[cfg(target_os = "macos")]
pub fn clear_pending_fullscreen_hide_for<R: Runtime>(app: &AppHandle<R>, label: &str) {
  if let Some(manager) = app.try_state::<WindowManager>() {
    let _ = manager.take_pending_fullscreen_hide(label);
  }
}

/// Hides all currently visible detached child windows and the main window to the tray without destroying them.
pub fn hide_all_to_tray<R: Runtime>(app: &AppHandle<R>) {
  let visible_children: Vec<(String, WebviewWindow<R>)> = app
    .webview_windows()
    .into_iter()
    .filter(|(label, window)| label != MAIN_WINDOW && matches!(window.is_visible(), Ok(true)))
    .collect();
  let labels: Vec<String> = visible_children.iter().map(|(label, _)| label.clone()).collect();
  if let Some(manager) = app.try_state::<WindowManager>() {
    manager.record_hidden_children(labels);
  }
  for (_, child) in visible_children {
    hide_window_to_tray(app, &child);
  }
  if let Some(main) = app.get_webview_window(MAIN_WINDOW) {
    hide_window_to_tray(app, &main);
  }
}

/// Restores the main window and any detached child windows that were hidden alongside it.
pub fn restore_from_tray<R: Runtime>(app: &AppHandle<R>) {
  let hidden_children = app
    .try_state::<WindowManager>()
    .map(|manager| {
      #[cfg(target_os = "macos")]
      manager.clear_pending_fullscreen_hide();
      manager.take_hidden_children()
    })
    .unwrap_or_default();
  if let Some(main) = app.get_webview_window(MAIN_WINDOW) {
    let _ = main.unminimize();
    let _ = main.show();
    let _ = main.set_focus();
  }
  for label in hidden_children {
    if let Some(child) = app.get_webview_window(&label) {
      let _ = child.unminimize();
      let _ = child.show();
    }
  }
}

/// Returns true when the main window is hidden in the tray or currently not visible.
pub fn is_main_hidden<R: Runtime>(app: &AppHandle<R>) -> bool {
  let hidden_flag = app
    .try_state::<WindowManager>()
    .is_some_and(|manager| manager.is_hidden_to_tray());
  if hidden_flag {
    return true;
  }
  app
    .get_webview_window(MAIN_WINDOW)
    .is_some_and(|window| matches!(window.is_visible(), Ok(false)))
}

/// Bumps the Hub epoch and clears tray-hide bookkeeping before destroying all non-main child windows.
pub fn close_all_children_now<R: Runtime>(app: &AppHandle<R>) {
  if let Some(manager) = app.try_state::<WindowManager>() {
    manager.reset_for_hub_change();
  }
  let children: Vec<WebviewWindow<R>> = app
    .webview_windows()
    .into_iter()
    .filter_map(|(label, window)| (label != MAIN_WINDOW).then_some(window))
    .collect();
  for window in children {
    let _ = window.destroy();
  }
}

/// Returns whichever webview window currently has focus, falling back to `"main"`.
#[cfg(target_os = "macos")]
pub fn focused_or_main<R: Runtime>(app: &AppHandle<R>) -> Option<WebviewWindow<R>> {
  let windows = app.webview_windows();
  if let Some(focused) = windows.values().find(|window| window.is_focused().unwrap_or(false)) {
    return Some(focused.clone());
  }
  windows.get(MAIN_WINDOW).cloned()
}
