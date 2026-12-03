import {
  MAX_FILE_BYTES,
  MAX_MEMBERS_PER_ROOM,
  MAX_TEXT_MESSAGE_BYTES,
  MAX_UDP_PACKET_BYTES,
  type AuthorId,
  type Epoch,
  type HaveSummary,
  type Member,
  type Message,
  type RoomId,
  type WantRange,
} from './types';
import { isHexString, isValidEcdsaSignatureHex, isValidHmacProofHex } from './crypto';
import { isValidEcP256PublicJwk, validateWrappedSecret, type WrappedSecret } from './keyExchange';
import {
  broadcastNativeLanPacket,
  isTauriRuntime,
  subscribeNativeLanPackets,
} from './tauriBridge';

export const MAX_LAN_PACKET_BYTES = MAX_UDP_PACKET_BYTES;
export const MAX_ID_LENGTH = 128;
export const MAX_NAME_LENGTH = 128;
export const MAX_REASON_LENGTH = 512;
export const MAX_URL_LENGTH = 512;
export const MAX_HELLO_ROOMS = 64;
export const MAX_HAVE_AUTHORS = MAX_MEMBERS_PER_ROOM * 2;
export const MAX_WANT_RANGES = 32;
export const MAX_SYNC_RANGE_SPAN = 64;
export const MAX_SEQUENCE_NUMBER = 1_000_000_000;
export const MAX_CIPHERTEXT_HEX_CHARS = (MAX_TEXT_MESSAGE_BYTES + 12 + 16) * 2;
export const MAX_SIGNATURE_HEX_CHARS = 256;

/**
 * Minimal room metadata that is safe to include in a `join_accept` packet.
 *
 * Deliberately excludes `keys`, `joinCode`, `messages`, local counters, logs,
 * unread state, and mute state. The joiner installs the current epoch key from
 * the wrapped key and then pulls encrypted history via `have`/`want`/`data`.
 */
export interface RoomJoinMetadata {
  roomId: RoomId;
  name: string;
  githubRepoUrl?: string;
  ownerId: AuthorId;
  currentEpoch: Epoch;
  createdAtMs: number;
  members: Record<AuthorId, Member>;
}

/**
 * Wire-format message for LAN transmission.
 * Excludes plaintext body - only encrypted ciphertext and metadata travel over the network.
 * This type is intentionally distinct from the full Message type used in local storage.
 */
export interface LanWireMessage {
  id: string;
  roomId: RoomId;
  epoch: Epoch;
  authorId: AuthorId;
  authorName: string;
  sequence: number;
  hlc: { physicalMs: number; logical: number };
  kind: Message['kind'];
  ciphertextHex: string;
  signatureHex: string;
  // No body field - plaintext never transmitted over LAN
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedNonEmptyString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen;
}

function isValidMessageKind(kind: unknown): kind is Message['kind'] {
  if (!isPlainObject(kind) || typeof kind.type !== 'string') return false;
  switch (kind.type) {
    case 'text':
      return true;
    case 'code':
      return isBoundedNonEmptyString(kind.language, 64);
    case 'system_join':
      return isBoundedNonEmptyString(kind.memberName, MAX_NAME_LENGTH);
    case 'system_removal':
      return (
        isBoundedNonEmptyString(kind.removedName, MAX_NAME_LENGTH) &&
        Number.isSafeInteger(kind.newEpoch) &&
        (kind.newEpoch as number) > 0
      );
    case 'system_code_reset':
      return Number.isSafeInteger(kind.epoch) && (kind.epoch as number) > 0;
    case 'file_offer':
      return (
        isBoundedNonEmptyString(kind.hash, 128) &&
        isBoundedNonEmptyString(kind.name, 260) &&
        isBoundedNonEmptyString(kind.rawName, 260) &&
        typeof kind.size === 'number' &&
        Number.isSafeInteger(kind.size) &&
        kind.size >= 0 &&
        kind.size <= MAX_FILE_BYTES &&
        (kind.state === 'offered' || kind.state === 'fetching' || kind.state === 'stored') &&
        (kind.blobUrl === undefined || isBoundedNonEmptyString(kind.blobUrl, MAX_URL_LENGTH))
      );
    default:
      return false;
  }
}

export function isValidLanWireMessage(obj: unknown): obj is LanWireMessage {
  if (!isPlainObject(obj)) return false;
  if ('body' in obj) return false;
  const m = obj;
  if (
    !isBoundedNonEmptyString(m.roomId, MAX_ID_LENGTH) ||
    !Number.isSafeInteger(m.epoch) ||
    (m.epoch as number) <= 0 ||
    !isBoundedNonEmptyString(m.authorId, MAX_ID_LENGTH) ||
    !isBoundedNonEmptyString(m.authorName, MAX_NAME_LENGTH) ||
    !Number.isSafeInteger(m.sequence) ||
    (m.sequence as number) <= 0 ||
    (m.sequence as number) > MAX_SEQUENCE_NUMBER ||
    m.id !== `${m.authorId}:${m.sequence}` ||
    !isPlainObject(m.hlc) ||
    typeof m.hlc.physicalMs !== 'number' ||
    !Number.isFinite(m.hlc.physicalMs) ||
    m.hlc.physicalMs < 0 ||
    !Number.isSafeInteger(m.hlc.logical) ||
    (m.hlc.logical as number) < 0 ||
    !isValidMessageKind(m.kind) ||
    typeof m.ciphertextHex !== 'string' ||
    m.ciphertextHex.length === 0 ||
    m.ciphertextHex.length > MAX_CIPHERTEXT_HEX_CHARS ||
    !isHexString(m.ciphertextHex) ||
    typeof m.signatureHex !== 'string' ||
    m.signatureHex.length === 0 ||
    m.signatureHex.length > MAX_SIGNATURE_HEX_CHARS
  ) {
    return false;
  }
  return true;
}

export type LanWirePacket =
  | {
      type: 'hello';
      senderId: AuthorId;
      displayName: string;
      roomIds: RoomId[];
      publicKeyJwk: JsonWebKey;
    }
  | {
      type: 'join_request';
      senderId: AuthorId;
      displayName: string;
      publicKeyJwk: JsonWebKey;
      requestId: string;
      /** Wall-clock time bound into the join-code proof to limit replay. */
      timestampMs: number;
      /**
       * HMAC-SHA256 proof of knowledge of the room join code. The code itself
       * is never transmitted in any LAN packet.
       */
      proofHex: string;
    }
  | {
      type: 'join_accept';
      senderId: AuthorId;
      /** Host public key, so the joiner can verify the signature and bind `senderId`. */
      senderPublicKeyJwk: JsonWebKey;
      targetId: AuthorId;
      requestId: string;
      roomMeta: RoomJoinMetadata;
      keyEpoch: Epoch;
      wrappedKey: WrappedSecret;
      /** Signature over the canonical accept payload by the room owner. */
      signatureHex: string;
      /** HMAC proof of the join code, authenticating the host to the joiner. */
      codeProofHex: string;
    }
  | {
      type: 'join_reject';
      senderId: AuthorId;
      targetId: AuthorId;
      requestId: string;
      reason: string;
      attemptsRemaining: number;
      /** HMAC proof of the join code, preventing spoofed rejections. */
      codeProofHex: string;
    }
  | {
      type: 'have';
      senderId: AuthorId;
      summary: HaveSummary;
    }
  | {
      type: 'want';
      senderId: AuthorId;
      targetId: AuthorId;
      roomId: RoomId;
      wants: WantRange[];
    }
  | {
      type: 'data';
      senderId: AuthorId;
      roomId: RoomId;
      message: LanWireMessage;
    }
  | {
      type: 'key_rotate';
      senderId: AuthorId;
      roomId: RoomId;
      removedMemberId: AuthorId;
      newEpoch: Epoch;
      /**
       * Per-recipient wrapped `{ roomKeyBase64, joinCode }` payloads.
       * No plaintext room key or join code is ever placed on the wire.
       * The removed member is deliberately excluded.
       */
      wrappedKeys: Record<AuthorId, WrappedSecret>;
      /** Signature over the canonical rotation payload by the room owner. */
      signatureHex: string;
    }
  | {
      type: 'key_rotate_ack';
      senderId: AuthorId;
      targetId: AuthorId;
      roomId: RoomId;
      epoch: Epoch;
      /** Signature over the canonical ack payload by the recipient member. */
      signatureHex: string;
    }
  | {
      type: 'member_joined';
      senderId: AuthorId;
      roomId: RoomId;
      member: Member;
      /** Signature over the canonical member payload by the room owner. */
      signatureHex: string;
    }
  | {
      type: 'sync_request';
      senderId: AuthorId;
      targetId: AuthorId;
      roomId: RoomId;
      currentEpoch?: Epoch;
    };

const CHANNEL_NAME = 'devchat-lan-v1';

export interface BrowserLanPacketGuard {
  evaluate(
    raw: unknown,
  ): { accepted: true; packet: LanWirePacket } | { accepted: false; reason: string };
}

export interface BrowserLanMeshOptions {
  guard?: BrowserLanPacketGuard;
  onRejected?: (reason: string) => void;
}

export interface LanTransportOutcome {
  broadcastChannel: boolean;
  nativeUdp?: boolean;
}

export type LanSendResult =
  | { ok: true; serializedBytes: number; transports: LanTransportOutcome }
  | {
      ok: false;
      reason: 'oversized' | 'malformed' | 'transport_error';
      error: string;
      serializedBytes?: number;
      transports?: LanTransportOutcome;
    };

export function getPacketSerializedByteLength(pkt: unknown): number | null {
  try {
    const serialized = JSON.stringify(pkt);
    if (typeof serialized !== 'string') return null;
    return new TextEncoder().encode(serialized).length;
  } catch {
    return null;
  }
}

export class BrowserLanMesh {
  private channel: BroadcastChannel | null = null;
  private nativeUnlisten: (() => void) | null = null;
  private closed = false;
  private guard: BrowserLanPacketGuard | undefined;
  private onRejected: ((reason: string) => void) | undefined;

  constructor(private onPacket: (pkt: LanWirePacket) => void, options?: BrowserLanMeshOptions) {
    this.guard = options?.guard;
    this.onRejected = options?.onRejected;

    const handleIncoming = (raw: unknown) => {
      if (this.guard) {
        const verdict = this.guard.evaluate(raw);
        if (verdict.accepted) {
          this.onPacket(verdict.packet);
        } else {
          this.onRejected?.(verdict.reason);
        }
        return;
      }
      if (validateLanWirePacket(raw)) {
        this.onPacket(raw);
      } else {
        this.onRejected?.('malformed');
      }
    };

    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_NAME);
      this.channel.onmessage = (event) => {
        handleIncoming(event.data);
      };
    }

    if (isTauriRuntime()) {
      void subscribeNativeLanPackets((parsed) => {
        if (this.closed) return;
        handleIncoming(parsed);
      }).then((unlisten) => {
        if (this.closed) {
          try {
            void Promise.resolve(unlisten?.()).catch(() => {});
          } catch {
            // ignore unmount/cleanup errors when WebView listener is already gone
          }
        } else {
          this.nativeUnlisten = unlisten;
        }
      });
    }
  }

  send(pkt: LanWirePacket): Promise<LanSendResult> {
    const serializedBytes = getPacketSerializedByteLength(pkt);
    if (serializedBytes === null) {
      return Promise.resolve({
        ok: false,
        reason: 'malformed',
        error: 'Packet could not be serialized.',
      });
    }
    if (serializedBytes > MAX_LAN_PACKET_BYTES) {
      return Promise.resolve({
        ok: false,
        reason: 'oversized',
        serializedBytes,
        error: `Packet size (${serializedBytes.toLocaleString()} bytes) exceeds the ${MAX_LAN_PACKET_BYTES.toLocaleString()}-byte LAN/UDP limit.`,
      });
    }
    if (!validateLanWirePacket(pkt)) {
      return Promise.resolve({
        ok: false,
        reason: 'malformed',
        serializedBytes,
        error: 'Outgoing packet failed validation and was not transmitted.',
      });
    }
    let broadcastChannelSent = false;
    try {
      this.channel?.postMessage(pkt);
      broadcastChannelSent = true;
    } catch (err) {
      return Promise.resolve({
        ok: false,
        reason: 'transport_error',
        serializedBytes,
        transports: { broadcastChannel: false },
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (isTauriRuntime()) {
      return broadcastNativeLanPacket(pkt).then((nativeRes) =>
        nativeRes.ok
          ? {
              ok: true,
              serializedBytes,
              transports: { broadcastChannel: broadcastChannelSent, nativeUdp: true },
            }
          : {
              ok: false,
              reason: 'transport_error',
              serializedBytes,
              transports: { broadcastChannel: broadcastChannelSent, nativeUdp: false },
              error: nativeRes.error,
            },
      );
    }
    return Promise.resolve({
      ok: true,
      serializedBytes,
      transports: { broadcastChannel: broadcastChannelSent },
    });
  }

  close(): void {
    this.closed = true;
    this.channel?.close();
    this.channel = null;
    this.nativeUnlisten?.();
    this.nativeUnlisten = null;
  }
}

/**
 * Validates a LAN wire packet structure and enforces size/range bounds to
 * prevent malformed, oversized, or resource-exhausting packets from being processed.
 * Cryptographic verification happens in the receive path.
 */
export function validateLanWirePacket(raw: unknown): raw is LanWirePacket {
  if (!isPlainObject(raw) || typeof raw.type !== 'string') return false;
  const pkt = raw as unknown as LanWirePacket;

  const serializedBytes = getPacketSerializedByteLength(pkt);
  if (serializedBytes === null || serializedBytes > MAX_LAN_PACKET_BYTES) {
    return false;
  }

  switch (pkt.type) {
    case 'hello':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.displayName, MAX_NAME_LENGTH) &&
        Array.isArray(pkt.roomIds) &&
        pkt.roomIds.length <= MAX_HELLO_ROOMS &&
        pkt.roomIds.every((r) => isBoundedNonEmptyString(r, MAX_ID_LENGTH)) &&
        isValidEcP256PublicJwk(pkt.publicKeyJwk)
      );
    case 'join_request':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.displayName, MAX_NAME_LENGTH) &&
        isValidEcP256PublicJwk(pkt.publicKeyJwk) &&
        isBoundedNonEmptyString(pkt.requestId, MAX_ID_LENGTH) &&
        Number.isSafeInteger(pkt.timestampMs) &&
        pkt.timestampMs > 0 &&
        isValidHmacProofHex(pkt.proofHex)
      );
    case 'join_accept':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isValidEcP256PublicJwk(pkt.senderPublicKeyJwk) &&
        isBoundedNonEmptyString(pkt.targetId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.requestId, MAX_ID_LENGTH) &&
        isValidRoomJoinMetadata(pkt.roomMeta) &&
        Number.isSafeInteger(pkt.keyEpoch) &&
        pkt.keyEpoch > 0 &&
        pkt.keyEpoch === pkt.roomMeta.currentEpoch &&
        validateWrappedSecret(pkt.wrappedKey) &&
        isValidEcdsaSignatureHex(pkt.signatureHex) &&
        isValidHmacProofHex(pkt.codeProofHex)
      );
    case 'join_reject':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.targetId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.requestId, MAX_ID_LENGTH) &&
        typeof pkt.reason === 'string' &&
        pkt.reason.length > 0 &&
        pkt.reason.length <= MAX_REASON_LENGTH &&
        Number.isSafeInteger(pkt.attemptsRemaining) &&
        pkt.attemptsRemaining >= 0 &&
        pkt.attemptsRemaining <= 100 &&
        isValidHmacProofHex(pkt.codeProofHex)
      );
    case 'have': {
      if (!isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) || !isPlainObject(pkt.summary)) {
        return false;
      }
      const summary = pkt.summary;
      if (
        !isBoundedNonEmptyString(summary.roomId, MAX_ID_LENGTH) ||
        !isPlainObject(summary.authors)
      ) {
        return false;
      }
      if (
        summary.currentEpoch !== undefined &&
        (!Number.isSafeInteger(summary.currentEpoch) || (summary.currentEpoch as number) <= 0)
      ) {
        return false;
      }
      const entries = Object.entries(summary.authors);
      if (entries.length > MAX_HAVE_AUTHORS) return false;
      return entries.every(
        ([authorId, seq]) =>
          isBoundedNonEmptyString(authorId, MAX_ID_LENGTH) &&
          Number.isSafeInteger(seq) &&
          (seq as number) >= 0 &&
          (seq as number) <= MAX_SEQUENCE_NUMBER,
      );
    }
    case 'want':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.targetId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.roomId, MAX_ID_LENGTH) &&
        Array.isArray(pkt.wants) &&
        pkt.wants.length > 0 &&
        pkt.wants.length <= MAX_WANT_RANGES &&
        pkt.wants.every((w) => {
          if (!isPlainObject(w)) return false;
          const start = w.start;
          const end = w.end;
          return (
            isBoundedNonEmptyString(w.authorId, MAX_ID_LENGTH) &&
            Number.isSafeInteger(start) &&
            (start as number) > 0 &&
            Number.isSafeInteger(end) &&
            (end as number) >= (start as number) &&
            (end as number) <= MAX_SEQUENCE_NUMBER &&
            (end as number) - (start as number) + 1 <= MAX_SYNC_RANGE_SPAN
          );
        })
      );
    case 'data':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.roomId, MAX_ID_LENGTH) &&
        isValidLanWireMessage(pkt.message) &&
        pkt.message.roomId === pkt.roomId
      );
    case 'key_rotate': {
      if (
        !isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) ||
        !isBoundedNonEmptyString(pkt.roomId, MAX_ID_LENGTH) ||
        !isBoundedNonEmptyString(pkt.removedMemberId, MAX_ID_LENGTH) ||
        !Number.isSafeInteger(pkt.newEpoch) ||
        pkt.newEpoch <= 0 ||
        !isPlainObject(pkt.wrappedKeys) ||
        !isValidEcdsaSignatureHex(pkt.signatureHex)
      ) {
        return false;
      }
      const recipients = Object.entries(pkt.wrappedKeys);
      return (
        recipients.length > 0 &&
        recipients.length <= MAX_MEMBERS_PER_ROOM &&
        recipients.every(
          ([recipientId, wrapped]) =>
            isBoundedNonEmptyString(recipientId, MAX_ID_LENGTH) &&
            recipientId !== pkt.removedMemberId &&
            validateWrappedSecret(wrapped),
        )
      );
    }
    case 'key_rotate_ack':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.targetId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.roomId, MAX_ID_LENGTH) &&
        Number.isSafeInteger(pkt.epoch) &&
        pkt.epoch > 0 &&
        isValidEcdsaSignatureHex(pkt.signatureHex)
      );
    case 'member_joined':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.roomId, MAX_ID_LENGTH) &&
        isValidMember(pkt.member) &&
        isValidEcdsaSignatureHex(pkt.signatureHex)
      );
    case 'sync_request':
      return (
        isBoundedNonEmptyString(pkt.senderId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.targetId, MAX_ID_LENGTH) &&
        isBoundedNonEmptyString(pkt.roomId, MAX_ID_LENGTH) &&
        (pkt.currentEpoch === undefined ||
          (Number.isSafeInteger(pkt.currentEpoch) && pkt.currentEpoch > 0))
      );
    default:
      return false;
  }
}

function isValidMember(value: unknown): value is Member {
  if (!isPlainObject(value)) return false;
  const member = value;
  return (
    isBoundedNonEmptyString(member.id, MAX_ID_LENGTH) &&
    isBoundedNonEmptyString(member.displayName, MAX_NAME_LENGTH) &&
    (member.role === 'owner' || member.role === 'member') &&
    (member.status === 'active' || member.status === 'removed') &&
    Number.isSafeInteger(member.joinedEpoch) &&
    (member.joinedEpoch as number) > 0 &&
    (member.removedEpoch === undefined ||
      (Number.isSafeInteger(member.removedEpoch) && (member.removedEpoch as number) > 0)) &&
    (member.presence === 'connected' ||
      member.presence === 'nearby' ||
      member.presence === 'offline') &&
    (member.lanIp === undefined ||
      (typeof member.lanIp === 'string' && member.lanIp.length <= 128)) &&
    (member.publicKeyJwk === undefined || isValidEcP256PublicJwk(member.publicKeyJwk))
  );
}

/**
 * Validates that a URL is strictly an HTTPS GitHub repository URL (`https://github.com/<owner>/<repo>`),
 * rejecting HTTP, `javascript:`, `file:`, credentials, custom ports, lookalike domains, dots, and query/hash smuggling.
 */
export function isValidGitHubRepoUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    return false;
  }
  if (rawUrl !== rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    if (parsed.port !== '') return false;
    if (parsed.hostname.toLowerCase() !== 'github.com') return false;
    if (parsed.search !== '' || parsed.hash !== '') return false;
    const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/.exec(parsed.pathname);
    if (!match) return false;
    const [, owner, repo] = match;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return false;
    return true;
  } catch {
    return false;
  }
}

export function isSafeExternalHttpsUrl(rawUrl: unknown): boolean {
  return isValidGitHubRepoUrl(rawUrl);
}

function isValidRoomJoinMetadata(value: unknown): value is RoomJoinMetadata {
  if (!isPlainObject(value)) return false;
  const meta = value;
  if (
    !isBoundedNonEmptyString(meta.roomId, MAX_ID_LENGTH) ||
    !isBoundedNonEmptyString(meta.name, MAX_NAME_LENGTH) ||
    !isBoundedNonEmptyString(meta.ownerId, MAX_ID_LENGTH) ||
    !Number.isSafeInteger(meta.currentEpoch) ||
    (meta.currentEpoch as number) <= 0 ||
    typeof meta.createdAtMs !== 'number' ||
    !Number.isFinite(meta.createdAtMs) ||
    meta.createdAtMs < 0 ||
    (meta.githubRepoUrl !== undefined && !isValidGitHubRepoUrl(meta.githubRepoUrl))
  ) {
    return false;
  }
  if (!isPlainObject(meta.members)) {
    return false;
  }
  const members = meta.members;
  const entries = Object.entries(members);
  if (entries.length === 0 || entries.length > MAX_MEMBERS_PER_ROOM) return false;
  for (const [id, member] of entries) {
    if (!isValidMember(member) || member.id !== id) return false;
  }
  const owner = members[meta.ownerId] as Member | undefined;
  return (
    !!owner &&
    owner.role === 'owner' &&
    owner.status === 'active' &&
    isValidEcP256PublicJwk(owner.publicKeyJwk)
  );
}

/**
 * Converts a full local Message to a wire-format LanWireMessage (strips plaintext body).
 */
export function messageToWireMessage(msg: Message): LanWireMessage {
  return {
    id: msg.id,
    roomId: msg.roomId,
    epoch: msg.epoch,
    authorId: msg.authorId,
    authorName: msg.authorName,
    sequence: msg.sequence,
    hlc: msg.hlc,
    kind: msg.kind,
    ciphertextHex: msg.ciphertextHex,
    signatureHex: msg.signatureHex,
  };
}

/**
 * Reconstructs a full Message from a wire-format LanWireMessage with decrypted plaintext body.
 */
export function wireMessageToMessage(wireMsg: LanWireMessage, decryptedBody: string): Message {
  return {
    id: wireMsg.id,
    roomId: wireMsg.roomId,
    epoch: wireMsg.epoch,
    authorId: wireMsg.authorId,
    authorName: wireMsg.authorName,
    sequence: wireMsg.sequence,
    hlc: wireMsg.hlc,
    kind: wireMsg.kind,
    body: decryptedBody,
    ciphertextHex: wireMsg.ciphertextHex,
    signatureHex: wireMsg.signatureHex,
    verified: true,
    deliveredTo: 0, // Will be updated by caller
  };
}

/**
 * Builds an outgoing `data` LAN packet from a locally stored Message.
 * Used by both the normal send path and the synchronization/retransmission path
 * so that every outgoing message is guaranteed to use the plaintext-free wire format.
 */
export function buildDataPacket(
  senderId: AuthorId,
  roomId: RoomId,
  msg: Message,
): Extract<LanWirePacket, { type: 'data' }> {
  return {
    type: 'data',
    senderId,
    roomId,
    message: messageToWireMessage(msg),
  };
}
