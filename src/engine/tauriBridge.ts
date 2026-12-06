import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { NetworkInterfaceCandidate } from './types';

export interface NativeRuntimeInfo {
  platform: string;
  rustBackend: boolean;
  dpapiEnabled: boolean;
  dbPath: string;
  lanIp: string | null;
  udpPort: number;
  bulkTcpPort?: number | null;
  lanListening?: boolean;
  lanError?: string | null;
}

interface IncomingLanEvent {
  packetJson: string;
  sourceAddr: string;
}

/** True when running inside the compiled Rust + Tauri 2 Windows desktop shell. */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getNativeRuntimeInfo(): Promise<NativeRuntimeInfo | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<NativeRuntimeInfo>('get_runtime_info');
  } catch {
    return null;
  }
}

export async function listNativeWindowsAdapters(): Promise<NetworkInterfaceCandidate[] | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<NetworkInterfaceCandidate[]>('list_windows_adapters');
  } catch {
    return null;
  }
}

export type NativeLoadResult =
  | { ok: true; data: string | null }
  | { ok: false; error: string };

export type NativeSaveResult =
  | { ok: true }
  | { ok: false; error: string };

export async function loadNativeWorkspaceResult(): Promise<NativeLoadResult> {
  if (!isTauriRuntime()) return { ok: true, data: null };
  try {
    const data = await invoke<string | null>('load_workspace');
    return { ok: true, data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function saveNativeWorkspaceResult(workspaceJson: string): Promise<NativeSaveResult> {
  if (!isTauriRuntime()) {
    return { ok: false, error: 'Tauri native runtime is unavailable' };
  }
  try {
    await invoke('save_workspace', { workspaceJson });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function loadNativeWorkspace(): Promise<string | null> {
  const res = await loadNativeWorkspaceResult();
  return res.ok ? res.data : null;
}

export async function saveNativeWorkspace(workspaceJson: string): Promise<boolean> {
  const res = await saveNativeWorkspaceResult(workspaceJson);
  return res.ok;
}

export async function clearNativeWorkspace(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('clear_workspace');
  } catch {
    // ignore cleanup failures
  }
}

export async function indexNativeMessageFts(
  messageId: string,
  roomId: string,
  authorName: string,
  body: string,
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('index_message_fts', { messageId, roomId, authorName, body });
  } catch {
    // ignore indexing failures
  }
}

export interface NativeFtsSearchHit {
  messageId: string;
  roomId: string;
  authorName: string;
  body: string;
}

export async function searchNativeRoomFts(
  roomId: string,
  query: string,
  limit: number = 50,
): Promise<NativeFtsSearchHit[] | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<NativeFtsSearchHit[]>('search_room_fts', { roomId, query, limit });
  } catch {
    return null;
  }
}

export async function deleteNativeRoomFts(roomId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('delete_room_fts', { roomId });
  } catch {
    // ignore cleanup failures
  }
}

export type NativeBroadcastResult =
  | { ok: true }
  | { ok: false; error: string };

export async function broadcastNativeLanPacket(packet: unknown): Promise<NativeBroadcastResult> {
  if (!isTauriRuntime()) {
    return { ok: true };
  }
  let packetJson: string;
  try {
    packetJson = JSON.stringify(packet);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to serialize LAN packet.',
    };
  }
  try {
    await invoke('broadcast_lan_packet', { packetJson });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function subscribeNativeLanPackets(
  onPacket: (parsedPacket: unknown, sourceAddr: string) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await listen<IncomingLanEvent>('devchat://lan-packet', (event) => {
      try {
        const parsed = JSON.parse(event.payload.packetJson) as unknown;
        onPacket(parsed, event.payload.sourceAddr);
      } catch {
        // drop malformed UDP frames
      }
    });
  } catch {
    return null;
  }
}

export async function sendNativeBulkTcpPacket(
  targetAddr: string,
  packet: unknown,
): Promise<NativeBroadcastResult> {
  if (!isTauriRuntime()) {
    return { ok: false, error: 'Tauri native TCP runtime is unavailable' };
  }
  let packetJson: string;
  try {
    packetJson = JSON.stringify(packet);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to serialize bulk TCP frame.',
    };
  }
  try {
    await invoke('send_bulk_tcp_packet', { targetAddr, packetJson });
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function subscribeNativeBulkPackets(
  onPacket: (parsedPacket: unknown, sourceAddr: string) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await listen<IncomingLanEvent>('devchat://bulk-packet', (event) => {
      try {
        const parsed = JSON.parse(event.payload.packetJson) as unknown;
        onPacket(parsed, event.payload.sourceAddr);
      } catch {
        // drop malformed bulk TCP frames
      }
    });
  } catch {
    return null;
  }
}

export interface CliFileOfferNotification {
  requestId: string;
  room: string;
  sanitizedName: string;
  size: number;
}

export interface CliStagedFilePayload {
  requestId: string;
  room: string;
  sanitizedName: string;
  size: number;
  bytesBase64: string;
}

export async function subscribeCliFileOffers(
  onOffer: (offer: CliFileOfferNotification) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await listen<CliFileOfferNotification>('devchat://cli-file-offer', (event) => {
      onOffer(event.payload);
    });
  } catch {
    return null;
  }
}

export async function takeCliStagedFile(
  requestId: string,
): Promise<CliStagedFilePayload | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<CliStagedFilePayload>('take_cli_staged_file', { requestId });
  } catch {
    return null;
  }
}

export async function validateNativeLocalhostShare(params: {
  port: number;
  durationMinutes: number;
  bindAllInterfaces: boolean;
  approved: boolean;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isTauriRuntime()) return { ok: true };
  try {
    await invoke('validate_localhost_share', params);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
