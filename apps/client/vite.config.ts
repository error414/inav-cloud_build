import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The public client runs at the root URL behind Caddy. In dev it is served by Vite (with HMR),
// in production it is built into static files. It calls the API via /api on the same origin.
export default defineConfig({
	plugins: [react()],
	// All dependencies are pre-bundled at once on startup (see apps/admin/vite.config.ts).
	optimizeDeps: {
		include: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom/client', 'react-router-dom'],
	},
	server: {
		host: true,
		port: 5174,
		strictPort: true,
		allowedHosts: true,
	},
});
