# DevChat

Local-first, end-to-end encrypted LAN developer collaboration desktop app for Windows.

## Overview

DevChat enables engineering teams and classroom labs to message, share files, and exchange code over a local network without cloud accounts or central servers. Built with React, TypeScript, Tauri 2, and Rust, it keeps identities, keys, and message history encrypted on your device.

## Key Features

- **End-to-end encrypted messaging:** Encrypts rooms with AES-256-GCM bound to per-room epochs, signs every message with ECDSA P-256 device keys, and distributes room keys via ECDH P-256 + HKDF-SHA256.
- **LAN discovery and invites:** Connects peers over UDP port `41739` using mDNS, UDP broadcast, or manual IP/port entry, backed by expiring invite codes, QR codes, and host fingerprints.
- **Encrypted file and preview sharing:** Transfers files up to `100 MiB` in `24 KiB` encrypted chunks, supports code snippets and pinned messages, and shares scoped `127.0.0.1` localhost previews only with peer approval.
- **Room controls and Lab Mode:** Supports up to 50 room members, key rotation on member removal or emergency re-key, signed TXT/JSON transcript exports, and Lab Mode announcements and assignment submissions.
- **Local storage and backups:** Seals the SQLite FTS5 vault with Windows DPAPI (`%LOCALAPPDATA%\DevChat\devchat.sqlite3`), warns locally before sending secrets or sensitive filenames, and exports PBKDF2-SHA256 + AES-256-GCM backups.

## Screenshots

### Main Interface and Chat Room
![DevChat main chat room](docs/screenshots/chat-room.png)

### Room Management
![DevChat room management](docs/screenshots/room-management.png)

### Security and Identity
![DevChat security and identity](docs/screenshots/security-identity.png)

### Settings
![DevChat settings](docs/screenshots/settings.png)

## Installation

Download the latest Windows installer (`DevChat_*_x64-setup.exe` or `DevChat_*_x64_en-US.msi`) from [GitHub Releases](https://github.com/Jaideep-00/dev/releases).

1. Run the installer on Windows 10 or Windows 11 (x64); the Edge WebView2 bootstrapper installs WebView2 automatically if missing.
2. Launch **DevChat** and allow **UDP port `41739`** on **Private** networks when prompted by Windows Defender Firewall.
3. For upgrade steps and firewall troubleshooting, see the [Installation & Upgrade Guide](docs/INSTALLATION_AND_UPGRADE.md).

## Build from Source

```powershell
git clone https://github.com/Jaideep-00/dev.git
cd dev
npm ci
npm run tauri:build
```

For local desktop development or running tests, run `npm run tauri:dev`, `npm test`, and `cargo test --workspace`.

## Requirements

- **OS:** Windows 10 or Windows 11 (64-bit) with Microsoft Edge WebView2 Runtime
- **Node.js:** Node.js 18+ and npm
- **Rust:** Stable toolchain (`x86_64-pc-windows-msvc`) via `rustup`
- **Build Tools:** Visual Studio Build Tools 2022 with **Desktop development with C++**

## Documentation

- [Installation, Upgrades & Troubleshooting](docs/INSTALLATION_AND_UPGRADE.md)
- [Backup & Disaster Recovery](docs/BACKUP_AND_RECOVERY.md)
- [Security & Privacy Architecture](docs/SECURITY_AND_PRIVACY.md)
