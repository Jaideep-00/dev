use devchat_core::safety::select_lan_interface;
pub use devchat_core::types::MAX_UDP_PACKET_BYTES;
use devchat_core::types::NetworkInterfaceCandidate;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot};

pub const DEVCHAT_LAN_UDP_PORT: u16 = 41739;
const INBOUND_UDP_RATE_WINDOW: Duration = Duration::from_secs(1);
const MAX_INBOUND_UDP_PACKETS_PER_SEC: usize = 400;

fn is_message_too_large_error(err: &std::io::Error) -> bool {
    matches!(err.raw_os_error(), Some(10040 | 90 | 40))
}

#[derive(Debug, Error)]
pub enum NetError {
    #[error("network IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("packet exceeds maximum UDP datagram limit ({0} bytes)")]
    PacketTooLarge(usize),
    #[error("LAN mesh sender closed")]
    ChannelClosed,
}

/// Validates raw inbound UDP bytes before forwarding to the WebView IPC bridge.
/// Enforces byte bounds, UTF-8 decoding, JSON object parsing, and a non-empty `type` discriminator.
pub fn validate_inbound_udp_frame(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_UDP_PACKET_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let trimmed = text.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')) {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let packet_type = parsed.as_object()?.get("type")?.as_str()?;
    if packet_type.is_empty() || packet_type.len() > 32 {
        return None;
    }
    Some(trimmed.to_string())
}

struct InboundRateLimiter {
    window_start: Instant,
    count: usize,
}

impl InboundRateLimiter {
    fn new() -> Self {
        Self {
            window_start: Instant::now(),
            count: 0,
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        if now.duration_since(self.window_start) >= INBOUND_UDP_RATE_WINDOW {
            self.window_start = now;
            self.count = 0;
        }
        if self.count >= MAX_INBOUND_UDP_PACKETS_PER_SEC {
            return false;
        }
        self.count += 1;
        true
    }
}

/// Enumerates real host IPv4 interfaces (Windows Wi-Fi, Ethernet, WSL, Hyper-V, VPN adapters).
pub fn enumerate_lan_interfaces() -> Vec<NetworkInterfaceCandidate> {
    let Ok(ifaces) = if_addrs::get_if_addrs() else {
        return Vec::new();
    };

    ifaces
        .into_iter()
        .filter_map(|iface| {
            let iface_is_loopback = iface.is_loopback();

            match iface.addr {
                if_addrs::IfAddr::V4(v4) => {
                    let ip = v4.ip.to_string();
                    let is_loopback = iface_is_loopback || v4.ip.is_loopback();

                    Some(NetworkInterfaceCandidate {
                        description: format!("IPv4 Interface ({})", iface.name),
                        name: iface.name,
                        ipv4: ip,
                        is_up: true,
                        is_loopback,
                    })
                }
                _ => None,
            }
        })
        .collect()
}

pub fn selected_lan_interface() -> Option<NetworkInterfaceCandidate> {
    let all = enumerate_lan_interfaces();
    select_lan_interface(&all)
}

type OutboundPacket = (Vec<u8>, oneshot::Sender<Result<(), NetError>>);

#[derive(Clone)]
pub struct LanMeshHandle {
    pub local_addr: SocketAddr,
    tx: mpsc::Sender<OutboundPacket>,
}

impl LanMeshHandle {
    /// Starts a real UDP LAN mesh listener on port 41739 (falling back to an ephemeral port
    /// if another DevChat instance is already running on this machine).
    pub async fn start<F>(on_packet: F) -> Result<Self, NetError>
    where
        F: Fn(String, SocketAddr) + Send + Sync + 'static,
    {
        let socket = match UdpSocket::bind(("0.0.0.0", DEVCHAT_LAN_UDP_PORT)).await {
            Ok(sock) => sock,
            Err(_) => UdpSocket::bind(("0.0.0.0", 0)).await?,
        };
        socket.set_broadcast(true)?;
        let local_addr = socket.local_addr()?;
        let socket = Arc::new(socket);

        let (tx, mut rx) = mpsc::channel::<OutboundPacket>(128);

        // Outbound LAN broadcaster task
        let send_sock = Arc::clone(&socket);
        tokio::spawn(async move {
            let broadcast_target = format!("255.255.255.255:{DEVCHAT_LAN_UDP_PORT}");
            let loopback_target = format!("127.0.0.1:{DEVCHAT_LAN_UDP_PORT}");
            while let Some((payload, reply_tx)) = rx.recv().await {
                if payload.len() > MAX_UDP_PACKET_BYTES {
                    let _ = reply_tx.send(Err(NetError::PacketTooLarge(payload.len())));
                    continue;
                }
                let bcast_res = send_sock.send_to(&payload, &broadcast_target).await;
                let loop_ok = if bcast_res.as_ref().err().is_some_and(is_message_too_large_error) {
                    false
                } else {
                    send_sock.send_to(&payload, &loopback_target).await.is_ok()
                };
                let outcome = match bcast_res {
                    Ok(_) => Ok(()),
                    Err(err) => {
                        if is_message_too_large_error(&err) || !loop_ok {
                            Err(NetError::Io(err))
                        } else {
                            // Broadcast failed while loopback succeeded; surface LAN send failure
                            // so the caller does not mark peers as having received the packet.
                            Err(NetError::Io(err))
                        }
                    }
                };
                let _ = reply_tx.send(outcome);
            }
        });

        // Inbound LAN receiver task
        let recv_sock = Arc::clone(&socket);
        tokio::spawn(async move {
            let mut buf = vec![0u8; MAX_UDP_PACKET_BYTES + 1];
            let mut limiter = InboundRateLimiter::new();
            while let Ok((len, src)) = recv_sock.recv_from(&mut buf).await {
                if !limiter.allow(Instant::now()) {
                    continue;
                }
                if let Some(json_str) = validate_inbound_udp_frame(&buf[..len]) {
                    on_packet(json_str, src);
                }
            }
        });

        Ok(Self { local_addr, tx })
    }

    pub async fn broadcast_json(&self, packet_json: String) -> Result<(), NetError> {
        let bytes = packet_json.into_bytes();
        if bytes.len() > MAX_UDP_PACKET_BYTES {
            return Err(NetError::PacketTooLarge(bytes.len()));
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send((bytes, reply_tx))
            .await
            .map_err(|_| NetError::ChannelClosed)?;
        reply_rx.await.map_err(|_| NetError::ChannelClosed)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_udp_frame_bounds_and_json_shape() {
        assert_eq!(validate_inbound_udp_frame(b""), None);
        assert_eq!(validate_inbound_udp_frame(b"not-json"), None);
        assert_eq!(validate_inbound_udp_frame(b"[1,2,3]"), None);
        assert_eq!(validate_inbound_udp_frame(b"{malformed json}"), None);
        assert_eq!(validate_inbound_udp_frame(br#"{"foo":"bar"}"#), None);
        assert_eq!(validate_inbound_udp_frame(br#"{"type":""}"#), None);
        let exact_max = format!(
            r#"{{"type":"hello","pad":"{}"}}"#,
            "a".repeat(MAX_UDP_PACKET_BYTES - r#"{"type":"hello","pad":""}"#.len())
        );
        assert_eq!(exact_max.len(), MAX_UDP_PACKET_BYTES);
        assert_eq!(validate_inbound_udp_frame(exact_max.as_bytes()), Some(exact_max));
        assert_eq!(validate_inbound_udp_frame(&[b'{'; MAX_UDP_PACKET_BYTES + 1]), None);
        assert_eq!(
            validate_inbound_udp_frame(br#"  {"type":"hello"}  "#),
            Some(r#"{"type":"hello"}"#.to_string())
        );
    }

    #[tokio::test]
    async fn rejects_oversized_outbound_udp_packet_without_silent_drop() {
        let handle = LanMeshHandle::start(|_, _| {})
            .await
            .expect("UDP handle should bind in test");
        let oversized = format!(r#"{{"type":"hello","pad":"{}"}}"#, "x".repeat(MAX_UDP_PACKET_BYTES));
        assert!(oversized.len() > MAX_UDP_PACKET_BYTES);
        let err = handle
            .broadcast_json(oversized)
            .await
            .expect_err("oversized packet must error");
        assert!(matches!(err, NetError::PacketTooLarge(len) if len > MAX_UDP_PACKET_BYTES));
    }

    #[test]
    fn inbound_rate_limiter_caps_burst_and_resets_window() {
        let start = Instant::now();
        let mut limiter = InboundRateLimiter::new();
        limiter.window_start = start;
        for _ in 0..MAX_INBOUND_UDP_PACKETS_PER_SEC {
            assert!(limiter.allow(start));
        }
        assert!(!limiter.allow(start));
        assert!(limiter.allow(start + INBOUND_UDP_RATE_WINDOW));
    }
}
