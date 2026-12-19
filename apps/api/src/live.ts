import type { FastifyInstance } from 'fastify';
import { Server } from 'socket.io';
import { SESSION_COOKIE, verifySessionToken } from './auth.js';
import { bus, type LogEvent } from './events.js';
import { listJobs } from './services/jobs.js';
import { listWorkers } from './services/workers.js';

// Live channel for the admin UI (socket.io). Read-only: the client receives
// an overview of workers and jobs and, on request, the log of a selected job. Changes go through REST.

const DEBOUNCE_MS = 250;
// Worker status (online/offline) depends on time, so the overview is also sent without an event.
const REFRESH_MS = 5000;
const ADMIN_ROOM = 'admin';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cookieValue(header: string | undefined, name: string): string | null {
	for (const part of (header ?? '').split(';')) {
		const [key, ...rest] = part.trim().split('=');
		if (key === name) return decodeURIComponent(rest.join('='));
	}
	return null;
}

export async function liveSnapshot() {
	const [workers, running, queued, recent] = await Promise.all([
		listWorkers(),
		listJobs({ status: 'running', limit: 200 }),
		listJobs({ status: 'queued', limit: 200 }),
		listJobs({ status: 'finished', limit: 50 }),
	]);
	// The queue is oldest first (that one is next), the rest newest first.
	return { workers, running, queued: queued.reverse(), recent };
}

export function attachLive(app: FastifyInstance): Server {
	const io = new Server(app.server, { path: '/socket.io', serveClient: false });

	io.use((socket, next) => {
		const token = cookieValue(socket.handshake.headers.cookie, SESSION_COOKIE);
		if (token && verifySessionToken(token)) next();
		else next(new Error('unauthorized'));
	});

	const hasClients = () => (io.sockets.adapter.rooms.get(ADMIN_ROOM)?.size ?? 0) > 0;

	async function broadcast(): Promise<void> {
		if (!hasClients()) return;
		try {
			io.to(ADMIN_ROOM).emit('snapshot', await liveSnapshot());
		} catch (err) {
			app.log.error(err, 'failed to build the live overview');
		}
	}

	let pending: NodeJS.Timeout | null = null;
	const onChanged = () => {
		pending ??= setTimeout(() => {
			pending = null;
			void broadcast();
		}, DEBOUNCE_MS);
	};
	const onLog = (event: LogEvent) => {
		io.to(`job:${event.jobId}`).emit('log', event);
	};
	bus.on('changed', onChanged);
	bus.on('log', onLog);
	const refresh = setInterval(() => void broadcast(), REFRESH_MS);

	io.on('connection', (socket) => {
		void socket.join(ADMIN_ROOM);
		void liveSnapshot()
			.then((snapshot) => socket.emit('snapshot', snapshot))
			.catch((err: unknown) => app.log.error(err));

		socket.on('log:subscribe', (jobId: unknown) => {
			if (typeof jobId === 'string' && UUID.test(jobId)) void socket.join(`job:${jobId}`);
		});
		socket.on('log:unsubscribe', (jobId: unknown) => {
			if (typeof jobId === 'string') void socket.leave(`job:${jobId}`);
		});
	});

	// Fastify closes the HTTP server; here we only disconnect the clients and stop the timers.
	app.addHook('preClose', async () => {
		clearInterval(refresh);
		if (pending) clearTimeout(pending);
		bus.off('changed', onChanged);
		bus.off('log', onLog);
		io.disconnectSockets(true);
	});

	return io;
}
