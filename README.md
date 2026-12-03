# DevChat

DevChat is a desktop LAN messaging application built with React, TypeScript,
Tauri, and Rust.

## Development

```powershell
npm install
npm run lint
npm run build
cargo test --workspace
```

For the Tauri desktop development build:

```powershell
npm run tauri:dev
```

## Security and feature status

- Existing room messaging and message encryption are retained.
- New room joining is temporarily disabled while recipient-specific room-key
  exchange is implemented. Room keys must never be sent in plaintext LAN
  broadcasts.
- File sending and downloading are temporarily disabled because browser
  `blob:` URLs are local to the sender and are not transferable to other peers.
- Do not treat this temporary containment patch as a completed security audit.

## Contributing

Review changes and run the checks above before committing or distributing builds.
