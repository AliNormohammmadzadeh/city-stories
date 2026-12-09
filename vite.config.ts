import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';

// Phones only allow GPS and compass access over HTTPS, so the dev server
// uses a self-signed certificate. Open https://<your-computer-ip>:5173 on
// the phone and accept the certificate warning once.
export default defineConfig({
  base: './', // relative paths so the build works from any folder or host
  plugins: [basicSsl()],
  server: {
    host: true,
    // The story server (npm run server) holds the API keys; the app talks to it through /api.
    proxy: { '/api': 'http://localhost:8787' },
  },
  preview: { proxy: { '/api': 'http://localhost:8787' } },
  build: {
    // Older Android WebViews (Chrome 80+) still get modern syntax lowered.
    target: ['es2020', 'chrome80', 'safari15'],
    rollupOptions: { input: { main: 'index.html', playground: 'playground.html' } },
  },
});
