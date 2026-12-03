import { MAX_TEXT_MESSAGE_BYTES, type AuthorId, type LocalIdentity, type RoomId } from './types';

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(hex.length / 2);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Returns true when `value` is a lowercase/uppercase hex string of `byteLength` bytes. */
export function isHexString(value: unknown, byteLength?: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length % 2 !== 0) return false;
  if (byteLength !== undefined && value.length !== byteLength * 2) return false;
  return /^[0-9a-fA-F]+$/.test(value);
}

/** ECDSA P-256 signatures produced by Web Crypto are raw r||s (64 bytes / 128 hex chars). */
export function isValidEcdsaSignatureHex(value: unknown): value is string {
  return isHexString(value, 64);
}

/** HMAC-SHA256 proofs are 32 bytes / 64 hex chars. */
export function isValidHmacProofHex(value: unknown): value is string {
  return isHexString(value, 32);
}

/**
 * Derives a fixed HMAC key from a room join code.
 *
 * The join code itself is never placed on the wire. Peers prove knowledge of it
 * by producing an HMAC over a fresh request nonce, which the host can verify for
 * each open room it owns.
 */
async function deriveJoinCodeKey(
  canonicalCode: string,
  usage: KeyUsage[],
): Promise<CryptoKey> {
  const normalized = canonicalCode.replace(/[-\s]/g, '').toUpperCase();
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`devchat:join-code:v1:${normalized}`),
  );
  return crypto.subtle.importKey('raw', digest, { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

function joinProofMessage(
  senderId: AuthorId,
  displayName: string,
  requestId: string,
  timestampMs: number,
): string {
  // JSON array encoding is unambiguous for these primitive values.
  return `devchat:join-request:v1:${JSON.stringify([senderId, displayName, requestId, timestampMs])}`;
}

/** HMAC-SHA256 over an arbitrary, already-canonical message using the join code. */
export async function createJoinCodeMac(
  canonicalCode: string,
  message: string,
): Promise<string> {
  const key = await deriveJoinCodeKey(canonicalCode, ['sign']);
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(message),
  );
  return bytesToHex(new Uint8Array(signature));
}

/** Verifies an HMAC-SHA256 join-code proof in constant time via Web Crypto. */
export async function verifyJoinCodeMac(
  canonicalCode: string,
  message: string,
  macHex: string,
): Promise<boolean> {
  if (!isValidHmacProofHex(macHex)) return false;
  try {
    const key = await deriveJoinCodeKey(canonicalCode, ['verify']);
    return await crypto.subtle.verify(
      'HMAC',
      key,
      hexToBytes(macHex),
      new TextEncoder().encode(message),
    );
  } catch {
    return false;
  }
}

/** Creates a proof of knowledge of the join code without transmitting the code. */
export async function createJoinRequestProof(
  canonicalCode: string,
  senderId: AuthorId,
  displayName: string,
  requestId: string,
  timestampMs: number,
): Promise<string> {
  return createJoinCodeMac(
    canonicalCode,
    joinProofMessage(senderId, displayName, requestId, timestampMs),
  );
}

/** Verifies a join-code proof in constant time via Web Crypto. */
export async function verifyJoinRequestProof(
  canonicalCode: string,
  senderId: AuthorId,
  displayName: string,
  requestId: string,
  timestampMs: number,
  proofHex: string,
): Promise<boolean> {
  return verifyJoinCodeMac(
    canonicalCode,
    joinProofMessage(senderId, displayName, requestId, timestampMs),
    proofHex,
  );
}

export function randomRoomId(): RoomId {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

export function generateRoomKeyBase64(): string {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  return bytesToBase64(raw);
}

/**
 * Derives the stable author id (first 16 bytes of SHA-256 over the P-256
 * public coordinates) for an identity public key.
 *
 * Used both when creating an identity and when verifying that a peer's claimed
 * `authorId` actually matches the public key they presented.
 */
export async function deriveAuthorId(publicKeyJwk: JsonWebKey): Promise<AuthorId> {
  if (
    !publicKeyJwk ||
    publicKeyJwk.kty !== 'EC' ||
    publicKeyJwk.crv !== 'P-256' ||
    typeof publicKeyJwk.x !== 'string' ||
    typeof publicKeyJwk.y !== 'string'
  ) {
    throw new Error('Invalid identity public key: expected EC P-256 JWK');
  }
  const pubRaw = new TextEncoder().encode(
    JSON.stringify({ x: publicKeyJwk.x, y: publicKeyJwk.y }),
  );
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pubRaw));
  return bytesToHex(digest.slice(0, 16));
}

/** Generate an ECDSA P-256 identity keypair using real Web Crypto API. */
export async function generateIdentityKeypair(
  displayName: string,
  listenAddr: string = '192.168.1.42:4000',
): Promise<LocalIdentity> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  const authorId = await deriveAuthorId(publicKeyJwk);

  return {
    authorId,
    displayName: displayName.trim(),
    createdAtMs: Date.now(),
    publicKeyJwk,
    privateKeyJwk,
    listenAddr,
  };
}

export async function signPayload(privateKeyJwk: JsonWebKey, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'jwk',
    privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const data = new TextEncoder().encode(payload);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data);
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyPayload(
  publicKeyJwk: JsonWebKey,
  payload: string,
  signatureHex: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      publicKeyJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const sigBytes = new Uint8Array(signatureHex.length / 2);
    for (let i = 0; i < sigBytes.length; i++) {
      sigBytes[i] = parseInt(signatureHex.slice(i * 2, i * 2 + 2), 16);
    }
    const data = new TextEncoder().encode(payload);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBytes, data);
  } catch {
    return false;
  }
}

/** Real AES-256-GCM room message encryption bound to room/epoch/author/seq AAD. */
export async function encryptRoomPayload(
  roomKeyBase64: string,
  aad: string,
  plaintext: string,
): Promise<string> {
  const keyBytes = base64ToBytes(roomKeyBase64) as BufferSource;
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(aad),
    },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );
  const combined = new Uint8Array(iv.length + ct.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ct), iv.length);
  return bytesToHex(combined);
}

/** 5-minute rotating discovery token derived from room key via HMAC-SHA256. */
export async function deriveDiscoveryToken(
  roomKeyBase64: string,
  nowMs: number = Date.now(),
): Promise<string> {
  const windowId = Math.floor(nowMs / 1000 / 300);
  const keyBytes = base64ToBytes(roomKeyBase64) as BufferSource;
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const msg = new TextEncoder().encode(`discover:${windowId}`);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, msg));
  return bytesToHex(mac.slice(0, 8));
}

export interface EncryptedIdentityBackup {
  format: 'devchat-identity-backup-v1';
  saltBase64: string;
  ivBase64: string;
  ciphertextBase64: string;
  exportedAt: string;
}

/** Passphrase-encrypted identity backup using PBKDF2-SHA256 + AES-256-GCM. */
export async function exportEncryptedIdentityBackup(
  identity: LocalIdentity,
  passphrase: string,
): Promise<EncryptedIdentityBackup> {
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );

  const encoded = new TextEncoder().encode(JSON.stringify(identity));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, encoded);

  return {
    format: 'devchat-identity-backup-v1',
    saltBase64: bytesToBase64(salt),
    ivBase64: bytesToBase64(iv),
    ciphertextBase64: bytesToBase64(new Uint8Array(ct)),
    exportedAt: new Date().toISOString(),
  };
}

export async function importEncryptedIdentityBackup(
  backup: EncryptedIdentityBackup,
  passphrase: string,
): Promise<LocalIdentity> {
  if (backup.format !== 'devchat-identity-backup-v1') {
    throw new Error('Unrecognized backup file format.');
  }
  const salt = base64ToBytes(backup.saltBase64) as BufferSource;
  const iv = base64ToBytes(backup.ivBase64) as BufferSource;
  const ct = base64ToBytes(backup.ciphertextBase64) as BufferSource;

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const wrapKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 120000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );

  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrapKey, ct);
  return JSON.parse(new TextDecoder().decode(plain)) as LocalIdentity;
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return bytesToHex(new Uint8Array(digest));
}

/** Real AES-256-GCM room message decryption with AAD verification. */
export async function decryptRoomPayload(
  roomKeyBase64: string,
  aad: string,
  ciphertextHex: string,
): Promise<string> {
  // Validate room key: must be valid base64, 32 bytes when decoded
  let keyBytes: Uint8Array;
  try {
    keyBytes = base64ToBytes(roomKeyBase64) as Uint8Array;
  } catch {
    throw new Error('Invalid room key: not valid base64');
  }
  if (keyBytes.length !== 32) {
    throw new Error('Invalid room key: must be 32 bytes (256 bits)');
  }
  
  // Validate ciphertext hex format
  if (typeof ciphertextHex !== 'string' || ciphertextHex.length === 0) {
    throw new Error('Invalid ciphertext: empty or not a string');
  }
  if (ciphertextHex.length % 2 !== 0) {
    throw new Error('Invalid ciphertext: hex string must have even length');
  }
  if (!/^[0-9a-fA-F]+$/.test(ciphertextHex)) {
    throw new Error('Invalid ciphertext: contains non-hex characters');
  }
  
  // Validate length bounds: min 12 (IV) + 16 (tag) = 28 bytes = 56 hex chars
  // Max length tracks MAX_TEXT_MESSAGE_BYTES (28 KB) + 12 IV + 16 tag, hex-encoded
  const minHexLen = (12 + 16) * 2;
  const maxHexLen = (MAX_TEXT_MESSAGE_BYTES + 12 + 16) * 2;
  if (ciphertextHex.length < minHexLen) {
    throw new Error(`Ciphertext too short: minimum ${minHexLen} hex chars (IV + tag)`);
  }
  if (ciphertextHex.length > maxHexLen) {
    throw new Error(`Ciphertext too long: maximum ${maxHexLen} hex chars`);
  }
  
  const cryptoKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['decrypt']);
  
  const combined = new Uint8Array(ciphertextHex.length / 2);
  for (let i = 0; i < combined.length; i++) {
    const byteVal = parseInt(ciphertextHex.slice(i * 2, i * 2 + 2), 16);
    if (isNaN(byteVal)) {
      throw new Error('Invalid ciphertext: failed to parse hex byte');
    }
    combined[i] = byteVal;
  }
  
  if (combined.length < 12 + 16) {
    throw new Error('Ciphertext too short for AES-GCM (need IV + tag)');
  }
  
  const iv = combined.slice(0, 12);
  const ct = combined.slice(12);
  
  // Validate AAD is a non-empty string
  if (typeof aad !== 'string' || aad.length === 0) {
    throw new Error('Invalid AAD: must be non-empty string');
  }
  
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: new TextEncoder().encode(aad),
      },
      cryptoKey,
      ct,
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('AES-GCM decryption failed: invalid key, corrupted ciphertext, or AAD mismatch');
  }
}
