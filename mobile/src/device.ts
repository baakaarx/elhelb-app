import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';

const DEVICE_KEY = 'mandoub_device_id';
const DEVICE_ERROR = 'تعذر قراءة أو حفظ معرّف الهاتف الثابت. لم نرسل العملية بمعرّف جديد؛ لا تمسح بيانات التطبيق وراجع المكتب.';

// Serialize initialization in this JS runtime; a failed attempt must not poison later retries.
let initializing: Promise<string> | null = null;

/** Keep previously bound identifiers unchanged; never substitute an unsaved identity on failure. */
export function getDeviceId(): Promise<string> {
  if (initializing) return initializing;
  const operation = (async () => {
    try {
      if (Platform.OS === 'web') {
        const existing = localStorage.getItem(DEVICE_KEY);
        if (existing && existing.trim().length >= 3) return existing;
        if (existing !== null) throw new Error('invalid existing device id');
        // Creation must also be serialized across independent tabs.
        if (!navigator.locks?.request) throw new Error('web locks unavailable');
        return await navigator.locks.request('mandoub.device-id.v1', { mode: 'exclusive' }, () => {
          const current = localStorage.getItem(DEVICE_KEY);
          if (current && current.trim().length >= 3) return current;
          if (current !== null) throw new Error('invalid existing device id');
          const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
          bytes[6] = (bytes[6] & 0x0f) | 0x40;
          bytes[8] = (bytes[8] & 0x3f) | 0x80;
          const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
          const fresh = `web-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
          localStorage.setItem(DEVICE_KEY, fresh);
          if (localStorage.getItem(DEVICE_KEY) !== fresh) throw new Error('device id not persisted');
          return fresh;
        });
      }
      const existing = await SecureStore.getItemAsync(DEVICE_KEY);
      if (existing && existing.trim().length >= 3) return existing;
      if (existing !== null) throw new Error('invalid existing device id');
      const fresh = `${Platform.OS}-${Crypto.randomUUID()}`;
      await SecureStore.setItemAsync(DEVICE_KEY, fresh);
      if (await SecureStore.getItemAsync(DEVICE_KEY) !== fresh) throw new Error('device id not persisted');
      return fresh;
    } catch {
      throw new Error(DEVICE_ERROR);
    }
  })();
  initializing = operation;
  void operation.then(() => { initializing = null; }, () => { initializing = null; });
  return operation;
}

export async function getDeviceName(): Promise<string> {
  const web = Platform.OS === 'web' && typeof navigator !== 'undefined';
  try {
    if (web) return navigator.userAgent.slice(0, 80);
    const { default: Constants } = await import('expo-constants');
    return String((Constants as any).deviceName || Platform.OS || '').slice(0, 80);
  } catch { return Platform.OS; }
}
