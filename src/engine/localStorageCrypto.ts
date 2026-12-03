const IDB_DB_NAME = 'devchat-keystore-v1';
const IDB_STORE_NAME = 'device-keys';
const IDB_KEY_ID = 'workspace-wrap-v1';
const SEAL_FORMAT = 'devchat-workspace-sealed-v1';
const SEAL_AAD = 'devchat:workspace-at-rest:v1';

export interface SealedWorkspaceEnvelope {
  format: typeof SEAL_FORMAT;
  ivBase64: string;
  ciphertextBase64: string;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface DeviceWrapKeyProvider {
  getOrCreateKey(): Promise<CryptoKey>;
  getExistingKey(): Promise<CryptoKey | null>;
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

export function isSealedWorkspaceEnvelope(value: unknown): value is SealedWorkspaceEnvelope {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record.format === SEAL_FORMAT &&
    typeof record.ivBase64 === 'string' &&
    record.ivBase64.length > 0 &&
    typeof record.ciphertextBase64 === 'string' &&
    record.ciphertextBase64.length > 0
  );
}

function openKeyDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment'));
      return;
    }
    const request = indexedDB.open(IDB_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

function readIdbKey(db: IDBDatabase): Promise<CryptoKey | null> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE_NAME, 'readonly');
    const store = tx.objectStore(IDB_STORE_NAME);
    const req = store.get(IDB_KEY_ID);
    req.onsuccess = () => resolve((req.result as CryptoKey | undefined) ?? null);
    req.onerror = () => reject(req.error ?? new Error('Failed to read device wrapping key'));
  });
}

function writeIdbKey(db: IDBDatabase, key: CryptoKey): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
    const store = tx.objectStore(IDB_STORE_NAME);
    const req = store.put(key, IDB_KEY_ID);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error('Failed to store device wrapping key'));
  });
}

/**
 * Stores a non-extractable AES-256-GCM device wrapping key inside IndexedDB
 * so raw key bytes are never placed in `localStorage` or accessible to JS export.
 */
export const indexedDbWrapKeyProvider: DeviceWrapKeyProvider = {
  async getExistingKey(): Promise<CryptoKey | null> {
    const db = await openKeyDatabase();
    try {
      return await readIdbKey(db);
    } finally {
      db.close();
    }
  },
  async getOrCreateKey(): Promise<CryptoKey> {
    const db = await openKeyDatabase();
    try {
      const existing = await readIdbKey(db);
      if (existing) return existing;
      const generated = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false, // non-extractable
        ['encrypt', 'decrypt'],
      );
      await writeIdbKey(db, generated);
      return generated;
    } finally {
      db.close();
    }
  },
};

export async function sealWorkspacePayload(
  plaintextJson: string,
  keyProvider: DeviceWrapKeyProvider = indexedDbWrapKeyProvider,
): Promise<SealedWorkspaceEnvelope> {
  const key = await keyProvider.getOrCreateKey();
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(SEAL_AAD),
    },
    key,
    new TextEncoder().encode(plaintextJson),
  );
  return {
    format: SEAL_FORMAT,
    ivBase64: bytesToBase64(iv),
    ciphertextBase64: bytesToBase64(new Uint8Array(ct)),
  };
}

export async function unsealWorkspacePayload(
  envelope: SealedWorkspaceEnvelope,
  keyProvider: DeviceWrapKeyProvider = indexedDbWrapKeyProvider,
): Promise<string> {
  if (!isSealedWorkspaceEnvelope(envelope)) {
    throw new Error('Invalid sealed workspace envelope');
  }
  const key = await keyProvider.getExistingKey();
  if (!key) {
    throw new Error('Device wrapping key not found in IndexedDB');
  }
  const iv = base64ToBytes(envelope.ivBase64);
  if (iv.length !== 12) {
    throw new Error('Invalid sealed workspace IV length');
  }
  const ct = base64ToBytes(envelope.ciphertextBase64);
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: new TextEncoder().encode(SEAL_AAD),
    },
    key,
    ct,
  );
  return new TextDecoder().decode(plain);
}

export interface WorkspacePersistenceAdapters {
  isTauri: boolean;
  storageKey: string;
  storage: KeyValueStorage;
  loadNative: () => Promise<string | null>;
  saveNative: (json: string) => Promise<boolean>;
  keyProvider?: DeviceWrapKeyProvider;
}

/**
 * Loads the persisted workspace without discarding existing user data.
 *
 * - In Tauri mode: prefers DPAPI-encrypted SQLite (`loadNative`), migrates any
 *   legacy `localStorage` entry into DPAPI SQLite, and removes the redundant
 *   plaintext `localStorage` copy only after native persistence succeeds.
 * - In browser mode: unseals `devchat-workspace-sealed-v1` using the
 *   non-extractable IndexedDB key, or transparently upgrades legacy plaintext
 *   JSON to a sealed envelope in-place.
 */
export async function loadProtectedWorkspace(
  adapters: WorkspacePersistenceAdapters,
): Promise<string | null> {
  const keyProvider = adapters.keyProvider ?? indexedDbWrapKeyProvider;

  if (adapters.isTauri) {
    const nativeRaw = await adapters.loadNative();
    const browserRaw = adapters.storage.getItem(adapters.storageKey);

    if (nativeRaw) {
      if (browserRaw !== null) {
        // Remove redundant duplicate plaintext copy from localStorage now that
        // DPAPI-protected native SQLite holds the authoritative state.
        adapters.storage.removeItem(adapters.storageKey);
      }
      return nativeRaw;
    }

    if (browserRaw) {
      let unsealed = browserRaw;
      try {
        const parsed = JSON.parse(browserRaw) as unknown;
        if (isSealedWorkspaceEnvelope(parsed)) {
          unsealed = await unsealWorkspacePayload(parsed, keyProvider);
        }
      } catch {
        return null;
      }
      const migrated = await adapters.saveNative(unsealed);
      if (migrated) {
        adapters.storage.removeItem(adapters.storageKey);
      }
      return unsealed;
    }

    return null;
  }

  // Browser mode
  const raw = adapters.storage.getItem(adapters.storageKey);
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (isSealedWorkspaceEnvelope(parsed)) {
    return unsealWorkspacePayload(parsed, keyProvider);
  }

  // Legacy plaintext workspace: preserve existing user data and immediately
  // upgrade it to a sealed envelope in-place if the keystore is available.
  if (
    parsed &&
    typeof parsed === 'object' &&
    'identity' in parsed &&
    'rooms' in parsed
  ) {
    try {
      const sealed = await sealWorkspacePayload(raw, keyProvider);
      adapters.storage.setItem(adapters.storageKey, JSON.stringify(sealed));
    } catch {
      // Keep returning the legacy data without deleting it if IndexedDB is unavailable.
    }
    return raw;
  }

  return null;
}

/**
 * Persists workspace JSON securely:
 * - In Tauri mode: writes strictly to DPAPI-protected SQLite (never to `localStorage`).
 * - In browser mode: seals with AES-256-GCM using the non-extractable IndexedDB key.
 */
export async function saveProtectedWorkspace(
  workspaceJson: string,
  adapters: WorkspacePersistenceAdapters,
): Promise<{ ok: boolean; error?: string }> {
  const keyProvider = adapters.keyProvider ?? indexedDbWrapKeyProvider;

  if (adapters.isTauri) {
    const ok = await adapters.saveNative(workspaceJson);
    if (!ok) {
      return {
        ok: false,
        error: 'Failed to save encrypted workspace to local DPAPI store.',
      };
    }
    if (adapters.storage.getItem(adapters.storageKey) !== null) {
      adapters.storage.removeItem(adapters.storageKey);
    }
    return { ok: true };
  }

  try {
    const sealed = await sealWorkspacePayload(workspaceJson, keyProvider);
    adapters.storage.setItem(adapters.storageKey, JSON.stringify(sealed));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to seal workspace for browser storage.',
    };
  }
}
