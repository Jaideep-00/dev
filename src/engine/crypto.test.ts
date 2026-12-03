import { describe, it, expect, beforeEach } from 'vitest';
import { MAX_TEXT_MESSAGE_BYTES } from './types';
import {
  encryptRoomPayload,
  decryptRoomPayload,
  generateRoomKeyBase64,
  signPayload,
  verifyPayload,
  generateIdentityKeypair,
} from './crypto';

describe('crypto - AES-GCM encryption/decryption', () => {
  let roomKey: string;
  const aad = 'room1:1:alice:42';
  const plaintext = 'Hello, encrypted LAN world!';

  beforeEach(() => {
    roomKey = generateRoomKeyBase64();
  });

  it('encrypts and decrypts correctly (roundtrip)', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    const decrypted = await decryptRoomPayload(roomKey, aad, ciphertextHex);
    expect(decrypted).toBe(plaintext);
  });

  it('rejects wrong AAD (AAD binding)', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    await expect(decryptRoomPayload(roomKey, 'room1:2:alice:42', ciphertextHex)).rejects.toThrow();
  });

  it('rejects wrong key', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    const wrongKey = generateRoomKeyBase64();
    await expect(decryptRoomPayload(wrongKey, aad, ciphertextHex)).rejects.toThrow();
  });

  it('rejects tampered ciphertext', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    const tampered = ciphertextHex.slice(0, -2) + 'ff';
    await expect(decryptRoomPayload(roomKey, aad, tampered)).rejects.toThrow();
  });

  it('rejects empty ciphertext', async () => {
    await expect(decryptRoomPayload(roomKey, aad, '')).rejects.toThrow('Invalid ciphertext: empty or not a string');
  });

  it('rejects non-hex ciphertext', async () => {
    await expect(decryptRoomPayload(roomKey, aad, 'not-hex!')).rejects.toThrow('Invalid ciphertext: contains non-hex characters');
  });

  it('rejects odd-length hex ciphertext', async () => {
    await expect(decryptRoomPayload(roomKey, aad, 'abc')).rejects.toThrow('Invalid ciphertext: hex string must have even length');
  });

  it('rejects too-short ciphertext (less than IV+tag)', async () => {
    const shortHex = '00'.repeat(10); // Only 10 bytes, need at least 28
    await expect(decryptRoomPayload(roomKey, aad, shortHex)).rejects.toThrow('Ciphertext too short');
  });

  it('rejects too-long ciphertext (over 64KB + overhead)', async () => {
    const largePlaintext = 'x'.repeat(70 * 1024); // Over 64KB
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, largePlaintext);
    // Manually craft an oversized ciphertext by padding
    const oversized = ciphertextHex + '00'.repeat(10000);
    await expect(decryptRoomPayload(roomKey, aad, oversized)).rejects.toThrow('Ciphertext too long');
  });

  it('rejects invalid room key (not base64)', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    await expect(decryptRoomPayload('not-base64!', aad, ciphertextHex)).rejects.toThrow('Invalid room key: not valid base64');
  });

  it('rejects invalid room key (wrong byte length)', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    // 16-byte key instead of 32
    const shortKey = btoa(String.fromCharCode(...new Uint8Array(16).fill(0)));
    await expect(decryptRoomPayload(shortKey, aad, ciphertextHex)).rejects.toThrow('Invalid room key: must be 32 bytes');
  });

  it('rejects empty AAD', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, plaintext);
    await expect(decryptRoomPayload(roomKey, '', ciphertextHex)).rejects.toThrow('Invalid AAD: must be non-empty string');
  });

  it('produces different ciphertext each time (random IV)', async () => {
    const ct1 = await encryptRoomPayload(roomKey, aad, plaintext);
    const ct2 = await encryptRoomPayload(roomKey, aad, plaintext);
    expect(ct1).not.toBe(ct2);
    // Both should decrypt to same plaintext
    expect(await decryptRoomPayload(roomKey, aad, ct1)).toBe(plaintext);
    expect(await decryptRoomPayload(roomKey, aad, ct2)).toBe(plaintext);
  });

  it('handles empty plaintext', async () => {
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, '');
    const decrypted = await decryptRoomPayload(roomKey, aad, ciphertextHex);
    expect(decrypted).toBe('');
  });

  it('handles unicode plaintext', async () => {
    const unicodeText = 'Hello 世界 🌍 émojis';
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, unicodeText);
    const decrypted = await decryptRoomPayload(roomKey, aad, ciphertextHex);
    expect(decrypted).toBe(unicodeText);
  });

  it('handles large plaintext up to MAX_TEXT_MESSAGE_BYTES', async () => {
    const largeText = 'x'.repeat(MAX_TEXT_MESSAGE_BYTES);
    const ciphertextHex = await encryptRoomPayload(roomKey, aad, largeText);
    const decrypted = await decryptRoomPayload(roomKey, aad, ciphertextHex);
    expect(decrypted).toBe(largeText);
  });
});

describe('crypto - ECDSA signing/verification', () => {
  let identity: Awaited<ReturnType<typeof generateIdentityKeypair>>;

  beforeEach(async () => {
    identity = await generateIdentityKeypair('Test User');
  });

  it('signs and verifies correctly', async () => {
    const payload = 'test payload';
    const sig = await signPayload(identity.privateKeyJwk, payload);
    const valid = await verifyPayload(identity.publicKeyJwk, payload, sig);
    expect(valid).toBe(true);
  });

  it('rejects tampered payload', async () => {
    const payload = 'test payload';
    const sig = await signPayload(identity.privateKeyJwk, payload);
    const valid = await verifyPayload(identity.publicKeyJwk, 'tampered payload', sig);
    expect(valid).toBe(false);
  });

  it('rejects tampered signature', async () => {
    const payload = 'test payload';
    const sig = await signPayload(identity.privateKeyJwk, payload);
    const tamperedSig = sig.slice(0, -2) + 'ff';
    const valid = await verifyPayload(identity.publicKeyJwk, payload, tamperedSig);
    expect(valid).toBe(false);
  });

  it('rejects signature from different key', async () => {
    const identity2 = await generateIdentityKeypair('Test User 2');
    const payload = 'test payload';
    const sig = await signPayload(identity.privateKeyJwk, payload);
    const valid = await verifyPayload(identity2.publicKeyJwk, payload, sig);
    expect(valid).toBe(false);
  });
});