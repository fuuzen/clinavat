mod daemon_bridge;
mod daemon_store;
mod downloads;
mod hub;
#[cfg(target_os = "macos")]
mod menu;
mod navigation;
mod preferences;
#[cfg(desktop)]
mod tray;
#[cfg(desktop)]
mod window_spec;
#[cfg(desktop)]
mod windows;
#[cfg(desktop)]
mod zoom;

#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

pub(crate) const MAIN_WINDOW: &str = "main";

#[cfg(desktop)]
#[derive(Default)]
pub(crate) struct AppQuitState(AtomicBool);

#[cfg(desktop)]
impl AppQuitState {
  pub fn is_quitting(&self) -> bool {
    self.0.load(Ordering::Acquire)
  }

  pub fn set_quitting(&self, quitting: bool) {
    self.0.store(quitting, Ordering::Release);
  }
}

#[cfg(desktop)]
pub(crate) fn request_quit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
  if let Some(quit_state) = app.try_state::<AppQuitState>() {
    quit_state.set_quitting(true);
  }
  app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let builder = tauri::Builder::default();

  // Register single-instance first on desktop so secondary launches exit immediately after focusing the active instance.
  #[cfg(desktop)]
  let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
    windows::restore_from_tray(app);
  }));

  let builder = builder
    // Hub pages have no IPC access, so links go through the navigation policy rather than this plugin's script.
    .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
    .manage(downloads::Downloads::default());

  #[cfg(desktop)]
  let builder = builder
    .manage(AppQuitState::default())
    .manage(preferences::DesktopPreferencesState::default())
    .manage(windows::WindowManager::default())
    .manage(zoom::ZoomState::default())
    .on_menu_event(|app, event| {
      let id = event.id().as_ref();
      if id.starts_with("tray:") {
        tray::handle_menu_event(app, id);
      } else if id.starts_with("menu:") {
        #[cfg(target_os = "macos")]
        menu::handle_menu_event(app, id);
      }
    })
    .on_window_event(|window, event| {
      #[cfg(target_os = "macos")]
      match event {
        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
          windows::complete_pending_fullscreen_hide(window);
        }
        tauri::WindowEvent::Destroyed => {
          windows::clear_pending_fullscreen_hide_for(window.app_handle(), window.label());
        }
        _ => {}
      }
      if window.label() != MAIN_WINDOW {
        return;
      }
      match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
          let app = window.app_handle();
          let quitting = app.try_state::<AppQuitState>().is_some_and(|state| state.is_quitting());
          if !quitting && preferences::close_to_tray(app) && tray::is_available(app) {
            api.prevent_close();
            windows::hide_all_to_tray(app);
          } else {
            windows::close_all_children_now(app);
          }
        }
        tauri::WindowEvent::Destroyed => {
          windows::close_all_children_now(window.app_handle());
        }
        _ => {}
      }
    });

  let app = builder
    .invoke_handler(tauri::generate_handler![
      hub::normalize_hub_url,
      hub::open_hub,
      hub::close_hub,
      daemon_bridge::daemon_status,
      daemon_bridge::set_hub_daemon_enabled,
      daemon_bridge::reconnect_hub_daemon,
      daemon_bridge::disconnect_hub,
      daemon_bridge::disconnect_all,
      daemon_bridge::sync_known_hubs,
      daemon_bridge::confirm_host_fingerprint,
      daemon_bridge::reject_host_fingerprint,
      preferences::get_desktop_preferences,
      preferences::set_close_to_tray,
    ])
    .setup(|app| {
      let handle = app.handle();
      #[cfg(target_os = "windows")]
      if let (Ok(resource_dir), Ok(local_data_dir)) = (app.path().resource_dir(), app.path().app_local_data_dir()) {
        if let Err(err) = clinavat_daemon::bundled_shell::prepare_bundled_git_bash(&resource_dir, &local_data_dir.join("runtime")) {
          eprintln!("warning: failed to prepare bundled Git Bash runtime: {err}");
        }
      }
      #[cfg(desktop)]
      {
        preferences::init(handle);
        zoom::init(handle);
      }
      let bridge = daemon_bridge::DaemonBridge::new();
      #[cfg(desktop)]
      bridge.attach_app(handle.clone());
      app.manage(bridge);
      app.manage(hub::HubState::new(navigation::home_url(handle)));

      let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .use_https_scheme(true)
        // The Hub uploads files through HTML5 drag and drop, which the native handler would swallow.
        .disable_drag_drop_handler()
        .initialization_script(navigation::client_script(handle))
        .on_navigation(navigation::policy(handle.clone()))
        .on_download(downloads::handle);
      #[cfg(desktop)]
      let builder = builder
        .title(app.package_info().name.clone())
        .inner_size(1280.0, 820.0)
        .min_inner_size(420.0, 560.0)
        .on_new_window(navigation::new_window(handle.clone(), MAIN_WINDOW.to_string()))
        .on_page_load(zoom::handle_page_load);
      let _main_window = builder.build()?;
      #[cfg(desktop)]
      zoom::apply_initial_zoom(&_main_window);
      #[cfg(target_os = "macos")]
      menu::install(app)?;
      #[cfg(desktop)]
      tray::install(app);
      #[cfg(not(any(target_os = "android", target_os = "ios")))]
      {
        let start_handle = handle.clone();
        tauri::async_runtime::spawn(async move {
          start_handle.state::<daemon_bridge::DaemonBridge>().start_enabled();
        });
      }
      Ok(())
    })
    .build(tauri::generate_context!())
    .expect("failed to build the Clinavat client");

  app.run(|_handle, _event| {
    #[cfg(desktop)]
    match _event {
      tauri::RunEvent::ExitRequested { .. } => {
        // Exit is not prevented here; mark quitting so any subsequent CloseRequested is allowed through.
        if let Some(quit_state) = _handle.try_state::<AppQuitState>() {
          quit_state.set_quitting(true);
        }
      }
      #[cfg(target_os = "macos")]
      tauri::RunEvent::Reopen { .. } => {
        windows::restore_from_tray(_handle);
      }
      tauri::RunEvent::Exit => {
        windows::close_all_children_now(_handle);
        if let Some(bridge) = _handle.try_state::<daemon_bridge::DaemonBridge>() {
          bridge.stop_all();
        }
      }
      _ => {}
    }
  });
}
