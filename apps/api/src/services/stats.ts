import { pool } from '../db.js';

// Build statistics for the admin UI, read from build_events (one row per finished job,
// written by a trigger on jobs; see migration 0006). Days are UTC days.

/** Counts of finished jobs by how they ended. */
export interface Outcomes {
	/** All finished jobs: built + cached + unsuccessful. */
	jobs: number;
	/** Built by a worker and finished ok. */
	built: number;
	/** Answered from the hex cache. */
	cached: number;
	/** Anything but ok: failed, timeout, worker_lost, canceled, expired. */
	unsuccessful: number;
}

export interface Stats {
	days: number;
	/** Length of one bar of `series` in days: 1, or 7 for long ranges. */
	bucketDays: number;
	/** When the oldest recorded job finished; null when nothing is recorded yet. */
	firstEventAt: string | null;
	totals: Outcomes & {
		/** Requests served; more than `jobs` when requests joined a job that was already queued or running. */
		requests: number;
		buildSecondsMedian: number | null;
		buildSecondsP95: number | null;
		queueSecondsMedian: number | null;
		queueSecondsP95: number | null;
	};
	/** Unsuccessful jobs by result. */
	failures: Array<{ result: string; jobs: number }>;
	/** One item per bucket, oldest first, including empty ones. */
	series: Array<Outcomes & { day: string }>;
	targetCount: number;
	targets: Array<Outcomes & { target: string; buildSecondsMedian: number | null }>;
	releases: Array<Outcomes & { release: string; buildSecondsMedian: number | null }>;
	/** How many jobs had the tag switched on. */
	tags: Array<{ tag: string; jobs: number }>;
	workers: Array<{
		worker: string;
		jobs: number;
		ok: number;
		unsuccessful: number;
		buildSecondsMedian: number | null;
		buildSecondsTotal: number;
	}>;
}

const TOP_TARGETS = 25;
const TOP_TAGS = 40;

/** First moment of the range: midnight UTC, `days - 1` days before today. */
const RANGE_START = `(date_trunc('day', now() AT TIME ZONE 'UTC') - make_interval(days => $1::int - 1))`;
const IN_RANGE = `finished_at >= ${RANGE_START} AT TIME ZONE 'UTC'`;

const OUTCOMES = `
	count(e.id)::int AS jobs,
	count(e.id) FILTER (WHERE e.result = 'ok' AND NOT e.cached)::int AS built,
	count(e.id) FILTER (WHERE e.cached)::int AS cached,
	count(e.id) FILTER (WHERE e.result <> 'ok')::int AS unsuccessful`;

/** Build time is measured on successful, really built jobs only; a failure can end at any moment. */
const BUILD_MEDIAN = `
	percentile_cont(0.5) WITHIN GROUP (ORDER BY e.build_seconds)
		FILTER (WHERE e.result = 'ok' AND NOT e.cached) AS build_median`;

interface OutcomeRow {
	jobs: number;
	built: number;
	cached: number;
	unsuccessful: number;
}

function outcomes(row: OutcomeRow): Outcomes {
	return { jobs: row.jobs, built: row.built, cached: row.cached, unsuccessful: row.unsuccessful };
}

export async function getStats(days: number): Promise<Stats> {
	const bucketDays = days > 120 ? 7 : 1;

	const [totals, failures, series, targets, releases, tags, workers, first] = await Promise.all([
		pool.query<
			OutcomeRow & {
				requests: number;
				targets: number;
				build_median: number | null;
				build_p95: number | null;
				queue_median: number | null;
				queue_p95: number | null;
			}
		>(
			`SELECT ${OUTCOMES},
			        COALESCE(sum(e.requests), 0)::int AS requests,
			        count(DISTINCT e.target)::int AS targets,
			        ${BUILD_MEDIAN},
			        percentile_cont(0.95) WITHIN GROUP (ORDER BY e.build_seconds)
			            FILTER (WHERE e.result = 'ok' AND NOT e.cached) AS build_p95,
			        percentile_cont(0.5) WITHIN GROUP (ORDER BY e.queue_seconds)
			            FILTER (WHERE e.build_seconds IS NOT NULL) AS queue_median,
			        percentile_cont(0.95) WITHIN GROUP (ORDER BY e.queue_seconds)
			            FILTER (WHERE e.build_seconds IS NOT NULL) AS queue_p95
			 FROM build_events e WHERE ${IN_RANGE}`,
			[days],
		),
		pool.query<{ result: string; jobs: number }>(
			`SELECT result, count(*)::int AS jobs FROM build_events
			 WHERE ${IN_RANGE} AND result <> 'ok'
			 GROUP BY result ORDER BY jobs DESC, result`,
			[days],
		),
		pool.query<OutcomeRow & { day: string }>(
			`SELECT to_char(d.day, 'YYYY-MM-DD') AS day, ${OUTCOMES}
			 FROM generate_series(
			          ${RANGE_START},
			          date_trunc('day', now() AT TIME ZONE 'UTC'),
			          make_interval(days => $2::int)
			      ) AS d(day)
			 LEFT JOIN build_events e
			        ON e.finished_at >= d.day AT TIME ZONE 'UTC'
			       AND e.finished_at < (d.day + make_interval(days => $2::int)) AT TIME ZONE 'UTC'
			 GROUP BY d.day ORDER BY d.day`,
			[days, bucketDays],
		),
		pool.query<OutcomeRow & { target: string; build_median: number | null }>(
			`SELECT e.target, ${OUTCOMES}, ${BUILD_MEDIAN}
			 FROM build_events e WHERE ${IN_RANGE}
			 GROUP BY e.target ORDER BY jobs DESC, e.target LIMIT $2`,
			[days, TOP_TARGETS],
		),
		pool.query<OutcomeRow & { release: string; build_median: number | null }>(
			`SELECT e.release, ${OUTCOMES}, ${BUILD_MEDIAN}
			 FROM build_events e WHERE ${IN_RANGE}
			 GROUP BY e.release ORDER BY jobs DESC, e.release`,
			[days],
		),
		pool.query<{ tag: string; jobs: number }>(
			`SELECT tag, count(*)::int AS jobs
			 FROM build_events e, unnest(e.tags) AS tag
			 WHERE ${IN_RANGE}
			 GROUP BY tag ORDER BY jobs DESC, tag LIMIT $2`,
			[days, TOP_TAGS],
		),
		pool.query<{
			worker: string;
			jobs: number;
			ok: number;
			unsuccessful: number;
			build_median: number | null;
			build_total: number;
		}>(
			`SELECT e.worker, count(*)::int AS jobs,
			        count(*) FILTER (WHERE e.result = 'ok')::int AS ok,
			        count(*) FILTER (WHERE e.result <> 'ok')::int AS unsuccessful,
			        ${BUILD_MEDIAN},
			        COALESCE(sum(e.build_seconds), 0)::float AS build_total
			 FROM build_events e
			 WHERE ${IN_RANGE} AND e.worker IS NOT NULL AND NOT e.cached
			 GROUP BY e.worker ORDER BY jobs DESC, e.worker`,
			[days],
		),
		pool.query<{ first: Date | null }>('SELECT min(finished_at) AS first FROM build_events'),
	]);

	const total = totals.rows[0]!;
	return {
		days,
		bucketDays,
		firstEventAt: first.rows[0]?.first?.toISOString() ?? null,
		totals: {
			...outcomes(total),
			requests: total.requests,
			buildSecondsMedian: total.build_median,
			buildSecondsP95: total.build_p95,
			queueSecondsMedian: total.queue_median,
			queueSecondsP95: total.queue_p95,
		},
		failures: failures.rows,
		series: series.rows.map((row) => ({ day: row.day, ...outcomes(row) })),
		targetCount: total.targets,
		targets: targets.rows.map((row) => ({
			target: row.target,
			...outcomes(row),
			buildSecondsMedian: row.build_median,
		})),
		releases: releases.rows.map((row) => ({ release: row.release, ...outcomes(row), buildSecondsMedian: row.build_median })),
		tags: tags.rows,
		workers: workers.rows.map((row) => ({
			worker: row.worker,
			jobs: row.jobs,
			ok: row.ok,
			unsuccessful: row.unsuccessful,
			buildSecondsMedian: row.build_median,
			buildSecondsTotal: row.build_total,
		})),
	};
}
