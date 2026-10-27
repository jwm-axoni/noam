//! Folders outside the app's own storage on iPhone and iPad.
//!
//! iOS has no folder dialog a plain path can come out of: a folder in iCloud
//! Drive (or another app's "On My iPhone" folder) is reachable only through
//! the system document picker, and only for as long as the app holds a
//! security-scoped grant for it. The Swift half (`ios/`) shows that picker,
//! saves a bookmark for every folder picked, and on each launch resolves the
//! bookmarks and re-opens access before the webview loads, so the rest of the
//! app reads and writes those folders with ordinary paths.
//!
//! Every other platform has a real folder dialog (`tauri-plugin-dialog`) and
//! no sandbox to cross, so the commands there pick nothing and report nothing.

use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{Builder, TauriPlugin},
    AppHandle, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_folder_access);

/// A folder the picker returned. `external` is false for a folder inside the
/// app's own Documents, which needs no saved grant.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedFolder {
    pub path: String,
    pub name: String,
    pub external: bool,
}

/// A saved folder whose path changed since it was picked (moved, renamed, or
/// its app reinstalled into a new container).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedFolder {
    pub from: String,
    pub to: String,
}

#[cfg(target_os = "ios")]
struct Native<R: Runtime>(tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "ios")]
fn native<R: Runtime>(app: &AppHandle<R>) -> Result<tauri::plugin::PluginHandle<R>, String> {
    use tauri::Manager;
    app.try_state::<Native<R>>()
        .map(|n| n.0.clone())
        .ok_or_else(|| "folder access is not ready".to_string())
}

#[derive(Deserialize)]
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
struct PickResponse {
    folder: Option<PickedFolder>,
}

#[derive(Deserialize)]
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
struct MovedResponse {
    moved: Vec<MovedFolder>,
}

#[tauri::command]
async fn pick_folder<R: Runtime>(app: AppHandle<R>) -> Result<Option<PickedFolder>, String> {
    #[cfg(target_os = "ios")]
    {
        let handle = native(&app)?;
        // The picker waits on the person, so keep it off the async workers.
        return tauri::async_runtime::spawn_blocking(move || {
            handle
                .run_mobile_plugin::<PickResponse>("pickFolder", ())
                .map(|r| r.folder)
                .map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, PickResponse { folder: None });
        Ok(None)
    }
}

#[tauri::command]
async fn moved_folders<R: Runtime>(app: AppHandle<R>) -> Result<Vec<MovedFolder>, String> {
    #[cfg(target_os = "ios")]
    {
        return native(&app)?
            .run_mobile_plugin::<MovedResponse>("movedFolders", ())
            .map(|r| r.moved)
            .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, MovedResponse { moved: Vec::new() });
        Ok(Vec::new())
    }
}

#[derive(Serialize)]
struct ForgetArgs {
    path: String,
}

#[tauri::command]
async fn forget_folder<R: Runtime>(app: AppHandle<R>, path: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        return native(&app)?
            .run_mobile_plugin::<serde_json::Value>("forgetFolder", ForgetArgs { path })
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, ForgetArgs { path });
        Ok(())
    }
}

#[derive(Serialize)]
struct DownloadArgs {
    path: String,
}

/// Ask iCloud to download what it offloaded from an opened vault folder.
#[tauri::command]
async fn download_folder<R: Runtime>(app: AppHandle<R>, path: String) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    {
        return native(&app)?
            .run_mobile_plugin::<serde_json::Value>("downloadFolder", DownloadArgs { path })
            .map(|_| ())
            .map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = (app, DownloadArgs { path });
        Ok(())
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("folder-access")
        .invoke_handler(tauri::generate_handler![pick_folder, moved_folders, forget_folder, download_folder])
        .setup(|_app, _api| {
            #[cfg(target_os = "ios")]
            {
                use tauri::Manager;
                let handle = _api.register_ios_plugin(init_plugin_folder_access)?;
                _app.manage(Native(handle));
            }
            Ok(())
        })
        .build()
}
