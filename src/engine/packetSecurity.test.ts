import { describe, expect, it } from 'vitest';
import { JOIN_REQUEST_MAX_SKEW_MS } from './keyExchangePackets';
import {
  BrowserLanMesh,
  MAX_CIPHERTEXT_HEX_CHARS,
  MAX_HAVE_AUTHORS,
  MAX_LAN_PACKET_BYTES,
  MAX_SYNC_RANGE_SPAN,
  MAX_WANT_RANGES,
  validateLanWirePacket,
  type LanWireMessage,
  type LanWirePacket,
} from './lanChannel';
import { NetworkPacketGuard } from './packetSecurity';
import {
  MAX_OUT_OF_ORDER_PER_AUTHOR,
  MAX_SEQUENCE_GAP,
  MAX_SYNC_BATCH,
  MAX_SYNC_WANT_RANGES,
  computeWants,
  createEmptyLogState,
  filterMessagesForSync,
  ingestMessage,
  recordSequence,
} from './sync';
import type { AuthorLogStateData, DiagnosticsCounters, Member, Message, RoomData } from './types';

const TEST_JWK_ALICE: JsonWebKey = { kty: 'EC', crv: 'P-256', x: 'alice-x', y: 'alice-y' };
const TEST_JWK_BOB: JsonWebKey = { kty: 'EC', crv: 'P-256', x: 'bob-x', y: 'bob-y' };
const TEST_PROOF_HEX = '0123456789abcdef'.repeat(4);

function makeValidWireMessage(overrides: Partial<LanWireMessage> = {}): LanWireMessage {
  const authorId = overrides.authorId ?? 'alice';
  const sequence = overrides.sequence ?? 1;
  return {
    id: `${authorId}:${sequence}`,
    roomId: 'room-1',
    epoch: 1,
    authorId,
    authorName: 'Alice',
    sequence,
    hlc: { physicalMs: 1_700_000_000_000, logical: 0 },
    kind: { type: 'text' },
    ciphertextHex: 'a1b2c3d4e5f6',
    signatureHex: TEST_PROOF_HEX,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<RoomData> = {}): RoomData {
  const members: Record<string, Member> = {
    alice: {
      id: 'alice',
      displayName: 'Alice',
      role: 'owner',
      publicKeyJwk: TEST_JWK_ALICE,
      joinedEpoch: 1,
      presence: 'connected',
      status: 'active',
    },
    bob: {
      id: 'bob',
      displayName: 'Bob',
      role: 'member',
      publicKeyJwk: TEST_JWK_BOB,
      joinedEpoch: 1,
      presence: 'connected',
      status: 'active',
    },
  };
  return {
    roomId: 'room-1',
    name: 'General',
    ownerId: 'alice',
    currentEpoch: 1,
    joinCode: 'DEV-1234',
    inviteActive: true,
    inviteExpiresAtMs: null,
    muted: false,
    createdAtMs: 1000,
    joinedAtMs: 1000,
    lastReadHlc: { physicalMs: 0, logical: 0 },
    unreadCount: 0,
    keys: { 1: { epoch: 1, keyBase64: 'AAAA', createdAtMs: 1000 } },
    members,
    logs: {},
    messages: {},
    clock: { physicalMs: 1000, logical: 0 },
    localNextSeq: 1,
    ...overrides,
  };
}

const emptyDiagnostics: DiagnosticsCounters = {
  droppedDuplicate: 0,
  droppedInvalidSignature: 0,
  droppedUnknownAuthor: 0,
  droppedRemovedAuthor: 0,
  droppedOversized: 0,
  droppedOther: 0,
};

describe('Phase 6 packet structural validation & size bounds', () => {
  it('accepts valid discovery, sync, and message packets and rejects malformed fields', () => {
    const validHello: LanWirePacket = {
      type: 'hello',
      senderId: 'alice',
      displayName: 'Alice',
      roomIds: ['room-1'],
      publicKeyJwk: TEST_JWK_ALICE,
    };
    expect(validateLanWirePacket(validHello)).toBe(true);

    const validData: LanWirePacket = {
      type: 'data',
      senderId: 'alice',
      roomId: 'room-1',
      message: makeValidWireMessage(),
    };
    expect(validateLanWirePacket(validData)).toBe(true);

    // Mismatched envelope roomId vs message.roomId
    expect(
      validateLanWirePacket({
        type: 'data',
        senderId: 'alice',
        roomId: 'room-other',
        message: makeValidWireMessage(),
      }),
    ).toBe(false);

    // Plaintext body field smuggled onto LAN wire packet
    expect(
      validateLanWirePacket({
        type: 'data',
        senderId: 'alice',
        roomId: 'room-1',
        message: { ...makeValidWireMessage(), body: 'plaintext' } as unknown as LanWireMessage,
      }),
    ).toBe(false);

    // Non-matching message ID
    expect(
      validateLanWirePacket({
        type: 'data',
        senderId: 'alice',
        roomId: 'room-1',
        message: makeValidWireMessage({ id: 'alice:999', sequence: 1 }),
      }),
    ).toBe(false);

    // Unsupported message kind
    expect(
      validateLanWirePacket({
        type: 'data',
        senderId: 'alice',
        roomId: 'room-1',
        message: makeValidWireMessage({
          kind: { type: 'admin_override' } as unknown as Message['kind'],
        }),
      }),
    ).toBe(false);
  });

  it('enforces size limits on serialized packets and ciphertext length', () => {
    const oversizedCiphertext: LanWirePacket = {
      type: 'data',
      senderId: 'alice',
      roomId: 'room-1',
      message: makeValidWireMessage({
        ciphertextHex: 'aa'.repeat(MAX_CIPHERTEXT_HEX_CHARS / 2 + 1),
      }),
    };
    expect(validateLanWirePacket(oversizedCiphertext)).toBe(false);

    const guard = new NetworkPacketGuard();
    const oversizedHello = {
      type: 'hello',
      senderId: 'alice',
      displayName: 'A'.repeat(MAX_LAN_PACKET_BYTES + 10),
      roomIds: ['room-1'],
      publicKeyJwk: TEST_JWK_ALICE,
    };
    expect(guard.evaluate(oversizedHello, 10_000)).toEqual({
      accepted: false,
      reason: 'oversized',
    });
  });

  it('rejects out-of-bounds sync ranges and author counts on wire packets', () => {
    const tooManyAuthors: Record<string, number> = {};
    for (let i = 0; i <= MAX_HAVE_AUTHORS; i += 1) {
      tooManyAuthors[`author-${i}`] = 1;
    }
    expect(
      validateLanWirePacket({
        type: 'have',
        senderId: 'alice',
        summary: { roomId: 'room-1', authors: tooManyAuthors },
      }),
    ).toBe(false);

    const hugeSpanWant: LanWirePacket = {
      type: 'want',
      senderId: 'bob',
      targetId: 'alice',
      roomId: 'room-1',
      wants: [{ authorId: 'alice', start: 1, end: MAX_SYNC_RANGE_SPAN + 1 }],
    };
    expect(validateLanWirePacket(hugeSpanWant)).toBe(false);

    const tooManyWantRanges: LanWirePacket = {
      type: 'want',
      senderId: 'bob',
      targetId: 'alice',
      roomId: 'room-1',
      wants: Array.from({ length: MAX_WANT_RANGES + 1 }, (_, i) => ({
        authorId: `a${i}`,
        start: 1,
        end: 1,
      })),
    };
    expect(validateLanWirePacket(tooManyWantRanges)).toBe(false);
  });
});

describe('Phase 6 bounded sync & resource exhaustion protection', () => {
  it('caps sequence gaps and out-of-order buffer in recordSequence and ingestMessage', () => {
    let state: AuthorLogStateData = createEmptyLogState();
    // Excessive forward gap is rejected
    expect(recordSequence(state, MAX_SEQUENCE_GAP + 1).recorded).toBe(false);

    // Fill out-of-order buffer up to MAX_OUT_OF_ORDER_PER_AUTHOR
    for (let seq = 2; seq < 2 + MAX_OUT_OF_ORDER_PER_AUTHOR; seq += 1) {
      const res = recordSequence(state, seq);
      expect(res.recorded).toBe(true);
      state = res.next;
    }
    expect(state.outOfOrder).toHaveLength(MAX_OUT_OF_ORDER_PER_AUTHOR);

    // One more out-of-order sequence is rejected while gap remains unhealed
    expect(recordSequence(state, 999).recorded).toBe(false);

    // Healing seq 1 drains out-of-order buffer contiguously
    const healed = recordSequence(state, 1);
    expect(healed.recorded).toBe(true);
    expect(healed.next.highestContiguous).toBe(MAX_OUT_OF_ORDER_PER_AUTHOR + 1);
    expect(healed.next.outOfOrder).toHaveLength(0);

    // ingestMessage enforces ID match and gap cap
    const room = makeRoom();
    const badIdMsg: Message = {
      ...makeValidWireMessage({ id: 'alice:2', sequence: 1 }),
      body: 'hi',
      verified: true,
      deliveredTo: 0,
    };
    expect(ingestMessage(room, emptyDiagnostics, badIdMsg, true, true).dropReason).toBe(
      'invalid_sequence',
    );

    const hugeGapMsg: Message = {
      ...makeValidWireMessage({ sequence: MAX_SEQUENCE_GAP + 5 }),
      body: 'hi',
      verified: true,
      deliveredTo: 0,
    };
    expect(ingestMessage(room, emptyDiagnostics, hugeGapMsg, true, true).dropReason).toBe(
      'invalid_sequence',
    );
  });

  it('bounds computeWants and filterMessagesForSync against abusive peer ranges', () => {
    const wants = computeWants(
      {},
      { roomId: 'room-1', authors: { alice: 100_000 } },
      1_000_000,
    );
    expect(wants).toEqual([{ authorId: 'alice', start: 1, end: MAX_SYNC_BATCH }]);

    // Abusive non-integer or oversized range spans are ignored safely
    const messages: Record<string, Message> = {};
    for (let seq = 1; seq <= MAX_SYNC_BATCH + 20; seq += 1) {
      const m: Message = {
        ...makeValidWireMessage({ sequence: seq }),
        body: `msg-${seq}`,
        verified: true,
        deliveredTo: 0,
      };
      messages[m.id] = m;
    }
    const room = makeRoom({ messages });
    const filtered = filterMessagesForSync(
      room,
      'bob',
      [
        { authorId: 'alice', start: 1, end: 1000 }, // rejected because span > MAX_SYNC_BATCH
        ...Array.from({ length: MAX_SYNC_WANT_RANGES + 5 }, (_, i) => ({
          authorId: 'alice',
          start: i + 1,
          end: i + 1,
        })),
      ],
      10_000,
    );
    expect(filtered.length).toBeLessThanOrEqual(MAX_SYNC_WANT_RANGES);
    expect(filtered.every((m) => m.sequence <= MAX_SYNC_WANT_RANGES)).toBe(true);
  });
});

describe('Phase 6 NetworkPacketGuard replay & rate-limit enforcement', () => {
  const validJoinRequest = (nowMs: number, requestId = 'req-1'): LanWirePacket => ({
    type: 'join_request',
    senderId: 'bob',
    displayName: 'Bob',
    publicKeyJwk: TEST_JWK_BOB,
    requestId,
    timestampMs: nowMs,
    proofHex: TEST_PROOF_HEX,
  });

  it('rejects stale timestamps and replayed join_requests', () => {
    const baseNow = 1_700_000_000_000;
    const guard = new NetworkPacketGuard({}, baseNow);

    // Outside skew window -> stale_timestamp
    expect(
      guard.evaluate(validJoinRequest(baseNow - JOIN_REQUEST_MAX_SKEW_MS - 1_000), baseNow),
    ).toEqual({ accepted: false, reason: 'stale_timestamp' });

    // Fresh join_request -> accepted once, then rejected as replay
    const fresh = validJoinRequest(baseNow, 'req-fresh');
    expect(guard.evaluate(fresh, baseNow).accepted).toBe(true);
    expect(guard.evaluate(fresh, baseNow + 500)).toEqual({
      accepted: false,
      reason: 'replay',
    });
  });

  it('blocks immediate packet replays while permitting retransmission after TTL expiry and normal bursts', () => {
    const baseNow = 1_700_000_000_000;
    const guard = new NetworkPacketGuard({}, baseNow);

    // Normal 64-message sync catch-up burst must pass cleanly
    for (let seq = 1; seq <= 64; seq += 1) {
      const pkt: LanWirePacket = {
        type: 'data',
        senderId: 'alice',
        roomId: 'room-1',
        message: makeValidWireMessage({ sequence: seq }),
      };
      expect(guard.evaluate(pkt, baseNow).accepted).toBe(true);
    }

    // Immediate duplicate within 2s data burst window is blocked as replay
    const dupPkt: LanWirePacket = {
      type: 'data',
      senderId: 'alice',
      roomId: 'room-1',
      message: makeValidWireMessage({ sequence: 1 }),
    };
    expect(guard.evaluate(dupPkt, baseNow + 100)).toEqual({
      accepted: false,
      reason: 'replay',
    });

    // Sync retransmission after 2s TTL expires succeeds again (preserving retransmit)
    expect(guard.evaluate(dupPkt, baseNow + 2_500).accepted).toBe(true);
  });

  it('enforces per-sender join/sync/control rate limits and bounded replay cache eviction', () => {
    const baseNow = 1_700_000_000_000;
    const guard = new NetworkPacketGuard(
      { joinMaxPerWindow: 2, syncMaxPerWindow: 2, maxReplayCacheEntries: 4 },
      baseNow,
    );

    // Join rate limit per sender
    expect(guard.evaluate(validJoinRequest(baseNow, 'r1'), baseNow).accepted).toBe(true);
    expect(guard.evaluate(validJoinRequest(baseNow, 'r2'), baseNow).accepted).toBe(true);
    expect(guard.evaluate(validJoinRequest(baseNow, 'r3'), baseNow)).toEqual({
      accepted: false,
      reason: 'rate_limited',
    });

    // Different sender still succeeds discovery/sync cleanly (isolation)
    const helloCarol: LanWirePacket = {
      type: 'hello',
      senderId: 'carol',
      displayName: 'Carol',
      roomIds: ['room-1'],
      publicKeyJwk: TEST_JWK_ALICE,
    };
    expect(guard.evaluate(helloCarol, baseNow).accepted).toBe(true);
    expect(guard.evaluate(helloCarol, baseNow).accepted).toBe(true);
    expect(guard.evaluate(helloCarol, baseNow)).toEqual({
      accepted: false,
      reason: 'rate_limited',
    });

    // Bounded replay cache eviction under distinct data packets
    for (let seq = 1; seq <= 10; seq += 1) {
      const pkt: LanWirePacket = {
        type: 'data',
        senderId: 'dave',
        roomId: 'room-1',
        message: makeValidWireMessage({ authorId: 'dave', sequence: seq }),
      };
      expect(guard.evaluate(pkt, baseNow + seq).accepted).toBe(true);
    }
  });

  it('routes BrowserLanMesh incoming traffic through guard and reports rejections', () => {
    const received: LanWirePacket[] = [];
    const rejected: string[] = [];
    const guard = new NetworkPacketGuard({ globalMaxPackets: 10 }, 1_000);

    // Mock BroadcastChannel locally for mesh wiring test
    const originalBC = globalThis.BroadcastChannel;
    const channels: MockBC[] = [];
    class MockBC {
      onmessage: ((event: MessageEvent) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage(data: unknown) {
        for (const ch of channels) {
          if (ch !== this && ch.onmessage) {
            ch.onmessage({ data } as MessageEvent);
          }
        }
      }
      close() {}
    }
    globalThis.BroadcastChannel = MockBC as unknown as typeof BroadcastChannel;

    try {
      const receiver = new BrowserLanMesh((pkt) => received.push(pkt), {
        guard,
        onRejected: (reason) => rejected.push(reason),
      });
      const sender = new BrowserLanMesh(() => {});

      const validHello: LanWirePacket = {
        type: 'hello',
        senderId: 'alice',
        displayName: 'Alice',
        roomIds: ['room-1'],
        publicKeyJwk: TEST_JWK_ALICE,
      };
      sender.send(validHello);
      expect(received).toHaveLength(1);

      // Directly inject malformed frame onto MockBC to verify guard catches it
      channels[0].onmessage?.({ data: { type: 'data', senderId: 'bad' } } as MessageEvent);
      expect(received).toHaveLength(1);
      expect(rejected).toEqual(['malformed']);

      sender.close();
      receiver.close();
    } finally {
      globalThis.BroadcastChannel = originalBC;
    }
  });
});
