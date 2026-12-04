use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub const MAX_CLI_FILE_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_ROOM_SELECTOR_BYTES: usize = 128;

#[derive(Debug, Error)]
pub enum CliError {
    #[error("invalid CLI arguments: {0}")]
    InvalidArgs(String),
    #[error("DevChat desktop bridge is not running ({0})")]
    DesktopUnavailable(String),
    #[error("authentication or bridge request rejected: {0}")]
    Rejected(String),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliBridgeDescriptor {
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSendRequest {
    pub token: String,
    pub room: String,
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliSendResponse {
    pub ok: bool,
    pub message: String,
    pub request_id: Option<String>,
    pub sanitized_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSendArgs {
    pub room: String,
    pub file: PathBuf,
}

pub fn default_cli_bridge_path() -> PathBuf {
    let base = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("DevChat").join("cli-bridge.json")
}

/// Parses `devchat-cli send --room <room> --file <path>` requiring explicit room and file selection.
pub fn parse_send_args(args: &[String]) -> Result<ParsedSendArgs, CliError> {
    if args.is_empty() || args[0] != "send" {
        return Err(CliError::InvalidArgs(
            "Usage: devchat-cli send --room <room-id-or-name> --file <path>".to_string(),
        ));
    }
    let mut room: Option<String> = None;
    let mut file: Option<PathBuf> = None;
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--room" | "-r" => {
                let val = args.get(i + 1).ok_or_else(|| {
                    CliError::InvalidArgs("--room requires a value.".to_string())
                })?;
                room = Some(val.clone());
                i += 2;
            }
            "--file" | "-f" => {
                let val = args.get(i + 1).ok_or_else(|| {
                    CliError::InvalidArgs("--file requires a path.".to_string())
                })?;
                file = Some(PathBuf::from(val));
                i += 2;
            }
            other => {
                return Err(CliError::InvalidArgs(format!(
                    "Unknown argument: {other}"
                )));
            }
        }
    }

    let room = room
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .ok_or_else(|| CliError::InvalidArgs("--room selection is required.".to_string()))?;
    if room.len() > MAX_ROOM_SELECTOR_BYTES || room.chars().any(|c| c.is_control()) {
        return Err(CliError::InvalidArgs(
            "Invalid room selector length or control characters.".to_string(),
        ));
    }

    let file = file.ok_or_else(|| {
        CliError::InvalidArgs("--file path is required.".to_string())
    })?;

    Ok(ParsedSendArgs { room, file })
}

pub fn validate_cli_file_path(path: &Path) -> Result<PathBuf, CliError> {
    let canonical = std::fs::canonicalize(path).map_err(|e| {
        CliError::InvalidArgs(format!("Cannot access file {}: {e}", path.display()))
    })?;
    let meta = std::fs::metadata(&canonical)?;
    if !meta.is_file() {
        return Err(CliError::InvalidArgs(
            "Selected path must point to a regular file.".to_string(),
        ));
    }
    if meta.len() == 0 || meta.len() > MAX_CLI_FILE_BYTES {
        return Err(CliError::InvalidArgs(format!(
            "File size must be between 1 byte and {} MB.",
            MAX_CLI_FILE_BYTES / (1024 * 1024)
        )));
    }
    Ok(canonical)
}

pub fn load_bridge_descriptor(bridge_path: &Path) -> Result<CliBridgeDescriptor, CliError> {
    let raw = std::fs::read_to_string(bridge_path).map_err(|e| {
        CliError::DesktopUnavailable(format!("{}: {e}", bridge_path.display()))
    })?;
    let desc: CliBridgeDescriptor = serde_json::from_str(&raw)?;
    if desc.port == 0 || desc.token.len() < 32 {
        return Err(CliError::Rejected(
            "Invalid DevChat CLI bridge descriptor.".to_string(),
        ));
    }
    Ok(desc)
}

pub async fn send_file_to_desktop(
    bridge_path: &Path,
    room: &str,
    file_path: &Path,
) -> Result<CliSendResponse, CliError> {
    if room.trim().is_empty()
        || room.len() > MAX_ROOM_SELECTOR_BYTES
        || room.chars().any(|c| c.is_control())
    {
        return Err(CliError::InvalidArgs(
            "Room selector is required and must be valid.".to_string(),
        ));
    }
    let canonical = validate_cli_file_path(file_path)?;
    let desc = load_bridge_descriptor(bridge_path)?;

    let stream = TcpStream::connect(("127.0.0.1", desc.port)).await.map_err(|e| {
        CliError::DesktopUnavailable(format!("Cannot reach 127.0.0.1:{}: {e}", desc.port))
    })?;

    send_file_over_stream(stream, desc.token, room, &canonical).await
}

pub async fn send_file_over_stream<S>(
    mut stream: S,
    token: String,
    room: &str,
    canonical_file_path: &Path,
) -> Result<CliSendResponse, CliError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let req = CliSendRequest {
        token,
        room: room.trim().to_string(),
        file_path: canonical_file_path.to_string_lossy().to_string(),
    };
    let mut payload = serde_json::to_vec(&req)?;
    payload.push(b'\n');
    stream.write_all(&payload).await?;
    stream.flush().await?;

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let n = reader.read_line(&mut line).await?;
    if n == 0 {
        return Err(CliError::Rejected(
            "Empty response from DevChat desktop bridge.".to_string(),
        ));
    }
    let resp: CliSendResponse = serde_json::from_str(line.trim())?;
    if !resp.ok {
        return Err(CliError::Rejected(resp.message));
    }
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("devchat_cli_{label}_{nanos}"))
    }

    #[test]
    fn parses_send_arguments_and_requires_room_and_file() {
        assert!(parse_send_args(&[]).is_err());
        assert!(parse_send_args(&["send".into(), "--file".into(), "foo.txt".into()]).is_err());
        assert!(parse_send_args(&["send".into(), "--room".into(), "core".into()]).is_err());
        let ok = parse_send_args(&[
            "send".into(),
            "--room".into(),
            "core-room".into(),
            "--file".into(),
            "patch.diff".into(),
        ])
        .unwrap();
        assert_eq!(ok.room, "core-room");
        assert_eq!(ok.file, PathBuf::from("patch.diff"));
    }

    #[tokio::test]
    async fn authenticates_against_loopback_desktop_bridge_and_rejects_bad_token() {
        let dir = unique_temp_path("bridge");
        std::fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("artifact.txt");
        std::fs::write(&file_path, b"hello cli bridge").unwrap();
        let bridge_path = dir.join("cli-bridge.json");

        let valid_token = "a".repeat(64);
        let desc = CliBridgeDescriptor {
            port: 49152,
            token: valid_token.clone(),
            pid: std::process::id(),
        };
        std::fs::write(&bridge_path, serde_json::to_vec(&desc).unwrap()).unwrap();
        let loaded = load_bridge_descriptor(&bridge_path).unwrap();
        assert_eq!(loaded.token, valid_token);
        let canonical = validate_cli_file_path(&file_path).unwrap();

        async fn run_mock_server(mut server: tokio::io::DuplexStream, expected_token: String) {
            let mut rdr = BufReader::new(&mut server);
            let mut line = String::new();
            rdr.read_line(&mut line).await.unwrap();
            let req: CliSendRequest = serde_json::from_str(line.trim()).unwrap();
            let resp = if req.token == expected_token {
                CliSendResponse {
                    ok: true,
                    message: "Queued in desktop app".to_string(),
                    request_id: Some("cli-req-1".to_string()),
                    sanitized_name: Some("artifact.txt".to_string()),
                }
            } else {
                CliSendResponse {
                    ok: false,
                    message: "Unauthorized CLI token".to_string(),
                    request_id: None,
                    sanitized_name: None,
                }
            };
            let mut out = serde_json::to_vec(&resp).unwrap();
            out.push(b'\n');
            server.write_all(&out).await.unwrap();
            server.flush().await.unwrap();
        }

        // Valid token succeeds
        let (client_ok, server_ok) = tokio::io::duplex(4096);
        let srv1 = tokio::spawn(run_mock_server(server_ok, valid_token.clone()));
        let ok_res = send_file_over_stream(client_ok, valid_token.clone(), "room-1", &canonical)
            .await
            .unwrap();
        assert!(ok_res.ok);
        assert_eq!(ok_res.request_id.as_deref(), Some("cli-req-1"));
        srv1.await.unwrap();

        // Bad token is rejected cleanly
        let (client_bad, server_bad) = tokio::io::duplex(4096);
        let srv2 = tokio::spawn(run_mock_server(server_bad, valid_token));
        let err = send_file_over_stream(client_bad, "b".repeat(64), "room-1", &canonical)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("Unauthorized CLI token"));
        srv2.await.unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }
}
