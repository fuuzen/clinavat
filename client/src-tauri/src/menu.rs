use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{App, Runtime};

use crate::zoom::{self, ZoomAction, ZoomSource};
use crate::{hub, windows};

const SWITCH_HUB: &str = "switch-hub";
const RELOAD: &str = "reload";
const ZOOM_IN: &str = "zoom-in";
const ZOOM_OUT: &str = "zoom-out";
const ZOOM_RESET: &str = "zoom-reset";

/// Installs the macOS top menu bar (carrying WKWebView's Edit shortcuts plus Hub/zoom actions).
/// Windows and Linux intentionally omit native menu bars so the main window has no extra bar below its title bar.
pub fn install<R: Runtime>(app: &App<R>) -> tauri::Result<()> {
  let switch_hub = MenuItem::with_id(app, SWITCH_HUB, "切换 Hub…", true, None::<&str>)?;
  let reload = MenuItem::with_id(app, RELOAD, "重新加载", true, Some("Cmd+R"))?;
  let separator = PredefinedMenuItem::separator(app)?;
  let zoom_in = MenuItem::with_id(app, ZOOM_IN, "放大", true, Some("Cmd+Equal"))?;
  let zoom_out = MenuItem::with_id(app, ZOOM_OUT, "缩小", true, Some("Cmd+Minus"))?;
  let zoom_reset = MenuItem::with_id(app, ZOOM_RESET, "实际大小", true, Some("Cmd+0"))?;
  let hub_menu = Submenu::with_items(app, "Hub", true, &[&switch_hub, &reload, &separator, &zoom_in, &zoom_out, &zoom_reset])?;
  // The default menu carries the Edit items that WKWebView needs for copy and paste shortcuts.
  let menu = Menu::default(app.handle())?;
  menu.insert(&hub_menu, 1)?;
  app.set_menu(menu)?;
  app.on_menu_event(|app, event| match event.id().as_ref() {
    SWITCH_HUB => hub::return_home(app),
    RELOAD => {
      if let Some(window) = windows::focused_or_main(app) {
        let _ = window.reload();
      }
    }
    ZOOM_IN => zoom::apply(app, ZoomAction::In, ZoomSource::Menu),
    ZOOM_OUT => zoom::apply(app, ZoomAction::Out, ZoomSource::Menu),
    ZOOM_RESET => zoom::apply(app, ZoomAction::Reset, ZoomSource::Menu),
    _ => {}
  });
  Ok(())
}
