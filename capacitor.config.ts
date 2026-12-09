import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.citystories.walk',
  appName: 'City Stories',
  webDir: 'dist',
  // Capacitor logs every plugin event in debug builds. With sensors streaming at
  // 10–50 Hz that floods the console and slows the app, so keep it off.
  loggingBehavior: 'none',
  server: {
    androidScheme: 'https',
    // MVP testing: lets the app reach a story server on your laptop over plain http
    // (e.g. http://192.168.1.20:8787). Use an https server for real field tests.
    cleartext: true,
  },
  android: {
    allowMixedContent: true,
  },
};

export default config;
