import type { AuthorId, Epoch, HaveSummary, Member, Message, RoomId, WantRange } from './types';
import { isValidEcdsaSignatureHex, isValidHmacProofHex } from './crypto';
import { isValidEcP256PublicJwk, validateWrappedSecret, type WrappedSecret } from './keyExchange';
import {
  broadcastNativeLanPacket,
  isTauriRuntime,
  subscribeNativeLanPackets,
} from './tauriBridge';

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

export function isValidLanWireMessage(obj: unknown): obj is LanWireMessage {
  if (!obj || typeof obj !== 'object') return false;
  const m = obj as Record<string, unknown>;
  return (
    typeof m.id === 'string' &&
    typeof m.roomId === 'string' &&
    typeof m.epoch === 'number' &&
    typeof m.authorId === 'string' &&
    typeof m.authorName === 'string' &&
    typeof m.sequence === 'number' &&
    m.hlc !== undefined &&
    typeof m.hlc === 'object' &&
    m.hlc !== null &&
    typeof (m.hlc as Record<string, unknown>).physicalMs === 'number' &&
    typeof (m.hlc as Record<string, unknown>).logical === 'number' &&
    typeof m.ciphertextHex === 'string' &&
    typeof m.signatureHex === 'string' &&
    m.kind !== undefined &&
    typeof m.kind === 'object' &&
    m.kind !== null
  );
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

export class BrowserLanMesh {
  private channel: BroadcastChannel | null = null;
  private nativeUnlisten: (() => void) | null = null;
  private closed = false;

  constructor(private onPacket: (pkt: LanWirePacket) => void) {
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_NAME);
      this.channel.onmessage = (event) => {
        if (event.data && typeof event.data === 'object' && 'type' in event.data) {
          const pkt = event.data as LanWirePacket;
          if (validateLanWirePacket(pkt)) {
            this.onPacket(pkt);
          }
        }
      };
    }

    if (isTauriRuntime()) {
      void subscribeNativeLanPackets((parsed) => {
        if (this.closed) return;
        if (parsed && typeof parsed === 'object' && 'type' in parsed) {
          const pkt = parsed as LanWirePacket;
          if (validateLanWirePacket(pkt)) {
            this.onPacket(pkt);
          }
        }
      }).then((unlisten) => {
        if (this.closed) {
          unlisten?.();
        } else {
          this.nativeUnlisten = unlisten;
        }
      });
    }
  }

  send(pkt: LanWirePacket): void {
    this.channel?.postMessage(pkt);
    if (isTauriRuntime()) {
      void broadcastNativeLanPacket(pkt);
    }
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
 * Validates a LAN wire packet structure to prevent malformed packets from being processed.
 * This is a structural validation - cryptographic validation happens in the receive path.
 */
export function validateLanWirePacket(pkt: LanWirePacket): boolean {
  if (!pkt || typeof pkt !== 'object' || !('type' in pkt)) return false;
  
  switch (pkt.type) {
    case 'hello':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.displayName === 'string' &&
        Array.isArray(pkt.roomIds) &&
        pkt.roomIds.every((r) => typeof r === 'string') &&
        isValidEcP256PublicJwk(pkt.publicKeyJwk)
      );
    case 'join_request':
      return (
        typeof pkt.senderId === 'string' &&
        pkt.senderId.length > 0 &&
        typeof pkt.displayName === 'string' &&
        isValidEcP256PublicJwk(pkt.publicKeyJwk) &&
        typeof pkt.requestId === 'string' &&
        pkt.requestId.length > 0 &&
        Number.isSafeInteger(pkt.timestampMs) &&
        pkt.timestampMs > 0 &&
        isValidHmacProofHex(pkt.proofHex)
      );
    case 'join_accept':
      return (
        typeof pkt.senderId === 'string' &&
        pkt.senderId.length > 0 &&
        isValidEcP256PublicJwk(pkt.senderPublicKeyJwk) &&
        typeof pkt.targetId === 'string' &&
        pkt.targetId.length > 0 &&
        typeof pkt.requestId === 'string' &&
        pkt.requestId.length > 0 &&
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
        typeof pkt.senderId === 'string' &&
        pkt.senderId.length > 0 &&
        typeof pkt.targetId === 'string' &&
        pkt.targetId.length > 0 &&
        typeof pkt.requestId === 'string' &&
        pkt.requestId.length > 0 &&
        typeof pkt.reason === 'string' &&
        Number.isSafeInteger(pkt.attemptsRemaining) &&
        pkt.attemptsRemaining >= 0 &&
        isValidHmacProofHex(pkt.codeProofHex)
      );
    case 'have': {
      if (typeof pkt.senderId !== 'string' || typeof pkt.summary !== 'object' || pkt.summary === null) {
        return false;
      }
      const summary = pkt.summary as unknown as Record<string, unknown>;
      return (
        typeof summary.roomId === 'string' &&
        typeof summary.authors === 'object' &&
        summary.authors !== null &&
        (summary.currentEpoch === undefined ||
          (Number.isSafeInteger(summary.currentEpoch) && (summary.currentEpoch as number) > 0))
      );
    }
    case 'want':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.targetId === 'string' &&
        typeof pkt.roomId === 'string' &&
        Array.isArray(pkt.wants) &&
        pkt.wants.every(
          (w) =>
            typeof w === 'object' &&
            w !== null &&
            typeof (w as unknown as Record<string, unknown>).authorId === 'string' &&
            typeof (w as unknown as Record<string, unknown>).start === 'number' &&
            typeof (w as unknown as Record<string, unknown>).end === 'number'
        )
      );
    case 'data':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.roomId === 'string' &&
        isValidLanWireMessage(pkt.message)
      );
    case 'key_rotate': {
      if (
        typeof pkt.senderId !== 'string' ||
        pkt.senderId.length === 0 ||
        typeof pkt.roomId !== 'string' ||
        pkt.roomId.length === 0 ||
        typeof pkt.removedMemberId !== 'string' ||
        pkt.removedMemberId.length === 0 ||
        !Number.isSafeInteger(pkt.newEpoch) ||
        pkt.newEpoch <= 0 ||
        !pkt.wrappedKeys ||
        typeof pkt.wrappedKeys !== 'object' ||
        Array.isArray(pkt.wrappedKeys) ||
        !isValidEcdsaSignatureHex(pkt.signatureHex)
      ) {
        return false;
      }
      const recipients = Object.entries(pkt.wrappedKeys);
      return (
        recipients.length > 0 &&
        recipients.every(
          ([recipientId, wrapped]) =>
            recipientId.length > 0 &&
            recipientId !== pkt.removedMemberId &&
            validateWrappedSecret(wrapped),
        )
      );
    }
    case 'key_rotate_ack':
      return (
        typeof pkt.senderId === 'string' &&
        pkt.senderId.length > 0 &&
        typeof pkt.targetId === 'string' &&
        pkt.targetId.length > 0 &&
        typeof pkt.roomId === 'string' &&
        pkt.roomId.length > 0 &&
        Number.isSafeInteger(pkt.epoch) &&
        pkt.epoch > 0 &&
        isValidEcdsaSignatureHex(pkt.signatureHex)
      );
    case 'member_joined':
      return (
        typeof pkt.senderId === 'string' &&
        pkt.senderId.length > 0 &&
        typeof pkt.roomId === 'string' &&
        pkt.roomId.length > 0 &&
        isValidMember(pkt.member) &&
        isValidEcdsaSignatureHex(pkt.signatureHex)
      );
    case 'sync_request':
      return (
        typeof pkt.senderId === 'string' &&
        pkt.senderId.length > 0 &&
        typeof pkt.targetId === 'string' &&
        pkt.targetId.length > 0 &&
        typeof pkt.roomId === 'string' &&
        pkt.roomId.length > 0 &&
        (pkt.currentEpoch === undefined ||
          (Number.isSafeInteger(pkt.currentEpoch) && pkt.currentEpoch > 0))
      );
    default:
      return false;
  }
}

function isValidMember(value: unknown): value is Member {
  if (!value || typeof value !== 'object') return false;
  const member = value as Record<string, unknown>;
  return (
    typeof member.id === 'string' &&
    member.id.length > 0 &&
    typeof member.displayName === 'string' &&
    (member.role === 'owner' || member.role === 'member') &&
    (member.status === 'active' || member.status === 'removed') &&
    Number.isSafeInteger(member.joinedEpoch) &&
    (member.joinedEpoch as number) > 0 &&
    (member.removedEpoch === undefined ||
      (Number.isSafeInteger(member.removedEpoch) && (member.removedEpoch as number) > 0)) &&
    (member.presence === 'connected' ||
      member.presence === 'nearby' ||
      member.presence === 'offline') &&
    (member.lanIp === undefined || typeof member.lanIp === 'string') &&
    (member.publicKeyJwk === undefined || isValidEcP256PublicJwk(member.publicKeyJwk))
  );
}

function isValidRoomJoinMetadata(value: unknown): value is RoomJoinMetadata {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  if (
    typeof meta.roomId !== 'string' ||
    meta.roomId.length === 0 ||
    typeof meta.name !== 'string' ||
    typeof meta.ownerId !== 'string' ||
    meta.ownerId.length === 0 ||
    !Number.isSafeInteger(meta.currentEpoch) ||
    (meta.currentEpoch as number) <= 0 ||
    typeof meta.createdAtMs !== 'number' ||
    !Number.isFinite(meta.createdAtMs) ||
    (meta.githubRepoUrl !== undefined && typeof meta.githubRepoUrl !== 'string')
  ) {
    return false;
  }
  if (!meta.members || typeof meta.members !== 'object' || Array.isArray(meta.members)) {
    return false;
  }
  const members = meta.members as Record<string, unknown>;
  const entries = Object.entries(members);
  if (entries.length === 0) return false;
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
