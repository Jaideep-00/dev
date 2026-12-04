import { JOIN_REQUEST_MAX_SKEW_MS } from './keyExchangePackets';
import {
  MAX_LAN_PACKET_BYTES,
  validateLanWirePacket,
  type LanWirePacket,
} from './lanChannel';
import { stableStringify } from './messageAuth';

export type PacketRejectReason =
  | 'malformed'
  | 'oversized'
  | 'stale_timestamp'
  | 'replay'
  | 'rate_limited';

export type PacketGuardVerdict =
  | { accepted: true; packet: LanWirePacket }
  | { accepted: false; reason: PacketRejectReason };

export interface PacketGuardOptions {
  maxPacketBytes?: number;
  globalWindowMs?: number;
  globalMaxPackets?: number;
  senderWindowMs?: number;
  senderMaxPackets?: number;
  joinMaxPerWindow?: number;
  joinWindowMs?: number;
  syncMaxPerWindow?: number;
  syncWindowMs?: number;
  controlMaxPerWindow?: number;
  controlWindowMs?: number;
  fileMaxPerWindow?: number;
  fileWindowMs?: number;
  maxReplayCacheEntries?: number;
  maxTrackedSenders?: number;
}

interface CounterWindow {
  windowStartMs: number;
  count: number;
}

interface SenderState {
  lastSeenMs: number;
  general: CounterWindow;
  join: CounterWindow;
  sync: CounterWindow;
  control: CounterWindow;
  file: CounterWindow;
}

interface ReplayEntry {
  expiresAtMs: number;
}

const DEFAULT_OPTIONS: Required<PacketGuardOptions> = {
  maxPacketBytes: MAX_LAN_PACKET_BYTES,
  globalWindowMs: 5_000,
  globalMaxPackets: 400,
  senderWindowMs: 5_000,
  senderMaxPackets: 200,
  joinMaxPerWindow: 6,
  joinWindowMs: 30_000,
  syncMaxPerWindow: 20,
  syncWindowMs: 10_000,
  controlMaxPerWindow: 12,
  controlWindowMs: 10_000,
  fileMaxPerWindow: 160,
  fileWindowMs: 5_000,
  maxReplayCacheEntries: 4096,
  maxTrackedSenders: 512,
};

function bumpWindow(win: CounterWindow, nowMs: number, windowMs: number, limit: number): boolean {
  if (nowMs - win.windowStartMs >= windowMs) {
    win.windowStartMs = nowMs;
    win.count = 0;
  }
  if (win.count >= limit) {
    return false;
  }
  win.count += 1;
  return true;
}

/**
 * Stateful network boundary guard enforcing packet size caps, structural
 * validation, global & per-sender rate limits, timestamp skew bounds, and
 * bounded-memory replay protection.
 */
export class NetworkPacketGuard {
  private readonly opts: Required<PacketGuardOptions>;
  private globalWindow: CounterWindow;
  private readonly senders = new Map<string, SenderState>();
  private readonly replayCache = new Map<string, ReplayEntry>();

  constructor(options: PacketGuardOptions = {}, nowMs: number = Date.now()) {
    this.opts = { ...DEFAULT_OPTIONS, ...options };
    this.globalWindow = { windowStartMs: nowMs, count: 0 };
  }

  evaluate(raw: unknown, nowMs: number = Date.now()): PacketGuardVerdict {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('type' in raw)) {
      return { accepted: false, reason: 'malformed' };
    }

    let serializedByteLen: number;
    try {
      const json = JSON.stringify(raw);
      if (typeof json !== 'string') {
        return { accepted: false, reason: 'malformed' };
      }
      serializedByteLen = new TextEncoder().encode(json).length;
    } catch {
      return { accepted: false, reason: 'malformed' };
    }

    if (serializedByteLen > this.opts.maxPacketBytes) {
      return { accepted: false, reason: 'oversized' };
    }

    const pkt = raw as LanWirePacket;
    if (!validateLanWirePacket(pkt)) {
      return { accepted: false, reason: 'malformed' };
    }

    if (
      !bumpWindow(
        this.globalWindow,
        nowMs,
        this.opts.globalWindowMs,
        this.opts.globalMaxPackets,
      )
    ) {
      return { accepted: false, reason: 'rate_limited' };
    }

    if (!this.checkSenderRateLimit(pkt, nowMs)) {
      return { accepted: false, reason: 'rate_limited' };
    }

    if (pkt.type === 'join_request') {
      if (Math.abs(nowMs - pkt.timestampMs) > JOIN_REQUEST_MAX_SKEW_MS) {
        return { accepted: false, reason: 'stale_timestamp' };
      }
    }

    const replayCheck = this.checkAndRecordReplay(pkt, nowMs);
    if (!replayCheck) {
      return { accepted: false, reason: 'replay' };
    }

    return { accepted: true, packet: pkt };
  }

  private getOrCreateSender(senderId: string, nowMs: number): SenderState {
    const existing = this.senders.get(senderId);
    if (existing) {
      existing.lastSeenMs = nowMs;
      return existing;
    }

    if (this.senders.size >= this.opts.maxTrackedSenders) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of this.senders) {
        if (v.lastSeenMs < oldestTs) {
          oldestTs = v.lastSeenMs;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) {
        this.senders.delete(oldestKey);
      }
    }

    const fresh: SenderState = {
      lastSeenMs: nowMs,
      general: { windowStartMs: nowMs, count: 0 },
      join: { windowStartMs: nowMs, count: 0 },
      sync: { windowStartMs: nowMs, count: 0 },
      control: { windowStartMs: nowMs, count: 0 },
      file: { windowStartMs: nowMs, count: 0 },
    };
    this.senders.set(senderId, fresh);
    return fresh;
  }

  private checkSenderRateLimit(pkt: LanWirePacket, nowMs: number): boolean {
    const state = this.getOrCreateSender(pkt.senderId, nowMs);

    if (!bumpWindow(state.general, nowMs, this.opts.senderWindowMs, this.opts.senderMaxPackets)) {
      return false;
    }

    switch (pkt.type) {
      case 'join_request':
        return bumpWindow(
          state.join,
          nowMs,
          this.opts.joinWindowMs,
          this.opts.joinMaxPerWindow,
        );
      case 'have':
      case 'want':
      case 'sync_request':
      case 'hello':
        return bumpWindow(
          state.sync,
          nowMs,
          this.opts.syncWindowMs,
          this.opts.syncMaxPerWindow,
        );
      case 'key_rotate':
      case 'key_rotate_ack':
      case 'member_joined':
      case 'join_accept':
      case 'join_reject':
      case 'localhost_share_request':
      case 'localhost_share_response':
      case 'localhost_share_revoke':
      case 'lab_control':
        return bumpWindow(
          state.control,
          nowMs,
          this.opts.controlWindowMs,
          this.opts.controlMaxPerWindow,
        );
      case 'data':
      case 'message_ack':
        return true;
      case 'file_accept':
      case 'file_chunk_req':
      case 'file_chunk':
      case 'file_cancel':
        return bumpWindow(
          state.file,
          nowMs,
          this.opts.fileWindowMs,
          this.opts.fileMaxPerWindow,
        );
    }
  }

  private checkAndRecordReplay(pkt: LanWirePacket, nowMs: number): boolean {
    let key: string | null = null;
    let ttlMs = 0;

    switch (pkt.type) {
      case 'join_request':
        key = `jr:${pkt.senderId}:${pkt.requestId}`;
        ttlMs = 5 * 60_000;
        break;
      case 'data':
        key = `data:${pkt.roomId}:${pkt.message.authorId}:${pkt.message.sequence}:${pkt.message.signatureHex.slice(0, 16)}`;
        ttlMs = 2_000;
        break;
      case 'key_rotate':
        key = `kr:${pkt.roomId}:${pkt.senderId}:${pkt.newEpoch}:${pkt.signatureHex.slice(0, 16)}`;
        ttlMs = 1_000;
        break;
      case 'key_rotate_ack':
        key = `kra:${pkt.roomId}:${pkt.senderId}:${pkt.epoch}`;
        ttlMs = 2_000;
        break;
      case 'member_joined':
        key = `mj:${pkt.roomId}:${pkt.member.id}:${pkt.signatureHex.slice(0, 16)}`;
        ttlMs = 10_000;
        break;
      case 'want':
        key = `want:${pkt.senderId}:${pkt.targetId}:${pkt.roomId}:${stableStringify(pkt.wants)}`;
        ttlMs = 1_000;
        break;
      case 'sync_request':
        key = `sr:${pkt.senderId}:${pkt.targetId}:${pkt.roomId}:${pkt.currentEpoch ?? 0}`;
        ttlMs = 1_000;
        break;
      case 'have':
        key = `have:${pkt.senderId}:${pkt.summary.roomId}:${pkt.summary.currentEpoch ?? 0}:${stableStringify(pkt.summary.authors)}`;
        ttlMs = 1_000;
        break;
      case 'join_accept':
        key = `ja:${pkt.senderId}:${pkt.targetId}:${pkt.requestId}`;
        ttlMs = 60_000;
        break;
      case 'join_reject':
        key = `jrj:${pkt.senderId}:${pkt.targetId}:${pkt.requestId}`;
        ttlMs = 60_000;
        break;
      case 'hello':
        return true;
      case 'message_ack':
        key = `ma:${pkt.roomId}:${pkt.senderId}:${pkt.messageId}`;
        ttlMs = 2_000;
        break;
      case 'file_accept':
        key = `fa:${pkt.roomId}:${pkt.senderId}:${pkt.fileId}`;
        ttlMs = 15_000;
        break;
      case 'file_cancel':
        key = `fc:${pkt.roomId}:${pkt.senderId}:${pkt.fileId}`;
        ttlMs = 10_000;
        break;
      case 'file_chunk_req':
        key = `fcr:${pkt.roomId}:${pkt.senderId}:${pkt.fileId}:${pkt.chunkIndices.join(',')}`;
        ttlMs = 1_500;
        break;
      case 'file_chunk':
        key = `fch:${pkt.roomId}:${pkt.senderId}:${pkt.targetId}:${pkt.fileId}:${pkt.chunkIndex}:${pkt.ivBase64}`;
        ttlMs = 3_000;
        break;
      case 'localhost_share_request':
        key = `lsr:${pkt.roomId}:${pkt.senderId}:${pkt.shareId}`;
        ttlMs = 30_000;
        break;
      case 'localhost_share_response':
        key = `lsp:${pkt.roomId}:${pkt.senderId}:${pkt.shareId}:${pkt.approved}`;
        ttlMs = 15_000;
        break;
      case 'localhost_share_revoke':
        key = `lsv:${pkt.roomId}:${pkt.senderId}:${pkt.shareId}`;
        ttlMs = 15_000;
        break;
      case 'lab_control':
        key = `lc:${pkt.roomId}:${pkt.senderId}:${pkt.action}:${pkt.signatureHex.slice(0, 16)}`;
        ttlMs = 2_000;
        break;
    }

    if (!key) return true;

    const existing = this.replayCache.get(key);
    if (existing && existing.expiresAtMs > nowMs) {
      return false;
    }

    if (this.replayCache.size >= this.opts.maxReplayCacheEntries) {
      for (const [k, entry] of this.replayCache) {
        if (entry.expiresAtMs <= nowMs) {
          this.replayCache.delete(k);
        }
      }
      while (this.replayCache.size >= this.opts.maxReplayCacheEntries) {
        const firstKey = this.replayCache.keys().next().value;
        if (firstKey === undefined) break;
        this.replayCache.delete(firstKey);
      }
    }

    this.replayCache.set(key, { expiresAtMs: nowMs + ttlMs });
    return true;
  }
}
