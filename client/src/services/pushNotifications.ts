import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import * as api from './api';
import { getInstallId } from '../utils/deviceIdentity';
import { logError } from '../utils/logger';

const CHANNEL_ID = 'game-alerts';
let currentExpoPushToken: string | null = null;
let registrationVersion = 0;
let lastSyncedSession: string | null = null;
let pendingWrite = Promise.resolve();

// A late HTTP response must never undo a subsequent opt-out or account switch.
function syncInOrder(version: number, write: () => Promise<void>) {
  const next = pendingWrite.then(() => {
    if (version === registrationVersion) return write();
  });
  pendingWrite = next.catch(() => {});
  return next;
}

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

function projectId() {
  return Constants.expoConfig?.extra?.eas?.projectId || Constants.easConfig?.projectId || '';
}

async function ensureAndroidChannel() {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
    name: 'Game alerts',
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: '#67E0B0',
  });
}

async function getPermissionStatus() {
  const existing = await Notifications.getPermissionsAsync();
  if (existing.status !== 'undetermined' || !existing.canAskAgain) return existing.status;
  const requested = await Notifications.requestPermissionsAsync();
  return requested.status;
}

export async function registerPushNotifications(authToken: string) {
  if (Platform.OS === 'web') return { status: 'unsupported' as const };
  const version = ++registrationVersion;
  try {
    await ensureAndroidChannel();
    const permission = await getPermissionStatus();
    if (version !== registrationVersion) return { status: 'cancelled' as const };
    if (permission !== 'granted') {
      if (currentExpoPushToken || lastSyncedSession !== authToken) await unregisterPushNotifications(authToken, true);
      return { status: 'denied' as const };
    }

    const easProjectId = projectId();
    if (!easProjectId) return { status: 'missing-project-id' as const };

    const expoPushToken = (await Notifications.getExpoPushTokenAsync({ projectId: easProjectId })).data;
    const deviceId = await getInstallId();
    if (version !== registrationVersion) return { status: 'cancelled' as const };
    await syncInOrder(version, async () => {
      if (currentExpoPushToken === expoPushToken && lastSyncedSession === authToken) return;
      lastSyncedSession = null;
      await api.registerPushToken(authToken, {
        expoPushToken,
        deviceId,
        platform: Platform.OS === 'ios' ? 'ios' : 'android',
      });
      currentExpoPushToken = expoPushToken;
      lastSyncedSession = authToken;
    });
    if (version !== registrationVersion) return { status: 'cancelled' as const };
    return { status: 'registered' as const };
  } catch {
    logError('Push registration failed', { area: 'push-register' });
    return { status: 'error' as const };
  }
}

export async function unregisterPushNotifications(authToken: string, denied = false) {
  if (Platform.OS === 'web') return { status: 'unsupported' as const };
  const version = ++registrationVersion;
  lastSyncedSession = null;
  try {
    const deviceId = await getInstallId();
    if (version !== registrationVersion) return { status: 'cancelled' as const };
    await syncInOrder(version, async () => {
      lastSyncedSession = null;
      await api.unregisterPushToken(authToken, {
        expoPushToken: currentExpoPushToken || undefined,
        deviceId,
      });
      currentExpoPushToken = null;
      lastSyncedSession = denied ? authToken : null;
    });
    if (version !== registrationVersion) return { status: 'cancelled' as const };
    return { status: 'unregistered' as const };
  } catch {
    logError('Push removal failed', { area: 'push-unregister' });
    return { status: 'error' as const };
  }
}
