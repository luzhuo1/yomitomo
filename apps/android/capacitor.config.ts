import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'app.yomitomo.android',
  appName: 'Yomitomo',
  webDir: 'dist',
  android: { allowMixedContent: false }
};
export default config;
