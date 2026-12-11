// TURN (RFC 5766/8656) client for Quinn transport.
// Implements UDP relay via Quinn's abstract socket seam (AsyncUdpSocket).

use crate::QuinnError;
use bytes::{Bytes, BytesMut};
use hmac::{Hmac, Mac};
use md5;
use rand::RngCore;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;
use tokio::time::{interval, timeout};

const STUN_MAGIC_COOKIE: u32 = 0x2112A442;
const STUN_METHOD_ALLOCATE: u16 = 0x0003;
const STUN_METHOD_REFRESH: u16 = 0x0004;
const STUN_METHOD_CREATE_PERMISSION: u16 = 0x0008;
const STUN_METHOD_CHANNEL_BIND: u16 = 0x0009;
const STUN_METHOD_SEND: u16 = 0x0006;
const STUN_METHOD_DATA: u16 = 0x0007;

const STUN_ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;
const STUN_ATTR_XOR_RELAYED_ADDRESS: u16 = 0x0022;
const STUN_ATTR_LIFETIME: u16 = 0x000D;
const STUN_ATTR_XOR_PEER_ADDRESS: u16 = 0x0012;
const STUN_ATTR_DATA: u16 = 0x0013;
const STUN_ATTR_CHANNEL_NUMBER: u16 = 0x000C;
const STUN_ATTR_USERNAME: u16 = 0x0006;
const STUN_ATTR_REALM: u16 = 0x0014;
const STUN_ATTR_NONCE: u16 = 0x0015;
const STUN_ATTR_REQUESTED_TRANSPORT: u16 = 0x0019;
const STUN_ATTR_MESSAGE_INTEGRITY: u16 = 0x0008;
const STUN_ATTR_FINGERPRINT: u16 = 0x8028;
const STUN_ATTR_ERROR_CODE: u16 = 0x0009;

const TURN_CHANNEL_MIN: u16 = 0x4000;
const TURN_CHANNEL_MAX: u16 = 0x4FFF;

const DEFAULT_ALLOCATION_LIFETIME: u32 = 600;
const PERMISSION_LIFETIME: u32 = 300;

/// Long-term credential key: key = MD5(username:realm:password) per RFC 5389 §15.4
fn compute_long_term_key(username: &str, realm: &str, password: &str) -> [u8; 16] {
    let data = format!("{}:{}:{}", username, realm, password);
    let digest = md5::compute(data.as_bytes());
    let mut key = [0u8; 16];
    key.copy_from_slice(&digest.0);
    key
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct TransactionId([u8; 12]);

impl TransactionId {
    fn new() -> Self {
        let mut bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut bytes);
        Self(bytes)
    }
}

#[derive(Debug)]
struct TurnTransaction {
    id: TransactionId,
    method: u16,
    response_tx: tokio::sync::oneshot::Sender<TurnResponse>,
    expires_at: Instant,
}

#[derive(Debug)]
enum TurnResponse {
    Allocate { relayed_addr: SocketAddr, server_reflexive_addr: SocketAddr, lifetime: u32 },
    AllocateError { realm: String, nonce: String },
    Refresh { lifetime: u32 },
    CreatePermission,
    ChannelBind,
}

#[derive(Debug)]
struct TurnAllocation {
    relayed_addr: SocketAddr,
    server_reflexive_addr: SocketAddr,
    lifetime: u32,
    expires_at: Instant,
    username: String,
    /// Long-term credential key = MD5(username:realm:password)
    credential_key: [u8; 16],
    realm: String,
    nonce: String,
    permissions: HashMap<IpAddr, Instant>,
    channels: HashMap<u16, SocketAddr>,
    reverse_channels: HashMap<SocketAddr, u16>,
    next_channel: u16,
}

impl TurnAllocation {
    fn new(
        relayed_addr: SocketAddr,
        server_reflexive_addr: SocketAddr,
        lifetime: u32,
        username: String,
        credential_key: [u8; 16],
        realm: String,
        nonce: String,
    ) -> Self {
        Self {
            relayed_addr,
            server_reflexive_addr,
            lifetime,
            expires_at: Instant::now() + Duration::from_secs(lifetime as u64 - 30),
            username,
            credential_key,
            realm,
            nonce,
            permissions: HashMap::new(),
            channels: HashMap::new(),
            reverse_channels: HashMap::new(),
            next_channel: TURN_CHANNEL_MIN,
        }
    }

    fn is_expired(&self) -> bool {
        Instant::now() >= self.expires_at
    }

    fn add_permission(&mut self, peer_ip: IpAddr) {
        self.permissions.insert(peer_ip, Instant::now() + Duration::from_secs(PERMISSION_LIFETIME as u64));
    }

    fn has_permission(&self, peer_ip: IpAddr) -> bool {
        self.permissions.get(&peer_ip).map(|exp| *exp > Instant::now()).unwrap_or(false)
    }

    fn bind_channel(&mut self, peer_addr: SocketAddr) -> u16 {
        if let Some(&ch) = self.reverse_channels.get(&peer_addr) {
            return ch;
        }
        let channel = self.next_channel;
        self.next_channel = self.next_channel.wrapping_add(1);
        if self.next_channel > TURN_CHANNEL_MAX {
            self.next_channel = TURN_CHANNEL_MIN;
        }
        self.channels.insert(channel, peer_addr);
        self.reverse_channels.insert(peer_addr, channel);
        channel
    }

    fn get_channel(&self, peer_addr: &SocketAddr) -> Option<u16> {
        self.reverse_channels.get(peer_addr).copied()
    }
}

// STUN message builder
struct StunMessage {
    method: u16,
    class: u16,
    tid: TransactionId,
    attrs: Vec<(u16, Vec<u8>)>,
}

impl StunMessage {
    fn request(method: u16, tid: TransactionId) -> Self {
        Self { method, class: 0x0000, tid, attrs: Vec::new() }
    }

    fn indication(method: u16) -> Self {
        Self { method, class: 0x0010, tid: TransactionId::new(), attrs: Vec::new() }
    }

    fn add_attr(mut self, typ: u16, value: Vec<u8>) -> Self {
        self.attrs.push((typ, value));
        self
    }

    fn encode(&self, key: Option<&[u8]>) -> Bytes {
        let mut msg = BytesMut::new();
        let msg_type = (self.method & 0x3EEF) | (self.class & 0x0110);
        msg.extend_from_slice(&msg_type.to_be_bytes());
        let len_pos = msg.len();
        msg.extend_from_slice(&[0, 0]);
        msg.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        msg.extend_from_slice(&self.tid.0);

        for (typ, value) in &self.attrs {
            msg.extend_from_slice(&typ.to_be_bytes());
            msg.extend_from_slice(&(value.len() as u16).to_be_bytes());
            msg.extend_from_slice(value);
            let pad = (4 - (value.len() % 4)) % 4;
            msg.extend(vec![0u8; pad]);
        }

        // MESSAGE-INTEGRITY
        if let Some(key) = key {
            use hmac::{Hmac, Mac};
            use sha1::Sha1;
            let mut mac = Hmac::<Sha1>::new_from_slice(key).unwrap();
            mac.update(&msg);
            let sig = mac.finalize().into_bytes();
            msg.extend_from_slice(&STUN_ATTR_MESSAGE_INTEGRITY.to_be_bytes());
            msg.extend_from_slice(&(20u16).to_be_bytes());
            msg.extend_from_slice(&sig);
        }

        // FINGERPRINT
        use crc32fast::Hasher;
        let mut hasher = Hasher::new();
        hasher.update(&msg);
        let crc = hasher.finalize() ^ 0x5354554E;
        msg.extend_from_slice(&STUN_ATTR_FINGERPRINT.to_be_bytes());
        msg.extend_from_slice(&(4u16).to_be_bytes());
        msg.extend_from_slice(&crc.to_be_bytes());

        let len = (msg.len() - 20) as u16;
        msg[len_pos] = (len >> 8) as u8;
        msg[len_pos + 1] = (len & 0xFF) as u8;

        msg.freeze()
    }
}

fn encode_xor_address(addr: SocketAddr) -> Vec<u8> {
    let mut buf = Vec::with_capacity(8);
    buf.push(0);
    buf.push(if addr.is_ipv4() { 0x01 } else { 0x02 });
    let port = addr.port() ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    buf.extend_from_slice(&port.to_be_bytes());
    if let IpAddr::V4(ip) = addr.ip() {
        let xor_ip = u32::from_be_bytes(ip.octets()) ^ STUN_MAGIC_COOKIE;
        buf.extend_from_slice(&xor_ip.to_be_bytes());
    }
    buf
}

fn decode_xor_address(data: &[u8]) -> Option<SocketAddr> {
    if data.len() < 8 { return None; }
    let family = data[1];
    let port = u16::from_be_bytes([data[2], data[3]]) ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
    if family == 0x01 && data.len() >= 8 {
        let xor_ip = u32::from_be_bytes([data[4], data[5], data[6], data[7]]) ^ STUN_MAGIC_COOKIE;
        Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(xor_ip)), port))
    } else {
        None
    }
}

fn compute_hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    use hmac::{Hmac, Mac};
    use sha1::Sha1;
    let mut mac = Hmac::<Sha1>::new_from_slice(key).unwrap();
    mac.update(msg);
    mac.finalize().into_bytes().into()
}

#[derive(Debug)]
pub struct TurnClient {
    socket: Arc<UdpSocket>,
    server_addr: SocketAddr,
    username: String,
    password: String,
    allocation: Arc<Mutex<Option<TurnAllocation>>>,
    pending: Arc<Mutex<HashMap<TransactionId, TurnTransaction>>>,
    outbound_tx: mpsc::UnboundedSender<(Bytes, SocketAddr)>,
    /// Channel for Quinn to send packets through TURN
    quinn_outbound_tx: Option<mpsc::UnboundedSender<(Bytes, SocketAddr)>>,
    /// Channel for received packets from TURN (Data indications, ChannelData)
    recv_tx: mpsc::UnboundedSender<(Bytes, SocketAddr)>,
    recv_rx: Arc<Mutex<Option<mpsc::UnboundedReceiver<(Bytes, SocketAddr)>>>>,
}

impl TurnClient {
    pub async fn new(
        socket: UdpSocket,
        server_addr: SocketAddr,
        username: String,
        password: String,
    ) -> Result<Self, QuinnError> {
        let socket = Arc::new(socket);
        let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<(Bytes, SocketAddr)>();
        let (recv_tx, recv_rx) = mpsc::unbounded_channel::<(Bytes, SocketAddr)>();

        let client = Self {
            socket: socket.clone(),
            server_addr,
            username,
            password,
            allocation: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            outbound_tx,
            quinn_outbound_tx: None,
            recv_tx,
            recv_rx: Arc::new(Mutex::new(Some(recv_rx))),
        };

        // Spawn inbound handler
        let client_clone = client.clone();
        tokio::spawn(async move {
            client_clone.run_inbound().await;
        });

        // Spawn outbound handler
        let socket_clone = socket.clone();
        tokio::spawn(async move {
            while let Some((data, addr)) = outbound_rx.recv().await {
                let _ = socket_clone.send_to(&data, addr).await;
            }
        });

        // Allocate initial relay
        client.allocate().await?;

        // Start background refresh
        let client_clone = client.clone();
        tokio::spawn(async move {
            client_clone.run_maintenance().await;
        });

        Ok(client)
    }

    /// Take the receiver for Quinn socket integration
    pub fn take_recv_rx(&self) -> Option<mpsc::UnboundedReceiver<(Bytes, SocketAddr)>> {
        self.recv_rx.lock().unwrap().take()
    }

    /// Set the Quinn outbound sender for the abstract socket integration
    pub fn set_quinn_outbound(&mut self, tx: mpsc::UnboundedSender<(Bytes, SocketAddr)>) {
        self.quinn_outbound_tx = Some(tx);
    }

    fn clone(&self) -> Self {
        Self {
            socket: self.socket.clone(),
            server_addr: self.server_addr,
            username: self.username.clone(),
            password: self.password.clone(),
            allocation: self.allocation.clone(),
            pending: self.pending.clone(),
            outbound_tx: self.outbound_tx.clone(),
            quinn_outbound_tx: self.quinn_outbound_tx.clone(),
            recv_tx: self.recv_tx.clone(),
            recv_rx: self.recv_rx.clone(),
        }
    }

    async fn allocate(&self) -> Result<(), QuinnError> {
        // First request without credentials to get realm and nonce from 401 response
        let tid = TransactionId::new();
        let msg = StunMessage::request(STUN_METHOD_ALLOCATE, tid)
            .add_attr(STUN_ATTR_REQUESTED_TRANSPORT, vec![0x11, 0x00, 0x00, 0x00])
            .add_attr(STUN_ATTR_USERNAME, self.username.as_bytes().to_vec());

        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().unwrap().insert(tid, TurnTransaction {
            id: tid,
            method: STUN_METHOD_ALLOCATE,
            response_tx: tx,
            expires_at: Instant::now() + Duration::from_secs(5),
        });

        self.send_stun_message(msg, None).await?;
        let resp: TurnResponse = match timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => return Err(QuinnError::Endpoint("TURN response channel closed".to_string())),
            Err(_) => return Err(QuinnError::Endpoint("TURN allocation timeout".to_string())),
        };

        // Expect a 401 error with realm and nonce
        let (realm, nonce) = match resp {
            TurnResponse::AllocateError { realm, nonce } => (realm, nonce),
            TurnResponse::Allocate { .. } => {
                // Some servers might accept without auth (unlikely for TURN)
                return Err(QuinnError::Endpoint("TURN server accepted allocation without authentication".to_string()));
            }
            _ => return Err(QuinnError::Endpoint("Unexpected TURN response".to_string())),
        };

        // Compute long-term credential key
        let credential_key = compute_long_term_key(&self.username, &realm, &self.password);

        // Second request with authentication
        let tid = TransactionId::new();
        let msg = StunMessage::request(STUN_METHOD_ALLOCATE, tid)
            .add_attr(STUN_ATTR_REQUESTED_TRANSPORT, vec![0x11, 0x00, 0x00, 0x00])
            .add_attr(STUN_ATTR_USERNAME, self.username.as_bytes().to_vec())
            .add_attr(STUN_ATTR_REALM, realm.as_bytes().to_vec())
            .add_attr(STUN_ATTR_NONCE, nonce.as_bytes().to_vec());

        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().unwrap().insert(tid, TurnTransaction {
            id: tid,
            method: STUN_METHOD_ALLOCATE,
            response_tx: tx,
            expires_at: Instant::now() + Duration::from_secs(5),
        });

        // Send with MESSAGE-INTEGRITY using long-term key
        self.send_stun_message(msg, Some(&credential_key)).await?;
        let resp: TurnResponse = match timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => return Err(QuinnError::Endpoint("TURN response channel closed".to_string())),
            Err(_) => return Err(QuinnError::Endpoint("TURN allocation timeout".to_string())),
        };

        if let TurnResponse::Allocate { relayed_addr, server_reflexive_addr, lifetime } = resp {
            let mut alloc = self.allocation.lock().unwrap();
            *alloc = Some(TurnAllocation::new(
                relayed_addr,
                server_reflexive_addr,
                lifetime,
                self.username.clone(),
                credential_key,
                realm,
                nonce,
            ));
            return Ok(());
        }
        Err(QuinnError::Endpoint("TURN allocation failed".to_string()))
    }

    async fn send_stun_message(&self, msg: StunMessage, credential_key: Option<&[u8]>) -> Result<(), QuinnError> {
        let data = msg.encode(credential_key);
        self.socket.send_to(&data, self.server_addr).await
            .map_err(|e| QuinnError::Endpoint(e.to_string()))?;
        Ok(())
    }

    async fn run_inbound(&self) {
        let mut buf = [0u8; 65535];
        loop {
            match self.socket.recv_from(&mut buf).await {
                Ok((len, src)) => {
                    if src != self.server_addr { continue; }
                    self.handle_inbound(&buf[..len]).await;
                }
                Err(e) => {
                    tracing::warn!("TURN inbound recv error: {}", e);
                    break;
                }
            }
        }
    }

    async fn handle_inbound(&self, data: &[u8]) {
        if data.len() < 20 { return; }
        
        // Check for ChannelData (starts with channel number in high bits)
        if data.len() >= 4 {
            let channel = u16::from_be_bytes([data[0], data[1]]);
            if channel >= TURN_CHANNEL_MIN && channel <= TURN_CHANNEL_MAX {
                let length = u16::from_be_bytes([data[2], data[3]]) as usize;
                if data.len() >= 4 + length {
                    let payload = Bytes::copy_from_slice(&data[4..4 + length]);
                    if let Some(peer_addr) = self.allocation.lock().unwrap().as_ref().and_then(|a| a.channels.get(&channel).copied()) {
                        // Forward to Quinn's recv channel
                        self.recv_tx.send((payload, peer_addr)).ok();
                    }
                }
                return;
            }
        }

        let msg_type = u16::from_be_bytes([data[0], data[1]]);
        let method = msg_type & 0x3EEF;
        let class = msg_type & 0x0110;
        let tid = TransactionId(data[4..16].try_into().unwrap_or([0; 12]));

        let mut offset = 20;
        let mut attrs = Vec::new();
        while offset + 4 <= data.len() {
            let typ = u16::from_be_bytes([data[offset], data[offset + 1]]);
            let len = u16::from_be_bytes([data[offset + 2], data[offset + 3]]) as usize;
            offset += 4;
            if offset + len > data.len() { break; }
            let value = data[offset..offset + len].to_vec();
            attrs.push((typ, value));
            offset += (len + 3) & !3;
        }

        match (method, class) {
            (STUN_METHOD_ALLOCATE, 0x0100) => {
                // Success response
                let mut relayed = None;
                let mut srflx = None;
                let mut lifetime = DEFAULT_ALLOCATION_LIFETIME;
                for (typ, value) in attrs {
                    match typ {
                        STUN_ATTR_XOR_RELAYED_ADDRESS => relayed = decode_xor_address(&value),
                        STUN_ATTR_XOR_MAPPED_ADDRESS => srflx = decode_xor_address(&value),
                        STUN_ATTR_LIFETIME => if value.len() == 4 { lifetime = u32::from_be_bytes([value[0], value[1], value[2], value[3]]); }
                        _ => {}
                    }
                }
                if let (Some(relayed_addr), Some(srflx_addr)) = (relayed, srflx) {
                    let resp = TurnResponse::Allocate { relayed_addr, server_reflexive_addr: srflx_addr, lifetime };
                    if let Some(txn) = self.pending.lock().unwrap().remove(&tid) {
                        txn.response_tx.send(resp).ok();
                    }
                }
            }
            (STUN_METHOD_ALLOCATE, 0x0111) => {
                // Error response (401 Unauthorized) - extract realm and nonce
                let mut realm = String::new();
                let mut nonce = String::new();
                for (typ, value) in attrs {
                    match typ {
                        STUN_ATTR_REALM => realm = String::from_utf8_lossy(&value).to_string(),
                        STUN_ATTR_NONCE => nonce = String::from_utf8_lossy(&value).to_string(),
                        _ => {}
                    }
                }
                if !realm.is_empty() && !nonce.is_empty() {
                    let resp = TurnResponse::AllocateError { realm, nonce };
                    if let Some(txn) = self.pending.lock().unwrap().remove(&tid) {
                        txn.response_tx.send(resp).ok();
                    }
                }
            }
            (STUN_METHOD_REFRESH, 0x0100) => {
                let mut lifetime = DEFAULT_ALLOCATION_LIFETIME;
                for (typ, value) in attrs {
                    if typ == STUN_ATTR_LIFETIME && value.len() == 4 {
                        lifetime = u32::from_be_bytes([value[0], value[1], value[2], value[3]]);
                    }
                }
                if let Some(mut alloc) = self.allocation.lock().unwrap().as_mut() {
                    alloc.lifetime = lifetime;
                    alloc.expires_at = Instant::now() + Duration::from_secs(lifetime as u64 - 30);
                }
                if let Some(txn) = self.pending.lock().unwrap().remove(&tid) {
                    txn.response_tx.send(TurnResponse::Refresh { lifetime }).ok();
                }
            }
            (STUN_METHOD_CREATE_PERMISSION, 0x0100) => {
                if let Some(txn) = self.pending.lock().unwrap().remove(&tid) {
                    txn.response_tx.send(TurnResponse::CreatePermission).ok();
                }
            }
            (STUN_METHOD_CHANNEL_BIND, 0x0100) => {
                if let Some(txn) = self.pending.lock().unwrap().remove(&tid) {
                    txn.response_tx.send(TurnResponse::ChannelBind).ok();
                }
            }
            (STUN_METHOD_DATA, 0x0010) => {
                // Data indication - forward to Quinn recv channel
                let mut peer_addr = None;
                let mut payload = None;
                for (typ, value) in attrs {
                    match typ {
                        STUN_ATTR_XOR_PEER_ADDRESS => peer_addr = decode_xor_address(&value),
                        STUN_ATTR_DATA => payload = Some(Bytes::from(value)),
                        _ => {}
                    }
                }
                if let (Some(peer), Some(data)) = (peer_addr, payload) {
                    // Forward to Quinn's recv channel
                    self.recv_tx.send((data, peer)).ok();
                }
            }
            _ => {}
        }
    }

    async fn run_maintenance(&self) {
        let mut refresh_interval = interval(Duration::from_secs(60));
        loop {
            refresh_interval.tick().await;
            let needs_refresh = self.allocation.lock().unwrap().as_ref().map(|a| a.is_expired()).unwrap_or(false);
            if needs_refresh {
                if let Err(e) = self.refresh_allocation().await {
                    tracing::warn!("TURN allocation refresh failed: {}", e);
                }
            }
        }
    }

    async fn refresh_allocation(&self) -> Result<(), QuinnError> {
        let (username, credential_key) = {
            let allocation = self.allocation.lock().unwrap();
            let Some(alloc) = allocation.as_ref() else {
                return Err(QuinnError::Endpoint("no allocation to refresh".to_string()));
            };
            (alloc.username.clone(), alloc.credential_key)
        };

        let tid = TransactionId::new();
        let msg = StunMessage::request(STUN_METHOD_REFRESH, tid)
            .add_attr(STUN_ATTR_USERNAME, username.as_bytes().to_vec())
            .add_attr(STUN_ATTR_LIFETIME, (DEFAULT_ALLOCATION_LIFETIME as u32).to_be_bytes().to_vec());

        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            pending.insert(tid, TurnTransaction {
                id: tid,
                method: STUN_METHOD_REFRESH,
                response_tx: tx,
                expires_at: Instant::now() + Duration::from_secs(5),
            });
        }

        self.send_stun_message(msg, Some(&credential_key)).await?;
        match timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(_)) => Err(QuinnError::Endpoint("TURN response channel closed".to_string())),
            Err(_) => Err(QuinnError::Endpoint("TURN refresh timeout".to_string())),
        }
    }

    pub async fn create_permission(&self, peer_ip: IpAddr) -> Result<(), QuinnError> {
        let (username, credential_key) = {
            let allocation = self.allocation.lock().unwrap();
            let Some(alloc) = allocation.as_ref() else {
                return Err(QuinnError::Endpoint("no TURN allocation".to_string()));
            };
            if alloc.has_permission(peer_ip) { return Ok(()); }
            (alloc.username.clone(), alloc.credential_key)
        };

        let tid = TransactionId::new();
        let mut msg = StunMessage::request(STUN_METHOD_CREATE_PERMISSION, tid)
            .add_attr(STUN_ATTR_USERNAME, username.as_bytes().to_vec());
        
        let peer_addr = SocketAddr::new(peer_ip, 0);
        msg = msg.add_attr(STUN_ATTR_XOR_PEER_ADDRESS, encode_xor_address(peer_addr));

        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            pending.insert(tid, TurnTransaction {
                id: tid,
                method: STUN_METHOD_CREATE_PERMISSION,
                response_tx: tx,
                expires_at: Instant::now() + Duration::from_secs(5),
            });
        }

        self.send_stun_message(msg, Some(&credential_key)).await?;
        match timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(_)) => {}
            Ok(Err(_)) => return Err(QuinnError::Endpoint("TURN response channel closed".to_string())),
            Err(_) => return Err(QuinnError::Endpoint("TURN permission timeout".to_string())),
        }

        if let Some(mut alloc) = self.allocation.lock().unwrap().as_mut() {
            alloc.add_permission(peer_ip);
        }
        Ok(())
    }

    pub async fn send_via_turn(&self, data: &[u8], peer_addr: SocketAddr) -> Result<(), QuinnError> {
        self.create_permission(peer_addr.ip()).await?;

        let channel = {
            let mut allocation = self.allocation.lock().unwrap();
            let Some(alloc) = allocation.as_mut() else {
                return Err(QuinnError::Endpoint("no TURN allocation".to_string()));
            };
            alloc.bind_channel(peer_addr)
        };

        let mut buf = BytesMut::new();
        buf.extend_from_slice(&channel.to_be_bytes());
        buf.extend_from_slice(&(data.len() as u16).to_be_bytes());
        buf.extend_from_slice(data);
        let pad = (4 - (data.len() % 4)) % 4;
        buf.extend(vec![0u8; pad]);

        self.socket.send_to(&buf, self.server_addr).await
            .map_err(|e| QuinnError::Endpoint(e.to_string()))?;
        Ok(())
    }

    pub fn relayed_addr(&self) -> Option<SocketAddr> {
        self.allocation.lock().unwrap().as_ref().map(|a| a.relayed_addr)
    }

    pub fn server_reflexive_addr(&self) -> Option<SocketAddr> {
        self.allocation.lock().unwrap().as_ref().map(|a| a.server_reflexive_addr)
    }
    
    /// Get the underlying UDP socket for Quinn integration
    pub fn socket(&self) -> &Arc<UdpSocket> {
        &self.socket
    }
}
