import { describe, it, expect } from 'vitest';
import {
  isSealedWorkspaceEnvelope,
  loadProtectedWorkspace,
  saveProtectedWorkspace,
  sealWorkspacePayload,
  unsealWorkspacePayload,
  type DeviceWrapKeyProvider,
  type KeyValueStorage,
} from './localStorageCrypto';

function makeMemoryStorage(initial: Record<string, string> = {}): KeyValueStorage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeMemoryKeyProvider(): DeviceWrapKeyProvider {
  let cached: CryptoKey | null = null;
  return {
    async getExistingKey() {
      return cached;
    },
    async getOrCreateKey() {
      if (cached) return cached;
      cached = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
      return cached;
    },
  };
}

const SAMPLE_WORKSPACE = JSON.stringify({
  theme: 'dark',
  identity: {
    authorId: 'author-1',
    displayName: 'Jaideep',
    privateKeyJwk: { kty: 'EC', crv: 'P-256', d: 'SUPER_SECRET_PRIVATE_KEY_D' },
  },
  rooms: {
    room1: {
      roomId: 'room1',
      name: 'General',
      joinCode: 'ABCD-EFGH-JKLM',
      keys: {
        1: { epoch: 1, keyBase64: 'ROOM_KEY_SECRET_BASE64_0123456789ABCDEF' },
      },
      messages: {
        'author-1:1': {
          id: 'author-1:1',
          body: 'Sensitive plaintext message body',
        },
      },
    },
  },
  activeRoomId: 'room1',
});

describe('Phase 5 - localStorageCrypto & protected workspace persistence', () => {
  it('seals and unseals workspace payloads with non-extractable AES-256-GCM key and rejects tampering', async () => {
    const keyProvider = makeMemoryKeyProvider();
    const sealed = await sealWorkspacePayload(SAMPLE_WORKSPACE, keyProvider);
    expect(isSealedWorkspaceEnvelope(sealed)).toBe(true);

    const serialized = JSON.stringify(sealed);
    expect(serialized).not.toContain('SUPER_SECRET_PRIVATE_KEY_D');
    expect(serialized).not.toContain('ROOM_KEY_SECRET_BASE64_0123456789ABCDEF');
    expect(serialized).not.toContain('ABCD-EFGH-JKLM');
    expect(serialized).not.toContain('Sensitive plaintext message body');

    const unsealed = await unsealWorkspacePayload(sealed, keyProvider);
    expect(unsealed).toBe(SAMPLE_WORKSPACE);

    // Tampered ciphertext fails AES-GCM authentication.
    const tampered = {
      ...sealed,
      ciphertextBase64: btoa('tampered-ciphertext-bytes'),
    };
    await expect(unsealWorkspacePayload(tampered, keyProvider)).rejects.toThrow();

    // Wrong / missing key cannot unseal.
    const otherKeyProvider = makeMemoryKeyProvider();
    await expect(unsealWorkspacePayload(sealed, otherKeyProvider)).rejects.toThrow();
  });

  it('Tauri mode saves only to native DPAPI store and never writes plaintext to localStorage', async () => {
    const storage = makeMemoryStorage();
    let nativeBlob: string | null = null;
    const adapters = {
      isTauri: true,
      storageKey: 'devchat-workspace-v1',
      storage,
      loadNative: async () => nativeBlob,
      saveNative: async (json: string) => {
        nativeBlob = json;
        return true;
      },
    };

    const res = await saveProtectedWorkspace(SAMPLE_WORKSPACE, adapters);
    expect(res.ok).toBe(true);
    expect(nativeBlob).toBe(SAMPLE_WORKSPACE);
    expect(storage.getItem('devchat-workspace-v1')).toBeNull();
  });

  it('Tauri mode migrates legacy localStorage data into native store and removes duplicate only after save succeeds', async () => {
    // Failed native save must NOT delete existing user data in localStorage.
    const storageFail = makeMemoryStorage({ 'devchat-workspace-v1': SAMPLE_WORKSPACE });
    const loadedOnFail = await loadProtectedWorkspace({
      isTauri: true,
      storageKey: 'devchat-workspace-v1',
      storage: storageFail,
      loadNative: async () => null,
      saveNative: async () => false,
    });
    expect(loadedOnFail).toBe(SAMPLE_WORKSPACE);
    expect(storageFail.getItem('devchat-workspace-v1')).toBe(SAMPLE_WORKSPACE);

    // Successful native save migrates data and clears redundant localStorage copy.
    const storageOk = makeMemoryStorage({ 'devchat-workspace-v1': SAMPLE_WORKSPACE });
    let nativeBlob: string | null = null;
    const loadedOk = await loadProtectedWorkspace({
      isTauri: true,
      storageKey: 'devchat-workspace-v1',
      storage: storageOk,
      loadNative: async () => nativeBlob,
      saveNative: async (json) => {
        nativeBlob = json;
        return true;
      },
    });
    expect(loadedOk).toBe(SAMPLE_WORKSPACE);
    expect(nativeBlob).toBe(SAMPLE_WORKSPACE);
    expect(storageOk.getItem('devchat-workspace-v1')).toBeNull();
  });

  it('Tauri mode scrubs leftover localStorage duplicate when native store already holds data', async () => {
    const storage = makeMemoryStorage({ 'devchat-workspace-v1': SAMPLE_WORKSPACE });
    const loaded = await loadProtectedWorkspace({
      isTauri: true,
      storageKey: 'devchat-workspace-v1',
      storage,
      loadNative: async () => SAMPLE_WORKSPACE,
      saveNative: async () => true,
    });
    expect(loaded).toBe(SAMPLE_WORKSPACE);
    expect(storage.getItem('devchat-workspace-v1')).toBeNull();
  });

  it('Browser mode seals workspace at rest and upgrades legacy plaintext without losing user data', async () => {
    const storage = makeMemoryStorage({ 'devchat-workspace-v1': SAMPLE_WORKSPACE });
    const keyProvider = makeMemoryKeyProvider();
    const adapters = {
      isTauri: false,
      storageKey: 'devchat-workspace-v1',
      storage,
      loadNative: async () => null,
      saveNative: async () => false,
      keyProvider,
    };

    // First load preserves legacy plaintext data and seals it in-place.
    const loadedLegacy = await loadProtectedWorkspace(adapters);
    expect(loadedLegacy).toBe(SAMPLE_WORKSPACE);

    const storedAfterUpgrade = storage.getItem('devchat-workspace-v1');
    expect(storedAfterUpgrade).not.toBeNull();
    expect(storedAfterUpgrade).not.toContain('SUPER_SECRET_PRIVATE_KEY_D');
    expect(storedAfterUpgrade).not.toContain('ROOM_KEY_SECRET_BASE64_0123456789ABCDEF');
    expect(isSealedWorkspaceEnvelope(JSON.parse(storedAfterUpgrade!))).toBe(true);

    // Subsequent load unseals cleanly.
    const loadedSealed = await loadProtectedWorkspace(adapters);
    expect(loadedSealed).toBe(SAMPLE_WORKSPACE);

    // Saving updated state keeps localStorage sealed.
    const updated = SAMPLE_WORKSPACE.replace('General', 'Updated Room');
    const saved = await saveProtectedWorkspace(updated, adapters);
    expect(saved.ok).toBe(true);
    expect(storage.getItem('devchat-workspace-v1')).not.toContain('Updated Room');
    expect(await loadProtectedWorkspace(adapters)).toBe(updated);
  });

  it('Browser mode refuses plaintext fallback when key provider is unavailable', async () => {
    const storage = makeMemoryStorage();
    const brokenProvider: DeviceWrapKeyProvider = {
      getExistingKey: async () => {
        throw new Error('IndexedDB disabled');
      },
      getOrCreateKey: async () => {
        throw new Error('IndexedDB disabled');
      },
    };
    const res = await saveProtectedWorkspace(SAMPLE_WORKSPACE, {
      isTauri: false,
      storageKey: 'devchat-workspace-v1',
      storage,
      loadNative: async () => null,
      saveNative: async () => false,
      keyProvider: brokenProvider,
    });
    expect(res.ok).toBe(false);
    expect(storage.getItem('devchat-workspace-v1')).toBeNull();
  });
});
