import {
  buildDataPacket,
  getPacketSerializedByteLength,
  MAX_LAN_PACKET_BYTES,
  validateLanWirePacket,
  type LanSendResult,
  type LanWirePacket,
} from './lanChannel';
import { getConnectedPeerCount } from './sync';
import type { AuthorId, Message, RoomData, RoomId } from './types';

export type PreparedOutgoingDataPacket =
  | { ok: true; packet: Extract<LanWirePacket, { type: 'data' }>; serializedBytes: number }
  | { ok: false; error: string; serializedBytes?: number };

/**
 * Validates and builds an outgoing encrypted wire packet from a Message without
 * mutating any sequence numbers, ciphertext, or signatures.
 */
export function prepareDataPacketForSend(
  senderId: AuthorId,
  roomId: RoomId,
  msg: Message,
): PreparedOutgoingDataPacket {
  const packet = buildDataPacket(senderId, roomId, msg);
  const serializedBytes = getPacketSerializedByteLength(packet);
  if (serializedBytes === null || serializedBytes > MAX_LAN_PACKET_BYTES) {
    return {
      ok: false,
      ...(serializedBytes !== null ? { serializedBytes } : {}),
      error: `Encrypted message packet (${serializedBytes !== null ? `${serializedBytes.toLocaleString()} bytes` : 'invalid'}) exceeds the ${MAX_LAN_PACKET_BYTES.toLocaleString()}-byte UDP limit.`,
    };
  }
  if (!validateLanWirePacket(packet)) {
    return {
      ok: false,
      serializedBytes,
      error: 'Encrypted message packet failed wire validation and cannot be transmitted.',
    };
  }
  return { ok: true, packet, serializedBytes };
}

/** Transitions a stored message in `room` to pending before an outbound send or retry. */
export function markMessageDeliveryPending(room: RoomData, msgId: string): RoomData {
  const existing = room.messages[msgId];
  if (!existing) return room;
  const nextMsg: Message = {
    ...existing,
    deliveryStatus: 'pending',
    deliveredTo: 0,
  };
  delete nextMsg.deliveryError;
  return {
    ...room,
    messages: { ...room.messages, [msgId]: nextMsg },
  };
}

/** Applies the result of a `BrowserLanMesh.send()` attempt to the stored Message. */
export function applySendOutcomeToRoom(
  room: RoomData,
  msgId: string,
  sendRes: LanSendResult,
  localAuthorId: AuthorId,
  allPeersOffline: boolean,
): RoomData {
  const existing = room.messages[msgId];
  if (!existing) return room;

  if (!sendRes.ok) {
    const failedMsg: Message = {
      ...existing,
      deliveryStatus: 'failed',
      deliveryError: sendRes.error,
      deliveredTo: 0,
    };
    return {
      ...room,
      messages: { ...room.messages, [msgId]: failedMsg },
    };
  }

  const connectedPeers = allPeersOffline ? 0 : getConnectedPeerCount(room, localAuthorId);
  const sentMsg: Message = {
    ...existing,
    deliveryStatus: 'sent',
    deliveredTo: connectedPeers > 0 ? 1 + connectedPeers : 0,
  };
  delete sentMsg.deliveryError;
  return {
    ...room,
    messages: { ...room.messages, [msgId]: sentMsg },
  };
}
