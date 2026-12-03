import type { AuthorId, Epoch, RoomId } from './types';

/**
 * A secret wrapped for exactly one recipient using ephemeral-static ECDH
 * (P-256) + HKDF-SHA256 + AES-256-GCM.
 *
 * The plaintext secret never appears in this structure. `ephemeralPublicKey`
 * is the sender's one-time public key; `ivBase64`/`ciphertextBase64` are the
 * AES-GCM output. The `context` string is bound as both HKDF `info` and GCM
 * AAD, so a wrapped secret cannot be replayed into a different room, epoch,
 * recipient, sender, or purpose.
 */
export interface WrappedSecret {
  version: 1;
  ephemeralPublicKey: JsonWebKey;
  ivBase64: string;
  ciphertextBase64: string;
}

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const MAX_SECRET_BYTES = 64 * 1024;

/** Structural check for an EC P-256 public JWK (x/y present, no private material required). */
export function isValidEcP256PublicJwk(value: unknown): value is JsonWebKey {
  if (!value || typeof value !== 'object') return false;
  const jwk = value as Record<string, unknown>;
  return (
    jwk.kty === 'EC' &&
    jwk.crv === 'P-256' &&
    typeof jwk.x === 'string' &&
    jwk.x.length > 0 &&
    typeof jwk.y === 'string' &&
    jwk.y.length > 0
  );
}

/**
 * Returns true when two EC P-256 JWKs describe the same public point.
 * Ignores optional fields such as `key_ops`, `alg`, and `ext`.
 */
export function sameEcPublicKey(a: unknown, b: unknown): boolean {
  if (!isValidEcP256PublicJwk(a) || !isValidEcP256PublicJwk(b)) return false;
  return a.x === b.x && a.y === b.y;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Reduces an EC P-256 JWK to the minimal public fields and strips
 * `key_ops`/`alg`/`use` so the same key material can be imported for ECDH
 * even though it was originally generated for ECDSA.
 */
function ecPublicJwk(jwk: JsonWebKey): JsonWebKey {
  if (
    !jwk ||
    jwk.kty !== 'EC' ||
    jwk.crv !== 'P-256' ||
    typeof jwk.x !== 'string' ||
    typeof jwk.y !== 'string'
  ) {
    throw new Error('Invalid recipient public key: expected EC P-256 JWK');
  }
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true };
}

function ecPrivateJwk(jwk: JsonWebKey): JsonWebKey {
  if (
    !jwk ||
    jwk.kty !== 'EC' ||
    jwk.crv !== 'P-256' ||
    typeof jwk.d !== 'string' ||
    typeof jwk.x !== 'string' ||
    typeof jwk.y !== 'string'
  ) {
    throw new Error('Invalid recipient private key: expected EC P-256 JWK');
  }
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true };
}

/** Derives the AES-256-GCM wrapping key from the ECDH shared secret. */
async function deriveWrappingKey(
  sharedSecret: ArrayBuffer,
  context: string,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const hkdfKey = await crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: new TextEncoder().encode(context),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

/**
 * Standardized context string that binds a wrapped secret to its purpose,
 * room, epoch, recipient, and sender.
 */
export function keyExchangeContext(
  purpose: 'join_accept' | 'key_rotate',
  roomId: RoomId,
  epoch: Epoch,
  recipientId: AuthorId,
  senderId: AuthorId,
): string {
  return `devchat:key-exchange:v1:${purpose}:${roomId}:${epoch}:${recipientId}:${senderId}`;
}

/**
 * Wraps an arbitrary UTF-8 secret for a single recipient.
 *
 * An ephemeral P-256 keypair is generated per call, so the sender's long-term
 * identity key is never used for key agreement and repeated wraps are
 * unlinkable.
 */
export async function wrapSecretForRecipient(
  recipientPublicJwk: JsonWebKey,
  secret: string,
  context: string,
): Promise<WrappedSecret> {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('Secret to wrap must be a non-empty string');
  }
  if (typeof context !== 'string' || context.length === 0) {
    throw new Error('Key exchange context must be a non-empty string');
  }

  const recipientKey = await crypto.subtle.importKey(
    'jwk',
    ecPublicJwk(recipientPublicJwk),
    P256,
    false,
    [],
  );
  const ephemeral = (await crypto.subtle.generateKey(P256, true, ['deriveBits'])) as CryptoKeyPair;
  const sharedSecret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: recipientKey },
    ephemeral.privateKey,
    256,
  );
  const aesKey = await deriveWrappingKey(sharedSecret, context, 'encrypt');

  const iv = new Uint8Array(GCM_IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(context),
    },
    aesKey,
    new TextEncoder().encode(secret),
  );
  const ephemeralPublicKey = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);

  return {
    version: 1,
    ephemeralPublicKey,
    ivBase64: toBase64(iv),
    ciphertextBase64: toBase64(new Uint8Array(ciphertext)),
  };
}

/**
 * Unwraps a secret addressed to the holder of `recipientPrivateJwk`.
 *
 * Throws on wrong recipient key, tampered payload, malformed encoding, or
 * context mismatch (replay/redirect attempts).
 */
export async function unwrapSecretFromRecipient(
  recipientPrivateJwk: JsonWebKey,
  wrapped: WrappedSecret,
  context: string,
): Promise<string> {
  if (!validateWrappedSecret(wrapped)) {
    throw new Error('Invalid wrapped secret structure');
  }
  if (typeof context !== 'string' || context.length === 0) {
    throw new Error('Key exchange context must be a non-empty string');
  }

  const recipientKey = await crypto.subtle.importKey(
    'jwk',
    ecPrivateJwk(recipientPrivateJwk),
    P256,
    false,
    ['deriveBits'],
  );
  const ephemeralPublic = await crypto.subtle.importKey(
    'jwk',
    ecPublicJwk(wrapped.ephemeralPublicKey),
    P256,
    false,
    [],
  );
  const sharedSecret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: ephemeralPublic },
    recipientKey,
    256,
  );
  const aesKey = await deriveWrappingKey(sharedSecret, context, 'decrypt');

  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(wrapped.ivBase64),
        additionalData: new TextEncoder().encode(context),
      },
      aesKey,
      fromBase64(wrapped.ciphertextBase64),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new Error('Key unwrap failed: wrong recipient key, tampered payload, or context mismatch');
  }
}

/** Wraps a 32-byte AES-256 room key for a recipient. */
export async function wrapRoomKeyForRecipient(
  recipientPublicJwk: JsonWebKey,
  roomKeyBase64: string,
  context: string,
): Promise<WrappedSecret> {
  const keyBytes = fromBase64(roomKeyBase64);
  if (keyBytes.length !== 32) {
    throw new Error('Invalid room key: must be 32 bytes (256 bits)');
  }
  return wrapSecretForRecipient(recipientPublicJwk, roomKeyBase64, context);
}

/** Unwraps and validates a 32-byte AES-256 room key. */
export async function unwrapRoomKeyFromRecipient(
  recipientPrivateJwk: JsonWebKey,
  wrapped: WrappedSecret,
  context: string,
): Promise<string> {
  const roomKeyBase64 = await unwrapSecretFromRecipient(recipientPrivateJwk, wrapped, context);
  const keyBytes = fromBase64(roomKeyBase64);
  if (keyBytes.length !== 32) {
    throw new Error('Unwrapped room key must be 32 bytes (256 bits)');
  }
  return roomKeyBase64;
}

/**
 * Structural validation for a wrapped secret. Cryptographic validation still
 * happens during unwrap.
 */
export function validateWrappedSecret(value: unknown): value is WrappedSecret {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return false;
  if (typeof record.ivBase64 !== 'string' || typeof record.ciphertextBase64 !== 'string') {
    return false;
  }
  const epk = record.ephemeralPublicKey;
  if (!epk || typeof epk !== 'object') return false;
  const key = epk as Record<string, unknown>;
  if (
    key.kty !== 'EC' ||
    key.crv !== 'P-256' ||
    typeof key.x !== 'string' ||
    typeof key.y !== 'string'
  ) {
    return false;
  }
  try {
    if (fromBase64(record.ivBase64).length !== GCM_IV_BYTES) return false;
    const ciphertext = fromBase64(record.ciphertextBase64);
    if (ciphertext.length < GCM_TAG_BYTES || ciphertext.length > MAX_SECRET_BYTES + GCM_TAG_BYTES) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}
