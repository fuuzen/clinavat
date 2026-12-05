use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{App, AppHandle, Manager, Runtime};

use crate::zoom::{self, ZoomAction, ZoomSource};
use crate::{hub, preferences, windows};

const SWITCH_HUB: &str = "menu:switch-hub";
const RELOAD: &str = "menu:reload";
const ZOOM_IN: &str = "menu:zoom-in";
const ZOOM_OUT: &str = "menu:zoom-out";
const ZOOM_RESET: &str = "menu:zoom-reset";
const CLOSE_TO_TRAY: &str = "menu:close-to-tray";

pub struct MenuState<R: Runtime> {
  close_to_tray: CheckMenuItem<R>,
}

/// Installs the macOS top menu bar (carrying WKWebView's Edit shortcuts plus Hub/zoom actions).
/// Windows and Linux intentionally omit native menu bars so the main window has no extra bar below its title bar.
pub fn install<R: Runtime>(app: &App<R>) -> tauri::Result<()> {
  let switch_hub = MenuItem::with_id(app, SWITCH_HUB, "切换 Hub…", true, None::<&str>)?;
  let reload = MenuItem::with_id(app, RELOAD, "重新加载", true, Some("Cmd+R"))?;
  let sep_zoom = PredefinedMenuItem::separator(app)?;
  let zoom_in = MenuItem::with_id(app, ZOOM_IN, "放大", true, Some("Cmd+Equal"))?;
  let zoom_out = MenuItem::with_id(app, ZOOM_OUT, "缩小", true, Some("Cmd+Minus"))?;
  let zoom_reset = MenuItem::with_id(app, ZOOM_RESET, "实际大小", true, Some("Cmd+0"))?;
  let sep_prefs = PredefinedMenuItem::separator(app)?;
  let close_to_tray = CheckMenuItem::with_id(
    app,
    CLOSE_TO_TRAY,
    "关闭窗口时最小化到托盘",
    true,
    preferences::close_to_tray(app.handle()),
    None::<&str>,
  )?;
  let hub_menu = Submenu::with_items(
    app,
    "Hub",
    true,
    &[&switch_hub, &reload, &sep_zoom, &zoom_in, &zoom_out, &zoom_reset, &sep_prefs, &close_to_tray],
  )?;
  // The default menu carries the Edit items that WKWebView needs for copy and paste shortcuts.
  let menu = Menu::default(app.handle())?;
  menu.insert(&hub_menu, 1)?;
  app.set_menu(menu)?;
  app.manage(MenuState { close_to_tray });
  Ok(())
}

pub fn sync_close_to_tray<R: Runtime>(app: &AppHandle<R>, enabled: bool) {
  if let Some(state) = app.try_state::<MenuState<R>>() {
    let _ = state.close_to_tray.set_checked(enabled);
  }
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
  match id {
    SWITCH_HUB => {
      windows::restore_from_tray(app);
      hub::return_home(app);
    }
    RELOAD => {
      if let Some(window) = windows::focused_or_main(app) {
        let _ = window.reload();
      }
    }
    ZOOM_IN => zoom::apply(app, ZoomAction::In, ZoomSource::Menu),
    ZOOM_OUT => zoom::apply(app, ZoomAction::Out, ZoomSource::Menu),
    ZOOM_RESET => zoom::apply(app, ZoomAction::Reset, ZoomSource::Menu),
    CLOSE_TO_TRAY => preferences::toggle_close_to_tray_async(app),
    _ => {}
  }
}
