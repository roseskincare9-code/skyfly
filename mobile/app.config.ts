// Skyfly mobile app configuration. One codebase builds:
//   - the official "Skyfly" app (default), for every Skyfly user;
//   - later, a premium branded app for ONE business, built under that business's own developer accounts
//     (see docs/mobile-white-label.md): set SKYFLY_APP_VARIANT=branded and the BRAND_* values below.
// Nothing secret belongs here: this file ships inside the app.
import type { ExpoConfig } from 'expo/config';

const branded = process.env.SKYFLY_APP_VARIANT === 'branded';
const name = branded ? process.env.BRAND_APP_NAME ?? 'Business' : 'Skyfly';
const appId = branded ? process.env.BRAND_APP_ID ?? 'com.example.business' : 'com.getskyfly.app';

const config: ExpoConfig = {
  name,
  slug: branded ? process.env.BRAND_SLUG ?? 'skyfly-branded' : 'skyfly',
  scheme: branded ? process.env.BRAND_SCHEME ?? 'skyflybrand' : 'skyfly',
  version: '1.0.0',
  orientation: 'portrait',
  icon: branded ? process.env.BRAND_ICON ?? './assets/icon.png' : './assets/icon.png',
  userInterfaceStyle: 'light',
  ios: {
    bundleIdentifier: appId,
    supportsTablet: false,
    buildNumber: '1',
    config: { usesNonExemptEncryption: false },
    infoPlist: { NSFaceIDUsageDescription: 'Unlock Skyfly with Face ID.' },
  },
  android: {
    package: appId,
    versionCode: 1,
    adaptiveIcon: {
      backgroundColor: '#4338ca',
      foregroundImage: './assets/android-icon-foreground.png',
      backgroundImage: './assets/android-icon-background.png',
      monochromeImage: './assets/android-icon-monochrome.png',
    },
    permissions: ['android.permission.USE_BIOMETRIC', 'android.permission.POST_NOTIFICATIONS'],
    blockedPermissions: ['android.permission.READ_EXTERNAL_STORAGE', 'android.permission.WRITE_EXTERNAL_STORAGE', 'android.permission.SYSTEM_ALERT_WINDOW'],
  },
  plugins: ['expo-router', 'expo-secure-store', 'expo-local-authentication', ['expo-notifications', { color: '#4f46e5' }],
    ['expo-splash-screen', { image: './assets/splash-icon.png', imageWidth: 200, resizeMode: 'contain', backgroundColor: branded ? process.env.BRAND_COLOR ?? '#4f46e5' : '#ffffff' }]],
  experiments: { typedRoutes: false },
  extra: {
    apiBase: process.env.SKYFLY_API_BASE ?? 'https://getskyfly.com',
    // A branded app is locked to one business: the server still checks membership on every request.
    lockedBusinessId: branded ? Number(process.env.BRAND_BUSINESS_ID) || null : null,
    eas: { projectId: process.env.EAS_PROJECT_ID },
  },
};
export default config;
