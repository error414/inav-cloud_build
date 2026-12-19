import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type } from 'typebox';
import { requireAdmin } from '../auth.js';
import { ErrorSchema, HttpError } from '../errors.js';
import {
	ReleaseDocSchema,
	ReleaseDocWithIdSchema,
	ReleaseSummarySchema,
	createRelease,
	deleteRelease,
	getRelease,
	listReleases,
	listTargetNames,
	saveRelease,
} from '../services/catalogAdmin.js';
import { getJobLogText, listJobs } from '../services/jobs.js';
import { AdminJobSchema } from './admin.js';

const SECURITY: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { basicAuth: [] }];
const IdParams = Type.Object({ id: Type.String({ pattern: '^[0-9]+$' }) });
const JobParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

/** Catalog management and job detail for the admin UI. */
export const adminCatalogRoutes: FastifyPluginAsyncTypebox = async (app) => {
	app.addHook('preHandler', requireAdmin);

	app.get(
		'/api/admin/targets',
		{
			schema: {
				summary: 'Names of all known targets',
				tags: ['admin'],
				security: SECURITY,
				response: { 200: Type.Array(Type.String()), 401: ErrorSchema },
			},
		},
		async () => listTargetNames(),
	);

	app.get(
		'/api/admin/releases',
		{
			schema: {
				summary: 'All releases, including drafts',
				tags: ['admin'],
				security: SECURITY,
				response: { 200: Type.Array(ReleaseSummarySchema), 401: ErrorSchema },
			},
		},
		async () => listReleases(),
	);

	app.post(
		'/api/admin/releases',
		{
			bodyLimit: 20 * 1024 * 1024,
			schema: {
				summary: 'Create a release',
				tags: ['admin'],
				security: SECURITY,
				body: ReleaseDocSchema,
				response: { 201: ReleaseDocWithIdSchema, 400: ErrorSchema, 401: ErrorSchema, 409: ErrorSchema },
			},
		},
		async (request, reply) => reply.code(201).send(await createRelease(request.body)),
	);

	app.get(
		'/api/admin/releases/:id',
		{
			schema: {
				summary: 'The whole release: groups, their tags, targets and their overrides',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				response: { 200: ReleaseDocWithIdSchema, 401: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request) => {
			const release = await getRelease(request.params.id);
			if (!release) throw new HttpError(404, 'Release does not exist');
			return release;
		},
	);

	app.put(
		'/api/admin/releases/:id',
		{
			bodyLimit: 20 * 1024 * 1024,
			schema: {
				summary: 'Save the whole release',
				description: 'Replaces the groups, tags and targets of the release with what is in the body.',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				body: ReleaseDocSchema,
				response: {
					200: ReleaseDocWithIdSchema,
					400: ErrorSchema,
					401: ErrorSchema,
					404: ErrorSchema,
					409: ErrorSchema,
				},
			},
		},
		async (request) => {
			const release = await saveRelease(request.params.id, request.body);
			if (!release) throw new HttpError(404, 'Release does not exist');
			return release;
		},
	);

	app.delete(
		'/api/admin/releases/:id',
		{
			schema: {
				summary: 'Delete a release',
				description: 'Also deletes its jobs. Finished hex files stay until they expire.',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				response: { 204: Type.Null(), 401: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request, reply) => {
			if (!(await deleteRelease(request.params.id))) throw new HttpError(404, 'Release does not exist');
			return reply.code(204).send(null);
		},
	);

	app.get(
		'/api/admin/jobs/:id',
		{
			schema: {
				summary: 'Job detail',
				tags: ['admin'],
				security: SECURITY,
				params: JobParams,
				response: { 200: AdminJobSchema, 401: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request) => {
			const [job] = await listJobs({ id: request.params.id, limit: 1 });
			if (!job) throw new HttpError(404, 'Job does not exist');
			return job;
		},
	);

	app.get(
		'/api/admin/jobs/:id/log',
		{
			schema: {
				summary: 'The whole job log so far',
				description: 'Further chunks of a running job arrive live over socket.io (chunks with a number greater than lastSeq).',
				tags: ['admin'],
				security: SECURITY,
				params: JobParams,
				response: {
					200: Type.Object({ text: Type.String(), lastSeq: Type.Integer(), finished: Type.Boolean() }),
					401: ErrorSchema,
					404: ErrorSchema,
				},
			},
		},
		async (request) => {
			const log = await getJobLogText(request.params.id);
			if (!log) throw new HttpError(404, 'Job does not exist');
			return log;
		},
	);
};
