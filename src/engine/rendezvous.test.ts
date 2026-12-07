import { describe, expect, it } from 'vitest';
import {
  PeerEndpointDirectory,
  deriveBlindedRoomTag,
  sanitizeDirectSocketAddrs,
  validateDirectSocketAddr,
  validateRendezvousServerHostPort,
} from './rendezvous';
import type { SignedPeerAnnouncement } from './tauriBridge';

const EID_A = 'a'.repeat(64);
const EID_B = 'b'.repeat(64);

function makeAnnouncement(overrides: Partial<SignedPeerAnnouncement> = {}): SignedPeerAnnouncement {
  const now = 1_700_000_000_000;
  return {
    version: 1,
    authorId: 'peer-a',
    endpointId: EID_A,
    relayUrl: 'https://relay.devchat.example',
    directAddrs: ['203.0.113.10:41739', '192.168.1.50:41739'],
    roomTags: ['0123456789abcdef0123456789abcdef'],
    issuedAtMs: now,
    expiresAtMs: now + 180_000,
    nonce: 'nonce-1',
    signatureHex: '0'.repeat(128),
    ...overrides,
  };
}

describe('rendezvous - blinded tags, address sanitization, and peer directory security', () => {
  it('derives deterministic blinded 32-hex tags without exposing raw room IDs', async () => {
    const tag1 = await deriveBlindedRoomTag('room-secret-alpha');
    const tag2 = await deriveBlindedRoomTag('room-secret-alpha');
    const tagOther = await deriveBlindedRoomTag('room-secret-beta');

    expect(tag1).toMatch(/^[0-9a-f]{32}$/);
    expect(tag1).toBe(tag2);
    expect(tag1).not.toBe(tagOther);
    expect(tag1).not.toContain('room-secret');
  });

  it('sanitizes direct socket candidates, prioritizes external IPs, and rejects unsafe targets', () => {
    expect(validateDirectSocketAddr('127.0.0.1:41739')).toBeNull();
    expect(validateDirectSocketAddr('0.0.0.0:41739')).toBeNull();
    expect(validateDirectSocketAddr('169.254.1.2:41739')).toBeNull();
    expect(validateDirectSocketAddr('[fe80::1]:41739')).toBeNull();
    expect(validateDirectSocketAddr('[::1]:41739')).toBeNull();
    expect(validateDirectSocketAddr('203.0.113.5:80')).toBeNull(); // low privileged port rejected
    expect(validateDirectSocketAddr('192.168.1.42:41739')).toBe('192.168.1.42:41739');
    expect(validateDirectSocketAddr('[2001:db8::1]:41739')).toBe('[2001:db8::1]:41739');

    const sanitized = sanitizeDirectSocketAddrs([
      '127.0.0.1:41739',
      '192.168.1.10:41739',
      '169.254.10.1:41739',
      '203.0.113.9:51820',
      '192.168.1.10:41739', // duplicate
      '[2001:db8::2]:41739',
    ]);
    expect(sanitized).toEqual([
      '203.0.113.9:51820',
      '[2001:db8::2]:41739',
      '192.168.1.10:41739',
    ]);
  });

  it('validates explicit rendezvous host:port strings and blocks URLs/paths', () => {
    expect(validateRendezvousServerHostPort('198.51.100.2:8443')).toBe('198.51.100.2:8443');
    expect(validateRendezvousServerHostPort('rendezvous.example.com:8443')).toBe(
      'rendezvous.example.com:8443',
    );
    expect(validateRendezvousServerHostPort('[2001:db8::1]:8443')).toBe('[2001:db8::1]:8443');
    expect(validateRendezvousServerHostPort('https://rendezvous.example.com')).toBe(
      'rendezvous.example.com:443',
    );
    expect(validateRendezvousServerHostPort('https://rendezvous.example.com:8443/')).toBe(
      'rendezvous.example.com:8443',
    );
    expect(validateRendezvousServerHostPort('http://rendezvous.example.com:8443')).toBeNull();
    expect(validateRendezvousServerHostPort('rendezvous.example.com/v1')).toBeNull();
    expect(validateRendezvousServerHostPort('user@rendezvous.example.com:8443')).toBeNull();
    expect(validateRendezvousServerHostPort('rendezvous.example.com:0')).toBeNull();
    expect(validateRendezvousServerHostPort('0.0.0.0:8443')).toBeNull();
  });

  it('accepts authorized announcements, rejects spoofed/expired/stale records, and expires stale entries', () => {
    const dir = new PeerEndpointDirectory();
    const now = 1_700_000_000_000;
    const tag = '0123456789abcdef0123456789abcdef';
    const roomTagToRoomId = new Map([[tag, 'room-1']]);
    const authorizedAuthors = new Set(['peer-a']);
    const expectedEndpointByAuthor = new Map([['peer-a', EID_A]]);

    // Rejects unauthorized author
    expect(
      dir.upsertRendezvousAnnouncement({
        announcement: makeAnnouncement({ authorId: 'stranger', endpointId: EID_B }),
        authorizedAuthors,
        roomTagToRoomId,
        nowMs: now,
      }),
    ).toEqual({ accepted: false, reason: 'unauthorized_member' });

    // Rejects mismatched endpoint ID (spoof attempt against known member)
    expect(
      dir.upsertRendezvousAnnouncement({
        announcement: makeAnnouncement({ authorId: 'peer-a', endpointId: EID_B }),
        authorizedAuthors,
        expectedEndpointByAuthor,
        roomTagToRoomId,
        nowMs: now,
      }),
    ).toEqual({ accepted: false, reason: 'endpoint_mismatch' });

    // Rejects expired announcement
    expect(
      dir.upsertRendezvousAnnouncement({
        announcement: makeAnnouncement({ expiresAtMs: now - 1 }),
        authorizedAuthors,
        expectedEndpointByAuthor,
        roomTagToRoomId,
        nowMs: now,
      }),
    ).toEqual({ accepted: false, reason: 'expired' });

    // Accepts valid announcement and sanitizes directAddrs
    const ok = dir.upsertRendezvousAnnouncement({
      announcement: makeAnnouncement({
        directAddrs: ['127.0.0.1:41739', '192.168.1.50:41739', '203.0.113.10:41739'],
      }),
      authorizedAuthors,
      expectedEndpointByAuthor,
      roomTagToRoomId,
      nowMs: now,
    });
    expect(ok.accepted).toBe(true);
    expect(ok.candidate?.directAddrs).toEqual(['203.0.113.10:41739', '192.168.1.50:41739']);
    expect(ok.candidate?.roomIds).toEqual(['room-1']);

    // Rejects stale out-of-order announcement
    expect(
      dir.upsertRendezvousAnnouncement({
        announcement: makeAnnouncement({ issuedAtMs: now - 5_000, expiresAtMs: now + 180_000 }),
        authorizedAuthors,
        expectedEndpointByAuthor,
        roomTagToRoomId,
        nowMs: now,
      }),
    ).toEqual({ accepted: false, reason: 'stale_announcement' });

    // Rejects replayed nonce with altered timestamp within TTL
    expect(
      dir.upsertRendezvousAnnouncement({
        announcement: makeAnnouncement({
          issuedAtMs: now + 1_000,
          expiresAtMs: now + 180_000,
          nonce: 'nonce-1',
        }),
        authorizedAuthors,
        expectedEndpointByAuthor,
        roomTagToRoomId,
        nowMs: now + 1_000,
      }),
    ).toEqual({ accepted: false, reason: 'replayed_nonce' });

    // Newer announcement removes obsolete direct addresses cleanly
    const refreshed = dir.upsertRendezvousAnnouncement({
      announcement: makeAnnouncement({
        issuedAtMs: now + 10_000,
        expiresAtMs: now + 180_000,
        nonce: 'nonce-2',
        directAddrs: ['198.51.100.77:41739'],
      }),
      authorizedAuthors,
      expectedEndpointByAuthor,
      roomTagToRoomId,
      nowMs: now + 10_000,
    });
    expect(refreshed.accepted).toBe(true);
    expect(refreshed.candidate?.directAddrs).toEqual(['198.51.100.77:41739']);

    // Needs refresh before expiry lead window, and disappears once expired
    expect(dir.needsRefresh('peer-a', now + 10_000)).toBe(false);
    expect(dir.needsRefresh('peer-a', now + 140_000)).toBe(true);
    expect(dir.getCandidate('peer-a', now + 180_001)).toBeUndefined();
    expect(dir.pruneExpired(now + 180_001)).toBe(1);
  });

  it('merges hello directAddrs without clobbering existing candidates on empty updates', () => {
    const dir = new PeerEndpointDirectory();
    const now = 1_700_000_000_000;

    const first = dir.upsertDirectPeer({
      authorId: 'peer-a',
      endpointId: EID_A,
      relayUrl: 'https://relay.devchat.example',
      directAddrs: ['192.168.1.40:41739', '127.0.0.1:41739'],
      roomIds: ['room-1'],
      source: 'hello',
      nowMs: now,
    });
    expect(first?.directAddrs).toEqual(['192.168.1.40:41739']);

    const second = dir.upsertDirectPeer({
      authorId: 'peer-a',
      endpointId: EID_A,
      directAddrs: [],
      roomIds: ['room-2'],
      source: 'hello',
      nowMs: now + 5_000,
    });
    expect(second?.directAddrs).toEqual(['192.168.1.40:41739']);
    expect(second?.roomIds).toEqual(['room-1', 'room-2']);
  });
});
