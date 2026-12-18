import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.onewifi.manager',
  appName: 'OneWiFi',
  // Only the dashboard assets, never extracted agents or their databases.
  webDir: '.web-bundle',
  server: {
    androidScheme: 'http',
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
    backgroundColor: '#050507',
  },
};

export default config;
