import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type TSchema } from 'typebox';
import { requireAdmin } from '../auth.js';
import { ErrorSchema } from '../errors.js';
import { getStats } from '../services/stats.js';

const SECURITY: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { basicAuth: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

const Outcomes = {
	jobs: Type.Integer({ description: 'All finished jobs: built + cached + unsuccessful' }),
	built: Type.Integer({ description: 'Built by a worker and finished ok' }),
	cached: Type.Integer({ description: 'Answered from the hex cache' }),
	unsuccessful: Type.Integer({ description: 'Failed, timed out, lost its worker, canceled or expired in the queue' }),
};
const Seconds = Nullable(Type.Number());

const StatsSchema = Type.Object({
	days: Type.Integer(),
	bucketDays: Type.Integer({ description: 'Length of one item of `series` in days' }),
	firstEventAt: Nullable(Type.String({ format: 'date-time', description: 'When the oldest recorded job finished' })),
	totals: Type.Object({
		...Outcomes,
		requests: Type.Integer({ description: 'Requests served, including those that joined a job already in progress' }),
		buildSecondsMedian: Seconds,
		buildSecondsP95: Seconds,
		queueSecondsMedian: Seconds,
		queueSecondsP95: Seconds,
	}),
	failures: Type.Array(Type.Object({ result: Type.String(), jobs: Type.Integer() })),
	series: Type.Array(Type.Object({ day: Type.String({ description: 'First day of the bucket, YYYY-MM-DD (UTC)' }), ...Outcomes })),
	targetCount: Type.Integer({ description: 'Distinct targets requested in the range' }),
	targets: Type.Array(Type.Object({ target: Type.String(), ...Outcomes, buildSecondsMedian: Seconds })),
	releases: Type.Array(Type.Object({ release: Type.String(), ...Outcomes, buildSecondsMedian: Seconds })),
	tags: Type.Array(Type.Object({ tag: Type.String(), jobs: Type.Integer() })),
	workers: Type.Array(
		Type.Object({
			worker: Type.String(),
			jobs: Type.Integer(),
			ok: Type.Integer(),
			unsuccessful: Type.Integer(),
			buildSecondsMedian: Seconds,
			buildSecondsTotal: Type.Number(),
		}),
	),
});

/** Build statistics for the admin UI. */
export const adminStatsRoutes: FastifyPluginAsyncTypebox = async (app) => {
	app.addHook('preHandler', requireAdmin);

	app.get(
		'/api/admin/stats',
		{
			schema: {
				summary: 'Build statistics for the last days',
				description:
					'Counted from finished jobs. The figures outlive the job history: they stay after old jobs are cleaned up ' +
					'or deleted. Days are UTC days and the range includes today.',
				tags: ['admin'],
				security: SECURITY,
				querystring: Type.Object({
					days: Type.Optional(Type.Integer({ minimum: 1, maximum: 730, default: 30 })),
				}),
				response: { 200: StatsSchema, 401: ErrorSchema },
			},
		},
		async (request) => getStats(request.query.days ?? 30),
	);
};
