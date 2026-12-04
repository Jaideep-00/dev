# DevChat

**DevChat (`1.0.0`)** is a local-first, end-to-end encrypted LAN developer collaboration desktop application for Windows built with React, TypeScript, Tauri 2, and Rust.

## Core Capabilities

- **End-to-End Encrypted LAN Messaging:** Every message is encrypted with AES-256-GCM (bound to room, epoch, author, sequence, and AAD) and signed with each user's ECDSA P-256 identity key over UDP port `41739`.
- **Authenticated Room Joining & Key Rotation:** Room invitations combine QR/invite codes (without plaintext room keys on the wire), HMAC join-code proofs, host public-key fingerprint verification, explicit host approval, and per-recipient ECDH P-256 wrapped key distribution for member removal and emergency re-keying.
- **Reliable Sync & Crash Recovery:** HLC ordering, `have`/`want` gap healing, signed `message_ack` delivery tracking, bounded exponential retries, and transactional SQLite + Windows DPAPI workspace storage with FTS5 full-text search.
- **Encrypted Chunked File Transfer (`<= 100 MiB`):** Pre-send confirmation, pull-windowed `24 KiB` AES-256-GCM + ECDSA chunks, whole-file SHA-256 verification, cancel/resume support, sanitized Windows filenames, and manual destination picker (never auto-opened).
- **Developer Collaboration & Lab Mode:** Syntax-labeled code blocks, Git diff/patch preview and destructive warnings (transferred byte-for-byte without execution), local on-device secret/`.env` detector, authenticated loopback `devchat-cli` helper, scoped `127.0.0.1` localhost share approvals, and owner/teacher Lab Mode announcements & submissions.

## Quick Verification Commands

```powershell
npm install
npm run lint
npm run build
npm test
cargo test --workspace
cargo build --bin devchat-cli
```

For Tauri desktop builds:

```powershell
npm run tauri:dev
npm run tauri:build -- --no-bundle
```

## Documentation

- [Installation, Upgrades & Troubleshooting](docs/INSTALLATION_AND_UPGRADE.md)
- [Backup & Disaster Recovery](docs/BACKUP_AND_RECOVERY.md)
- [Security & Privacy Architecture](docs/SECURITY_AND_PRIVACY.md)
