import type { FastifyPluginAsyncTypebox, TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type, type TSchema } from 'typebox';
import {
	SESSION_COOKIE,
	authenticate,
	clearLoginFailures,
	createSessionToken,
	currentAdmin,
	loginLockedSeconds,
	recordLoginFailure,
	requireAdmin,
	revokeSessionToken,
} from '../auth.js';
import { config } from '../config.js';
import { pool, transaction } from '../db.js';
import { ErrorSchema, HttpError } from '../errors.js';
import { CatalogSchema, ImportSummarySchema, exportCatalog, importCatalog } from '../services/importer.js';
import { purgeCache, runCleanup, storageStats } from '../services/cleanup.js';
import { recordLogin } from '../services/users.js';
import { cancelJob, createWorker, deleteWorker, getImageLog, listWorkers, updateWorker } from '../services/workers.js';
import { notifyChanged } from '../events.js';
import { SettingsSchema, getSettings, saveSettings } from '../settings.js';
import { JobSchema } from './public.js';

const UserSchema = Type.Object({ user: Type.String() });
const SECURITY: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { basicAuth: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const IdParams = Type.Object({ id: Type.String({ pattern: '^[0-9]+$' }) });

const WorkerSchema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	status: Type.Union([Type.Literal('new'), Type.Literal('online'), Type.Literal('busy'), Type.Literal('offline')], {
		description: 'new = has not connected yet',
	}),
	paused: Type.Boolean(),
	priority: Type.Integer({ description: 'A free worker with a higher priority gets jobs first' }),
	accepting: Type.Boolean({ description: 'false = the worker itself is not taking jobs (the reason is in note)' }),
	note: Nullable(Type.String()),
	hostname: Nullable(Type.String()),
	version: Nullable(Type.String()),
	runtime: Nullable(Type.String()),
	capacity: Type.Integer(),
	runningJobs: Type.Array(Type.String()),
	ip: Nullable(Type.String()),
	system: Nullable(Type.Record(Type.String(), Type.Unknown())),
	registeredAt: Nullable(Type.String({ format: 'date-time' })),
	lastSeenAt: Nullable(Type.String({ format: 'date-time' })),
	createdAt: Type.String({ format: 'date-time' }),
});

export const AdminJobSchema = Type.Intersect([
	JobSchema,
	Type.Object({
		worker: Nullable(Type.String()),
		attempts: Type.Integer(),
		cancelRequested: Type.Boolean(),
		requestedBy: Type.Array(Type.String(), { description: 'IP addresses (IPv6 as /64) that requested the job' }),
	}),
]);

export const adminRoutes: FastifyPluginAsyncTypebox = async (app) => {
	// --- Sign in (unprotected) ----------------------------------------------

	app.post(
		'/api/admin/login',
		{
			schema: {
				summary: 'Sign in to the admin UI',
				tags: ['admin'],
				body: Type.Object({ user: Type.String(), password: Type.String() }),
				response: { 200: UserSchema, 401: ErrorSchema, 429: ErrorSchema },
			},
		},
		async (request, reply) => {
			const locked = loginLockedSeconds(request.ip);
			if (locked > 0) {
				throw new HttpError(429, 'Too many failed attempts, try again later', {
					'retry-after': String(locked),
				});
			}
			const { user, password } = request.body;
			const result = await authenticate(user, password);
			await recordLogin({
				username: result.ok ? result.user : user,
				ip: request.ip,
				userAgent: request.headers['user-agent'],
				failure: result.ok ? null : result.reason,
			});
			if (!result.ok) {
				recordLoginFailure(request.ip);
				// Said only to someone who knows the password.
				if (result.reason === 'expired') throw new HttpError(401, 'This account has expired');
				throw new HttpError(401, 'Wrong user name or password');
			}
			clearLoginFailures(request.ip);
			reply.setCookie(SESSION_COOKIE, createSessionToken(result.user, result.key), {
				path: '/',
				httpOnly: true,
				sameSite: 'strict',
				secure: request.protocol === 'https',
				maxAge: config.admin.sessionHours * 3600,
			});
			return { user: result.user };
		},
	);

	app.post(
		'/api/admin/logout',
		{
			schema: {
				summary: 'Sign out',
				tags: ['admin'],
				response: { 204: Type.Null() },
			},
		},
		async (request, reply) => {
			const token = request.cookies[SESSION_COOKIE];
			if (token) revokeSessionToken(token);
			reply.clearCookie(SESSION_COOKIE, { path: '/' });
			return reply.code(204).send(null);
		},
	);

	app.get(
		'/api/admin/me',
		{
			schema: {
				summary: 'Who is signed in',
				tags: ['admin'],
				security: SECURITY,
				response: { 200: UserSchema, 401: ErrorSchema },
			},
		},
		async (request) => {
			const user = await currentAdmin(request);
			if (!user) throw new HttpError(401, 'Sign in required');
			return { user };
		},
	);

	// --- Protected part -----------------------------------------------------

	await app.register(async (guarded) => {
		guarded.addHook('preHandler', requireAdmin);
		const secured = guarded.withTypeProvider<TypeBoxTypeProvider>();

		secured.get(
			'/api/admin/settings',
			{
				schema: {
					summary: 'Operational settings',
					tags: ['admin'],
					security: SECURITY,
					response: { 200: SettingsSchema, 401: ErrorSchema },
				},
			},
			async () => getSettings(),
		);

		secured.put(
			'/api/admin/settings',
			{
				schema: {
					summary: 'Save operational settings',
					tags: ['admin'],
					security: SECURITY,
					body: SettingsSchema,
					response: { 200: SettingsSchema, 400: ErrorSchema, 401: ErrorSchema },
				},
			},
			async (request) => {
				await transaction((db) => saveSettings(db, request.body));
				return getSettings();
			},
		);

		secured.get(
			'/api/admin/catalog',
			{
				schema: {
					summary: 'Export the catalog (releases with their groups, tags and targets) as JSON',
					tags: ['admin'],
					security: SECURITY,
					response: { 200: CatalogSchema, 401: ErrorSchema },
				},
			},
			async () => exportCatalog(pool),
		);

		secured.post(
			'/api/admin/catalog/import',
			{
				bodyLimit: 20 * 1024 * 1024,
				schema: {
					summary: 'Import the catalog from JSON',
					description:
						'A release listed in the file is replaced as a whole (its groups, tags and targets), ' +
						'other releases stay unchanged. On error nothing is saved.',
					tags: ['admin'],
					security: SECURITY,
					body: CatalogSchema,
					response: { 200: ImportSummarySchema, 400: ErrorSchema, 401: ErrorSchema },
				},
			},
			async (request) => transaction((db) => importCatalog(db, request.body)),
		);

		// --- Storage maintenance --------------------------------------------

		const CleanupResultSchema = Type.Object({
			artifacts: Type.Integer({ description: 'Deleted hex files' }),
			logs: Type.Integer({ description: 'Deleted logs' }),
			jobs: Type.Integer({ description: 'Deleted old jobs' }),
			orphans: Type.Integer({ description: 'Deleted storage files with no record in the DB' }),
			errors: Type.Integer({ description: 'Files that could not be deleted' }),
		});

		secured.get(
			'/api/admin/maintenance',
			{
				schema: {
					summary: 'Status of the storage and of the last cleanup',
					tags: ['admin'],
					security: SECURITY,
					response: {
						200: Type.Object({
							artifacts: Type.Integer(),
							artifactBytes: Type.Integer(),
							logs: Type.Integer(),
							jobs: Type.Integer(),
							disk: Nullable(
								Type.Object(
									{ totalBytes: Type.Integer(), freeBytes: Type.Integer() },
									{ description: 'Disk of the machine the API runs on' },
								),
							),
							lastCleanup: Nullable(
								Type.Object({
									at: Type.String({ format: 'date-time' }),
									result: Nullable(CleanupResultSchema),
									error: Nullable(Type.String()),
								}),
							),
						}),
						401: ErrorSchema,
					},
				},
			},
			async () => storageStats(),
		);

		secured.post(
			'/api/admin/maintenance/cleanup',
			{
				schema: {
					summary: 'Run cleanup now',
					description: 'Deletes expired hex files, old logs, old job history and storage files with no record in the DB. Otherwise it runs on its own every few minutes.',
					tags: ['admin'],
					security: SECURITY,
					response: { 200: CleanupResultSchema, 401: ErrorSchema, 409: ErrorSchema },
				},
			},
			async () => {
				const result = await runCleanup({ sweepOrphans: true });
				if (!result) throw new HttpError(409, 'Cleanup is running right now, try again in a moment');
				notifyChanged();
				return result;
			},
		);

		secured.post(
			'/api/admin/maintenance/purge-cache',
			{
				schema: {
					summary: 'Purge the hex file cache',
					description: 'Deletes all finished hex files; subsequent requests are built again. Useful after the build environment changes.',
					tags: ['admin'],
					security: SECURITY,
					response: { 200: CleanupResultSchema, 401: ErrorSchema, 409: ErrorSchema },
				},
			},
			async () => {
				const result = await purgeCache();
				if (!result) throw new HttpError(409, 'Cleanup is running right now, try again in a moment');
				notifyChanged();
				return result;
			},
		);

		// --- Workers --------------------------------------------------------

		secured.get(
			'/api/admin/workers',
			{
				schema: {
					summary: 'Build workers and their status',
					tags: ['admin'],
					security: SECURITY,
					response: { 200: Type.Array(WorkerSchema), 401: ErrorSchema },
				},
			},
			async () => listWorkers(),
		);

		secured.post(
			'/api/admin/workers',
			{
				schema: {
					summary: 'Add a worker',
					description: 'Returns a token that is never shown again. It belongs in the worker .env as WORKER_TOKEN.',
					tags: ['admin'],
					security: SECURITY,
					body: Type.Object({ name: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' }) }),
					response: {
						201: Type.Object({ id: Type.String(), name: Type.String(), token: Type.String() }),
						401: ErrorSchema,
						409: ErrorSchema,
					},
				},
			},
			async (request, reply) => {
				const worker = await createWorker(request.body.name);
				notifyChanged();
				return reply.code(201).send(worker);
			},
		);

		secured.patch(
			'/api/admin/workers/:id',
			{
				schema: {
					summary: 'Pause or resume a worker, set its priority',
					description:
						'A paused worker finishes its running builds and takes no more. A free worker with a higher priority gets jobs first; workers of the same priority share the load.',
					tags: ['admin'],
					security: SECURITY,
					params: IdParams,
					body: Type.Object(
						{
							paused: Type.Optional(Type.Boolean()),
							priority: Type.Optional(Type.Integer({ minimum: -1000, maximum: 1000 })),
						},
						{ minProperties: 1 },
					),
					response: { 204: Type.Null(), 401: ErrorSchema, 404: ErrorSchema },
				},
			},
			async (request, reply) => {
				if (!(await updateWorker(request.params.id, request.body))) {
					throw new HttpError(404, 'Worker does not exist');
				}
				notifyChanged();
				return reply.code(204).send(null);
			},
		);

		secured.delete(
			'/api/admin/workers/:id',
			{
				schema: {
					summary: 'Remove a worker and invalidate its token',
					description: 'Its running jobs return to the queue.',
					tags: ['admin'],
					security: SECURITY,
					params: IdParams,
					response: { 204: Type.Null(), 401: ErrorSchema, 404: ErrorSchema },
				},
			},
			async (request, reply) => {
				if (!(await deleteWorker(request.params.id))) throw new HttpError(404, 'Worker does not exist');
				notifyChanged();
				return reply.code(204).send(null);
			},
		);

		secured.get(
			'/api/admin/workers/:id/image-log',
			{
				schema: {
					summary: 'Last build image preparation log of a worker',
					description:
						'Output of the build image the worker prepared outside a job. Further chunks arrive live over socket.io ' +
						'(chunks with a number greater than lastSeq; the chunk number 1 starts a new log).',
					tags: ['admin'],
					security: SECURITY,
					params: IdParams,
					response: {
						200: Type.Object({
							text: Type.String(),
							lastSeq: Type.Integer(),
							startedAt: Nullable(Type.String({ format: 'date-time' })),
							updatedAt: Nullable(Type.String({ format: 'date-time' })),
						}),
						401: ErrorSchema,
					},
				},
			},
			async (request) => getImageLog(request.params.id),
		);

		// --- Jobs -----------------------------------------------------------

		secured.post(
			'/api/admin/jobs/:id/cancel',
			{
				schema: {
					summary: 'Cancel a job',
					description: 'A queued job is canceled immediately, a running one by the next worker heartbeat.',
					tags: ['admin'],
					security: SECURITY,
					params: Type.Object({ id: Type.String({ format: 'uuid' }) }),
					response: {
						200: Type.Object({
							outcome: Type.Union([Type.Literal('canceled'), Type.Literal('requested'), Type.Literal('finished')], {
								description: 'requested = the instruction is waiting for the worker; finished = the job already ended on its own',
							}),
						}),
						401: ErrorSchema,
						404: ErrorSchema,
					},
				},
			},
			async (request) => {
				const outcome = await cancelJob(request.params.id);
				if (outcome === 'missing') throw new HttpError(404, 'Job does not exist');
				notifyChanged();
				return { outcome };
			},
		);
	});
};
