#!/usr/bin/env python3
"""
DevChat emergency containment patch.

Run from the DevChat repository root:
    python fix_devchat.py

What this script does:
- Backs up every file it changes into .devchat-fix-backup/
- Disables the unsafe join_request / join_accept flow that broadcasts RoomData
  (including room keys) over LAN.
- Temporarily disables the currently broken browser-blob file sharing/download
  handlers.
- Changes package metadata from react-example to devchat.
- Makes `npm run clean` work in Windows PowerShell and ESM projects.
- Replaces the Google AI Studio starter README with a DevChat README.
- Runs no builds or tests automatically; run the verification commands shown
  after the script completes.

This is a containment patch, not a complete secure key-exchange or file-transfer
implementation. Review the diff before committing or pushing.
"""

from __future__ import annotations

import json
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path.cwd()
APP = ROOT / "src" / "App.tsx"
PACKAGE = ROOT / "package.json"
README = ROOT / "README.md"
BACKUP_ROOT = ROOT / ".devchat-fix-backup" / datetime.now().strftime("%Y%m%d-%H%M%S")

JOIN_GUARD = (
    "      // SECURITY CONTAINMENT: room join is disabled until recipient-specific "
    "key exchange is implemented.\n"
    "      if (pkt.type === 'join_request' || pkt.type === 'join_accept') return;\n"
)

FILE_OFFER_GUARD = (
    "\n"
    "  // TEMPORARY SAFETY: blob: URLs are local to the sender and cannot be used "
    "by LAN peers.\n"
    "  setComposerNotice('File sharing is temporarily disabled until secure LAN "
    "file transfer is implemented.');\n"
    "  return;\n"
)

FILE_FETCH_GUARD = (
    "\n"
    "  // TEMPORARY SAFETY: do not serve placeholder data as an attachment.\n"
    "  setComposerNotice('File downloads are temporarily disabled until secure "
    "LAN file transfer is implemented.');\n"
    "  return;\n"
)


def fail(message: str) -> None:
    print(f"\nERROR: {message}", file=sys.stderr)
    sys.exit(1)


def read_text(path: Path) -> str:
    if not path.is_file():
        fail(f"Required file not found: {path.relative_to(ROOT)}")
    return path.read_text(encoding="utf-8")


def backup(path: Path) -> None:
    relative = path.relative_to(ROOT)
    destination = BACKUP_ROOT / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(path, destination)


def patch_app(source: str) -> tuple[str, list[str]]:
    changes: list[str] = []
    updated = source

    # Insert a guard before the existing join handler. Accept common spacing.
    if "join_request' || pkt.type === 'join_accept'" in updated:
        print("  - Room-join containment guard already present; skipping.")
    else:
        join_match = re.search(
            r"(?m)^(?P<indent>[ \t]*)if\s*\(\s*pkt\.type\s*===\s*['\"]join_request['\"]\s*\)",
            updated,
        )
        if not join_match:
            fail(
                "Could not find the join_request handler in src/App.tsx. "
                "No App.tsx changes were written. Inspect the current handler "
                "and adapt the script rather than applying a blind edit."
            )
        indent = join_match.group("indent")
        guard = (
            f"{indent}// SECURITY CONTAINMENT: room join is disabled until "
            "recipient-specific key exchange is implemented.\n"
            f"{indent}if (pkt.type === 'join_request' || "
            "pkt.type === 'join_accept') return;\n"
        )
        updated = updated[:join_match.start()] + guard + updated[join_match.start():]
        changes.append("Disabled join_request and join_accept packet handling.")

    # Add a return immediately inside handleFileOffer.
    def add_function_guard(text: str, function_name: str, guard: str) -> tuple[str, bool]:
        marker = f"// TEMPORARY SAFETY:"
        # Detect this particular guard near the function to make reruns safe.
        start = re.search(
            rf"(?s)(?:async\s+)?function\s+{re.escape(function_name)}\s*\([^)]*\)\s*\{{",
            text,
        )
        if not start:
            fail(f"Could not find function {function_name} in src/App.tsx.")
        body_start = start.end()
        if marker in text[body_start:body_start + 500]:
            return text, False
        return text[:body_start] + guard + text[body_start:], True

    updated, added = add_function_guard(updated, "handleFileOffer", FILE_OFFER_GUARD)
    if added:
        changes.append("Temporarily disabled file sending.")

    updated, added = add_function_guard(updated, "handleFetchFile", FILE_FETCH_GUARD)
    if added:
        changes.append("Temporarily disabled file downloads.")

    # Fail closed when a sender's signing public key is unknown.
    # Only replace the exact fail-open expression associated with sigValid.
    sig_match = re.search(
        r"(const\s+sigValid\s*=\s*member\?\.publicKeyJwk\s*\?\s*"
        r"await\s+verifyPayload\([\s\S]{0,500}?:\s*)true(\s*;)",
        updated,
    )
    if sig_match:
        updated = updated[:sig_match.start(1)] + sig_match.group(1) + "false" + sig_match.group(2) + updated[sig_match.end():]
        changes.append("Changed unknown-member signature verification to fail closed.")
    elif re.search(r"const\s+sigValid\s*=", updated):
        # Do not guess at a changed implementation.
        print("  - Signature verification expression differs from expected; left unchanged.")
    else:
        print("  - sigValid expression not found; left unchanged.")

    return updated, changes


def main() -> None:
    if not (ROOT / ".git").exists():
        fail("Run this script from the DevChat repository root (the folder containing .git).")

    app_text = read_text(APP)
    package_text = read_text(PACKAGE)
    readme_text = read_text(README)

    try:
        package = json.loads(package_text)
    except json.JSONDecodeError as exc:
        fail(f"package.json is not valid JSON: {exc}")

    new_app, app_changes = patch_app(app_text)

    package_changes: list[str] = []
    if package.get("name") == "react-example":
        package["name"] = "devchat"
        package_changes.append("Renamed package from react-example to devchat.")
    elif package.get("name") != "devchat":
        print(f"  - Package name is already '{package.get('name')}'; left unchanged.")

    package.setdefault("version", "0.1.0")
    if package.get("version") == "0.0.0":
        package["version"] = "0.1.0"
        package_changes.append("Updated package version to 0.1.0.")

    scripts = package.setdefault("scripts", {})
    clean_command = (
        "node --input-type=commonjs -e "
        "\"require('fs').rmSync('dist', {recursive:true, force:true})\""
    )
    if scripts.get("clean") != clean_command:
        scripts["clean"] = clean_command
        package_changes.append("Made npm run clean compatible with Windows and ESM.")

    new_package_text = json.dumps(package, indent=2, ensure_ascii=False) + "\n"

    new_readme = """# DevChat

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
"""
    readme_changed = readme_text != new_readme

    planned = bool(app_changes or package_changes or readme_changed)
    if not planned:
        print("No changes needed. The containment patch appears to be applied already.")
        return

    print("Planned changes:")
    for item in app_changes + package_changes:
        print(f"  - {item}")
    if readme_changed:
        print("  - Replaced README.md with DevChat project documentation.")

    print("\nCreating backups...")
    BACKUP_ROOT.mkdir(parents=True, exist_ok=True)
    if new_app != app_text:
        backup(APP)
    if new_package_text != package_text:
        backup(PACKAGE)
    if readme_changed:
        backup(README)

    # Write only after all source anchors and package JSON have been validated.
    if new_app != app_text:
        APP.write_text(new_app, encoding="utf-8", newline="\n")
    if new_package_text != package_text:
        PACKAGE.write_text(new_package_text, encoding="utf-8", newline="\n")
    if readme_changed:
        README.write_text(new_readme, encoding="utf-8", newline="\n")

    print("\nPatch applied.")
    print(f"Backups: {BACKUP_ROOT.relative_to(ROOT)}")
    print("\nNext, run these commands in PowerShell:")
    print("  npm run clean")
    print("  npm run lint")
    print("  npm run build")
    print("  cargo test --workspace")
    print("  git diff --check")
    print("  git diff")
    print("\nDo not push until the checks pass and you have reviewed the diff.")


if __name__ == "__main__":
    main()
