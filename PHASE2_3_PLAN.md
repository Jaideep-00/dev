# Phase 2 & 3 Implementation Plan

## Phase 2: Remove Iroh from Transport; Keep Only for Identity

### Goal
Extract Iroh from the P2P transport layer. Keep Iroh **only** for:
- Device identity (SecretKey generation → EndpointId)
- Ed25519 signing for rendezvous announcements (using Iroh seed as Ed25519 seed)

Replace Iroh QUIC transport with **Quinn** (pure Rust QUIC).

### Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                      devchat-core (traits)                      │
│  Transport trait + TransportPathKind + TrafficLane + Registry  │
└─────────────────────────────────────────────────────────────────┘
                              ▲
              ┌───────────────┴───────────────┐
              ▼                               ▼
    ┌─────────────────────┐           ┌─────────────────────┐
    │   devchat-quinn     │           │  devchat-iroh-id    │
    │  (Quinn QUIC impl)  │           │  (Iroh identity)    │
    │                     │           │                     │
    │ - SecretKey gen     │           │ - SecretKey gen     │
    │ - EndpointId derive │           │ - EndpointId derive │
    │ - QUIC connect/send │           │ - Ed25519 sign      │
    │ - ICE/STUN support  │           │   (rendezvous ann)  │
    └─────────────────────┘           └─────────────────────┘
```

### Crate Structure Changes

| Crate | Responsibility | Iroh? |
|-------|---------------|-------|
| `devchat-core` | Transport trait, types, path selection | No |
| `devchat-crypto` | Encryption, PAKE, key exchange | No |
| `devchat-identity` (new) | **Only** Iroh SecretKey → EndpointId, Ed25519 signing | **Yes** |
| `devchat-quinn` (new) | Quinn QUIC transport implementation | No |
| `devchat-net` | LanMesh, BulkTcp, Signaling, **uses** Transport trait | No |
| `devchat-store` | Persistence | No |

### Transport Trait (in devchat-core)

```rust
pub trait Transport: Send + Sync + 'static {
    type Error: std::error::Error + Send + Sync + 'static;
    
    /// Start the transport, returning local endpoint ID and direct addresses
    async fn start(
        secret_key: &[u8; 32],
        relay_config: RelayConfig,
        registry: Arc<ConnectionRegistry>,
        on_packet: impl Fn(IncomingP2pPacket) + Send + Sync + 'static,
    ) -> Result<TransportHandle, Self::Error>;

    /// Local endpoint ID (stable identity)
    fn endpoint_id(&self) -> &str;
    
    /// Current local direct addresses (reflexive candidates)
    fn local_direct_addrs(&self) -> Vec<String>;
    
    /// Current relay URLs
    fn local_relay_urls(&self) -> Vec<String>;
    
    /// Connect to a remote endpoint and send a packet
    async fn connect_and_send(
        &self,
        author_id: &str,
        endpoint_addr: EndpointAddr,
        lane: TrafficLane,
        packet: &str,
    ) -> Result<TransportPathKind, Self::Error>;
    
    /// Disconnect a peer
    async fn disconnect_peer(&self, endpoint_id: &str, author_id: &str);
    
    /// Close the transport
    async fn close(&self);
}

pub struct TransportHandle {
    pub endpoint_id: String,
    pub direct_addrs: Vec<String>,
    pub relay_urls: Vec<String>,
}
```

### EndpointAddr Abstraction (devchat-core)

```rust
pub struct EndpointAddr {
    endpoint_id: String,
    direct_addrs: Vec<SocketAddr>,
    relay_url: Option<String>,
}
```

### Identity Crate (devchat-identity)

```rust
// devchat-identity/src/lib.rs
use iroh::{SecretKey, EndpointId};

pub fn generate_identity() -> [u8; 32] {
    SecretKey::generate().to_bytes()
}

pub fn endpoint_id_from_secret(secret: &[u8; 32]) -> String {
    SecretKey::from_bytes(secret).public().to_string()
}

pub fn sign_rendezvous_announcement(
    secret: &[u8; 32],
    payload: &str,
) -> String {
    // Use the Iroh secret as Ed25519 seed
    let signing_key = ed25519_dalek::SigningKey::from_bytes(secret);
    let signature = signing_key.sign(payload.as_bytes());
    hex::encode(signature.to_bytes())
}

pub fn verify_rendezvous_announcement(
    endpoint_id: &str,
    payload: &str,
    signature_hex: &str,
) -> bool {
    // endpoint_id is the Ed25519 public key
    // verify using ed25519_dalek
}
```

### Migration Steps

#### Step 1: Create `devchat-identity` crate
- Move Iroh SecretKey/EndpointId logic here
- Ed25519 signing for rendezvous announcements
- Export: `generate_identity`, `endpoint_id_from_secret`, `sign_announcement`, `verify_announcement`

#### Step 2: Define Transport trait in `devchat-core`
- Add `transport.rs` with trait + `EndpointAddr`, `TransportHandle`, `RelayConfig`
- Keep existing `TransportPathKind`, `TrafficLane`, `PeerConnectionState`, `AdaptiveNetworkBudget`

#### Step 3: Create `devchat-quinn` crate
- Quinn endpoint with ALPN `devchat/ctrl/1` and `devchat/bulk/1`
- Connection pooling per (endpoint_id, lane)
- ICE candidate gathering (STUN + TURN)
- NAT traversal via UDP hole punching
- Relay support (custom TURN servers)
- Path detection (DirectIpv4, DirectIpv6, LanDirect, ExternalRelay)

#### Step 4: Update `devchat-net`
- Replace `IrohMeshHandle` with `Box<dyn Transport>`
- LanMeshHandle and BulkTcpHandle unchanged
- Signaling (rendezvous) unchanged - uses plain TLS/HTTP
- PeerRelayService unchanged - works over any Transport

#### Step 5: Update `src-tauri/src/lib.rs`
- Use `devchat_quinn::QuinnTransport` as the transport impl
- Get identity secret from `devchat-identity`
- Store secret in OS vault (unchanged)

---

## Phase 3: Add Quinn/WebRTC Transport

### Goal
Full Quinn implementation with ICE/STUN/NAT traversal, plus optional libdatachannel (WebRTC) backend.

### Quinn Transport Details

#### Dependencies (devchat-quinn/Cargo.toml)
```toml
quinn = "0.11"
quinn-proto = "0.11"
rustls = "0.23"
rustls-native-certs = "0.8"
stun = "0.4"           # STUN client for reflexive addresses
turn = "0.3"           # TURN client for relay
ice = "0.5"            # ICE agent (or implement minimal)
tokio = "1"
```

#### Connection Management
```rust
struct QuinnTransport {
    endpoint: quinn::Endpoint,
    connections: Arc<Mutex<HashMap<(String, TrafficLane), quinn::Connection>>>,
    send_streams: Arc<Mutex<HashMap<(String, TrafficLane), Arc<Mutex<quinn::SendStream>>>>>,
    registry: Arc<ConnectionRegistry>,
    on_packet: Box<dyn Fn(IncomingP2pPacket) + Send + Sync>,
    ice_agent: IceAgent,
    stun_servers: Vec<SocketAddr>,
    turn_servers: Vec<TurnServer>,
}
```

#### ICE/NAT Traversal
1. **STUN Binding Requests** - Discover reflexive addresses on startup
2. **Candidate Gathering** - Local interfaces + reflexive + relayed
3. **Connectivity Checks** - Nomination of best path
4. **TURN Allocation** - For relay fallback

#### Path Detection
Map Quinn connection paths to `TransportPathKind`:
- LAN (RFC1918/ULA) → `LanDirect`
- Public IPv4 → `DirectIpv4`
- Public IPv6 → `DirectIpv6`
- Relay (TURN/Iroh relay) → `ExternalRelay`

#### Relay Support
- Custom TURN servers from `RelayConfig::custom_relay_urls`
- Default public TURN servers (e.g., coturn instances)
- Fallback chain: Direct → STUN reflexive → TURN

### libdatachannel (WebRTC) Backend (Optional)

```toml
libdatachannel = "0.20"  # C++ WebRTC via Rust bindings
```

- SCTP over DTLS over UDP
- Built-in ICE/STUN/TURN
- Data channels map to TrafficLane
- Better browser interop if needed later

### Implementation Order

| Phase | Task | Est. Effort |
|-------|------|-------------|
| 2.1 | Create `devchat-identity` crate | 2h |
| 2.2 | Define `Transport` trait in `devchat-core` | 2h |
| 2.3 | Create `devchat-quinn` crate skeleton | 2h |
| 2.4 | Implement Quinn endpoint + ALPN | 4h |
| 2.5 | Implement connection pooling + send | 4h |
| 2.6 | Implement STUN reflexive discovery | 3h |
| 2.7 | Implement TURN relay support | 3h |
| 2.8 | Wire into `devchat-net` + `lib.rs` | 3h |
| 2.9 | Tests + integration verification | 3h |
| **Phase 2 Total** | | **~26h** |
| 3.1 | ICE agent + connectivity checks | 4h |
| 3.2 | Candidate gathering + nomination | 4h |
| 3.3 | Path migration (relay → direct) | 3h |
| 3.4 | libdatachannel backend (optional) | 8h |
| 3.5 | Cross-platform testing (Windows/Android) | 4h |
| **Phase 3 Total** | | **~23h** |

---

## Risk Mitigation

| Risk | Mitigation |
|------|------------|
| Quinn API differs from Iroh | Abstract behind trait; test each method |
| NAT traversal regression | Keep Iroh as fallback behind feature flag initially |
| Relay URL format changes | Normalize in `EndpointAddr` builder |
| Identity format change | Keep EndpointId as Ed25519 pubkey hex (same format) |
| Android build | Quinn is pure Rust; no C deps; works on Android |

---

## Success Criteria

**Phase 2 Complete When:**
- [x] `devchat-identity` crate builds, exports identity functions
- [x] `devchat-core` has `Transport` trait
- [x] `devchat-quinn` implements `Transport`
- [x] `devchat-net` no longer depends on Iroh for transport; the `quinn` feature re-exports `QuinnTransport`
- [x] `lib.rs` starts Quinn transport with identity secret
- [x] All existing Rust + frontend tests pass
- [ ] Cross-network join verified over STUN reflexive paths (STUN discovery has unit tests; no physical WAN run has been performed; LAN/direct works)
- [x] Rendezvous announce/lookup works with Quinn endpoints (endpoint id = hex Ed25519 pubkey, verified by test)

### Phase 2 Status (implemented)
- `devchat-identity` is the only crate depending on `iroh`; it exposes seed generation,
  EndpointId derivation, and Ed25519 announcement signing/verification.
- `devchat-core::transport` owns `Transport`, `EndpointAddr`, `RelayConfig`,
  `TransportHandle`, `IncomingP2pPacket`, and the shared bounded `ConnectionRegistry`.
- `devchat-quinn` implements QUIC transport (ALPN ctrl/bulk, connection pooling,
  LAN interface advertisement, path classification) and the `Transport` trait.
- `devchat-net::p2p` keeps only address-validation helpers and re-exports shared types;
  the legacy Iroh transport implementation was deleted.
- `src-tauri` starts `QuinnTransport` and keeps the same event/command surface.
- Implemented in Phase 3: STUN reflexive discovery, Quinn candidate nomination,
  identity-pinned mutual TLS, and path classification. Still missing: TURN relay
  fallback, full ICE, reflexive-candidate refresh on network change, and Android
  app-shell verification.

**Phase 3 Complete When:**
- [x] STUN reflexive discovery implemented (RFC 5389, IPv4 + IPv6 XOR-MAPPED-ADDRESS parsing)
- [x] Direct IPv4 + LAN path detection works (transport socket binds IPv4; `DirectIpv6` is reported only for already-reachable IPv6 peers)
- [ ] Relay fallback works (existing app-level `PeerRelayService` remains; it is disabled by default and not wired to the send path; no TURN client)
- [x] Path migration on network change (connection reset + candidate refresh; Quinn migrates NAT rebindings)
- [ ] ICE / TURN / libdatachannel: **deliberately not built** — no TURN server or credentials exist for DevChat, and libdatachannel adds a C++ dependency for an optional backend
- [x] Android build succeeds with the Quinn transport (`cargo check -p devchat-quinn -p devchat-core --target aarch64-linux-android` with NDK clang/ar)

### Phase 3 Status (implemented)
- **STUN reflexive discovery**: manual RFC 5389 Binding Request client runs on the
  exact UDP socket/port that Quinn later owns, so the discovered public candidate
  maps to the real QUIC port. Supports IPv4 + IPv6 XOR-MAPPED-ADDRESS.
- **Candidate nomination**: `connect_and_send` walks all advertised direct
  candidates (LAN first, then reflexive) and uses the first identity-verified
  handshake.
- **Identity-pinned mutual TLS**: the local Ed25519 identity key signs the TLS
  certificate; the client pins the peer certificate key to the rendezvous
  endpoint ID, and the server (which requires a client certificate) learns the
  client endpoint ID from its certificate. This replaces the previous `NoVerify`
  stub and also fixes inbound `sender_endpoint_id`.
- **Path classification**: LAN / DirectIpv4 / DirectIpv6 / relay mapping.
- **Path refresh**: `notify_network_changed` drops pooled connections and
  re-advertises interface + cached reflexive candidates; the address watcher now
  emits `p2p-status` only on change instead of every 5 s.

### Connection Repair (current pass, after Phase 3)
- **No silent control-message drops**: `fanoutControlP2p` queues a control packet
  for any peer whose endpoint hint/address is not yet known, instead of returning
  early. `PendingControlQueue` dedupes per (packet, recipient), caps at 48
  entries / 120 s TTL, retries with the shared exponential backoff (5 attempts),
  and is flushed on hello, rendezvous results, `p2p-status`, network changes, and
  a periodic poll.
- **Hint refresh**: a peer known only by EndpointId gets one rendezvous lookup per
  30 s to fill in dialable addresses; a missing address no longer reaches the
  transport as an immediate rejection.
- **Accurate status**: a send is only reported as P2P/relayed when the transport
  returned a real path kind; unknown paths are not labelled `external_relay`.
- **Readiness gating**: rendezvous announcements are skipped until at least one
  direct address exists.
- **Bounded connect**: each candidate gets 4 s and the whole send 12 s.
- Still not implemented: TURN/WebRTC relay, and runtime STUN refresh on network
  change (reflexive candidates are cached from startup).

### Phase 3 Not Done (explicitly out of scope for this pass)
- TURN allocation/channel data: a real TURN client needs quinn's abstract-UDP-socket
  adapter plus credentials from a TURN server; DevChat must not operate that
  backend, and nothing here could be verified against a live relay.
- Full ICE connectivity checks: Quinn's own handshake is the connectivity check;
  there is no separate ICE agent or relay↔direct nomination loop.
- Optional `libdatachannel` (WebRTC) backend: skipped to keep the transport pure
  Rust and Android-friendly.
- Android parity: `devchat-quinn` + `devchat-core` compile for
  `aarch64-linux-android`, but the Android app shell has not been switched from
  the legacy Iroh transport, so Windows↔Android P2P does not connect yet.