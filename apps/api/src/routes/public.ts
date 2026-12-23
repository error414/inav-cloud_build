import rateLimit from '@fastify/rate-limit';
import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type TSchema } from 'typebox';
import { pool } from '../db.js';
import { ErrorSchema, HttpError } from '../errors.js';
import { notifyChanged } from '../events.js';
import { rateLimitKey } from '../ip.js';
import { presignDownload } from '../s3.js';
import {
	effectiveGroups,
	findReadyRelease,
	findReleaseTarget,
	listReadyReleases,
	listReleaseCodes,
	listReleaseTargets,
} from '../services/catalog.js';
import {
	GroupSelectionSchema,
	TagCodeSchema,
	TagMaxSchema,
	TagMinSchema,
	TagTypeSchema,
	TagValueSchema,
	TagVisibilitySchema,
} from '../services/importer.js';
import { createJob, getJob, getJobDownload, getJobLog, getJobLogKey, getJobLogText } from '../services/jobs.js';
import { getSettings } from '../settings.js';

const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

export { JobSchema };

const ReleaseSchema = Type.Object({
	name: Type.String(),
	gitRef: Type.String(),
	commit: Type.String(),
});

const TagSchema = Type.Object({
	key: Type.String(),
	description: Type.String(),
	default: Type.Boolean({ description: 'Used when the client sends no tags' }),
	visible: TagVisibilitySchema,
	dependsOn: Type.Array(Type.String(), {
		description: 'For visible = depends: the tag can be selected while at least one of these tags is selected',
	}),
	requires: Type.Array(Type.String(), {
		description: 'Tags that are selected, and cannot be deselected, while this tag is selected',
	}),
	type: TagTypeSchema,
	value: TagValueSchema,
	min: TagMinSchema,
	max: TagMaxSchema,
	code: TagCodeSchema,
});

const GroupSchema = Type.Object({
	name: Type.String(),
	description: Type.String(),
	selection: GroupSelectionSchema,
	tags: Type.Array(TagSchema),
});

const JobSchema = Type.Object({
	id: Type.String({ format: 'uuid' }),
	status: Type.Union([Type.Literal('queued'), Type.Literal('running'), Type.Literal('finished')]),
	result: Nullable(
		Type.Union(
			[
				Type.Literal('ok'),
				Type.Literal('failed'),
				Type.Literal('timeout'),
				Type.Literal('worker_lost'),
				Type.Literal('canceled'),
				Type.Literal('expired'),
			],
			{ description: 'How the job ended; null until it has ended' },
		),
	),
	cached: Type.Boolean({ description: 'The hex was returned from the cache without a build' }),
	progress: Type.Integer({ minimum: 0, maximum: 100 }),
	stage: Nullable(Type.String({ description: 'What the worker is currently doing: preparing, building, uploading' })),
	queuePosition: Nullable(Type.Integer({ description: 'Position in the queue (1 = next)' })),
	release: Type.String(),
	target: Type.String(),
	tags: Type.Array(Type.String(), {
		description: 'What the job is built with; a number tag is listed with its number, as "KEY=5"',
	}),
	error: Nullable(Type.String()),
	createdAt: Type.String({ format: 'date-time' }),
	startedAt: Nullable(Type.String({ format: 'date-time' })),
	finishedAt: Nullable(Type.String({ format: 'date-time' })),
	artifact: Nullable(
		Type.Object({
			filename: Type.String(),
			sizeBytes: Type.Integer(),
			sha256: Type.String(),
			expiresAt: Type.String({ format: 'date-time' }),
			downloadUrl: Type.String(),
		}),
	),
});

const ReleaseParams = Type.Object({ release: Type.String() });
const JobParams = Type.Object({ id: Type.String({ format: 'uuid' }) });

// Requests per minute from one IP over all public endpoints. A page watching a job polls
// about 80 times a minute, so this leaves room for several of them behind one address.
const PUBLIC_REQUESTS_PER_MINUTE = 600;
// POST /api/jobs per hour from one IP is this many times the hourly build limit, at least
// POST_JOBS_MIN_PER_HOUR. The build limits do not count a response from the cache, but each one
// still writes a job to the DB; this bounds how many.
const POST_JOBS_PER_BUILD_LIMIT = 3;
const POST_JOBS_MIN_PER_HOUR = 60;

export const publicRoutes: FastifyPluginAsyncTypebox = async (app) => {
	// Applies to the routes of this plugin only: the admin and worker endpoints are authenticated.
	// The counters live in the memory of this process (a restart clears them; more API instances
	// would each count on their own).
	await app.register(rateLimit, {
		max: PUBLIC_REQUESTS_PER_MINUTE,
		timeWindow: '1 minute',
		keyGenerator: (request) => rateLimitKey(request.ip),
	});

	app.get(
		'/api/releases',
		{
			schema: {
				summary: 'Available releases (firmware versions)',
				tags: ['releases'],
				response: { 200: Type.Array(ReleaseSchema) },
			},
		},
		async () => {
			const releases = await listReadyReleases(pool);
			return releases.map((r) => ({ name: r.name, gitRef: r.git_ref, commit: r.commit_sha }));
		},
	);

	app.get(
		'/api/releases/:release/targets',
		{
			schema: {
				summary: 'Targets supported by the release',
				tags: ['releases'],
				params: ReleaseParams,
				response: { 200: Type.Array(Type.String()), 404: ErrorSchema },
			},
		},
		async (request) => {
			const release = await findReadyRelease(pool, request.params.release);
			if (!release) throw new HttpError(404, `Release "${request.params.release}" does not exist`);
			return listReleaseTargets(pool, release.id);
		},
	);

	app.get(
		'/api/releases/:release/codes',
		{
			schema: {
				summary: 'Codes of the compile tags of a release',
				description:
					'Every tag of the release that carries a code, sorted by code, whichever targets have it. A code is a ' +
					'number from 1 to 65535 that stands for the tag and is unique within the release. The firmware build ' +
					'reads this list to generate the .h and .c files that map codes to tags.',
				tags: ['releases'],
				params: ReleaseParams,
				response: {
					200: Type.Object({
						release: Type.String(),
						tags: Type.Array(Type.Object({ key: Type.String(), code: Type.Integer() })),
					}),
					404: ErrorSchema,
				},
			},
		},
		async (request) => {
			const release = await findReadyRelease(pool, request.params.release);
			if (!release) throw new HttpError(404, `Release "${request.params.release}" does not exist`);
			return { release: release.name, tags: await listReleaseCodes(pool, release.id) };
		},
	);

	app.get(
		'/api/releases/:release/targets/:target',
		{
			schema: {
				summary: 'Groups of compile tags the target offers',
				description:
					'Only the tags the target has. A group says how many of its tags have to be selected; a tag says whether it ' +
					'is offered always, never (it then follows its default) or only together with other tags, and which tags ' +
					'it requires. A tag of type int carries a whole number within min and max on top of being selected; the ' +
					'number can be changed also while another tag requires the tag. POST /api/jobs applies the same rules.',
				tags: ['releases'],
				params: Type.Object({ release: Type.String(), target: Type.String() }),
				response: {
					200: Type.Object({ release: Type.String(), target: Type.String(), groups: Type.Array(GroupSchema) }),
					404: ErrorSchema,
				},
			},
		},
		async (request) => {
			const release = await findReadyRelease(pool, request.params.release);
			if (!release) throw new HttpError(404, `Release "${request.params.release}" does not exist`);
			const target = await findReleaseTarget(pool, release.id, request.params.target);
			if (!target) {
				throw new HttpError(404, `Release "${release.name}" does not support target "${request.params.target}"`);
			}
			// Only the tags this target has; what they are compiled with stays on the server.
			const { groups } = await effectiveGroups(pool, release.id, target.release_target_id);
			return {
				release: release.name,
				target: target.name,
				groups: groups.map((group) => ({
					...group,
					tags: group.tags.map(({ compileWith: _compileWith, requiresIfAllowed: _ifAllowed, ...tag }) => tag),
				})),
			};
		},
	);

	app.get(
		'/api/releases/:release/targets/:target/codes',
		{
			schema: {
				summary: 'Codes of the compile tags of a target',
				description:
					'Every tag the target has that carries a code, hidden tags included, sorted by code. A code is a number ' +
					'from 1 to 65535 that stands for the tag and is unique within the release. The firmware build reads this ' +
					'list to write a header that maps codes to features.',
				tags: ['releases'],
				params: Type.Object({ release: Type.String(), target: Type.String() }),
				response: {
					200: Type.Object({
						release: Type.String(),
						target: Type.String(),
						tags: Type.Array(Type.Object({ key: Type.String(), code: Type.Integer() })),
					}),
					404: ErrorSchema,
				},
			},
		},
		async (request) => {
			const release = await findReadyRelease(pool, request.params.release);
			if (!release) throw new HttpError(404, `Release "${request.params.release}" does not exist`);
			const target = await findReleaseTarget(pool, release.id, request.params.target);
			if (!target) {
				throw new HttpError(404, `Release "${release.name}" does not support target "${request.params.target}"`);
			}
			const { groups } = await effectiveGroups(pool, release.id, target.release_target_id);
			const tags = groups
				.flatMap((group) => group.tags)
				.flatMap((tag) => (tag.code === null ? [] : [{ key: tag.key, code: tag.code }]))
				.sort((a, b) => a.code - b.code);
			return { release: release.name, target: target.name, tags };
		},
	);

	app.post(
		'/api/jobs',
		{
			schema: {
				summary: 'Request a firmware build',
				description:
					'Returns a job. If the hex is in the cache, the job is finished right away (`cached: true`). ' +
					'If the same build is already queued or running, the existing job is returned. ' +
					'Poll the status with GET /api/jobs/{id}.',
				tags: ['jobs'],
				body: Type.Object({
					release: Type.String(),
					target: Type.String(),
					tags: Type.Optional(
						Type.Array(Type.String({ maxLength: 80 }), {
							maxItems: 200,
							description:
								'Selected compile tags. Omitted = the default tags of the target. A tag of type int may carry its ' +
								'number as "KEY=5"; without one it takes the number of the tag. Tags required by the selected ' +
								'ones are added and a dependent tag without the tags it depends on is dropped; the result has to ' +
								'satisfy the rules of the groups (see GET /api/releases/{release}/targets/{target}). The job ' +
								'lists the tags it was really built with.',
						}),
					),
				}),
				response: {
					200: JobSchema,
					201: JobSchema,
					400: ErrorSchema,
					404: ErrorSchema,
					429: ErrorSchema,
				},
			},
			config: {
				rateLimit: {
					max: async () => {
						const { limits } = await getSettings();
						return Math.max(POST_JOBS_MIN_PER_HOUR, POST_JOBS_PER_BUILD_LIMIT * limits.maxJobsPerHourPerIp);
					},
					timeWindow: '1 hour',
				},
			},
		},
		async (request, reply) => {
			const { job, created } = await createJob({
				release: request.body.release,
				target: request.body.target,
				tags: request.body.tags,
				clientIp: rateLimitKey(request.ip),
			});
			notifyChanged();
			return reply.code(created ? 201 : 200).send(job);
		},
	);

	app.get(
		'/api/jobs/:id',
		{
			schema: {
				summary: 'Job status',
				tags: ['jobs'],
				params: JobParams,
				response: { 200: JobSchema, 404: ErrorSchema },
			},
		},
		async (request) => {
			const job = await getJob(request.params.id);
			if (!job) throw new HttpError(404, 'Job does not exist');
			return job;
		},
	);

	app.get(
		'/api/jobs/:id/download',
		{
			schema: {
				summary: 'Download the hex',
				description: 'Redirects to a short-lived storage link.',
				tags: ['jobs'],
				params: JobParams,
				response: {
					302: Type.Null({ description: 'Redirect to the file' }),
					404: ErrorSchema,
					410: ErrorSchema,
				},
			},
		},
		async (request, reply) => {
			const download = await getJobDownload(request.params.id);
			if (download === undefined) throw new HttpError(404, 'Job does not exist');
			if (download === null) throw new HttpError(410, 'The job has no hex (the build did not succeed or the file has already expired)');
			return reply.redirect(await presignDownload(download.s3Key, { filename: download.filename }), 302);
		},
	);

	app.get(
		'/api/jobs/:id/log',
		{
			schema: {
				summary: 'Live build log',
				description:
					'Returns log chunks with a number greater than `after`. The client polls repeatedly with `after = lastSeq` ' +
					'until `finished` is set. The chunks are deleted when the job finishes, so the end of the log may not arrive ' +
					'this way: after completion read the whole log from /api/jobs/{id}/log/text.',
				tags: ['jobs'],
				params: JobParams,
				querystring: Type.Object({ after: Type.Optional(Type.Integer({ minimum: 0, default: 0 })) }),
				response: {
					200: Type.Object({
						chunks: Type.Array(Type.Object({ seq: Type.Integer(), text: Type.String() })),
						lastSeq: Type.Integer(),
						finished: Type.Boolean(),
						archived: Type.Boolean(),
					}),
					404: ErrorSchema,
				},
			},
		},
		async (request) => {
			const log = await getJobLog(request.params.id, request.query.after ?? 0);
			if (!log) throw new HttpError(404, 'Job does not exist');
			return log;
		},
	);

	app.get(
		'/api/jobs/:id/log/text',
		{
			schema: {
				summary: 'The whole build log so far as text',
				tags: ['jobs'],
				params: JobParams,
				response: {
					200: Type.Object({ text: Type.String(), finished: Type.Boolean() }),
					404: ErrorSchema,
				},
			},
		},
		async (request) => {
			const log = await getJobLogText(request.params.id);
			if (!log) throw new HttpError(404, 'Job does not exist');
			return { text: log.text, finished: log.finished };
		},
	);

	app.get(
		'/api/jobs/:id/log/download',
		{
			schema: {
				summary: 'The whole log of a finished build',
				tags: ['jobs'],
				params: JobParams,
				response: {
					302: Type.Null({ description: 'Redirect to the file' }),
					404: ErrorSchema,
				},
			},
		},
		async (request, reply) => {
			const key = await getJobLogKey(request.params.id);
			if (key === undefined) throw new HttpError(404, 'Job does not exist');
			if (key === null) throw new HttpError(404, 'The log is not stored yet (the job is still running or has no log)');
			return reply.redirect(await presignDownload(key, { contentType: 'text/plain; charset=utf-8' }), 302);
		},
	);
};
