import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import type { FastifyRequest } from 'fastify';
import { Type } from 'typebox';
import { ErrorSchema, HttpError } from '../errors.js';
import { notifyChanged, notifyLog } from '../events.js';
import {
	appendLog,
	authenticateWorker,
	claimJob,
	completeJob,
	heartbeat,
	registerWorker,
	releaseJob,
	uploadUrls,
	type WorkerRow,
} from '../services/workers.js';

// Protocol between the API and a build worker. The worker always connects on its own (outbound
// connection) and receives instructions in the responses.

const SECURITY: Array<Record<string, string[]>> = [{ workerToken: [] }];
const JobParams = Type.Object({ id: Type.String({ format: 'uuid' }) });
const Ok = Type.Object({ ok: Type.Literal(true) });

const RuntimeConfig = Type.Object({ heartbeatSeconds: Type.Integer() });

const ClaimedJobSchema = Type.Object({
	id: Type.String({ format: 'uuid' }),
	build: Type.String(),
	target: Type.String(),
	tags: Type.Array(Type.String()),
	repoUrl: Type.String(),
	commit: Type.String(),
	attempt: Type.Integer(),
	limits: Type.Object({
		buildTimeoutSeconds: Type.Integer(),
		silenceTimeoutSeconds: Type.Integer(),
		prepareTimeoutSeconds: Type.Integer(),
		maxLogBytes: Type.Integer(),
	}),
});

const workers = new WeakMap<FastifyRequest, WorkerRow>();

function workerOf(request: FastifyRequest): WorkerRow {
	const worker = workers.get(request);
	if (!worker) throw new HttpError(401, 'Invalid worker token');
	return worker;
}

export const workerRoutes: FastifyPluginAsyncTypebox = async (app) => {
	app.addHook('preHandler', async (request) => {
		const header = request.headers.authorization;
		const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
		const worker = token ? await authenticateWorker(token) : null;
		if (!worker) throw new HttpError(401, 'Invalid worker token');
		workers.set(request, worker);
	});

	app.post(
		'/api/worker/register',
		{
			schema: {
				summary: 'Worker registration on startup',
				tags: ['worker'],
				security: SECURITY,
				body: Type.Object({
					hostname: Type.String({ maxLength: 200 }),
					version: Type.String({ maxLength: 50 }),
					runtime: Type.String({ maxLength: 50, description: 'Docker runtime used for builds (runc, runsc, …)' }),
					capacity: Type.Integer({ minimum: 1, maximum: 64, description: 'Number of concurrent builds' }),
				}),
				response: {
					200: Type.Object({ workerId: Type.String(), name: Type.String(), config: RuntimeConfig }),
					401: ErrorSchema,
				},
			},
		},
		async (request) => {
			const result = await registerWorker(workerOf(request), request.body, request.ip);
			notifyChanged();
			return result;
		},
	);

	app.post(
		'/api/worker/heartbeat',
		{
			schema: {
				summary: 'Periodic worker heartbeat',
				description: 'Sent even when idle. The response carries instructions: pausing and jobs to stop.',
				tags: ['worker'],
				security: SECURITY,
				body: Type.Object({
					accepting: Type.Boolean({ description: 'false = the worker itself is not taking jobs (e.g. disk full)' }),
					note: Type.Optional(Type.String({ maxLength: 500 })),
					system: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: 'Machine load' })),
					jobs: Type.Array(
						Type.Object({
							id: Type.String({ format: 'uuid' }),
							progress: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
							stage: Type.Optional(Type.String({ maxLength: 50 })),
						}),
						{ maxItems: 64 },
					),
				}),
				response: {
					200: Type.Object({
						paused: Type.Boolean(),
						stop: Type.Array(
							Type.Object({
								id: Type.String(),
								reason: Type.Union([Type.Literal('canceled'), Type.Literal('lost')]),
							}),
						),
						config: RuntimeConfig,
					}),
					401: ErrorSchema,
				},
			},
		},
		async (request) => {
			const result = await heartbeat(workerOf(request), request.body, request.ip);
			notifyChanged();
			return result;
		},
	);

	app.post(
		'/api/worker/claim',
		{
			schema: {
				summary: 'Claim the next job from the queue',
				tags: ['worker'],
				security: SECURITY,
				response: {
					200: ClaimedJobSchema,
					204: Type.Null({ description: 'The queue is empty, or the worker is paused or at full capacity' }),
					401: ErrorSchema,
				},
			},
		},
		async (request, reply) => {
			const job = await claimJob(workerOf(request));
			if (!job) return reply.code(204).send(null);
			notifyChanged();
			return job;
		},
	);

	app.post(
		'/api/worker/jobs/:id/log',
		{
			bodyLimit: 2 * 1024 * 1024,
			schema: {
				summary: 'Build log chunk',
				tags: ['worker'],
				security: SECURITY,
				params: JobParams,
				body: Type.Object({
					seq: Type.Integer({ minimum: 1, description: 'Chunk sequence number, starting at 1' }),
					text: Type.String(),
					progress: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
					stage: Type.Optional(Type.String({ maxLength: 50 })),
				}),
				response: { 200: Ok, 401: ErrorSchema, 409: ErrorSchema },
			},
		},
		async (request) => {
			await appendLog(workerOf(request), request.params.id, request.body);
			notifyLog({ jobId: request.params.id, seq: request.body.seq, text: request.body.text });
			notifyChanged();
			return { ok: true as const };
		},
	);

	app.post(
		'/api/worker/jobs/:id/uploads',
		{
			schema: {
				summary: 'Links for uploading the hex and the log to storage',
				tags: ['worker'],
				security: SECURITY,
				params: JobParams,
				response: {
					200: Type.Object({ hexUrl: Type.String(), logUrl: Type.String() }),
					401: ErrorSchema,
					409: ErrorSchema,
				},
			},
		},
		async (request) => uploadUrls(workerOf(request), request.params.id),
	);

	app.post(
		'/api/worker/jobs/:id/complete',
		{
			schema: {
				summary: 'Job completion',
				tags: ['worker'],
				security: SECURITY,
				params: JobParams,
				body: Type.Object({
					result: Type.Union([
						Type.Literal('ok'),
						Type.Literal('failed'),
						Type.Literal('timeout'),
						Type.Literal('canceled'),
					]),
					error: Type.Optional(Type.String()),
					hex: Type.Optional(
						Type.Object({
							filename: Type.String({ maxLength: 200 }),
							sizeBytes: Type.Integer({ minimum: 1 }),
							sha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
						}),
					),
					logUploaded: Type.Boolean(),
				}),
				response: { 200: Ok, 400: ErrorSchema, 401: ErrorSchema, 409: ErrorSchema },
			},
		},
		async (request) => {
			await completeJob(workerOf(request), request.params.id, request.body);
			notifyChanged();
			return { ok: true as const };
		},
	);

	app.post(
		'/api/worker/jobs/:id/release',
		{
			schema: {
				summary: 'Return a job to the queue (the worker is shutting down)',
				tags: ['worker'],
				security: SECURITY,
				params: JobParams,
				response: { 200: Ok, 401: ErrorSchema, 409: ErrorSchema },
			},
		},
		async (request) => {
			await releaseJob(workerOf(request), request.params.id);
			notifyChanged();
			return { ok: true as const };
		},
	);
};
