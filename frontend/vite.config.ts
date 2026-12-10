import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Forward /api calls to the backend, so the browser talks to one origin (no CORS setup).
    proxy: { '/api': 'http://localhost:3000' },
  },
});
