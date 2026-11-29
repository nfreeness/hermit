import { useSyncExternalStore } from 'react';
import { getDevicePrefsSnapshot, subscribeDevicePrefs } from './store';

/** Subscribe React to the device-scoped store. */
export function useDevicePrefs() {
  return useSyncExternalStore(subscribeDevicePrefs, getDevicePrefsSnapshot, getDevicePrefsSnapshot);
}
