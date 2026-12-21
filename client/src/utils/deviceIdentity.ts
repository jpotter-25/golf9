import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { randomUUID } from 'expo-crypto';

const KEY = 'golf9.installId';
let memoryInstallId: string | null = null;

function storage(): Storage | null {
  if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
    return globalThis.localStorage;
  }
  return null;
}

function makeInstallId() {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `install-${random}`;
}

export function getInstallIdSync(): string {
  if (memoryInstallId) return memoryInstallId;
  if (Platform.OS !== 'web') {
    // Keep HTTP, sockets, and push removal on the same installation across restarts.
    try {
      const existing = SecureStore.getItem(KEY);
      memoryInstallId = existing || `install-${randomUUID()}`;
      if (!existing) SecureStore.setItem(KEY, memoryInstallId);
    } catch {
      memoryInstallId ||= makeInstallId();
    }
    return memoryInstallId;
  }
  const stored = storage()?.getItem(KEY);
  if (stored) {
    memoryInstallId = stored;
    return stored;
  }
  memoryInstallId = makeInstallId();
  storage()?.setItem(KEY, memoryInstallId);
  return memoryInstallId;
}

export async function getInstallId(): Promise<string> {
  return getInstallIdSync();
}
