import { Platform } from 'react-native';
import { requireNativeModule } from 'expo-modules-core';

export interface BootInfo {
  id: string;
  elapsedMs: number;
}

interface OfflineBootIdentityNativeModule {
  getBootInfo(): BootInfo | null;
}

const webRuntimeId = `web:${Math.random().toString(36).slice(2)}`;
let nativeModule: OfflineBootIdentityNativeModule | null | undefined;
let warnedUnavailable = false;

function getNativeModule(): OfflineBootIdentityNativeModule | null {
  if (nativeModule !== undefined) return nativeModule;
  try {
    nativeModule = requireNativeModule<OfflineBootIdentityNativeModule>('OfflineBootIdentity');
  } catch (error) {
    nativeModule = null;
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      console.warn('[offline] reboot identity is unavailable; offline access is disabled', error);
    }
  }
  return nativeModule;
}

/** Returns a stable boot identity and monotonic elapsed time, or null when the platform cannot prove either. */
export function getBootInfo(): BootInfo | null {
  if (Platform.OS === 'web') {
    const elapsedMs = globalThis.performance?.now();
    return Number.isFinite(elapsedMs) ? { id: webRuntimeId, elapsedMs: Math.floor(elapsedMs!) } : null;
  }
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return null;

  const info = getNativeModule()?.getBootInfo();
  if (!info || typeof info.id !== 'string' || !info.id || !Number.isFinite(info.elapsedMs) || info.elapsedMs < 0) {
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      console.warn('[offline] reboot identity is unavailable; offline access is disabled');
    }
    return null;
  }
  return { id: info.id, elapsedMs: Math.floor(info.elapsedMs) };
}
