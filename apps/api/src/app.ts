import { STATUS_CODES } from 'node:http';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { Type } from 'typebox';
import { SESSION_COOKIE, currentAdmin } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { HttpError } from './errors.js';
import { attachLive } from './live.js';
import { adminRoutes } from './routes/admin.js';
import { adminCatalogRoutes } from './routes/adminCatalog.js';
import { adminStatsRoutes } from './routes/adminStats.js';
import { adminStorageRoutes } from './routes/adminStorage.js';
import { adminUsersRoutes } from './routes/adminUsers.js';
import { publicRoutes } from './routes/public.js';
import { workerRoutes } from './routes/worker.js';

export async function buildApp(): Promise<FastifyInstance> {
	const app = Fastify({
		logger: true,
		// The API is reachable only through Caddy, so the X-Forwarded-* headers can be trusted
		// (needed for the per-IP limit).
		trustProxy: true,
	});

	app.setErrorHandler((err: FastifyError | HttpError, request, reply) => {
		const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
		if (statusCode >= 500) request.log.error(err);
		if (err instanceof HttpError) reply.headers(err.headers);
		return reply.code(statusCode).send({
			statusCode,
			error: STATUS_CODES[statusCode] ?? 'Error',
			// Details of internal errors belong in the log, not in the client response.
			message: statusCode >= 500 ? 'Internal server error' : err.message,
		});
	});

	await app.register(cookie);

	await app.register(swagger, {
		openapi: {
			info: {
				title: 'INAV Cloud Build API',
				version: '0.1.0',
			},
			servers: [{ url: '/' }],
			tags: [
				{ name: 'releases', description: 'What can be built' },
				{ name: 'jobs', description: 'Requesting a build and its status' },
				{ name: 'admin', description: 'Administration (requires sign in)' },
				{ name: 'worker', description: 'Build worker protocol (worker token)' },
				{ name: 'system' },
			],
			components: {
				securitySchemes: {
					cookieAuth: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE },
					basicAuth: { type: 'http', scheme: 'basic' },
					workerToken: { type: 'http', scheme: 'bearer' },
				},
			},
		},
	});
	// The API docs (the UI and the OpenAPI spec) are only for a signed-in admin.
	// A browser that is not signed in is sent to the admin sign-in page.
	await app.register(swaggerUi, {
		routePrefix: '/api/docs',
		uiHooks: {
			preHandler: async (request, reply) => {
				if (await currentAdmin(request)) return;
				if (request.method === 'GET' && request.headers.accept?.includes('text/html')) {
					return reply.redirect('/admin/', 302);
				}
				throw new HttpError(401, 'Sign in required');
			},
		},
	});

	app.get(
		'/api/health',
		{
			schema: {
				summary: 'API and database status',
				tags: ['system'],
				response: {
					200: Type.Object({ status: Type.Literal('ok'), env: Type.String() }),
					503: Type.Object({ status: Type.Literal('error'), error: Type.String() }),
				},
			},
		},
		async (_request, reply) => {
			try {
				await pool.query('SELECT 1');
				return { status: 'ok', env: config.env };
			} catch (err) {
				app.log.error(err, 'health: database is not responding');
				return reply.code(503).send({ status: 'error', error: 'database unavailable' });
			}
		},
	);

	await app.register(publicRoutes);
	await app.register(adminRoutes);
	await app.register(adminCatalogRoutes);
	await app.register(adminStorageRoutes);
	await app.register(adminStatsRoutes);
	await app.register(adminUsersRoutes);
	await app.register(workerRoutes);

	attachLive(app);

	return app;
}
