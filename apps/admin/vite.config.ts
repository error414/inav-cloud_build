import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The admin runs under /admin/ behind Caddy. In dev it is served by Vite (with HMR),
// in production it is built into static files.
export default defineConfig({
	base: '/admin/',
	plugins: [react()],
	// All dependencies are pre-bundled at once on startup. When Vite discovers them
	// one by one, each round gets a different version and two copies of React can end up in the browser.
	optimizeDeps: {
		include: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom/client', 'react-router-dom', 'socket.io-client'],
	},
	server: {
		host: true,
		port: 5173,
		strictPort: true,
		allowedHosts: true,
	},
});
