use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use devchat_core::types::NetworkInterfaceCandidate;
use devchat_crypto::dpapi::is_dpapi_active;
use devchat_net::{
    enumerate_lan_interfaces, selected_lan_interface, validate_inbound_udp_frame, LanMeshHandle,
    DEVCHAT_LAN_UDP_PORT, MAX_UDP_PACKET_BYTES,
};
use devchat_store::{FtsSearchHit, LocalStore, MAX_FTS_SEARCH_LIMIT};
use serde::Serialize;
use tauri::{Emitter, State};
use tokio::sync::RwLock;

const MAX_WORKSPACE_JSON_BYTES: usize = 16 * 1024 * 1024;
const MAX_IDENTIFIER_BYTES: usize = 128;
const MAX_AUTHOR_NAME_BYTES: usize = 128;
const MAX_FTS_BODY_BYTES: usize = 64 * 1024;
const MAX_SEARCH_QUERY_BYTES: usize = 256;

struct AppState {
    store: Mutex<Result<LocalStore, String>>,
    db_path: PathBuf,
    lan_mesh: Arc<RwLock<Option<LanMeshHandle>>>,
    lan_mesh_error: Arc<RwLock<Option<String>>>,
}

fn with_store<T>(
    state: &State<'_, AppState>,
    op: impl FnOnce(&LocalStore) -> Result<T, devchat_store::StoreError>,
) -> Result<T, String> {
    let guard = state
        .store
        .lock()
        .map_err(|_| "Local store lock error.".to_string())?;
    let store = guard.as_ref().map_err(|err| err.clone())?;
    op(store).map_err(|e| e.to_string())
}

fn redacted_db_filename(db_path: &Path) -> String {
    db_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("devchat.db")
        .to_string()
}

fn validate_identifier(raw: &str, label: &str) -> Result<(), String> {
    if raw.is_empty() || raw.len() > MAX_IDENTIFIER_BYTES {
        return Err(format!("{label} length is out of bounds."));
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err(format!("{label} contains forbidden control characters."));
    }
    Ok(())
}

fn validate_author_name(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw.len() > MAX_AUTHOR_NAME_BYTES {
        return Err("Author display name length is out of bounds.".to_string());
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err("Author display name contains forbidden control characters.".to_string());
    }
    Ok(())
}

fn validate_fts_body(raw: &str) -> Result<(), String> {
    if raw.len() > MAX_FTS_BODY_BYTES {
        return Err("Message body exceeds the FTS index size limit.".to_string());
    }
    if raw.contains('\0') {
        return Err("Message body contains forbidden NUL byte.".to_string());
    }
    Ok(())
}

fn validate_search_query(raw: &str) -> Result<(), String> {
    if raw.len() > MAX_SEARCH_QUERY_BYTES {
        return Err("Search query exceeds maximum length.".to_string());
    }
    if raw.chars().any(|c| c.is_control() && c != ' ') {
        return Err("Search query contains forbidden control characters.".to_string());
    }
    Ok(())
}

fn validate_workspace_payload(workspace_json: &str) -> Result<(), String> {
    if workspace_json.is_empty() || workspace_json.len() > MAX_WORKSPACE_JSON_BYTES {
        return Err("Workspace payload size is out of bounds.".to_string());
    }
    let trimmed = workspace_json.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return Err("Workspace payload must be a JSON object.".to_string());
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|_| "Workspace payload is not valid JSON.".to_string())?;
    if !parsed.is_object() {
        return Err("Workspace payload must deserialize to a JSON object.".to_string());
    }
    Ok(())
}

fn validate_outbound_lan_json(packet_json: &str) -> Result<String, String> {
    let bytes = packet_json.as_bytes();
    if bytes.len() > MAX_UDP_PACKET_BYTES {
        return Err(format!(
            "packet exceeds maximum UDP datagram limit ({} bytes)",
            bytes.len()
        ));
    }
    validate_inbound_udp_frame(bytes)
        .ok_or_else(|| "LAN packet must be a valid JSON object with a packet type.".to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    platform: String,
    rust_backend: bool,
    dpapi_enabled: bool,
    db_path: String,
    lan_ip: Option<String>,
    udp_port: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct IncomingLanEvent {
    packet_json: String,
    source_addr: String,
}

fn default_db_path() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("DevChat").join("devchat.db")
}

fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tauri::command]
async fn get_runtime_info(state: State<'_, AppState>) -> Result<RuntimeInfo, String> {
    let chosen = selected_lan_interface();
    let port = {
        let guard = state.lan_mesh.read().await;
        guard
            .as_ref()
            .map(|h| h.local_addr.port())
            .unwrap_or(DEVCHAT_LAN_UDP_PORT)
    };

    Ok(RuntimeInfo {
        platform: std::env::consts::OS.to_string(),
        rust_backend: true,
        dpapi_enabled: is_dpapi_active(),
        db_path: redacted_db_filename(&state.db_path),
        lan_ip: chosen.map(|c| c.ipv4),
        udp_port: port,
    })
}

#[tauri::command]
fn list_windows_adapters() -> Vec<NetworkInterfaceCandidate> {
    enumerate_lan_interfaces()
}

#[tauri::command]
fn load_workspace(state: State<'_, AppState>) -> Result<Option<String>, String> {
    with_store(&state, |store| store.load_workspace_json())
}

#[tauri::command]
fn save_workspace(state: State<'_, AppState>, workspace_json: String) -> Result<(), String> {
    validate_workspace_payload(&workspace_json)?;
    with_store(&state, |store| {
        store.save_workspace_json(&workspace_json, unix_now_ms())
    })
}

#[tauri::command]
fn clear_workspace(state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state
        .store
        .lock()
        .map_err(|_| "Local store lock error.".to_string())?;
    match guard.as_ref() {
        Ok(store) => store.clear_workspace().map_err(|e| e.to_string()),
        Err(_) => {
            if state.db_path.exists() {
                std::fs::remove_file(&state.db_path).map_err(|e| e.to_string())?;
            }
            let reopened = LocalStore::open(&state.db_path).map_err(|e| e.to_string())?;
            *guard = Ok(reopened);
            Ok(())
        }
    }
}

#[tauri::command]
fn index_message_fts(
    state: State<'_, AppState>,
    message_id: String,
    room_id: String,
    author_name: String,
    body: String,
) -> Result<(), String> {
    validate_identifier(&message_id, "Message ID")?;
    validate_identifier(&room_id, "Room ID")?;
    validate_author_name(&author_name)?;
    validate_fts_body(&body)?;
    with_store(&state, |store| {
        store.index_message(&message_id, &room_id, &author_name, &body)
    })
}

#[tauri::command]
fn search_room_fts(
    state: State<'_, AppState>,
    room_id: String,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<FtsSearchHit>, String> {
    validate_identifier(&room_id, "Room ID")?;
    validate_search_query(&query)?;
    let bounded_limit = limit.unwrap_or(50).clamp(1, MAX_FTS_SEARCH_LIMIT);
    with_store(&state, |store| {
        store.search_room_fts(&room_id, &query, bounded_limit)
    })
}

#[tauri::command]
fn delete_room_fts(state: State<'_, AppState>, room_id: String) -> Result<(), String> {
    validate_identifier(&room_id, "Room ID")?;
    with_store(&state, |store| store.delete_room_messages(&room_id))
}

#[tauri::command]
async fn broadcast_lan_packet(
    state: State<'_, AppState>,
    packet_json: String,
) -> Result<(), String> {
    let validated = validate_outbound_lan_json(&packet_json)?;
    let guard = state.lan_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        handle
            .broadcast_json(validated)
            .await
            .map_err(|e| e.to_string())
    } else {
        let err_detail = state.lan_mesh_error.read().await.clone();
        Err(err_detail.unwrap_or_else(|| "LAN UDP transport is not ready.".to_string()))
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let db_path = default_db_path();
    let store = LocalStore::open(&db_path)
        .map_err(|e| format!("Failed to open protected local database: {e}"));

    let lan_mesh = Arc::new(RwLock::new(None));
    let lan_mesh_setup = Arc::clone(&lan_mesh);
    let lan_mesh_error = Arc::new(RwLock::new(None));
    let lan_mesh_error_setup = Arc::clone(&lan_mesh_error);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            store: Mutex::new(store),
            db_path,
            lan_mesh,
            lan_mesh_error,
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let emitter = app_handle.clone();
                match LanMeshHandle::start(move |packet_json, source_addr| {
                    let _ = emitter.emit(
                        "devchat://lan-packet",
                        IncomingLanEvent {
                            packet_json,
                            source_addr: source_addr.to_string(),
                        },
                    );
                })
                .await
                {
                    Ok(handle) => {
                        let mut guard = lan_mesh_setup.write().await;
                        *guard = Some(handle);
                    }
                    Err(err) => {
                        let mut err_guard = lan_mesh_error_setup.write().await;
                        *err_guard = Some(format!("LAN UDP socket unavailable: {err}"));
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            list_windows_adapters,
            load_workspace,
            save_workspace,
            clear_workspace,
            index_message_fts,
            search_room_fts,
            delete_room_fts,
            broadcast_lan_packet
        ])
        .run(tauri::generate_context!())
        .expect("error while running DevChat Windows desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_full_db_path_to_filename() {
        let p = PathBuf::from(r"C:\Users\secret_user\AppData\Local\DevChat\devchat.db");
        assert_eq!(redacted_db_filename(&p), "devchat.db");
    }

    #[test]
    fn validates_workspace_payload_boundary() {
        assert!(validate_workspace_payload(r#"{"version":2}"#).is_ok());
        assert!(validate_workspace_payload("").is_err());
        assert!(validate_workspace_payload("[]").is_err());
        assert!(validate_workspace_payload("{not json}").is_err());
        let oversized = format!(r#"{{"pad":"{}"}}"#, "x".repeat(MAX_WORKSPACE_JSON_BYTES + 1));
        assert!(validate_workspace_payload(&oversized).is_err());
    }

    #[test]
    fn validates_fts_and_identifier_inputs() {
        assert!(validate_identifier("alice:1", "Message ID").is_ok());
        assert!(validate_identifier("", "Message ID").is_err());
        assert!(validate_identifier("alice\0:1", "Message ID").is_err());
        assert!(validate_identifier(&"a".repeat(MAX_IDENTIFIER_BYTES + 1), "Message ID").is_err());

        assert!(validate_author_name("Alice").is_ok());
        assert!(validate_author_name("   ").is_err());
        assert!(validate_author_name("Alice\n").is_err());

        assert!(validate_fts_body("hello").is_ok());
        assert!(validate_fts_body("a\0b").is_err());
        assert!(validate_fts_body(&"x".repeat(MAX_FTS_BODY_BYTES + 1)).is_err());

        assert!(validate_search_query("alice").is_ok());
        assert!(validate_search_query("a\x07b").is_err());
        assert!(validate_search_query(&"q".repeat(MAX_SEARCH_QUERY_BYTES + 1)).is_err());
    }

    #[test]
    fn validates_outbound_lan_json_boundary() {
        assert!(validate_outbound_lan_json(r#"{"type":"hello","senderId":"a"}"#).is_ok());
        assert!(validate_outbound_lan_json("").is_err());
        assert!(validate_outbound_lan_json("[]").is_err());
        assert!(validate_outbound_lan_json(r#"{"senderId":"a"}"#).is_err());
        assert!(validate_outbound_lan_json(r#"{"type":""}"#).is_err());
        let oversized = format!(
            r#"{{"type":"hello","pad":"{}"}}"#,
            "x".repeat(MAX_UDP_PACKET_BYTES)
        );
        assert!(validate_outbound_lan_json(&oversized).is_err());
    }
}
