use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use devchat_cli::{
    default_cli_bridge_path, validate_cli_file_path, CliBridgeDescriptor, CliSendRequest,
    CliSendResponse, MAX_ROOM_SELECTOR_BYTES,
};
use devchat_core::safety::{
    inspect_executable_magic_bytes, is_blocked_executable_filename, quarantine_resolve_safe_path,
    sanitize_windows_filename,
};
use devchat_core::transport::{
    AdaptiveNetworkBudget, PeerTransportSnapshot, ResourceProfile, TrafficLane, TransportPathKind,
};
use devchat_core::types::NetworkInterfaceCandidate;
use devchat_crypto::dpapi::is_dpapi_active;
use devchat_crypto::vault::platform_default_vault;
use devchat_net::{
    build_endpoint_addr, collect_valid_direct_addrs, enumerate_lan_interfaces,
    parse_rendezvous_endpoint, selected_lan_interface, validate_bulk_tcp_frame_with_type,
    validate_inbound_udp_frame,
    verifier::{
        IncomingVerifier, IngressContext, QueueLimits, ReplayAndSpoolBackend, ReplayCheckOutcome,
        VerifiedEvent, VerifiedMessage, VerifierRoomSnapshot,
    },
    BulkTcpHandle, ConnectionRegistry, LanMeshHandle, PeerRelayService, QuinnTransport,
    RelayConfig, RelayConfigMode, RendezvousClient, SignedPeerAnnouncement,
    MAX_BULK_TCP_PACKET_BYTES, MAX_UDP_PACKET_BYTES,
};
use devchat_store::{
    CommitMessageCandidate, CommitWorkspaceResult, DuplicateCheckState, FtsSearchHit, LocalStore,
    PendingAckIntent, SpooledLoadPage, SpooledVerifiedRecord, MAX_FTS_SEARCH_LIMIT,
};
use rand::RngCore;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::RwLock;
use zeroize::Zeroize;

const MAX_WORKSPACE_JSON_BYTES: usize = 16 * 1024 * 1024;
const MAX_IDENTIFIER_BYTES: usize = 128;
const MAX_AUTHOR_NAME_BYTES: usize = 128;
const MAX_FTS_BODY_BYTES: usize = 64 * 1024;
const MAX_SEARCH_QUERY_BYTES: usize = 256;
const MAX_PENDING_CLI_FILES: usize = 8;

#[derive(Debug, Clone)]
struct StagedCliFile {
    request_id: String,
    room: String,
    file_path: PathBuf,
    sanitized_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliFileOfferEvent {
    request_id: String,
    room: String,
    sanitized_name: String,
    size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliStagedFilePayload {
    request_id: String,
    room: String,
    sanitized_name: String,
    size: u64,
    bytes_base64: String,
}

struct ZeroizedP2pSecret([u8; 32]);

impl Drop for ZeroizedP2pSecret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum AccountResetStatus {
    Idle,
    FailedRecoverable {
        stage: String,
        detail: String,
        rollback_attempted: bool,
        rollback_restored: bool,
    },
}

struct AppState {
    store: Arc<Mutex<Result<LocalStore, String>>>,
    db_path: PathBuf,
    vault_error: Mutex<Option<String>>,
    lan_mesh: Arc<RwLock<Option<LanMeshHandle>>>,
    lan_mesh_error: Arc<RwLock<Option<String>>>,
    bulk_tcp: Arc<RwLock<Option<BulkTcpHandle>>>,
    p2p_mesh: Arc<RwLock<Option<QuinnTransport>>>,
    p2p_mesh_error: Arc<RwLock<Option<String>>>,
    p2p_secret_key: Mutex<Option<ZeroizedP2pSecret>>,
    p2p_relay_config: Arc<RwLock<RelayConfig>>,
    peer_relay: Arc<PeerRelayService>,
    connection_registry: Arc<ConnectionRegistry>,
    pending_cli_files: Arc<Mutex<Vec<StagedCliFile>>>,
    verifier: Arc<Mutex<IncomingVerifier>>,
    reset_status: Arc<Mutex<AccountResetStatus>>,
}

struct StoreBackedReplaySpool<'a>(&'a Arc<Mutex<Result<LocalStore, String>>>);

impl<'a> ReplayAndSpoolBackend for StoreBackedReplaySpool<'a> {
    fn has_seen(&self, room_id: &str, sender_id: &str, message_id: &str) -> Result<bool, String> {
        let guard = self.0.lock().map_err(|_| "Local store lock error.".to_string())?;
        let store = guard.as_ref().map_err(|e| e.clone())?;
        store
            .has_seen_message(room_id, sender_id, message_id)
            .map_err(|e| e.to_string())
    }

    fn check_message_state(
        &self,
        room_id: &str,
        sender_id: &str,
        message_id: &str,
        commitment_hex: &str,
    ) -> Result<ReplayCheckOutcome, String> {
        let guard = self.0.lock().map_err(|_| "Local store lock error.".to_string())?;
        let store = guard.as_ref().map_err(|e| e.clone())?;
        match store
            .check_seen_or_committed_state(room_id, sender_id, message_id, commitment_hex)
            .map_err(|e| e.to_string())?
        {
            DuplicateCheckState::NotSeen => Ok(ReplayCheckOutcome::NotSeen),
            DuplicateCheckState::ExactCommitted => Ok(ReplayCheckOutcome::ExactCommitted),
            DuplicateCheckState::ExactSpooled => Ok(ReplayCheckOutcome::ExactSpooled),
            DuplicateCheckState::LegacySeen => Ok(ReplayCheckOutcome::LegacySeen),
            DuplicateCheckState::Conflicting => Ok(ReplayCheckOutcome::Conflicting),
        }
    }

    fn record_seen_and_spool(&self, msg: &VerifiedMessage, now_ms: u64) -> Result<(), String> {
        let guard = self.0.lock().map_err(|_| "Local store lock error.".to_string())?;
        let store = guard.as_ref().map_err(|e| e.clone())?;
        let payload_json = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        store
            .record_seen_and_spool_verified_message_with_commitment(
                &msg.spool_id,
                &msg.room_id,
                &msg.message_id,
                &msg.author_id,
                &msg.commitment_hex,
                &payload_json,
                now_ms as i64,
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

fn persist_required_notice_to_store(
    store: &Arc<Mutex<Result<LocalStore, String>>>,
    evt: &VerifiedEvent,
) -> Result<(), String> {
    if let VerifiedEvent::UnknownSenderNeedsLogSync { room_id, sender_id } = evt {
        let guard = store
            .lock()
            .map_err(|_| "Local store lock error.".to_string())?;
        let db = guard.as_ref().map_err(|e| e.clone())?;
        db.record_pending_sync_notice(room_id, sender_id, unix_now_ms())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn flush_verifier_events_with_ops<FRecord, FLoad, FAck, FEmit>(
    verifier: &Arc<Mutex<IncomingVerifier>>,
    mut record_fn: FRecord,
    mut load_fn: FLoad,
    mut ack_fn: FAck,
    mut emit_fn: FEmit,
) -> bool
where
    FRecord: FnMut(&VerifiedEvent) -> Result<(), String>,
    FLoad: FnMut(usize) -> Result<Vec<(String, String)>, String>,
    FAck: FnMut(&str, &str) -> Result<bool, String>,
    FEmit: FnMut(&VerifiedEvent) -> Result<(), String>,
{
    const MAX_FLUSH_PER_PASS: usize = 256;
    let mut needs_retry = false;
    let mut delivered_sync: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();

    for _ in 0..MAX_FLUSH_PER_PASS {
        let notice = {
            let Ok(mut guard) = verifier.lock() else {
                return true;
            };
            guard.pop_notice()
        };
        let Some(evt) = notice else {
            break;
        };

        if let VerifiedEvent::UnknownSenderNeedsLogSync {
            ref room_id,
            ref sender_id,
        } = evt
        {
            if !delivered_sync.insert((room_id.clone(), sender_id.clone())) {
                if let Err(err) = ack_fn(room_id, sender_id) {
                    tracing::warn!("failed to acknowledge duplicate pending sync notice: {err}");
                    needs_retry = true;
                }
                continue;
            }
        }

        if emit_fn(&evt).is_err() {
            if let VerifiedEvent::UnknownSenderNeedsLogSync {
                ref room_id,
                ref sender_id,
            } = evt
            {
                delivered_sync.remove(&(room_id.clone(), sender_id.clone()));
            }
            let overflow = {
                let Ok(mut guard) = verifier.lock() else {
                    if let Err(err) = record_fn(&evt) {
                        tracing::warn!("failed to persist un-emitted required notice: {err}");
                    }
                    return true;
                };
                guard.requeue_notice_front(evt).err()
            };
            if let Some(overflow_evt) = overflow {
                if let Err(err) = record_fn(&overflow_evt) {
                    tracing::warn!("failed to persist overflowing required notice: {err}");
                }
            }
            return true;
        }

        if let VerifiedEvent::UnknownSenderNeedsLogSync {
            ref room_id,
            ref sender_id,
        } = evt
        {
            if let Err(err) = ack_fn(room_id, sender_id) {
                tracing::warn!("failed to acknowledge delivered pending sync notice: {err}");
                needs_retry = true;
            }
        }
    }

    match load_fn(64) {
        Ok(durable_notices) => {
            for (room_id, sender_id) in durable_notices {
                if !delivered_sync.insert((room_id.clone(), sender_id.clone())) {
                    if let Err(err) = ack_fn(&room_id, &sender_id) {
                        tracing::warn!("failed to acknowledge duplicate durable sync notice: {err}");
                        needs_retry = true;
                    }
                    continue;
                }
                let evt = VerifiedEvent::UnknownSenderNeedsLogSync {
                    room_id: room_id.clone(),
                    sender_id: sender_id.clone(),
                };
                if emit_fn(&evt).is_err() {
                    return true;
                }
                if let Err(err) = ack_fn(&room_id, &sender_id) {
                    tracing::warn!("failed to acknowledge durable sync notice after delivery: {err}");
                    needs_retry = true;
                }
            }
        }
        Err(err) => {
            tracing::warn!("failed to load durable pending sync notices: {err}");
            needs_retry = true;
        }
    }

    for _ in 0..MAX_FLUSH_PER_PASS {
        let next = {
            let Ok(mut guard) = verifier.lock() else {
                return true;
            };
            guard.queue.pop_one()
        };
        let Some((peer_id, byte_len, evt)) = next else {
            break;
        };
        if emit_fn(&evt).is_err() {
            if let Ok(mut guard) = verifier.lock() {
                let _ = guard.queue.requeue_front(&peer_id, byte_len, evt);
            }
            return true;
        }
    }
    needs_retry
}

fn flush_verifier_events_with_emitter<F>(
    verifier: &Arc<Mutex<IncomingVerifier>>,
    store: &Arc<Mutex<Result<LocalStore, String>>>,
    emit_fn: F,
) -> bool
where
    F: FnMut(&VerifiedEvent) -> Result<(), String>,
{
    flush_verifier_events_with_ops(
        verifier,
        |evt| persist_required_notice_to_store(store, evt),
        |limit| {
            let guard = store
                .lock()
                .map_err(|_| "Local store lock error.".to_string())?;
            let db = guard.as_ref().map_err(|e| e.clone())?;
            db.load_pending_sync_notices(limit)
                .map_err(|e| e.to_string())
        },
        |room_id, sender_id| {
            let guard = store
                .lock()
                .map_err(|_| "Local store lock error.".to_string())?;
            let db = guard.as_ref().map_err(|e| e.clone())?;
            db.ack_pending_sync_notice(room_id, sender_id)
                .map_err(|e| e.to_string())
        },
        emit_fn,
    )
}

fn schedule_verifier_flush_retry(
    app_handle: tauri::AppHandle,
    verifier: Arc<Mutex<IncomingVerifier>>,
    store: Arc<Mutex<Result<LocalStore, String>>>,
) {
    let should_spawn = verifier
        .lock()
        .map(|guard| guard.try_schedule_emit_retry())
        .unwrap_or(false);
    if !should_spawn {
        return;
    }
    tauri::async_runtime::spawn(async move {
        for delay_ms in [250u64, 500, 1000, 2000, 4000] {
            tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            let needs_retry = flush_verifier_events_with_emitter(&verifier, &store, |evt| {
                app_handle
                    .emit("devchat://verified-event", evt)
                    .map_err(|e| e.to_string())
            });
            if !needs_retry {
                break;
            }
        }
        if let Ok(guard) = verifier.lock() {
            guard.clear_emit_retry();
        }
    });
}

fn flush_verifier_events_to_app(
    app_handle: &tauri::AppHandle,
    verifier: &Arc<Mutex<IncomingVerifier>>,
    store: &Arc<Mutex<Result<LocalStore, String>>>,
) {
    let needs_retry = flush_verifier_events_with_emitter(verifier, store, |evt| {
        app_handle
            .emit("devchat://verified-event", evt)
            .map_err(|e| e.to_string())
    });
    if needs_retry {
        schedule_verifier_flush_retry(
            app_handle.clone(),
            Arc::clone(verifier),
            Arc::clone(store),
        );
    }
}

fn route_verifier_immediate_event(
    guard: &mut IncomingVerifier,
    immediate: VerifiedEvent,
    packet_len: usize,
) -> (Option<VerifiedEvent>, Option<VerifiedEvent>) {
    match &immediate {
        VerifiedEvent::UnknownSenderNeedsLogSync { .. } | VerifiedEvent::Rejected { .. } => {
            let persist = if matches!(immediate, VerifiedEvent::UnknownSenderNeedsLogSync { .. }) {
                Some(immediate.clone())
            } else {
                None
            };
            (persist, guard.push_notice(immediate).err())
        }
        VerifiedEvent::DuplicateCommitted(msg) | VerifiedEvent::DuplicateSpooled(msg) => {
            let author_id = msg.author_id.clone();
            if let Err(reason) = guard.queue.push(&author_id, immediate, packet_len.max(64)) {
                tracing::warn!("dropped duplicate event due to bounded queue backpressure: {reason:?}");
            }
            (None, None)
        }
        _ => (None, None),
    }
}

fn process_inbound_with_verifier(
    app_handle: &tauri::AppHandle,
    verifier: &Arc<Mutex<IncomingVerifier>>,
    store: &Arc<Mutex<Result<LocalStore, String>>>,
    packet_json: &str,
    ctx: IngressContext,
) {
    let backend = StoreBackedReplaySpool(store);
    let (persist_candidate, overflow_evt) = if let Ok(mut guard) = verifier.lock() {
        let immediate = guard.verify_and_enqueue_bytes(packet_json.as_bytes(), &ctx, &backend);
        route_verifier_immediate_event(&mut guard, immediate, packet_json.len())
    } else {
        (None, None)
    };
    if let Some(evt) = persist_candidate.or(overflow_evt) {
        if let Err(err) = persist_required_notice_to_store(store, &evt) {
            tracing::warn!("failed to persist inbound required notice: {err}");
        }
    }
    flush_verifier_events_to_app(app_handle, verifier, store);
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn validate_localhost_share_config(
    port: u16,
    duration_minutes: u32,
    bind_all_interfaces: bool,
    approved: bool,
) -> Result<(), String> {
    if !approved {
        return Err("Explicit host approval is required before sharing localhost.".to_string());
    }
    if bind_all_interfaces {
        return Err("Binding all interfaces (0.0.0.0) is forbidden; only loopback/scoped LAN sharing is allowed.".to_string());
    }
    if port < 1024 {
        return Err("Privileged ports (< 1024) cannot be shared.".to_string());
    }
    if duration_minutes == 0 || duration_minutes > 120 {
        return Err("Share duration must be between 1 and 120 minutes.".to_string());
    }
    Ok(())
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
    let raw = db_path.to_string_lossy();
    let trimmed = raw.trim().trim_end_matches(|c| c == '/' || c == '\\');
    if trimmed.is_empty() {
        return "devchat.db".to_string();
    }
    let candidate = trimmed
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or("");
    if candidate.is_empty()
        || (candidate.len() == 2
            && candidate.as_bytes()[0].is_ascii_alphabetic()
            && candidate.as_bytes()[1] == b':')
    {
        return "devchat.db".to_string();
    }
    candidate.to_string()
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
    let Some(obj) = parsed.as_object() else {
        return Err("Workspace payload must deserialize to a JSON object.".to_string());
    };
    if let Some(identity_val) = obj.get("identity") {
        let Some(identity_obj) = identity_val.as_object() else {
            return Err("Workspace identity must be a JSON object.".to_string());
        };
        let author_id = identity_obj
            .get("authorId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let display_name = identity_obj
            .get("displayName")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if author_id.is_empty() || author_id.len() > MAX_IDENTIFIER_BYTES {
            return Err("Workspace identity authorId is missing or out of bounds.".to_string());
        }
        if display_name.is_empty() || display_name.len() > MAX_AUTHOR_NAME_BYTES {
            return Err("Workspace identity displayName is missing or out of bounds.".to_string());
        }
        let pub_jwk = identity_obj
            .get("publicKeyJwk")
            .and_then(|v| v.as_object())
            .ok_or_else(|| "Workspace identity publicKeyJwk is missing.".to_string())?;
        let priv_jwk = identity_obj
            .get("privateKeyJwk")
            .and_then(|v| v.as_object())
            .ok_or_else(|| "Workspace identity privateKeyJwk is missing.".to_string())?;
        let pub_x = pub_jwk.get("x").and_then(|v| v.as_str()).unwrap_or("");
        let pub_y = pub_jwk.get("y").and_then(|v| v.as_str()).unwrap_or("");
        let priv_x = priv_jwk.get("x").and_then(|v| v.as_str()).unwrap_or("");
        let priv_y = priv_jwk.get("y").and_then(|v| v.as_str()).unwrap_or("");
        let priv_d = priv_jwk.get("d").and_then(|v| v.as_str()).unwrap_or("");
        if pub_x.is_empty() || pub_y.is_empty() || priv_d.is_empty() || pub_x != priv_x || pub_y != priv_y {
            return Err("Workspace identity keypair is malformed or mismatched.".to_string());
        }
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

fn validate_bulk_tcp_target(target_addr: &str) -> Result<SocketAddr, String> {
    let addr: SocketAddr = target_addr
        .trim()
        .parse()
        .map_err(|_| "Invalid peer TCP endpoint address.".to_string())?;
    if addr.port() == 0 || addr.ip().is_unspecified() || addr.ip().is_multicast() {
        return Err("Refusing unspecified, multicast, or zero-port TCP target.".to_string());
    }
    Ok(addr)
}

fn validate_lan_udp_target(target_addr: &str) -> Result<SocketAddr, String> {
    let addr: SocketAddr = target_addr.trim().parse().map_err(|_| {
        "Invalid peer UDP endpoint address (expected IP:port or [IPv6]:port).".to_string()
    })?;
    if addr.port() == 0 || addr.ip().is_unspecified() || addr.ip().is_multicast() {
        return Err("Refusing unspecified, multicast, or zero-port UDP target.".to_string());
    }
    Ok(addr)
}

fn validate_outbound_bulk_tcp_json(packet_json: &str) -> Result<String, String> {
    let bytes = packet_json.as_bytes();
    if bytes.len() > MAX_BULK_TCP_PACKET_BYTES {
        return Err(format!(
            "Bulk TCP frame exceeds limit ({} bytes)",
            bytes.len()
        ));
    }
    validate_bulk_tcp_frame_with_type(bytes)
        .map(|(json, _)| json)
        .ok_or_else(|| "Bulk TCP packet must be an authenticated file transfer frame.".to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    platform: String,
    rust_backend: bool,
    dpapi_enabled: bool,
    os_vault_enabled: bool,
    vault_backend: String,
    vault_error: Option<String>,
    db_path: String,
    lan_ip: Option<String>,
    udp_port: u16,
    bulk_tcp_port: Option<u16>,
    endpoint_id: Option<String>,
    direct_addrs: Vec<String>,
    relay_mode: RelayConfigMode,
    relay_urls: Vec<String>,
    lan_listening: bool,
    lan_error: Option<String>,
    p2p_error: Option<String>,
    default_rendezvous_server: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct P2pStatusEvent {
    ready: bool,
    endpoint_id: Option<String>,
    direct_addrs: Vec<String>,
    relay_urls: Vec<String>,
    error: Option<String>,
}

fn load_or_create_p2p_secret_key(db_path: &Path) -> Result<ZeroizedP2pSecret, String> {
    let parent = db_path
        .parent()
        .ok_or_else(|| "Database path has no parent directory for P2P key.".to_string())?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Unable to create DevChat storage directory: {e}"))?;

    let key_path = db_path.with_file_name("devchat_p2p.key");
    let tmp_path = db_path.with_file_name("devchat_p2p.key.tmp");
    let vault = platform_default_vault();

    if key_path.exists() {
        let sealed = std::fs::read(&key_path).map_err(|e| {
            format!(
                "Unable to read existing sealed P2P transport key ({e}); existing key preserved."
            )
        })?;
        let mut raw = vault.unprotect(&sealed).map_err(|e| {
            format!("Unable to unlock sealed P2P transport key via OS vault ({e}); existing key preserved.")
        })?;
        if raw.len() != 32 {
            raw.zeroize();
            return Err(
                "Sealed P2P transport key has invalid length; existing key preserved without replacement."
                    .to_string(),
            );
        }
        let mut out = ZeroizedP2pSecret([0u8; 32]);
        out.0.copy_from_slice(&raw);
        raw.zeroize();
        return Ok(out);
    }

    if !vault.is_os_backed() {
        return Err(
            "OS-backed DPAPI vault is unavailable; refusing to persist unsealed P2P transport key."
                .to_string(),
        );
    }

    let fresh = ZeroizedP2pSecret(devchat_identity::generate_identity());
    let sealed = vault
        .protect(&fresh.0)
        .map_err(|e| format!("Unable to protect new P2P transport key via DPAPI vault: {e}"))?;

    use std::io::Write as _;
    let write_res = (|| -> Result<(), std::io::Error> {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp_path)?;
        file.write_all(&sealed)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp_path, &key_path)?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "Unable to atomically persist sealed P2P transport key: {e}"
        ));
    }

    Ok(fresh)
}

fn validate_relay_config(cfg: &RelayConfig) -> Result<(), String> {
    if cfg.mode == RelayConfigMode::Custom && cfg.custom_relay_urls.is_empty() {
        return Err("Custom relay mode requires at least one valid TURN or HTTPS relay URL.".to_string());
    }
    if cfg.custom_relay_urls.len() > 8 {
        return Err("Too many custom relay URLs (max 8).".to_string());
    }
    for url in &cfg.custom_relay_urls {
        if !devchat_net::signaling::validate_relay_config_url(url.trim()) {
            return Err(format!("Invalid relay URL (expected turn:host:port?username=...&password=... or https://...): {url}"));
        }
    }
    Ok(())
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
    let (lan_listening, port, lan_error) = {
        let guard = state.lan_mesh.read().await;
        if let Some(handle) = guard.as_ref() {
            (true, handle.local_addr.port(), None)
        } else {
            let err_guard = state.lan_mesh_error.read().await;
            (false, 0, err_guard.clone())
        }
    };
    let bulk_tcp_port = {
        let guard = state.bulk_tcp.read().await;
        guard.as_ref().map(|h| h.local_addr.port())
    };
    let (endpoint_id, direct_addrs, live_relay_urls) = {
        let guard = state.p2p_mesh.read().await;
        if let Some(h) = guard.as_ref() {
            (
                Some(h.endpoint_id_string()),
                h.local_direct_addrs(),
                h.local_relay_urls(),
            )
        } else {
            (None, Vec::new(), Vec::new())
        }
    };
    let relay_cfg = state.p2p_relay_config.read().await.clone();
    let relay_urls = if relay_cfg.mode == RelayConfigMode::Custom {
        relay_cfg.custom_relay_urls
    } else if !live_relay_urls.is_empty() {
        live_relay_urls
    } else {
        relay_cfg.custom_relay_urls
    };
    let vault = platform_default_vault();
    let vault_error = state.vault_error.lock().ok().and_then(|g| g.clone());
    let default_rendezvous_server = std::env::var("DEVCHAT_RENDEZVOUS_SERVER")
        .ok()
        .or_else(|| option_env!("DEVCHAT_RENDEZVOUS_SERVER").map(|s| s.to_string()))
        .and_then(|raw| parse_rendezvous_endpoint(&raw).ok())
        .map(|ep| ep.canonical());

    Ok(RuntimeInfo {
        platform: std::env::consts::OS.to_string(),
        rust_backend: true,
        dpapi_enabled: is_dpapi_active(),
        os_vault_enabled: vault.is_os_backed(),
        vault_backend: vault.backend_name().to_string(),
        vault_error,
        db_path: redacted_db_filename(&state.db_path),
        lan_ip: chosen.and_then(|c| {
            if !c.ipv4.trim().is_empty() {
                Some(c.ipv4)
            } else {
                c.ipv6
            }
        }),
        udp_port: port,
        bulk_tcp_port,
        endpoint_id,
        direct_addrs,
        relay_mode: relay_cfg.mode,
        relay_urls,
        lan_listening,
        lan_error,
        p2p_error: state.p2p_mesh_error.read().await.clone(),
        default_rendezvous_server,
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

fn remove_file_if_exists_win(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Failed to remove {:?}: {err}", path.file_name())),
    }
}

fn clear_workspace_staged<FDir, FClear>(
    db_path: &Path,
    store: &Mutex<Result<LocalStore, String>>,
    verifier: &Mutex<IncomingVerifier>,
    reset_status: &Mutex<AccountResetStatus>,
    mut remove_dir_fn: FDir,
    mut clear_store_fn: FClear,
) -> Result<(), String>
where
    FDir: FnMut(&Path) -> Result<(), String>,
    FClear: FnMut(&LocalStore) -> Result<(), String>,
{
    // Stage 1: prepare & validate before mutating verifier or store.
    let db_name = db_path
        .file_name()
        .ok_or_else(|| "Workspace database path has no filename.".to_string())?
        .to_string_lossy()
        .to_string();

    // Stage 2: delete quarantine directory BEFORE wiping store or verifier.
    // If cleanup fails, both SQLite store and native verifier stay intact and consistent.
    if let Some(parent) = db_path.parent() {
        let qdir = parent.join("quarantine");
        if qdir.exists() {
            if let Err(err) = remove_dir_fn(&qdir) {
                let msg = format!("[reset_stage:quarantine_cleanup] {err}");
                if let Ok(mut guard) = reset_status.lock() {
                    *guard = AccountResetStatus::FailedRecoverable {
                        stage: "quarantine_cleanup".to_string(),
                        detail: msg.clone(),
                        rollback_attempted: false,
                        rollback_restored: true,
                    };
                }
                return Err(msg);
            }
        }
    }

    // Stage 3: clear workspace tables (preserving device devchat_p2p.key) BEFORE resetting verifier.
    let clear_res = (|| -> Result<(), String> {
        let mut guard = store
            .lock()
            .map_err(|_| "Local store lock error.".to_string())?;
        match guard.as_ref() {
            Ok(active) => clear_store_fn(active),
            Err(_) => {
                for candidate in [
                    db_path.to_path_buf(),
                    db_path.with_file_name(format!("{db_name}-wal")),
                    db_path.with_file_name(format!("{db_name}-shm")),
                ] {
                    remove_file_if_exists_win(&candidate)?;
                }
                let reopened = LocalStore::open(db_path).map_err(|e| e.to_string())?;
                *guard = Ok(reopened);
                Ok(())
            }
        }
    })();

    if let Err(err) = clear_res {
        let msg = format!("[reset_stage:store_clear] {err}");
        if let Ok(mut guard) = reset_status.lock() {
            *guard = AccountResetStatus::FailedRecoverable {
                stage: "store_clear".to_string(),
                detail: msg.clone(),
                rollback_attempted: false,
                rollback_restored: false,
            };
        }
        return Err(msg);
    }

    // Stage 4: reset native verifier only after disk cleanup & store clear succeeded.
    if let Ok(mut v_guard) = verifier.lock() {
        v_guard.reset_state();
    }
    if let Ok(mut guard) = reset_status.lock() {
        *guard = AccountResetStatus::Idle;
    }
    Ok(())
}

#[tauri::command]
fn clear_workspace(state: State<'_, AppState>) -> Result<(), String> {
    clear_workspace_staged(
        &state.db_path,
        &state.store,
        &state.verifier,
        &state.reset_status,
        |qdir| {
            std::fs::remove_dir_all(qdir)
                .map_err(|e| format!("Failed to clean quarantine directory: {e}"))
        },
        |store| store.clear_workspace().map_err(|e| e.to_string()),
    )
}

#[tauri::command]
fn get_account_reset_status(state: State<'_, AppState>) -> AccountResetStatus {
    state
        .reset_status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| AccountResetStatus::FailedRecoverable {
            stage: "status_lock".to_string(),
            detail: "Reset status lock unavailable".to_string(),
            rollback_attempted: false,
            rollback_restored: false,
        })
}

const MAX_QUARANTINE_BYTES: usize = 100 * 1024 * 1024;

fn quarantine_dir_from_state(state: &State<'_, AppState>) -> Result<PathBuf, String> {
    let parent = state
        .db_path
        .parent()
        .ok_or_else(|| "Workspace directory unavailable for quarantine.".to_string())?;
    Ok(parent.join("quarantine"))
}

fn store_quarantined_bytes_with_vault(
    quarantine_dir: &Path,
    file_id: &str,
    expected_sha256_hex: &str,
    sanitized_filename: &str,
    bytes: &[u8],
    vault: &dyn devchat_crypto::vault::SecretVault,
) -> Result<PathBuf, String> {
    if bytes.is_empty() || bytes.len() > MAX_QUARANTINE_BYTES {
        return Err("Quarantine payload size is empty or exceeds 100 MiB limit.".to_string());
    }
    if is_blocked_executable_filename(sanitized_filename) {
        return Err("Executable/script file types are blocked from quarantine.".to_string());
    }
    if let Some(kind) = inspect_executable_magic_bytes(bytes) {
        return Err(format!(
            "Blocked executable payload detected ({kind}) despite benign filename."
        ));
    }
    let clean_expected = expected_sha256_hex.trim().to_ascii_lowercase();
    if clean_expected.len() != 64 || !clean_expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid expected SHA-256 hash.".to_string());
    }
    let actual_hex = hex::encode(Sha256::digest(bytes));
    if actual_hex != clean_expected {
        return Err("Quarantine SHA-256 integrity mismatch.".to_string());
    }
    let target = quarantine_resolve_safe_path(quarantine_dir, file_id)?;
    let sealed = vault
        .protect(bytes)
        .map_err(|e| format!("Failed to seal quarantined file: {e}"))?;
    let tmp = target.with_extension("qtmp");
    std::fs::write(&tmp, &sealed).map_err(|e| format!("Failed to stage quarantine file: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp, &target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Failed to finalize quarantine file: {e}"));
    }
    Ok(target)
}

fn load_quarantined_bytes_with_vault(
    quarantine_dir: &Path,
    file_id: &str,
    vault: &dyn devchat_crypto::vault::SecretVault,
) -> Result<Vec<u8>, String> {
    let target = quarantine_resolve_safe_path(quarantine_dir, file_id)?;
    let sealed = std::fs::read(&target).map_err(|e| format!("Quarantined file not found: {e}"))?;
    let plain = vault
        .unprotect(&sealed)
        .map_err(|e| format!("Failed to unseal quarantined file: {e}"))?;
    if let Some(kind) = inspect_executable_magic_bytes(&plain) {
        return Err(format!("Blocked executable payload detected in quarantine ({kind})."));
    }
    Ok(plain)
}

fn store_quarantined_bytes_in_dir(
    quarantine_dir: &Path,
    file_id: &str,
    expected_sha256_hex: &str,
    sanitized_filename: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    let vault = platform_default_vault();
    store_quarantined_bytes_with_vault(
        quarantine_dir,
        file_id,
        expected_sha256_hex,
        sanitized_filename,
        bytes,
        vault.as_ref(),
    )
}

fn load_quarantined_bytes_in_dir(quarantine_dir: &Path, file_id: &str) -> Result<Vec<u8>, String> {
    let vault = platform_default_vault();
    load_quarantined_bytes_with_vault(quarantine_dir, file_id, vault.as_ref())
}

#[tauri::command]
fn quarantine_store_file(
    state: State<'_, AppState>,
    file_id: String,
    expected_sha256_hex: String,
    sanitized_filename: String,
    bytes_base64: String,
) -> Result<String, String> {
    let qdir = quarantine_dir_from_state(&state)?;
    let bytes = BASE64
        .decode(bytes_base64.trim())
        .map_err(|_| "Invalid base64 payload for quarantine.".to_string())?;
    let stored = store_quarantined_bytes_in_dir(
        &qdir,
        &file_id,
        &expected_sha256_hex,
        &sanitized_filename,
        &bytes,
    )?;
    Ok(stored
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("quarantined.qbin")
        .to_string())
}

#[tauri::command]
fn quarantine_read_for_save(state: State<'_, AppState>, file_id: String) -> Result<String, String> {
    let qdir = quarantine_dir_from_state(&state)?;
    let plain = load_quarantined_bytes_in_dir(&qdir, &file_id)?;
    Ok(BASE64.encode(plain))
}

#[tauri::command]
async fn quarantine_export_saf(
    _state: State<'_, AppState>,
    _file_id: String,
    _sanitized_filename: String,
    _mime_type: String,
) -> Result<bool, String> {
    Err("Android Storage Access Framework export is only available on Android.".to_string())
}

#[tauri::command]
fn quarantine_delete_file(state: State<'_, AppState>, file_id: String) -> Result<bool, String> {
    let qdir = quarantine_dir_from_state(&state)?;
    let target = quarantine_resolve_safe_path(&qdir, &file_id)?;
    if !target.exists() {
        return Ok(false);
    }
    std::fs::remove_file(&target).map_err(|e| format!("Failed to delete quarantined file: {e}"))?;
    Ok(true)
}

#[tauri::command]
fn sync_verifier_rooms(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    rooms: Vec<VerifierRoomSnapshot>,
) -> Result<(), String> {
    let backend = StoreBackedReplaySpool(&state.store);
    let mut required_notices_to_persist = Vec::new();
    if let Ok(mut guard) = state.verifier.lock() {
        guard.sync_rooms(rooms);
        let drained = guard.drain_reverified_unknown(None, unix_now_ms() as u64, &backend);
        for evt in drained {
            if matches!(evt, VerifiedEvent::Rejected { .. } | VerifiedEvent::UnknownSenderNeedsLogSync { .. }) {
                if matches!(evt, VerifiedEvent::UnknownSenderNeedsLogSync { .. }) {
                    required_notices_to_persist.push(evt.clone());
                }
                if let Err(overflow) = guard.push_notice(evt) {
                    if !matches!(overflow, VerifiedEvent::UnknownSenderNeedsLogSync { .. }) {
                        continue;
                    }
                    if !required_notices_to_persist.iter().any(|existing| matches!(
                        (existing, &overflow),
                        (
                            VerifiedEvent::UnknownSenderNeedsLogSync { room_id: r1, sender_id: s1 },
                            VerifiedEvent::UnknownSenderNeedsLogSync { room_id: r2, sender_id: s2 },
                        ) if r1 == r2 && s1 == s2
                    )) {
                        required_notices_to_persist.push(overflow);
                    }
                }
            }
        }
    }
    for req in required_notices_to_persist {
        if let Err(err) = persist_required_notice_to_store(&state.store, &req) {
            tracing::warn!("failed to persist reverified required notice: {err}");
        }
    }
    flush_verifier_events_to_app(&app, &state.verifier, &state.store);
    Ok(())
}

fn drain_verifier_events_with_store(
    verifier: &Arc<Mutex<IncomingVerifier>>,
    store: &Arc<Mutex<Result<LocalStore, String>>>,
) -> Result<Vec<VerifiedEvent>, String> {
    let durable = {
        let guard = store
            .lock()
            .map_err(|_| "Local store lock error.".to_string())?;
        match guard.as_ref() {
            Ok(db) => db
                .load_pending_sync_notices(64)
                .map_err(|e| format!("Failed to load pending sync notices: {e}"))?,
            Err(e) => return Err(e.clone()),
        }
    };

    let mut out = {
        let mut guard = verifier
            .lock()
            .map_err(|_| "Verifier lock error.".to_string())?;
        let mut items = guard.drain_notices(64);
        items.extend(guard.queue.pop_batch(256));
        items
    };

    let mut seen_sync: std::collections::HashSet<(String, String)> = out
        .iter()
        .filter_map(|evt| match evt {
            VerifiedEvent::UnknownSenderNeedsLogSync { room_id, sender_id } => {
                Some((room_id.clone(), sender_id.clone()))
            }
            _ => None,
        })
        .collect();

    if !durable.is_empty() {
        for (room_id, sender_id) in durable {
            if seen_sync.insert((room_id.clone(), sender_id.clone())) {
                out.push(VerifiedEvent::UnknownSenderNeedsLogSync { room_id, sender_id });
            }
        }
    }
    Ok(out)
}

fn ack_pending_sync_notices_with_store(
    store: &Arc<Mutex<Result<LocalStore, String>>>,
    pairs: Vec<(String, String)>,
) -> Result<usize, String> {
    let guard = store
        .lock()
        .map_err(|_| "Local store lock error.".to_string())?;
    let db = guard.as_ref().map_err(|e| e.clone())?;
    let mut acked = 0usize;
    for (room_id, sender_id) in pairs {
        if db
            .ack_pending_sync_notice(&room_id, &sender_id)
            .map_err(|e| format!("Failed to acknowledge pending sync notice: {e}"))?
        {
            acked += 1;
        }
    }
    Ok(acked)
}

#[tauri::command]
fn ack_pending_sync_notices(
    state: State<'_, AppState>,
    pairs: Vec<(String, String)>,
) -> Result<usize, String> {
    ack_pending_sync_notices_with_store(&state.store, pairs)
}

#[tauri::command]
fn drain_verifier_events(state: State<'_, AppState>) -> Result<Vec<VerifiedEvent>, String> {
    drain_verifier_events_with_store(&state.verifier, &state.store)
}

#[tauri::command]
fn mark_verifier_sync_active(state: State<'_, AppState>, room_id: String) -> Result<(), String> {
    validate_identifier(&room_id, "Room ID")?;
    let now_ms = unix_now_ms().max(0) as u64;
    if let Ok(mut guard) = state.verifier.lock() {
        guard.mark_room_sync_active(&room_id, now_ms);
    }
    Ok(())
}

#[tauri::command]
fn load_spooled_verified_messages(
    state: State<'_, AppState>,
) -> Result<Vec<SpooledVerifiedRecord>, String> {
    with_store(&state, |store| store.load_spooled_messages(256))
}

#[tauri::command]
fn load_spooled_verified_messages_page(
    state: State<'_, AppState>,
    after_ms: Option<i64>,
    after_spool_id: Option<String>,
    limit: Option<usize>,
) -> Result<SpooledLoadPage, String> {
    if let Some(ref sid) = after_spool_id {
        validate_identifier(sid, "Spool cursor ID")?;
    }
    with_store(&state, |store| {
        store.load_spooled_messages_page(after_ms, after_spool_id.as_deref(), limit.unwrap_or(256))
    })
}

#[tauri::command]
fn prune_expired_spooled_verified_messages(
    state: State<'_, AppState>,
    max_age_ms: i64,
) -> Result<usize, String> {
    with_store(&state, |store| store.prune_expired_spooled_messages(max_age_ms, unix_now_ms()))
}

#[tauri::command]
fn ack_spooled_verified_message(
    state: State<'_, AppState>,
    spool_id: String,
) -> Result<bool, String> {
    validate_identifier(&spool_id, "Spool ID")?;
    with_store(&state, |store| store.ack_spooled_message(&spool_id))
}

#[tauri::command]
fn record_verifier_seen_message(
    state: State<'_, AppState>,
    room_id: String,
    sender_id: String,
    message_id: String,
) -> Result<bool, String> {
    validate_identifier(&room_id, "Room ID")?;
    validate_identifier(&sender_id, "Sender ID")?;
    validate_identifier(&message_id, "Message ID")?;
    let now_ms = unix_now_ms();
    with_store(&state, |store| {
        store.record_seen_message(&room_id, &sender_id, &message_id, now_ms)
    })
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
fn get_workspace_revision(state: State<'_, AppState>) -> Result<i64, String> {
    with_store(&state, |store| store.get_workspace_revision())
}

#[tauri::command]
fn commit_workspace_with_acks(
    state: State<'_, AppState>,
    workspace_json: String,
    expected_revision: Option<i64>,
    account_id: String,
    account_generation: i64,
    candidates: Vec<CommitMessageCandidate>,
) -> Result<CommitWorkspaceResult, String> {
    validate_workspace_payload(&workspace_json)?;
    validate_identifier(&account_id, "Account ID")?;
    if account_generation < 0 {
        return Err("Account generation must be non-negative.".to_string());
    }
    with_store(&state, |store| {
        store.commit_workspace_and_ack_intents(
            &workspace_json,
            expected_revision,
            &account_id,
            account_generation,
            &candidates,
            unix_now_ms(),
        )
    })
}

#[tauri::command]
fn is_message_committed_for_account(
    state: State<'_, AppState>,
    room_id: String,
    author_id: String,
    message_id: String,
    commitment_hex: String,
    account_id: String,
) -> Result<bool, String> {
    validate_identifier(&room_id, "Room ID")?;
    validate_identifier(&author_id, "Author ID")?;
    validate_identifier(&message_id, "Message ID")?;
    validate_identifier(&account_id, "Account ID")?;
    with_store(&state, |store| {
        store.is_message_committed_for_account(
            &room_id,
            &author_id,
            &message_id,
            &commitment_hex,
            &account_id,
        )
    })
}

#[tauri::command]
fn load_due_ack_intents(
    state: State<'_, AppState>,
    account_id: String,
    now_ms: Option<i64>,
    limit: Option<usize>,
) -> Result<Vec<PendingAckIntent>, String> {
    validate_identifier(&account_id, "Account ID")?;
    let effective_now = now_ms.unwrap_or_else(unix_now_ms);
    with_store(&state, |store| {
        store.load_due_ack_intents(&account_id, effective_now, limit.unwrap_or(64))
    })
}

#[tauri::command]
fn update_ack_intent(
    state: State<'_, AppState>,
    intent_key: String,
    account_id: String,
    delivered: bool,
    expired: bool,
    next_retry_at_ms: i64,
    last_error: Option<String>,
) -> Result<bool, String> {
    validate_identifier(&account_id, "Account ID")?;
    if intent_key.is_empty() || intent_key.len() > 512 {
        return Err("ACK intent key out of bounds.".to_string());
    }
    with_store(&state, |store| {
        store.mark_ack_intent_attempt(
            &intent_key,
            &account_id,
            delivered,
            expired,
            next_retry_at_ms,
            last_error.as_deref(),
        )
    })
}

#[tauri::command]
fn enqueue_verified_reack_intent(
    state: State<'_, AppState>,
    room_id: String,
    author_id: String,
    message_id: String,
    commitment_hex: String,
    account_id: String,
    account_generation: i64,
) -> Result<bool, String> {
    validate_identifier(&room_id, "Room ID")?;
    validate_identifier(&author_id, "Author ID")?;
    validate_identifier(&message_id, "Message ID")?;
    validate_identifier(&account_id, "Account ID")?;
    if account_generation < 0 {
        return Err("Account generation must be non-negative.".to_string());
    }
    with_store(&state, |store| {
        store.enqueue_reack_intent_if_committed(
            &room_id,
            &author_id,
            &message_id,
            &commitment_hex,
            &account_id,
            account_generation,
            unix_now_ms(),
        )
    })
}

#[tauri::command]
fn delete_room_state_for_account(
    state: State<'_, AppState>,
    room_id: String,
    account_id: Option<String>,
) -> Result<(), String> {
    validate_identifier(&room_id, "Room ID")?;
    if let Some(ref acct) = account_id {
        if !acct.is_empty() {
            validate_identifier(acct, "Account ID")?;
        }
    }
    with_store(&state, |store| {
        store.delete_room_state_for_account(&room_id, account_id.as_deref())
    })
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
        let err_guard = state.lan_mesh_error.read().await.clone();
        Err(err_guard.unwrap_or_else(|| "LAN UDP transport is not ready.".to_string()))
    }
}

#[tauri::command]
async fn send_unicast_lan_packet(
    state: State<'_, AppState>,
    target_addr: String,
    packet_json: String,
) -> Result<(), String> {
    let addr = validate_lan_udp_target(&target_addr)?;
    let validated = validate_outbound_lan_json(&packet_json)?;
    let guard = state.lan_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        handle
            .send_unicast_json(addr, validated)
            .await
            .map_err(|e| e.to_string())
    } else {
        let err_guard = state.lan_mesh_error.read().await.clone();
        Err(err_guard.unwrap_or_else(|| "LAN UDP transport is not ready.".to_string()))
    }
}

#[tauri::command]
fn get_peer_connections(state: State<'_, AppState>) -> Vec<PeerTransportSnapshot> {
    state.connection_registry.snapshots()
}

#[tauri::command]
fn set_resource_profile(
    state: State<'_, AppState>,
    profile: ResourceProfile,
) -> AdaptiveNetworkBudget {
    let budget = state.connection_registry.set_resource_profile(profile);
    // Peer relay is eligible only on desktop (non-Android) with GoodNetwork profile.
    let is_mobile = cfg!(target_os = "android");
    let relay_eligible = !is_mobile && matches!(profile, ResourceProfile::GoodNetwork);
    state.peer_relay.set_enabled(relay_eligible);
    budget
}

fn copy_unlocked_p2p_secret(state: &AppState) -> Result<[u8; 32], String> {
    let key_opt = state
        .p2p_secret_key
        .lock()
        .map_err(|_| "P2P identity key lock error.".to_string())?
        .as_ref()
        .map(|k| k.0);
    if let Some(bytes) = key_opt {
        return Ok(bytes);
    }
    let vault_err = state.vault_error.lock().ok().and_then(|g| g.clone());
    Err(vault_err.unwrap_or_else(|| {
        "Persistent P2P identity key is locked or unavailable; check OS vault access.".to_string()
    }))
}

async fn start_p2p_mesh_with_key(
    app_handle: tauri::AppHandle,
    p2p_mesh: Arc<RwLock<Option<QuinnTransport>>>,
    p2p_mesh_error: Arc<RwLock<Option<String>>>,
    reg: Arc<ConnectionRegistry>,
    verifier: Arc<Mutex<IncomingVerifier>>,
    store: Arc<Mutex<Result<LocalStore, String>>>,
    relay_config: RelayConfig,
    mut key_bytes: [u8; 32],
) -> Result<String, String> {
    let emitter = app_handle.clone();
    let res = QuinnTransport::start(&key_bytes, relay_config, reg, move |pkt| {
        let ctx = IngressContext {
            source_addr: pkt.source_addr,
            lane: pkt.lane,
            path_kind: pkt.path_kind,
            sender_endpoint_id: Some(pkt.sender_endpoint_id),
            now_ms: unix_now_ms() as u64,
            is_sync_replay: false,
        };
        process_inbound_with_verifier(&emitter, &verifier, &store, &pkt.packet_json, ctx);
    })
    .await;
    key_bytes.zeroize();
    match res {
        Ok(handle) => {
            let eid = handle.endpoint_id_string();
            let direct_addrs = handle.local_direct_addrs();
            let relay_urls = handle.local_relay_urls();
            let watch_app = app_handle.clone();
            let watch_eid = eid.clone();
            handle.spawn_addr_watcher(move |next_direct, next_relays| {
                let _ = watch_app.emit(
                    "devchat://p2p-status",
                    P2pStatusEvent {
                        ready: true,
                        endpoint_id: Some(watch_eid.clone()),
                        direct_addrs: next_direct,
                        relay_urls: next_relays,
                        error: None,
                    },
                );
            });
            *p2p_mesh.write().await = Some(handle);
            *p2p_mesh_error.write().await = None;
            let _ = app_handle.emit(
                "devchat://p2p-status",
                P2pStatusEvent {
                    ready: true,
                    endpoint_id: Some(eid.clone()),
                    direct_addrs,
                    relay_urls,
                    error: None,
                },
            );
            Ok(eid)
        }
        Err(err) => {
            let msg = format!("Cross-network P2P transport startup failed: {err}");
            *p2p_mesh.write().await = None;
            *p2p_mesh_error.write().await = Some(msg.clone());
            let _ = app_handle.emit(
                "devchat://p2p-status",
                P2pStatusEvent {
                    ready: false,
                    endpoint_id: None,
                    direct_addrs: Vec::new(),
                    relay_urls: Vec::new(),
                    error: Some(msg.clone()),
                },
            );
            Err(msg)
        }
    }
}

#[tauri::command]
async fn connect_and_send_p2p_packet(
    state: State<'_, AppState>,
    author_id: String,
    endpoint_id: String,
    direct_addrs: Vec<String>,
    relay_url: Option<String>,
    relayed_addr: Option<String>,
    lane: TrafficLane,
    packet_json: String,
) -> Result<TransportPathKind, String> {
    validate_identifier(&author_id, "Author ID")?;
    let validated = match lane {
        TrafficLane::Control => validate_outbound_lan_json(&packet_json)?,
        TrafficLane::Bulk => validate_outbound_bulk_tcp_json(&packet_json)?,
    };
    let parsed_raw: Vec<SocketAddr> = direct_addrs
        .iter()
        .take(16)
        .filter_map(|raw| raw.trim().parse::<SocketAddr>().ok())
        .collect();
    let parsed_addrs = collect_valid_direct_addrs(parsed_raw);
    let mut addr = build_endpoint_addr(&endpoint_id, &parsed_addrs, relay_url.as_deref())
        .map_err(|e| e.to_string())?;
    if let Some(raw_relayed) = relayed_addr {
        if let Ok(sa) = raw_relayed.trim().parse::<SocketAddr>() {
            if devchat_net::validate_external_direct_addr(sa) {
                addr.relayed_addr = Some(sa);
            }
        }
    }
    let guard = state.p2p_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        handle
            .connect_and_send_json(&author_id, addr, lane, &validated)
            .await
            .map_err(|e| e.to_string())
    } else {
        let vault_err = state.vault_error.lock().ok().and_then(|g| g.clone());
        let p2p_err = state.p2p_mesh_error.read().await.clone();
        Err(vault_err.or(p2p_err).unwrap_or_else(|| {
            "Cross-network P2P transport is initializing or unavailable.".to_string()
        }))
    }
}

#[tauri::command]
async fn punch_p2p_peer(
    state: State<'_, AppState>,
    direct_addrs: Vec<String>,
) -> Result<usize, String> {
    let parsed_raw: Vec<SocketAddr> = direct_addrs
        .iter()
        .take(12)
        .filter_map(|raw| raw.trim().parse::<SocketAddr>().ok())
        .collect();
    let parsed_addrs = collect_valid_direct_addrs(parsed_raw);
    if parsed_addrs.is_empty() {
        return Ok(0);
    }
    let guard = state.p2p_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        Ok(handle.send_hole_punch_probes(&parsed_addrs))
    } else {
        Ok(0)
    }
}

#[tauri::command]
async fn coordinate_p2p_punch_session(
    state: State<'_, AppState>,
    session_id: String,
    direct_addrs: Vec<String>,
    start_delay_ms: u64,
    duration_ms: u64,
) -> Result<usize, String> {
    validate_identifier(&session_id, "Punch session ID")?;
    let parsed_raw: Vec<SocketAddr> = direct_addrs
        .iter()
        .take(12)
        .filter_map(|raw| raw.trim().parse::<SocketAddr>().ok())
        .collect();
    let parsed_addrs = collect_valid_direct_addrs(parsed_raw);
    if parsed_addrs.is_empty() {
        return Ok(0);
    }
    let guard = state.p2p_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        handle
            .coordinate_punch_session(&session_id, &parsed_addrs, start_delay_ms, duration_ms)
            .map_err(|e| e.to_string())
    } else {
        Ok(0)
    }
}

#[tauri::command]
async fn cancel_p2p_punch_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, String> {
    validate_identifier(&session_id, "Punch session ID")?;
    let guard = state.p2p_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        Ok(handle.cancel_punch_session(&session_id))
    } else {
        Ok(false)
    }
}

#[tauri::command]
async fn disconnect_p2p_peer(
    state: State<'_, AppState>,
    endpoint_id: String,
    author_id: String,
) -> Result<(), String> {
    validate_identifier(&author_id, "Author ID")?;
    let guard = state.p2p_mesh.read().await;
    if let Some(handle) = guard.as_ref() {
        handle.disconnect_peer(&endpoint_id, &author_id).await;
    } else {
        state.connection_registry.remove_peer(&author_id);
    }
    Ok(())
}

#[tauri::command]
async fn configure_p2p_relay(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    relay_config: RelayConfig,
) -> Result<Option<String>, String> {
    validate_relay_config(&relay_config)?;
    let key_copy = copy_unlocked_p2p_secret(&state)?;
    {
        let mut cfg_guard = state.p2p_relay_config.write().await;
        *cfg_guard = relay_config.clone();
    }
    if let Some(old) = state.p2p_mesh.write().await.take() {
        old.close().await;
    }
    let reg = Arc::clone(&state.connection_registry);
    let eid = start_p2p_mesh_with_key(
        app,
        Arc::clone(&state.p2p_mesh),
        Arc::clone(&state.p2p_mesh_error),
        reg,
        Arc::clone(&state.verifier),
        Arc::clone(&state.store),
        relay_config,
        key_copy,
    )
    .await?;
    Ok(Some(eid))
}

#[tauri::command]
fn sync_peer_relay_room_members(
    state: State<'_, AppState>,
    room_id: String,
    active_member_ids: Vec<String>,
) -> Result<(), String> {
    validate_identifier(&room_id, "Room ID")?;
    state
        .peer_relay
        .set_room_members(&room_id, &active_member_ids);
    Ok(())
}

#[tauri::command]
fn evaluate_peer_relay(
    state: State<'_, AppState>,
    envelope_json: String,
    local_peer_id: String,
    profile: ResourceProfile,
) -> Result<Option<String>, String> {
    use devchat_net::{PeerRelayEnvelope, RelayDecision};
    use std::time::{SystemTime, UNIX_EPOCH};

    let envelope: PeerRelayEnvelope =
        serde_json::from_str(&envelope_json).map_err(|e| format!("invalid relay envelope: {e}"))?;

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let decision = state
        .peer_relay
        .evaluate_forward(&envelope, &local_peer_id, profile, now_ms);

    match decision {
        RelayDecision::Forward(forwarded) => {
            // Return the inner opaque payload for the recipient to process
            Ok(Some(forwarded.opaque_payload_json))
        }
        RelayDecision::Reject(_reason) => Ok(None),
    }
}

#[tauri::command]
async fn send_bulk_tcp_packet(
    state: State<'_, AppState>,
    target_addr: String,
    packet_json: String,
) -> Result<(), String> {
    let addr = validate_bulk_tcp_target(&target_addr)?;
    let validated = validate_outbound_bulk_tcp_json(&packet_json)?;
    let guard = state.bulk_tcp.read().await;
    if let Some(handle) = guard.as_ref() {
        handle
            .send_json(addr, validated)
            .await
            .map_err(|e| e.to_string())
    } else {
        Err("Bulk TCP transport is unavailable.".to_string())
    }
}

#[tauri::command]
fn take_cli_staged_file(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<CliStagedFilePayload, String> {
    validate_identifier(&request_id, "CLI Request ID")?;
    let entry = {
        let mut guard = state
            .pending_cli_files
            .lock()
            .map_err(|_| "CLI queue lock error.".to_string())?;
        let idx = guard
            .iter()
            .position(|item| item.request_id == request_id)
            .ok_or_else(|| "CLI staged file request not found or expired.".to_string())?;
        guard.remove(idx)
    };
    let canonical = validate_cli_file_path(&entry.file_path).map_err(|e| e.to_string())?;
    let bytes = std::fs::read(&canonical).map_err(|e| format!("Unable to read CLI file: {e}"))?;
    Ok(CliStagedFilePayload {
        request_id: entry.request_id,
        room: entry.room,
        sanitized_name: entry.sanitized_name,
        size: bytes.len() as u64,
        bytes_base64: BASE64.encode(&bytes),
    })
}

#[tauri::command]
async fn validate_localhost_share(
    port: u16,
    duration_minutes: u32,
    bind_all_interfaces: bool,
    approved: bool,
) -> Result<bool, String> {
    validate_localhost_share_config(port, duration_minutes, bind_all_interfaces, approved)?;
    let connect = tokio::time::timeout(
        std::time::Duration::from_millis(600),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await;
    match connect {
        Ok(Ok(_stream)) => Ok(true),
        _ => Err(format!(
            "No local development server responded on 127.0.0.1:{port}."
        )),
    }
}

#[cfg(test)]
fn validate_rendezvous_server_input(server_addr: &str) -> Result<String, String> {
    parse_rendezvous_endpoint(server_addr)
        .map(|ep| ep.canonical())
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn announce_rendezvous(
    state: State<'_, AppState>,
    server_addr: String,
    author_id: String,
    direct_addrs: Vec<String>,
    room_tags: Vec<String>,
    ttl_ms: Option<u64>,
    custom_ca_pem: Option<String>,
) -> Result<SignedPeerAnnouncement, String> {
    validate_identifier(&author_id, "Author ID")?;
    let client = RendezvousClient::from_endpoint_with_ca(&server_addr, custom_ca_pem.as_deref())
        .map_err(|e| e.to_string())?;
    let (live_addrs, live_relays, live_relayed_addr) = {
        let guard = state.p2p_mesh.read().await;
        if let Some(handle) = guard.as_ref() {
            (
                handle.local_direct_addrs(),
                handle.local_relay_urls(),
                handle.local_relayed_addr(),
            )
        } else {
            (Vec::new(), Vec::new(), None)
        }
    };
    let combined_raw: Vec<SocketAddr> = direct_addrs
        .iter()
        .chain(live_addrs.iter())
        .filter_map(|raw| raw.trim().parse::<SocketAddr>().ok())
        .collect();
    let sanitized_addrs: Vec<String> = collect_valid_direct_addrs(combined_raw)
        .into_iter()
        .map(|sa| sa.to_string())
        .collect();
    let relay_url = {
        let cfg = state.p2p_relay_config.read().await;
        match cfg.mode {
            RelayConfigMode::Disabled => None,
            RelayConfigMode::Custom => cfg
                .custom_relay_urls
                .iter()
                .find(|u| u.trim().starts_with("https://"))
                .cloned()
                .or_else(|| live_relays.into_iter().find(|u| u.starts_with("https://"))),
            RelayConfigMode::DefaultPublic => live_relays
                .into_iter()
                .find(|u| u.starts_with("https://")),
        }
    };
    let mut p2p_seed = copy_unlocked_p2p_secret(&state)?;
    let mut rnd = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut rnd);
    let nonce = hex::encode(rnd);
    let issued_at = unix_now_ms().max(0) as u64;
    let sign_res = SignedPeerAnnouncement::sign_new_with_seed(
        &p2p_seed,
        author_id,
        relay_url,
        live_relayed_addr,
        sanitized_addrs,
        room_tags.into_iter().take(16).collect(),
        issued_at,
        ttl_ms.unwrap_or(180_000),
        nonce,
    );
    p2p_seed.zeroize();
    let ann = sign_res.map_err(|e| e.to_string())?;
    client.announce(&ann).await.map_err(|e| e.to_string())?;
    Ok(ann)
}

#[tauri::command]
async fn lookup_rendezvous_peer(
    server_addr: String,
    endpoint_id: String,
    custom_ca_pem: Option<String>,
) -> Result<Option<SignedPeerAnnouncement>, String> {
    let client = RendezvousClient::from_endpoint_with_ca(&server_addr, custom_ca_pem.as_deref())
        .map_err(|e| e.to_string())?;
    client
        .lookup_peer(endpoint_id.trim())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn lookup_rendezvous_author(
    server_addr: String,
    author_id: String,
    custom_ca_pem: Option<String>,
) -> Result<Option<SignedPeerAnnouncement>, String> {
    let client = RendezvousClient::from_endpoint_with_ca(&server_addr, custom_ca_pem.as_deref())
        .map_err(|e| e.to_string())?;
    client
        .lookup_peer_by_author(author_id.trim())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn lookup_rendezvous_room(
    server_addr: String,
    room_tag: String,
    custom_ca_pem: Option<String>,
) -> Result<Vec<SignedPeerAnnouncement>, String> {
    let client = RendezvousClient::from_endpoint_with_ca(&server_addr, custom_ca_pem.as_deref())
        .map_err(|e| e.to_string())?;
    client
        .lookup_room_tag(room_tag.trim())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_rendezvous_health(
    server_addr: String,
    custom_ca_pem: Option<String>,
) -> Result<(), String> {
    let client = RendezvousClient::from_endpoint_with_ca(&server_addr, custom_ca_pem.as_deref())
        .map_err(|e| e.to_string())?;
    client.healthcheck().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn notify_network_changed(
    state: State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let (direct_addrs, relay_urls) = if let Some(handle) = state.p2p_mesh.read().await.as_ref() {
        handle.reset_paths_on_network_change().await;
        (handle.local_direct_addrs(), handle.local_relay_urls())
    } else {
        (Vec::new(), Vec::new())
    };
    let _ = app.emit(
        "devchat://network-changed",
        serde_json::json!({
            "interfaces": enumerate_lan_interfaces(),
            "directAddrs": direct_addrs,
            "relayUrls": relay_urls,
        }),
    );
    Ok(())
}

#[cfg(not(target_os = "android"))]
async fn run_authenticated_cli_bridge(
    app_handle: tauri::AppHandle,
    pending_cli_files: Arc<Mutex<Vec<StagedCliFile>>>,
) {
    let Ok(listener) = TcpListener::bind("127.0.0.1:0").await else {
        return;
    };
    let Ok(local_addr) = listener.local_addr() else {
        return;
    };

    let mut token_bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut token_bytes);
    let expected_token = hex::encode(token_bytes);

    let bridge_path = default_cli_bridge_path();
    if let Some(parent) = bridge_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let descriptor = CliBridgeDescriptor {
        port: local_addr.port(),
        token: expected_token.clone(),
        pid: std::process::id(),
    };
    if let Ok(json) = serde_json::to_vec_pretty(&descriptor) {
        let _ = std::fs::write(&bridge_path, json);
    }

    loop {
        let Ok((mut stream, _peer)) = listener.accept().await else {
            break;
        };
        let expected = expected_token.clone();
        let queue = Arc::clone(&pending_cli_files);
        let emitter = app_handle.clone();

        tokio::spawn(async move {
            let mut line = String::new();
            let mut reader = BufReader::new(&mut stream).take(16 * 1024);
            let resp = match reader.read_line(&mut line).await {
                Ok(n) if n > 0 => match serde_json::from_str::<CliSendRequest>(line.trim()) {
                    Ok(req) => {
                        if !constant_time_eq(req.token.as_bytes(), expected.as_bytes()) {
                            CliSendResponse {
                                ok: false,
                                message: "Unauthorized CLI token.".to_string(),
                                request_id: None,
                                sanitized_name: None,
                            }
                        } else if req.room.trim().is_empty()
                            || req.room.len() > MAX_ROOM_SELECTOR_BYTES
                            || req.room.chars().any(|c| c.is_control())
                        {
                            CliSendResponse {
                                ok: false,
                                message: "Invalid room selector.".to_string(),
                                request_id: None,
                                sanitized_name: None,
                            }
                        } else {
                            match validate_cli_file_path(Path::new(&req.file_path)) {
                                Ok(canonical) => {
                                    let raw_name = canonical
                                        .file_name()
                                        .and_then(|n| n.to_str())
                                        .unwrap_or("cli-file");
                                    let sanitized = sanitize_windows_filename(raw_name);
                                    let size =
                                        std::fs::metadata(&canonical).map(|m| m.len()).unwrap_or(0);
                                    let mut req_bytes = [0u8; 16];
                                    rand::thread_rng().fill_bytes(&mut req_bytes);
                                    let request_id = hex::encode(req_bytes);

                                    let mut queued = false;
                                    if let Ok(mut guard) = queue.lock() {
                                        if guard.len() >= MAX_PENDING_CLI_FILES {
                                            guard.remove(0);
                                        }
                                        guard.push(StagedCliFile {
                                            request_id: request_id.clone(),
                                            room: req.room.trim().to_string(),
                                            file_path: canonical,
                                            sanitized_name: sanitized.clone(),
                                        });
                                        queued = true;
                                    }

                                    if queued {
                                        let _ = emitter.emit(
                                            "devchat://cli-file-offer",
                                            CliFileOfferEvent {
                                                request_id: request_id.clone(),
                                                room: req.room.trim().to_string(),
                                                sanitized_name: sanitized.clone(),
                                                size,
                                            },
                                        );
                                        CliSendResponse {
                                            ok: true,
                                            message: "Queued for confirmation in DevChat desktop."
                                                .to_string(),
                                            request_id: Some(request_id),
                                            sanitized_name: Some(sanitized),
                                        }
                                    } else {
                                        CliSendResponse {
                                            ok: false,
                                            message: "Failed to stage CLI file.".to_string(),
                                            request_id: None,
                                            sanitized_name: None,
                                        }
                                    }
                                }
                                Err(err) => CliSendResponse {
                                    ok: false,
                                    message: err.to_string(),
                                    request_id: None,
                                    sanitized_name: None,
                                },
                            }
                        }
                    }
                    Err(_) => CliSendResponse {
                        ok: false,
                        message: "Malformed CLI request JSON.".to_string(),
                        request_id: None,
                        sanitized_name: None,
                    },
                },
                _ => CliSendResponse {
                    ok: false,
                    message: "Empty or oversized CLI request.".to_string(),
                    request_id: None,
                    sanitized_name: None,
                },
            };

            if let Ok(mut out) = serde_json::to_vec(&resp) {
                out.push(b'\n');
                let _ = stream.write_all(&out).await;
                let _ = stream.flush().await;
            }
        });
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let db_path = default_db_path();
    let (p2p_key_opt, p2p_key_copy, initial_vault_error) =
        match load_or_create_p2p_secret_key(&db_path) {
            Ok(secret) => {
                let copy = secret.0;
                (Some(secret), Some(copy), None)
            }
            Err(err) => (None, None, Some(err)),
        };
    let store = Arc::new(Mutex::new(
        LocalStore::open(&db_path)
            .map_err(|e| format!("Failed to open protected local database: {e}")),
    ));
    let store_for_p2p = Arc::clone(&store);
    let store_for_tcp = Arc::clone(&store);
    let store_for_lan = Arc::clone(&store);
    let verifier = Arc::new(Mutex::new(IncomingVerifier::new(
        QueueLimits::platform_default(),
    )));
    let verifier_for_p2p = Arc::clone(&verifier);
    let verifier_for_tcp = Arc::clone(&verifier);
    let verifier_for_lan = Arc::clone(&verifier);

    let lan_mesh = Arc::new(RwLock::new(None));
    let lan_mesh_setup = Arc::clone(&lan_mesh);
    let lan_mesh_error = Arc::new(RwLock::new(None));
    let lan_mesh_error_setup = Arc::clone(&lan_mesh_error);
    let bulk_tcp = Arc::new(RwLock::new(None));
    let bulk_tcp_setup = Arc::clone(&bulk_tcp);
    let p2p_mesh = Arc::new(RwLock::new(None));
    let p2p_mesh_setup = Arc::clone(&p2p_mesh);
    let p2p_mesh_error = Arc::new(RwLock::new(None));
    let p2p_mesh_error_setup = Arc::clone(&p2p_mesh_error);
    let p2p_relay_config = Arc::new(RwLock::new(RelayConfig::default()));
    let is_mobile = cfg!(target_os = "android");
    let initial_profile = if is_mobile {
        ResourceProfile::MobileBattery
    } else {
        ResourceProfile::GoodNetwork
    };
    let initial_relay_eligible =
        !is_mobile && matches!(initial_profile, ResourceProfile::GoodNetwork);
    let peer_relay = Arc::new(PeerRelayService::new(initial_relay_eligible, is_mobile));
    let connection_registry = Arc::new(ConnectionRegistry::default());
    let reg_setup = Arc::clone(&connection_registry);
    let pending_cli_files = Arc::new(Mutex::new(Vec::new()));
    let cli_queue_setup = Arc::clone(&pending_cli_files);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            store,
            db_path,
            vault_error: Mutex::new(initial_vault_error.clone()),
            lan_mesh,
            lan_mesh_error,
            bulk_tcp,
            p2p_mesh,
            p2p_mesh_error,
            p2p_secret_key: Mutex::new(p2p_key_opt),
            p2p_relay_config,
            peer_relay,
            connection_registry,
            pending_cli_files,
            verifier,
            reset_status: Arc::new(Mutex::new(AccountResetStatus::Idle)),
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            if let Some(key_bytes) = p2p_key_copy {
                let p2p_app_handle = app_handle.clone();
                let p2p_err_handle = Arc::clone(&p2p_mesh_error_setup);
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = start_p2p_mesh_with_key(
                        p2p_app_handle,
                        p2p_mesh_setup,
                        p2p_err_handle.clone(),
                        reg_setup,
                        verifier_for_p2p,
                        store_for_p2p,
                        RelayConfig::default(),
                        key_bytes,
                    )
                    .await
                    {
                        *p2p_err_handle.write().await = Some(err);
                    }
                });
            } else if let Some(vault_err) = initial_vault_error {
                let p2p_err_handle = Arc::clone(&p2p_mesh_error_setup);
                tauri::async_runtime::spawn(async move {
                    *p2p_err_handle.write().await = Some(vault_err);
                });
            }
            #[cfg(not(target_os = "android"))]
            {
                let cli_app_handle = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    run_authenticated_cli_bridge(cli_app_handle, cli_queue_setup).await;
                });
            }
            #[cfg(target_os = "android")]
            let _ = cli_queue_setup;
            let tcp_app_handle = app_handle.clone();
            tauri::async_runtime::spawn(async move {
                let emitter = tcp_app_handle;
                if let Ok(handle) = BulkTcpHandle::start(move |packet_json, source_addr| {
                    let ctx = IngressContext {
                        source_addr: source_addr.to_string(),
                        lane: TrafficLane::Bulk,
                        path_kind: TransportPathKind::LanDirect,
                        sender_endpoint_id: None,
                        now_ms: unix_now_ms() as u64,
                        is_sync_replay: false,
                    };
                    process_inbound_with_verifier(&emitter, &verifier_for_tcp, &store_for_tcp, &packet_json, ctx);
                })
                .await
                {
                    let mut guard = bulk_tcp_setup.write().await;
                    *guard = Some(handle);
                }
            });
            tauri::async_runtime::spawn(async move {
                let emitter = app_handle.clone();
                match LanMeshHandle::start(move |packet_json, source_addr| {
                    let ctx = IngressContext {
                        source_addr: source_addr.to_string(),
                        lane: TrafficLane::Control,
                        path_kind: TransportPathKind::LanDirect,
                        sender_endpoint_id: None,
                        now_ms: unix_now_ms() as u64,
                        is_sync_replay: false,
                    };
                    process_inbound_with_verifier(&emitter, &verifier_for_lan, &store_for_lan, &packet_json, ctx);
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
            get_account_reset_status,
            sync_verifier_rooms,
            drain_verifier_events,
            mark_verifier_sync_active,
            load_spooled_verified_messages,
            load_spooled_verified_messages_page,
            prune_expired_spooled_verified_messages,
            ack_spooled_verified_message,
            record_verifier_seen_message,
            quarantine_store_file,
            quarantine_read_for_save,
            quarantine_export_saf,
            quarantine_delete_file,
            index_message_fts,
            search_room_fts,
            delete_room_fts,
            ack_pending_sync_notices,
            get_workspace_revision,
            commit_workspace_with_acks,
            is_message_committed_for_account,
            load_due_ack_intents,
            update_ack_intent,
            enqueue_verified_reack_intent,
            delete_room_state_for_account,
            broadcast_lan_packet,
            send_unicast_lan_packet,
            send_bulk_tcp_packet,
            get_peer_connections,
            set_resource_profile,
            connect_and_send_p2p_packet,
            punch_p2p_peer,
            coordinate_p2p_punch_session,
            cancel_p2p_punch_session,
            disconnect_p2p_peer,
            configure_p2p_relay,
            sync_peer_relay_room_members,
            evaluate_peer_relay,
            take_cli_staged_file,
            validate_localhost_share,
            announce_rendezvous,
            lookup_rendezvous_peer,
            lookup_rendezvous_author,
            lookup_rendezvous_room,
            check_rendezvous_health,
            notify_network_changed
        ])
        .run(tauri::generate_context!())
        .expect("error while running DevChat Windows desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestAeadVault {
        key_base64: String,
    }

    impl TestAeadVault {
        fn random() -> Self {
            Self {
                key_base64: devchat_crypto::generate_room_key_base64(),
            }
        }
    }

    impl devchat_crypto::vault::SecretVault for TestAeadVault {
        fn backend_name(&self) -> &'static str {
            "test-xchacha20-poly1305"
        }

        fn is_os_backed(&self) -> bool {
            false
        }

        fn protect(&self, plaintext: &[u8]) -> Result<Vec<u8>, devchat_crypto::CryptoError> {
            let ct = devchat_crypto::encrypt_room_payload(
                &self.key_base64,
                b"devchat-test-aead-vault-v1",
                plaintext,
            )?;
            Ok(ct.into_bytes())
        }

        fn unprotect(&self, ciphertext: &[u8]) -> Result<Vec<u8>, devchat_crypto::CryptoError> {
            let hex_str = std::str::from_utf8(ciphertext)
                .map_err(|_| devchat_crypto::CryptoError::DecryptionFailed)?;
            devchat_crypto::decrypt_room_payload(
                &self.key_base64,
                b"devchat-test-aead-vault-v1",
                hex_str,
            )
        }
    }

    #[test]
    fn redacts_full_db_path_to_filename() {
        for (raw, expected) in [
            (r"C:\Users\secret_user\AppData\Local\DevChat\devchat.db", "devchat.db"),
            ("C:/Users/secret_user/AppData/Local/DevChat/devchat.db", "devchat.db"),
            ("/home/user/.local/share/devchat/devchat.db", "devchat.db"),
            ("devchat.db", "devchat.db"),
            ("", "devchat.db"),
            (r"C:\Users\secret_user\AppData\Local\DevChat\devchat.db\", "devchat.db"),
            ("/home/user/.local/share/devchat/devchat.db/", "devchat.db"),
            (r"C:\", "devchat.db"),
            ("/", "devchat.db"),
        ] {
            let p = PathBuf::from(raw);
            let redacted = redacted_db_filename(&p);
            assert_eq!(redacted, expected, "input={raw}");
            assert!(!redacted.contains('\\') && !redacted.contains('/'));
        }
    }

    #[test]
    fn validates_workspace_payload_boundary() {
        assert!(validate_workspace_payload(r#"{"version":2}"#).is_ok());
        assert!(validate_workspace_payload("").is_err());
        assert!(validate_workspace_payload("[]").is_err());
        assert!(validate_workspace_payload("{not json}").is_err());
        let oversized = format!(
            r#"{{"pad":"{}"}}"#,
            "x".repeat(MAX_WORKSPACE_JSON_BYTES + 1)
        );
        assert!(validate_workspace_payload(&oversized).is_err());
        assert!(validate_workspace_payload(
            r#"{"identity":{"authorId":"a","displayName":"Alice","publicKeyJwk":{"kty":"EC","crv":"P-256","x":"x1","y":"y1"},"privateKeyJwk":{"kty":"EC","crv":"P-256","x":"x1","y":"y1","d":"d1"}}}"#
        )
        .is_ok());
        assert!(validate_workspace_payload(
            r#"{"identity":{"authorId":"a","displayName":"Alice","publicKeyJwk":{"x":"x1","y":"y1"},"privateKeyJwk":{"x":"x2","y":"y1","d":"d1"}}}"#
        )
        .is_err());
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

    #[test]
    fn enforces_cli_constant_time_token_and_localhost_share_bounds() {
        assert!(constant_time_eq(b"secret-token-123", b"secret-token-123"));
        assert!(!constant_time_eq(b"secret-token-123", b"secret-token-124"));
        assert!(!constant_time_eq(b"short", b"longer"));

        assert!(validate_localhost_share_config(3000, 15, false, true).is_ok());
        assert!(validate_localhost_share_config(80, 15, false, true).is_err());
        assert!(validate_localhost_share_config(3000, 0, false, true).is_err());
        assert!(validate_localhost_share_config(3000, 180, false, true).is_err());
        assert!(validate_localhost_share_config(3000, 15, true, true).is_err());
        assert!(validate_localhost_share_config(3000, 15, false, false).is_err());
    }

    #[test]
    fn validates_bulk_tcp_targets_and_frames() {
        assert!(validate_bulk_tcp_target("192.168.1.42:41740").is_ok());
        assert!(validate_bulk_tcp_target("127.0.0.1:41740").is_ok());
        assert!(validate_bulk_tcp_target("0.0.0.0:41740").is_err());
        assert!(validate_bulk_tcp_target("224.0.0.1:41740").is_err());
        assert!(validate_bulk_tcp_target("192.168.1.42:0").is_err());
        assert!(validate_lan_udp_target("192.168.1.42:41739").is_ok());
        assert!(validate_lan_udp_target("[2001:db8::1]:41739").is_ok());
        assert!(validate_lan_udp_target("0.0.0.0:41739").is_err());
        assert!(validate_lan_udp_target("192.168.1.42:0").is_err());
        assert!(validate_outbound_bulk_tcp_json(r#"{"type":"file_chunk","chunkIndex":1}"#).is_ok());
        assert!(validate_outbound_bulk_tcp_json(r#"{"type":"data","body":"hi"}"#).is_err());
    }

    #[test]
    fn validates_rendezvous_server_input_and_relay_config() {
        assert_eq!(
            validate_rendezvous_server_input("192.168.1.10:8787").unwrap(),
            "192.168.1.10:8787"
        );
        assert_eq!(
            validate_rendezvous_server_input("https://rendezvous.devchat.example").unwrap(),
            "rendezvous.devchat.example:443"
        );
        assert!(validate_rendezvous_server_input("rendezvous.devchat.example:8787").is_ok());
        assert!(validate_rendezvous_server_input("no-port").is_err());
        assert!(
            validate_rendezvous_server_input("http://rendezvous.devchat.example:8787").is_err()
        );
        assert!(validate_rendezvous_server_input("https://host:8787/path").is_err());
        assert!(validate_rendezvous_server_input("bad\nhost:8787").is_err());

        assert!(validate_relay_config(&RelayConfig::default()).is_ok());
        assert!(validate_relay_config(&RelayConfig {
            mode: RelayConfigMode::Custom,
            custom_relay_urls: vec![],
            insecure_skip_relay_cert_verify: false,
        })
        .is_err());
        assert!(validate_relay_config(&RelayConfig {
            mode: RelayConfigMode::Custom,
            custom_relay_urls: vec!["https://relay.example.com".to_string()],
            insecure_skip_relay_cert_verify: false,
        })
        .is_ok());
        assert!(validate_relay_config(&RelayConfig {
            mode: RelayConfigMode::Custom,
            custom_relay_urls: vec![
                "turn:turn.example.com:3478?username=alice&password=secret".to_string()
            ],
            insecure_skip_relay_cert_verify: false,
        })
        .is_ok());
        assert!(validate_relay_config(&RelayConfig {
            mode: RelayConfigMode::Custom,
            custom_relay_urls: vec!["turn:alice:secret@turn.example.com:3478".to_string()],
            insecure_skip_relay_cert_verify: false,
        })
        .is_err());
    }

    #[test]
    fn preserves_corrupted_p2p_key_and_roundtrips_valid_dpapi_key() {
        let unique = format!(
            "devchat-win-p2p-key-test-{}-{}",
            std::process::id(),
            unix_now_ms()
        );
        let dir = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        let db_path = dir.join("devchat.db");
        let key_path = dir.join("devchat_p2p.key");
        let sentinel = b"corrupted-or-unsealable-key-bytes".to_vec();
        std::fs::write(&key_path, &sentinel).expect("write sentinel sealed key");

        let res = load_or_create_p2p_secret_key(&db_path);
        assert!(
            res.is_err(),
            "corrupted key must fail instead of returning ephemeral key"
        );
        assert_eq!(
            std::fs::read(&key_path).expect("sealed key file preserved"),
            sentinel
        );
        assert!(!dir.join("devchat_p2p.key.tmp").exists());

        if platform_default_vault().is_os_backed() {
            let clean_dir = dir.join("clean");
            let clean_db = clean_dir.join("devchat.db");
            let created = load_or_create_p2p_secret_key(&clean_db).expect("creates sealed key");
            let reloaded = load_or_create_p2p_secret_key(&clean_db).expect("reloads sealed key");
            assert_eq!(created.0, reloaded.0);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_quarantine_hash_magic_bytes_and_sealed_roundtrip() {
        let unique = format!("devchat-win-qtest-{}-{}", std::process::id(), unix_now_ms());
        let qdir = std::env::temp_dir().join(unique);
        let payload = b"Safe documentation content for DevChat Windows.".to_vec();
        let hash_hex = hex::encode(Sha256::digest(&payload));

        let test_vault = TestAeadVault::random();
        let wrong_vault = TestAeadVault::random();

        assert!(store_quarantined_bytes_with_vault(
            &qdir,
            "file_exec01",
            &hash_hex,
            "malware.exe",
            &payload,
            &test_vault,
        )
        .is_err());

        let fake_exe = b"MZ\x90\x00not_a_text_file".to_vec();
        let fake_hash = hex::encode(Sha256::digest(&fake_exe));
        assert!(store_quarantined_bytes_with_vault(
            &qdir,
            "file_mztest01",
            &fake_hash,
            "readme.txt",
            &fake_exe,
            &test_vault,
        )
        .is_err());

        assert!(store_quarantined_bytes_with_vault(
            &qdir,
            "../evil",
            &hash_hex,
            "notes.txt",
            &payload,
            &test_vault,
        )
        .is_err());

        assert!(store_quarantined_bytes_with_vault(
            &qdir,
            "file_good0001",
            &"0".repeat(64),
            "notes.txt",
            &payload,
            &test_vault,
        )
        .is_err());

        let stored_path = store_quarantined_bytes_with_vault(
            &qdir,
            "file_good0001",
            &hash_hex,
            "../../notes.txt",
            &payload,
            &test_vault,
        )
        .expect("store valid file into quarantine");
        assert!(stored_path.ends_with("file_good0001.qbin"));
        let loaded = load_quarantined_bytes_with_vault(&qdir, "file_good0001", &test_vault)
            .expect("load unsealed file");
        assert_eq!(loaded, payload);

        // Wrong AEAD key must fail cleanly.
        assert!(load_quarantined_bytes_with_vault(&qdir, "file_good0001", &wrong_vault).is_err());

        // Tampered ciphertext must fail authentication.
        let original_sealed = std::fs::read(&stored_path).unwrap();
        let mut tampered = original_sealed.clone();
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'0' { b'1' } else { b'0' };
        std::fs::write(&stored_path, &tampered).unwrap();
        assert!(load_quarantined_bytes_with_vault(&qdir, "file_good0001", &test_vault).is_err());

        // Truncated/corrupted payload must fail cleanly.
        std::fs::write(&stored_path, b"corrupt").unwrap();
        assert!(load_quarantined_bytes_with_vault(&qdir, "file_good0001", &test_vault).is_err());

        // Restore valid sealed bytes for genuine OS vault exercise when available.
        std::fs::write(&stored_path, &original_sealed).unwrap();
        if platform_default_vault().is_os_backed() {
            let os_stored = store_quarantined_bytes_in_dir(
                &qdir,
                "file_os0001",
                &hash_hex,
                "os-notes.txt",
                &payload,
            )
            .expect("store via OS vault");
            assert!(os_stored.ends_with("file_os0001.qbin"));
            assert_eq!(
                load_quarantined_bytes_in_dir(&qdir, "file_os0001").unwrap(),
                payload
            );
        }
        let _ = std::fs::remove_dir_all(&qdir);
    }

    #[test]
    fn failed_notice_emit_preserves_required_notices_and_recovers_via_retry_and_durable_spool() {
        let store = Arc::new(Mutex::new(Ok(LocalStore::open_in_memory().unwrap())));
        let verifier = Arc::new(Mutex::new(devchat_net::verifier::IncomingVerifier::new(
            devchat_net::verifier::QueueLimits::desktop(),
        )));

        {
            let mut guard = verifier.lock().unwrap();
            for i in 0..(devchat_net::verifier::MAX_REQUIRED_SYNC_NOTICES + 2) {
                let evt = VerifiedEvent::UnknownSenderNeedsLogSync {
                    room_id: "room-sync".to_string(),
                    sender_id: format!("peer-{i}"),
                };
                if let Err(overflow) = guard.push_notice(evt) {
                    persist_required_notice_to_store(&store, &overflow).unwrap();
                }
            }
        }

        // First flush fails on the very first event -> requeues cleanly and keeps remaining notices safe
        let mut attempt = 0usize;
        let needs_retry = flush_verifier_events_with_emitter(&verifier, &store, |_| {
            attempt += 1;
            Err("webview unavailable".to_string())
        });
        assert!(needs_retry);
        assert_eq!(attempt, 1);

        // Next retry succeeds -> delivers all in-memory required notices AND all overflow durable notices cleanly
        let mut delivered_senders = Vec::new();
        let still_needs_retry = flush_verifier_events_with_emitter(&verifier, &store, |evt| {
            if let VerifiedEvent::UnknownSenderNeedsLogSync { sender_id, .. } = evt {
                delivered_senders.push(sender_id.clone());
            }
            Ok(())
        });
        assert!(!still_needs_retry);
        assert_eq!(
            delivered_senders.len(),
            devchat_net::verifier::MAX_REQUIRED_SYNC_NOTICES + 2
        );
        assert!(delivered_senders.contains(&"peer-0".to_string()));
        assert!(delivered_senders.contains(&format!(
            "peer-{}",
            devchat_net::verifier::MAX_REQUIRED_SYNC_NOTICES + 1
        )));
    }

    #[test]
    fn durable_notices_handle_db_write_read_ack_errors_restart_and_duplicates() {
        // 1. Database write failure propagates error rather than silently discarding
        let locked_store: Arc<Mutex<Result<LocalStore, String>>> =
            Arc::new(Mutex::new(Err("disk io error".to_string())));
        let evt = VerifiedEvent::UnknownSenderNeedsLogSync {
            room_id: "r-err".to_string(),
            sender_id: "p-err".to_string(),
        };
        assert!(persist_required_notice_to_store(&locked_store, &evt).is_err());

        // 2. Database read failure forces retry instead of clearing queue status
        let verifier = Arc::new(Mutex::new(devchat_net::verifier::IncomingVerifier::new(
            devchat_net::verifier::QueueLimits::desktop(),
        )));
        let read_fail_retry = flush_verifier_events_with_ops(
            &verifier,
            |_| Ok(()),
            |_| Err("sqlite read busy".to_string()),
            |_, _| Ok(true),
            |_| Ok(()),
        );
        assert!(read_fail_retry);

        // 3. Acknowledgement failure keeps retry alive without corrupting delivered state
        verifier.lock().unwrap().push_notice(evt.clone()).unwrap();
        let mut ack_fail_delivered = 0usize;
        let ack_fail_retry = flush_verifier_events_with_ops(
            &verifier,
            |_| Ok(()),
            |_| Ok(vec![("r-err".to_string(), "p-err".to_string())]),
            |_, _| Err("sqlite ack locked".to_string()),
            |_| {
                ack_fail_delivered += 1;
                Ok(())
            },
        );
        assert!(ack_fail_retry);
        // Same (r-err, p-err) is deduplicated across in-memory + durable pass!
        assert_eq!(ack_fail_delivered, 1);

        // 4. Restart recovery + duplicate notice deduplication via real file SQLite store
        let db_path = std::env::temp_dir().join(format!(
            "devchat-notice-restart-{}-{}.db",
            std::process::id(),
            unix_now_ms()
        ));
        {
            let opened = Arc::new(Mutex::new(Ok(LocalStore::open(&db_path).unwrap())));
            persist_required_notice_to_store(&opened, &evt).unwrap();
            // Duplicate persistence call is idempotent
            persist_required_notice_to_store(&opened, &evt).unwrap();
        }
        // Reopen database after simulated restart -> notice survives and drains cleanly once
        let reopened_store = Arc::new(Mutex::new(Ok(LocalStore::open(&db_path).unwrap())));
        let fresh_verifier = Arc::new(Mutex::new(devchat_net::verifier::IncomingVerifier::new(
            devchat_net::verifier::QueueLimits::desktop(),
        )));
        fresh_verifier.lock().unwrap().push_notice(evt.clone()).unwrap();
        let drained = drain_verifier_events_with_store(&fresh_verifier, &reopened_store).unwrap();
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            VerifiedEvent::UnknownSenderNeedsLogSync { room_id, sender_id }
                if room_id == "r-err" && sender_id == "p-err"
        ));
        // Before explicit ACK, durable notice remains safely queued across repeated drains.
        assert_eq!(
            drain_verifier_events_with_store(&fresh_verifier, &reopened_store)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            ack_pending_sync_notices_with_store(
                &reopened_store,
                vec![("r-err".to_string(), "p-err".to_string())],
            )
            .unwrap(),
            1
        );
        assert!(drain_verifier_events_with_store(&fresh_verifier, &reopened_store)
            .unwrap()
            .is_empty());

        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(db_path.with_file_name(format!(
            "{}-wal",
            db_path.file_name().unwrap().to_string_lossy()
        )));
        let _ = std::fs::remove_file(db_path.with_file_name(format!(
            "{}-shm",
            db_path.file_name().unwrap().to_string_lossy()
        )));
    }

    #[test]
    fn windows_clear_workspace_quarantine_failure_preserves_verifier_store_and_device_key() {
        let dir = std::env::temp_dir().join(format!(
            "devchat-win-reset-{}-{}",
            std::process::id(),
            unix_now_ms()
        ));
        std::fs::create_dir_all(dir.join("quarantine")).unwrap();
        let db_path = dir.join("devchat.db");
        let p2p_key_path = dir.join("devchat_p2p.key");
        std::fs::write(&p2p_key_path, b"device-identity-preserved").unwrap();

        let local_store = LocalStore::open_in_memory().unwrap();
        local_store
            .save_workspace_json(r#"{"identity":{"authorId":"win-a"}}"#, 1000)
            .unwrap();
        let store = Mutex::new(Ok(local_store));
        let verifier = Mutex::new(devchat_net::verifier::IncomingVerifier::new(
            devchat_net::verifier::QueueLimits::desktop(),
        ));
        {
            let mut v = verifier.lock().unwrap();
            v.sync_rooms(vec![devchat_net::verifier::VerifierRoomSnapshot {
                room_id: "r1".to_string(),
                current_epoch: 1,
                keys: std::collections::HashMap::new(),
                members: std::collections::HashMap::new(),
            }]);
            v.push_notice(VerifiedEvent::UnknownSenderNeedsLogSync {
                room_id: "r1".to_string(),
                sender_id: "peer-1".to_string(),
            })
            .unwrap();
        }
        let reset_status = Mutex::new(AccountResetStatus::Idle);

        // Simulated quarantine deletion failure must leave verifier AND store untouched!
        let fail_res = clear_workspace_staged(
            &db_path,
            &store,
            &verifier,
            &reset_status,
            |_| Err("simulated sharing violation on quarantine".to_string()),
            |s| s.clear_workspace().map_err(|e| e.to_string()),
        );
        assert!(fail_res.is_err());
        assert!(matches!(
            *reset_status.lock().unwrap(),
            AccountResetStatus::FailedRecoverable {
                ref stage,
                rollback_restored: true,
                ..
            } if stage == "quarantine_cleanup"
        ));
        // Verifier and store still intact
        assert_eq!(verifier.lock().unwrap().required_notice_len(), 1);
        assert!(store
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .load_workspace_json()
            .unwrap()
            .is_some());
        assert!(p2p_key_path.exists());

        // Simulated store clear failure also preserves verifier & enters FailedRecoverable
        let fail_store = clear_workspace_staged(
            &db_path,
            &store,
            &verifier,
            &reset_status,
            |p| std::fs::remove_dir_all(p).map_err(|e| e.to_string()),
            |_| Err("simulated store clear error".to_string()),
        );
        assert!(fail_store.is_err());
        assert!(matches!(
            *reset_status.lock().unwrap(),
            AccountResetStatus::FailedRecoverable { ref stage, .. } if stage == "store_clear"
        ));
        assert_eq!(verifier.lock().unwrap().required_notice_len(), 1);

        // Retry succeeds cleanly, clears workspace & verifier, and preserves device devchat_p2p.key!
        clear_workspace_staged(
            &db_path,
            &store,
            &verifier,
            &reset_status,
            |p| std::fs::remove_dir_all(p).map_err(|e| e.to_string()),
            |s| s.clear_workspace().map_err(|e| e.to_string()),
        )
        .unwrap();
        assert_eq!(*reset_status.lock().unwrap(), AccountResetStatus::Idle);
        assert_eq!(verifier.lock().unwrap().required_notice_len(), 0);
        assert!(store
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .load_workspace_json()
            .unwrap()
            .is_none());
        assert_eq!(std::fs::read(&p2p_key_path).unwrap(), b"device-identity-preserved");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn route_verifier_immediate_event_enqueues_duplicates_and_required_notices() {
        let mut verifier = IncomingVerifier::new(QueueLimits::platform_default());
        let dup_msg = VerifiedMessage {
            spool_id: "sp-dup".to_string(),
            message_id: "bob:1".to_string(),
            room_id: "room-1".to_string(),
            epoch: 1,
            author_id: "bob".to_string(),
            author_name: "Bob".to_string(),
            sequence: 1,
            hlc: devchat_net::verifier::HlcValue {
                physical_ms: 1000,
                logical: 0,
            },
            kind_json: "{\"type\":\"text\"}".to_string(),
            reply_to_json: None,
            plaintext_body: "hi".to_string(),
            ciphertext_hex: "aa".to_string(),
            signature_hex: "bb".to_string(),
            commitment_hex: "c".repeat(64),
            source_addr: "127.0.0.1:41739".to_string(),
            path_kind: TransportPathKind::LanDirect,
            sender_endpoint_id: None,
        };
        let (p1, o1) = route_verifier_immediate_event(
            &mut verifier,
            VerifiedEvent::DuplicateCommitted(dup_msg.clone()),
            256,
        );
        assert!(p1.is_none() && o1.is_none());
        let (p2, o2) = route_verifier_immediate_event(
            &mut verifier,
            VerifiedEvent::DuplicateSpooled(dup_msg),
            256,
        );
        assert!(p2.is_none() && o2.is_none());
        let batch = verifier.queue.pop_batch(10);
        assert_eq!(batch.len(), 2);
        assert!(matches!(batch[0], VerifiedEvent::DuplicateCommitted(_)));
        assert!(matches!(batch[1], VerifiedEvent::DuplicateSpooled(_)));

        let (p3, o3) = route_verifier_immediate_event(
            &mut verifier,
            VerifiedEvent::UnknownSenderNeedsLogSync {
                room_id: "room-1".to_string(),
                sender_id: "charlie".to_string(),
            },
            128,
        );
        assert!(matches!(p3, Some(VerifiedEvent::UnknownSenderNeedsLogSync { .. })));
        assert!(o3.is_none());
        assert_eq!(verifier.required_notice_len(), 1);
    }
}
