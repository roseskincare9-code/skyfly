// Push notifications: asks permission once signed in, then gives the server this phone's Expo push token
// (stored against this device's sign-in only). Skyfly decides what to send; notification text never includes
// customer names or phone numbers. Does nothing in a simulator or when permission is refused.
import { useEffect } from 'react';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { useSession } from './session';

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: true }),
});

export function usePushRegistration() {
  const { api, me } = useSession();
  useEffect(() => {
    if (!me || !Device.isDevice) return;
    (async () => {
      if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('default', { name: 'Skyfly', importance: Notifications.AndroidImportance.DEFAULT });
      let { status } = await Notifications.getPermissionsAsync();
      if (status !== 'granted') ({ status } = await Notifications.requestPermissionsAsync());
      if (status !== 'granted') return;
      const projectId = (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId;
      if (!projectId) return; // needs the Expo project (EAS) to be set up
      const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
      await api.setPushToken(data);
    })().catch(() => { /* push is optional: the app works without it */ });
  }, [api, me]);
}
