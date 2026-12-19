import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type TSchema } from 'typebox';
import { requireAdmin } from '../auth.js';
import { ErrorSchema, HttpError } from '../errors.js';
import { notifyChanged } from '../events.js';
import { presignDownload } from '../s3.js';
import { countJobs, listJobs } from '../services/jobs.js';
import {
	deleteArtifact,
	deleteJob,
	deleteJobs,
	getArtifactDownload,
	listArtifacts,
} from '../services/storageAdmin.js';
import { AdminJobSchema } from './admin.js';

const SECURITY: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { basicAuth: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const IdParams = Type.Object({ id: Type.String({ pattern: '^[0-9]+$' }) });
const JobParams = Type.Object({ id: Type.String({ format: 'uuid' }) });
const Paging = {
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 50 })),
	offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
};

const ArtifactSchema = Type.Object({
	id: Type.String(),
	release: Nullable(Type.String({ description: 'null when the release has been deleted' })),
	target: Type.String(),
	tags: Type.Array(Type.String()),
	filename: Type.String(),
	sizeBytes: Type.Integer(),
	sha256: Type.String(),
	createdAt: Type.String({ format: 'date-time' }),
	expiresAt: Type.String({ format: 'date-time' }),
	expired: Type.Boolean({ description: 'Past its expiry, waiting for the next cleanup' }),
	jobs: Type.Integer({ description: 'Number of jobs that point to this file' }),
	downloadUrl: Type.String(),
});

/** Job history and hex files for the admin UI: lists with filters, and manual deletion. */
export const adminStorageRoutes: FastifyPluginAsyncTypebox = async (app) => {
	app.addHook('preHandler', requireAdmin);

	app.get(
		'/api/admin/jobs',
		{
			schema: {
				summary: 'List of jobs with filters, newest first',
				tags: ['admin'],
				security: SECURITY,
				querystring: Type.Object({
					status: Type.Optional(
						Type.Union([Type.Literal('queued'), Type.Literal('running'), Type.Literal('finished')]),
					),
					result: Type.Optional(
						Type.Union([
							Type.Literal('ok'),
							Type.Literal('failed'),
							Type.Literal('timeout'),
							Type.Literal('worker_lost'),
							Type.Literal('canceled'),
							Type.Literal('expired'),
						]),
					),
					release: Type.Optional(Type.String({ description: 'Exact release name' })),
					target: Type.Optional(Type.String({ description: 'Part of the target name' })),
					search: Type.Optional(
						Type.String({ description: 'Start of the job id, or part of the IP address that requested it' }),
					),
					...Paging,
				}),
				response: {
					200: Type.Object({ items: Type.Array(AdminJobSchema), total: Type.Integer() }),
					401: ErrorSchema,
				},
			},
		},
		async (request) => {
			const { limit = 50, offset = 0, ...filter } = request.query;
			const [items, total] = await Promise.all([listJobs({ ...filter, limit, offset }), countJobs(filter)]);
			return { items, total };
		},
	);

	app.delete(
		'/api/admin/jobs/:id',
		{
			schema: {
				summary: 'Delete a finished job with its hex file and log',
				description:
					'The hex file is shared by all jobs with the same release, target and tags; those jobs stay but lose the file. ' +
					'A queued or running job has to be canceled first.',
				tags: ['admin'],
				security: SECURITY,
				params: JobParams,
				response: { 204: Type.Null(), 401: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema },
			},
		},
		async (request, reply) => {
			const outcome = await deleteJob(request.params.id);
			if (outcome === 'missing') throw new HttpError(404, 'Job does not exist');
			if (outcome === 'active') throw new HttpError(409, 'The job has not finished yet; cancel it first');
			notifyChanged();
			return reply.code(204).send(null);
		},
	);

	app.post(
		'/api/admin/jobs/delete',
		{
			schema: {
				summary: 'Delete several finished jobs with their hex files and logs',
				tags: ['admin'],
				security: SECURITY,
				body: Type.Object({ ids: Type.Array(Type.String({ format: 'uuid' }), { minItems: 1, maxItems: 500 }) }),
				response: {
					200: Type.Object({
						deleted: Type.Integer(),
						active: Type.Integer({ description: 'Skipped because they have not finished yet' }),
						missing: Type.Integer({ description: 'No longer existed' }),
					}),
					401: ErrorSchema,
				},
			},
		},
		async (request) => {
			const result = await deleteJobs(request.body.ids);
			notifyChanged();
			return result;
		},
	);

	app.get(
		'/api/admin/artifacts',
		{
			schema: {
				summary: 'List of hex files in storage, newest first',
				tags: ['admin'],
				security: SECURITY,
				querystring: Type.Object({
					release: Type.Optional(Type.String({ description: 'Exact release name' })),
					target: Type.Optional(Type.String({ description: 'Part of the target name' })),
					search: Type.Optional(Type.String({ description: 'Part of the file name, or the start of the SHA-256' })),
					...Paging,
				}),
				response: {
					200: Type.Object({
						items: Type.Array(ArtifactSchema),
						total: Type.Integer(),
						totalBytes: Type.Integer(),
					}),
					401: ErrorSchema,
				},
			},
		},
		async (request) => {
			const { limit = 50, offset = 0, ...filter } = request.query;
			return listArtifacts({ ...filter, limit, offset });
		},
	);

	app.get(
		'/api/admin/artifacts/:id/download',
		{
			schema: {
				summary: 'Download a hex file',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				response: { 302: Type.Null({ description: 'Redirect to the file' }), 401: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request, reply) => {
			const download = await getArtifactDownload(request.params.id);
			if (!download) throw new HttpError(404, 'Hex file does not exist');
			return reply.redirect(await presignDownload(download.s3Key, { filename: download.filename }), 302);
		},
	);

	app.delete(
		'/api/admin/artifacts/:id',
		{
			schema: {
				summary: 'Delete a hex file with its log',
				description: 'Jobs that pointed to the file stay in the history; the next request builds it again.',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				response: { 204: Type.Null(), 401: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request, reply) => {
			if (!(await deleteArtifact(request.params.id))) throw new HttpError(404, 'Hex file does not exist');
			notifyChanged();
			return reply.code(204).send(null);
		},
	);
};
