import type { AuthorId, Epoch, HaveSummary, Member, Message, RoomData, RoomId, WantRange } from './types';
import { validateWrappedSecret, type WrappedSecret } from './keyExchange';
import {
  broadcastNativeLanPacket,
  isTauriRuntime,
  subscribeNativeLanPackets,
} from './tauriBridge';

/**
 * Room metadata that is safe to include in a `join_accept` packet: no key
 * material, no join code, and no plaintext message bodies.
 */
export type RoomJoinMetadata = Omit<RoomData, 'keys' | 'joinCode' | 'messages'>;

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
      canonicalCode: string;
      requestId: string;
    }
  | {
      type: 'join_accept';
      targetId: AuthorId;
      requestId: string;
      /**
       * Metadata only. The joiner installs the epoch key from `wrappedKey`,
       * then pulls encrypted history via the normal `have`/`want`/`data` flow.
       */
      roomMeta: RoomJoinMetadata;
      keyEpoch: Epoch;
      wrappedKey: WrappedSecret;
    }
  | {
      type: 'join_reject';
      targetId: AuthorId;
      requestId: string;
      reason: string;
      attemptsRemaining: number;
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
       */
      wrappedKeys: Record<AuthorId, WrappedSecret>;
    }
  | {
      type: 'member_joined';
      senderId: AuthorId;
      roomId: RoomId;
      member: Member;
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
        typeof pkt.publicKeyJwk === 'object' &&
        pkt.publicKeyJwk !== null
      );
    case 'join_request':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.displayName === 'string' &&
        typeof pkt.publicKeyJwk === 'object' &&
        pkt.publicKeyJwk !== null &&
        typeof pkt.canonicalCode === 'string' &&
        typeof pkt.requestId === 'string'
      );
    case 'join_accept':
      return (
        typeof pkt.targetId === 'string' &&
        typeof pkt.requestId === 'string' &&
        typeof pkt.roomMeta === 'object' &&
        pkt.roomMeta !== null &&
        typeof pkt.keyEpoch === 'number' &&
        validateWrappedSecret(pkt.wrappedKey)
      );
    case 'join_reject':
      return (
        typeof pkt.targetId === 'string' &&
        typeof pkt.requestId === 'string' &&
        typeof pkt.reason === 'string' &&
        typeof pkt.attemptsRemaining === 'number'
      );
    case 'have':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.summary === 'object' &&
        pkt.summary !== null &&
        typeof (pkt.summary as unknown as Record<string, unknown>).roomId === 'string' &&
        typeof (pkt.summary as unknown as Record<string, unknown>).authors === 'object'
      );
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
    case 'key_rotate':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.roomId === 'string' &&
        typeof pkt.removedMemberId === 'string' &&
        typeof pkt.newEpoch === 'number' &&
        typeof pkt.wrappedKeys === 'object' &&
        pkt.wrappedKeys !== null &&
        Object.values(pkt.wrappedKeys).every((wrapped) => validateWrappedSecret(wrapped))
      );
    case 'member_joined':
      return (
        typeof pkt.senderId === 'string' &&
        typeof pkt.roomId === 'string' &&
        typeof pkt.member === 'object' &&
        pkt.member !== null &&
        typeof (pkt.member as unknown as Record<string, unknown>).id === 'string' &&
        typeof (pkt.member as unknown as Record<string, unknown>).displayName === 'string'
      );
    default:
      return false;
  }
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
