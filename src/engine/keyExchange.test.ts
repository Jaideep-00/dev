import { describe, it, expect, beforeAll } from 'vitest';
import {
  wrapSecretForRecipient,
  unwrapSecretFromRecipient,
  wrapRoomKeyForRecipient,
  unwrapRoomKeyFromRecipient,
  validateWrappedSecret,
  keyExchangeContext,
} from './keyExchange';
import { generateIdentityKeypair, generateRoomKeyBase64 } from './crypto';
import type { LocalIdentity } from './types';

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

describe('keyExchange - ECDH + HKDF + AES-GCM secret wrapping', () => {
  let alice: LocalIdentity;
  let bob: LocalIdentity;
  let carol: LocalIdentity;
  const context = keyExchangeContext('join_accept', 'room1', 1, 'bob', 'alice');

  beforeAll(async () => {
    alice = await generateIdentityKeypair('Alice');
    bob = await generateIdentityKeypair('Bob');
    carol = await generateIdentityKeypair('Carol');
  });

  it('wraps and unwraps a secret for the intended recipient', async () => {
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'top-secret', context);
    expect(await unwrapSecretFromRecipient(bob.privateKeyJwk, wrapped, context)).toBe('top-secret');
  });

  it('rejects unwrap by a different recipient', async () => {
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    await expect(unwrapSecretFromRecipient(alice.privateKeyJwk, wrapped, context)).rejects.toThrow();
  });

  it('rejects a different context (replay/redirect binding)', async () => {
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    const otherPurpose = keyExchangeContext('key_rotate', 'room1', 1, 'bob', 'alice');
    const otherEpoch = keyExchangeContext('join_accept', 'room1', 2, 'bob', 'alice');
    const otherRecipient = keyExchangeContext('join_accept', 'room1', 1, 'alice', 'alice');
    const otherSender = keyExchangeContext('join_accept', 'room1', 1, 'bob', 'bob');

    for (const ctx of [otherPurpose, otherEpoch, otherRecipient, otherSender]) {
      await expect(unwrapSecretFromRecipient(bob.privateKeyJwk, wrapped, ctx)).rejects.toThrow();
    }
  });

  it('rejects tampered ciphertext', async () => {
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    const bytes = base64ToBytes(wrapped.ciphertextBase64);
    bytes[0] ^= 0xff;
    const tampered = { ...wrapped, ciphertextBase64: bytesToBase64(bytes) };
    await expect(unwrapSecretFromRecipient(bob.privateKeyJwk, tampered, context)).rejects.toThrow();
  });

  it('rejects a tampered ephemeral public key', async () => {
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    const tampered = {
      ...wrapped,
      ephemeralPublicKey: {
        ...wrapped.ephemeralPublicKey,
        x: alice.publicKeyJwk.x,
      },
    };
    await expect(unwrapSecretFromRecipient(bob.privateKeyJwk, tampered, context)).rejects.toThrow();
  });

  it('roundtrips a 32-byte room key', async () => {
    const roomKey = generateRoomKeyBase64();
    const wrapped = await wrapRoomKeyForRecipient(bob.publicKeyJwk, roomKey, context);
    expect(await unwrapRoomKeyFromRecipient(bob.privateKeyJwk, wrapped, context)).toBe(roomKey);
  });

  it('does not embed the plaintext secret in the wrapped payload', async () => {
    const roomKey = generateRoomKeyBase64();
    const wrapped = await wrapRoomKeyForRecipient(bob.publicKeyJwk, roomKey, context);
    expect(JSON.stringify(wrapped)).not.toContain(roomKey);
  });

  it('uses fresh randomness for every wrap', async () => {
    const first = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    const second = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    expect(first.ephemeralPublicKey.x).not.toBe(second.ephemeralPublicKey.x);
    expect(first.ivBase64).not.toBe(second.ivBase64);
    expect(first.ciphertextBase64).not.toBe(second.ciphertextBase64);
  });

  it('validates wrapped-secret structure', async () => {
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    expect(validateWrappedSecret(wrapped)).toBe(true);
    expect(validateWrappedSecret(null)).toBe(false);
    expect(validateWrappedSecret({})).toBe(false);
    expect(validateWrappedSecret({ ...wrapped, version: 2 })).toBe(false);
    expect(validateWrappedSecret({ ...wrapped, ivBase64: 'not-base64!!' })).toBe(false);
    expect(validateWrappedSecret({ ...wrapped, ciphertextBase64: '' })).toBe(false);
    expect(
      validateWrappedSecret({ ...wrapped, ephemeralPublicKey: { kty: 'EC', crv: 'P-256' } }),
    ).toBe(false);
  });

  it('rejects invalid room key length', async () => {
    await expect(
      wrapRoomKeyForRecipient(bob.publicKeyJwk, btoa('short'), context),
    ).rejects.toThrow();
  });

  it('rejects an empty context', async () => {
    await expect(wrapSecretForRecipient(bob.publicKeyJwk, 'secret', '')).rejects.toThrow();
    const wrapped = await wrapSecretForRecipient(bob.publicKeyJwk, 'secret', context);
    await expect(unwrapSecretFromRecipient(bob.privateKeyJwk, wrapped, '')).rejects.toThrow();
  });

  it('rejects an empty secret', async () => {
    await expect(wrapSecretForRecipient(bob.publicKeyJwk, '', context)).rejects.toThrow();
  });

  it('wraps a per-recipient key-rotation payload that only that recipient can open', async () => {
    const roomKeyBase64 = generateRoomKeyBase64();
    const joinCode = 'ABCD-EFGH-JKLM';
    const payload = JSON.stringify({ roomKeyBase64, joinCode });

    const forBob = await wrapSecretForRecipient(
      bob.publicKeyJwk,
      payload,
      keyExchangeContext('key_rotate', 'room1', 2, bob.authorId, alice.authorId),
    );
    const forCarol = await wrapSecretForRecipient(
      carol.publicKeyJwk,
      payload,
      keyExchangeContext('key_rotate', 'room1', 2, carol.authorId, alice.authorId),
    );

    expect(forBob.ciphertextBase64).not.toBe(forCarol.ciphertextBase64);
    expect(JSON.stringify(forBob)).not.toContain(roomKeyBase64);
    expect(JSON.stringify(forCarol)).not.toContain(joinCode);

    const bobPayload = JSON.parse(
      await unwrapSecretFromRecipient(
        bob.privateKeyJwk,
        forBob,
        keyExchangeContext('key_rotate', 'room1', 2, bob.authorId, alice.authorId),
      ),
    ) as { roomKeyBase64: string; joinCode: string };
    expect(bobPayload.roomKeyBase64).toBe(roomKeyBase64);
    expect(bobPayload.joinCode).toBe(joinCode);

    // Carol cannot open Bob's wrapped payload.
    await expect(
      unwrapSecretFromRecipient(
        carol.privateKeyJwk,
        forBob,
        keyExchangeContext('key_rotate', 'room1', 2, bob.authorId, alice.authorId),
      ),
    ).rejects.toThrow();
  });
});
