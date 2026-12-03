#!/usr/bin/env python3
"""
Repair the TypeScript errors caused by the DevChat emergency containment patch.

Run from the repository root:
    python repair_devchat_types.py

This removes obsolete join packet branches that are not part of the current
LanWirePacket union and replaces the disabled file handlers with small,
type-safe stubs. It does not change crypto, LAN data messaging, or Rust code.
A timestamped backup is created before writing.
"""

from datetime import datetime
from pathlib import Path
import shutil
import sys

ROOT = Path.cwd()
APP = ROOT / "src" / "App.tsx"


def fail(message: str) -> None:
    print(f"ERROR: {message}", file=sys.stderr)
    raise SystemExit(1)


def find_function_body_end(source: str, opening_brace: int) -> int:
    """Return the index just after the matching function-closing brace."""
    depth = 0
    state = "code"
    escaped = False
    i = opening_brace

    while i < len(source):
        ch = source[i]
        nxt = source[i + 1] if i + 1 < len(source) else ""

        if state == "line_comment":
            if ch == "\n":
                state = "code"
            i += 1
            continue

        if state == "block_comment":
            if ch == "*" and nxt == "/":
                state = "code"
                i += 2
            else:
                i += 1
            continue

        if state in ("single", "double", "template"):
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif (state == "single" and ch == "'") or (
                state == "double" and ch == '"'
            ) or (state == "template" and ch == "`"):
                state = "code"
            i += 1
            continue

        if ch == "/" and nxt == "/":
            state = "line_comment"
            i += 2
            continue
        if ch == "/" and nxt == "*":
            state = "block_comment"
            i += 2
            continue
        if ch == "'":
            state = "single"
            i += 1
            continue
        if ch == '"':
            state = "double"
            i += 1
            continue
        if ch == "`":
            state = "template"
            i += 1
            continue

        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1

    fail("Could not find the matching closing brace for a function.")
    return -1


def replace_function(source: str, signature: str, replacement: str) -> tuple[str, bool]:
    start = source.find(signature)
    if start < 0:
        fail(f"Could not find function signature: {signature}")

    brace = source.find("{", start + len(signature))
    if brace < 0:
        fail(f"Could not find opening brace for: {signature}")

    end = find_function_body_end(source, brace)
    old_body = source[brace + 1:end - 1]
    if "TEMPORARY SAFETY" in old_body and replacement.strip() in old_body:
        return source, False

    return source[:brace + 1] + "\n" + replacement.rstrip() + "\n  " + source[end - 1:], True


def main() -> None:
    if not (ROOT / ".git").exists():
        fail("Run this script from the DevChat repository root (the folder containing .git).")
    if not APP.is_file():
        fail("src/App.tsx was not found.")

    original = APP.read_text(encoding="utf-8")
    updated = original
    changes = []

    # These packet variants are not members of the current LanWirePacket union.
    # Remove the obsolete join handler block, keeping the valid data handler.
    obsolete_start = updated.find(
        "      // SECURITY CONTAINMENT: room join is disabled until "
        "recipient-specific key exchange is implemented."
    )
    data_handler = updated.find("      if (pkt.type === 'data') {", obsolete_start)

    if obsolete_start >= 0 and data_handler > obsolete_start:
        updated = updated[:obsolete_start] + updated[data_handler:]
        changes.append(
            "Removed obsolete join_request/join_accept branches; those packet "
            "types are absent from the current LanWirePacket union."
        )
    else:
        # If already removed, do not fail; if stale branches remain without the
        # known marker, stop rather than deleting an uncertain code range.
        if "if (pkt.type === 'join_request')" in updated or "if (pkt.type === 'join_accept'" in updated:
            fail("Obsolete join branches remain but the expected containment marker is missing.")
        print("Join packet branches already removed; skipping.")

    updated, changed = replace_function(
        updated,
        "async function handleFileOffer(file: File)",
        """  // TEMPORARY SAFETY: browser blob URLs cannot be transferred to LAN peers.
  void file;
  setComposerNotice(
    'File sharing is temporarily disabled until secure LAN file transfer is implemented.',
  );""",
    )
    if changed:
        changes.append("Replaced handleFileOffer with a type-safe disabled stub.")

    updated, changed = replace_function(
        updated,
        "function handleFetchFile(msg: Message)",
        """  // TEMPORARY SAFETY: do not download placeholder data as an attachment.
  void msg;
  setComposerNotice(
    'File downloads are temporarily disabled until secure LAN file transfer is implemented.',
  );""",
    )
    if changed:
        changes.append("Replaced handleFetchFile with a type-safe disabled stub.")

    if updated == original:
        print("No changes needed; this repair appears to be already applied.")
        return

    backup_dir = ROOT / ".devchat-fix-backup" / datetime.now().strftime("%Y%m%d-%H%M%S")
    backup_path = backup_dir / "src" / "App.tsx"
    backup_path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(APP, backup_path)

    APP.write_text(updated, encoding="utf-8", newline="\n")

    print("Repair applied:")
    for change in changes:
        print(f"  - {change}")
    print(f"\nBackup: {backup_path.relative_to(ROOT)}")
    print("\nNow run:")
    print("  npm run lint")
    print("  npm run build")
    print("  git diff --check")
    print("\nReview `git diff` before committing. This does not implement secure room joining or file transfer.")


if __name__ == "__main__":
    main()
