import { tickLocal } from './clock';
import { encryptRoomPayload, generateRoomKeyBase64 } from './crypto';
import { generateJoinCode } from './joinCode';
import { applyKeyRotation, buildKeyRotationPacket, type KeyRotatePacket } from './keyExchangePackets';
import { signMessage } from './messageAuth';
import { createEmptyLogState, getActiveMemberCount, recordSequence } from './sync';
import type { AuthorId, Epoch, LocalIdentity, Message, RoomData, RoomId, Sequence } from './types';

export interface MemberRemovalResult {
  ok: boolean;
  error?: string;
  rotationPacket?: KeyRotatePacket;
  systemMessage?: Message;
}

export interface ExecuteMemberRemovalParams {
  roomId: RoomId;
  targetId: AuthorId;
  inFlightRooms: Set<RoomId>;
  getIdentity: () => LocalIdentity | null;
  getRoom: (roomId: RoomId) => RoomData | undefined;
  commitRoom: (
    roomId: RoomId,
    validateAndBuild: (latest: RoomData) => RoomData | null,
  ) => boolean;
  nowFn?: () => number;
  generateKey?: () => string;
  generateCode?: () => string;
  buildRotation?: typeof buildKeyRotationPacket;
  encryptPayload?: typeof encryptRoomPayload;
  signMsg?: typeof signMessage;
}

function activeMemberIdsSignature(room: RoomData): string {
  return Object.values(room.members)
    .filter((m) => m.status === 'active')
    .map((m) => m.id)
    .sort()
    .join(',');
}

/**
 * Coordinates an atomic, concurrency-safe member removal and key rotation.
 *
 * Ensures only one removal runs per room at a time, re-validates epoch,
 * sequence, and active membership immediately before committing, and never
 * emits packets unless the local room transition committed cleanly.
 */
export async function executeMemberRemoval(
  params: ExecuteMemberRemovalParams,
): Promise<MemberRemovalResult> {
  const { roomId, targetId, inFlightRooms, getIdentity, getRoom, commitRoom } = params;

  if (inFlightRooms.has(roomId)) {
    return { ok: false, error: 'A member removal is already in progress for this room.' };
  }

  const identity = getIdentity();
  if (!identity) {
    return { ok: false, error: 'Local identity is not initialized.' };
  }

  const snapshot = getRoom(roomId);
  if (!snapshot) {
    return { ok: false, error: 'Room not found.' };
  }
  if (snapshot.ownerId !== identity.authorId) {
    return { ok: false, error: 'Only the room owner can remove members.' };
  }
  if (targetId === snapshot.ownerId) {
    return { ok: false, error: 'The room owner cannot be removed.' };
  }
  const selfMember = snapshot.members[identity.authorId];
  if (!selfMember || selfMember.status !== 'active') {
    return { ok: false, error: 'Removed members cannot remove other members.' };
  }
  const target = snapshot.members[targetId];
  if (!target || target.status !== 'active') {
    return { ok: false, error: 'Member is not active in this room.' };
  }

  inFlightRooms.add(roomId);
  try {
    const expectedEpoch: Epoch = snapshot.currentEpoch;
    const expectedSeq: Sequence = snapshot.localNextSeq;
    const expectedActiveSig = activeMemberIdsSignature(snapshot);
    const newEpoch = expectedEpoch + 1;

    const newKey = (params.generateKey ?? generateRoomKeyBase64)();
    const newCode = (params.generateCode ?? generateJoinCode)();
    const now = (params.nowFn ?? Date.now)();
    const hlc = tickLocal(snapshot.clock, now);

    const buildRotation = params.buildRotation ?? buildKeyRotationPacket;
    const rotationPacket = await buildRotation({
      room: snapshot,
      senderIdentity: identity,
      removedMemberId: targetId,
      newEpoch,
      newKeyBase64: newKey,
      newJoinCode: newCode,
    });

    const body = `${target.displayName} was removed by ${identity.displayName}. Room key rotated to Epoch ${newEpoch} and join code reset.`;
    const aad = `${snapshot.roomId}:${newEpoch}:${identity.authorId}:${expectedSeq}`;
    const encryptPayload = params.encryptPayload ?? encryptRoomPayload;
    const ciphertextHex = await encryptPayload(newKey, aad, body);

    const sysMsg: Message = {
      id: `${identity.authorId}:${expectedSeq}`,
      roomId: snapshot.roomId,
      epoch: newEpoch,
      authorId: identity.authorId,
      authorName: 'system',
      sequence: expectedSeq,
      hlc,
      kind: { type: 'system_removal', removedName: target.displayName, newEpoch },
      body,
      ciphertextHex,
      signatureHex: '',
      verified: true,
      deliveredTo: Math.max(1, getActiveMemberCount(snapshot) - 1),
    };
    const signMsg = params.signMsg ?? signMessage;
    sysMsg.signatureHex = await signMsg(identity.privateKeyJwk, sysMsg);

    const pendingAckIds = Object.values(snapshot.members)
      .filter((m) => m.status === 'active' && m.id !== identity.authorId && m.id !== targetId)
      .map((m) => m.id);

    const committed = commitRoom(roomId, (latest) => {
      if (latest.ownerId !== identity.authorId) return null;
      if (latest.members[identity.authorId]?.status !== 'active') return null;
      if (latest.members[targetId]?.status !== 'active') return null;
      if (latest.currentEpoch !== expectedEpoch) return null;
      if (latest.localNextSeq !== expectedSeq) return null;
      if (activeMemberIdsSignature(latest) !== expectedActiveSig) return null;

      const rotated = applyKeyRotation(
        latest,
        {
          roomId,
          fromEpoch: expectedEpoch,
          newEpoch,
          keyBase64: newKey,
          joinCode: newCode,
          removedMemberId: targetId,
        },
        now,
        { packet: rotationPacket, pendingAckIds },
      );
      if (rotated.currentEpoch !== newEpoch) return null;

      const nextLog = recordSequence(
        rotated.logs[identity.authorId] ?? createEmptyLogState(),
        expectedSeq,
      ).next;

      return {
        ...rotated,
        clock: hlc,
        localNextSeq: expectedSeq + 1,
        logs: { ...rotated.logs, [identity.authorId]: nextLog },
        messages: { ...rotated.messages, [sysMsg.id]: sysMsg },
      };
    });

    if (!committed) {
      return {
        ok: false,
        error: 'Room state changed while rotating keys; member removal was aborted.',
      };
    }

    return {
      ok: true,
      rotationPacket,
      systemMessage: sysMsg,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to rotate the room key.',
    };
  } finally {
    inFlightRooms.delete(roomId);
  }
}
