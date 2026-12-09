import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.citystories.walk',
  appName: 'City Stories',
  webDir: 'dist',
  server: {
    // The app loads its own files. Set CITY_STORIES_API to your story server for AI stories in the app.
    androidScheme: 'https',
  },
};

export default config;
