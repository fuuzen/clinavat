use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
#[cfg(not(target_os = "macos"))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
use tauri::tray::TrayIconBuilder;
use tauri::{App, AppHandle, Manager, Runtime};

use crate::daemon_bridge::DaemonBridge;
use crate::daemon_store::DaemonBridgeSnapshot;
use crate::{hub, preferences, windows};

const TRAY_ID: &str = "clinavat-tray";

const SHOW: &str = "tray:show";
const STATUS: &str = "tray:status";
const SWITCH_HUB: &str = "tray:switch-hub";
const CLOSE_TO_TRAY: &str = "tray:close-to-tray";
const QUIT: &str = "tray:quit";

struct TrayItems<R: Runtime> {
  status: MenuItem<R>,
  close_to_tray: CheckMenuItem<R>,
}

pub struct TrayState<R: Runtime> {
  available: AtomicBool,
  items: Mutex<Option<TrayItems<R>>>,
}

impl<R: Runtime> Default for TrayState<R> {
  fn default() -> Self {
    Self { available: AtomicBool::new(false), items: Mutex::new(None) }
  }
}

impl<R: Runtime> TrayState<R> {
  pub fn is_available(&self) -> bool {
    self.available.load(Ordering::Acquire)
  }
}

/// Installs the desktop system tray icon and menu without failing startup if the desktop environment lacks tray support.
pub fn install<R: Runtime>(app: &App<R>) {
  let state = TrayState::<R>::default();
  match build_tray(app) {
    Ok(items) => {
      state.available.store(true, Ordering::Release);
      if let Ok(mut guard) = state.items.lock() {
        *guard = Some(items);
      }
      app.manage(state);
      refresh_daemon_status(app.handle());
    }
    Err(err) => {
      eprintln!("warning: failed to initialize system tray (falling back to normal window close): {err}");
      app.manage(state);
    }
  }
}

fn build_tray<R: Runtime>(app: &App<R>) -> tauri::Result<TrayItems<R>> {
  let show = MenuItem::with_id(app, SHOW, "显示窗口", true, None::<&str>)?;
  let status = MenuItem::with_id(app, STATUS, "本机守护进程：未启用", false, None::<&str>)?;
  let switch_hub = MenuItem::with_id(app, SWITCH_HUB, "切换 Hub…", true, None::<&str>)?;
  let sep_top = PredefinedMenuItem::separator(app)?;
  let close_to_tray = CheckMenuItem::with_id(
    app,
    CLOSE_TO_TRAY,
    "关闭窗口时最小化到托盘",
    true,
    preferences::close_to_tray(app.handle()),
    None::<&str>,
  )?;
  let sep_bottom = PredefinedMenuItem::separator(app)?;
  let quit = MenuItem::with_id(app, QUIT, "退出 Clinavat", true, None::<&str>)?;

  let menu = Menu::with_items(
    app,
    &[&show, &status, &switch_hub, &sep_top, &close_to_tray, &sep_bottom, &quit],
  )?;

  // Menu item events are intentionally routed only through the single app-level `on_menu_event` handler
  // to avoid Tauri 2 double-dispatching between `App::on_menu_event` and `TrayIconBuilder::on_menu_event`.
  let builder = TrayIconBuilder::with_id(TRAY_ID).tooltip("Clinavat").menu(&menu);

  #[cfg(target_os = "macos")]
  let builder = builder
    .icon(tauri::include_image!("icons/tray-template.png"))
    .icon_as_template(true)
    .show_menu_on_left_click(true);

  #[cfg(not(target_os = "macos"))]
  let builder = builder
    .icon(tauri::include_image!("icons/32x32.png"))
    .show_menu_on_left_click(false)
    .on_tray_icon_event(|tray, event| match event {
      TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. }
      | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } => {
        windows::restore_from_tray(tray.app_handle());
      }
      _ => {}
    });

  let _tray = builder.build(app)?;
  Ok(TrayItems { status, close_to_tray })
}

pub fn is_available<R: Runtime>(app: &AppHandle<R>) -> bool {
  app.try_state::<TrayState<R>>().is_some_and(|state| state.is_available())
}

pub fn sync_close_to_tray<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
  let Some(state) = app.try_state::<TrayState<R>>() else { return };
  let item = state.items.lock().ok().and_then(|guard| guard.as_ref().map(|items| items.close_to_tray.clone()));
  if let Some(item) = item {
    let _ = item.set_checked(enabled);
  }
}

pub fn refresh_daemon_status<R: Runtime>(app: &AppHandle<R>) {
  let Some(state) = app.try_state::<TrayState<R>>() else { return };
  if !state.is_available() {
    return;
  }
  let Some(bridge) = app.try_state::<DaemonBridge>() else { return };
  let summary = summarize_daemon_status(&bridge.snapshot());
  let status_item = state.items.lock().ok().and_then(|guard| guard.as_ref().map(|items| items.status.clone()));
  if let Some(item) = status_item {
    let _ = item.set_text(&summary.menu_text);
    let _ = item.set_enabled(summary.clickable);
  }
  if let Some(tray) = app.tray_by_id(TRAY_ID) {
    let _ = tray.set_tooltip(Some(&summary.tooltip));
  }
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
  match id {
    SHOW => windows::restore_from_tray(app),
    STATUS => {
      windows::restore_from_tray(app);
      hub::return_home(app);
    }
    SWITCH_HUB => {
      windows::restore_from_tray(app);
      hub::return_home(app);
    }
    CLOSE_TO_TRAY => preferences::toggle_close_to_tray_async(app),
    QUIT => crate::request_quit(app),
    _ => {}
  }
}

struct DaemonStatusSummary {
  menu_text: String,
  clickable: bool,
  tooltip: String,
}

fn summarize_daemon_status(snapshot: &DaemonBridgeSnapshot) -> DaemonStatusSummary {
  if snapshot.init_error.is_some() {
    let menu_text = "本机守护进程：初始化失败".to_string();
    return DaemonStatusSummary { tooltip: format!("Clinavat — {menu_text}"), menu_text, clickable: false };
  }

  let awaiting = snapshot.hubs.iter().filter(|hub| hub.status == "awaiting_fingerprint").count();
  if awaiting > 0 {
    let menu_text = if awaiting == 1 {
      "待确认主机指纹（点击查看）".to_string()
    } else {
      format!("待确认主机指纹（{awaiting} 个，点击查看）")
    };
    return DaemonStatusSummary { tooltip: format!("Clinavat — {menu_text}"), menu_text, clickable: true };
  }

  let enabled_hubs: Vec<_> = snapshot.hubs.iter().filter(|hub| hub.enabled).collect();
  if enabled_hubs.is_empty() {
    let menu_text = "本机守护进程：未启用".to_string();
    return DaemonStatusSummary { tooltip: format!("Clinavat — {menu_text}"), menu_text, clickable: false };
  }

  let total = enabled_hubs.len();
  let connected = enabled_hubs.iter().filter(|hub| hub.status == "connected").count();
  let connecting = enabled_hubs
    .iter()
    .filter(|hub| matches!(hub.status.as_str(), "bootstrapping" | "connecting" | "reconnecting"))
    .count();
  let unregistered = enabled_hubs.iter().filter(|hub| hub.status == "unregistered").count();
  let errored = enabled_hubs
    .iter()
    .filter(|hub| matches!(hub.status.as_str(), "error" | "suspended" | "maintenance"))
    .count();

  let menu_text = if connected > 0 {
    format!("本机守护进程：已连接 {connected}/{total}")
  } else if connecting > 0 {
    "本机守护进程：连接中…".to_string()
  } else if unregistered == total {
    "本机守护进程：等待 Hub 启用".to_string()
  } else if errored > 0 {
    "本机守护进程：连接异常".to_string()
  } else {
    "本机守护进程：未连接".to_string()
  };

  DaemonStatusSummary { tooltip: format!("Clinavat — {menu_text}"), menu_text, clickable: false }
}
