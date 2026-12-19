import { useState } from 'react';
import { api } from '../api';
import { RESULT_LABEL, dateTime, seconds } from '../format';
import type { Outcomes, Stats } from '../types';
import { ErrorBox, useLoad } from '../ui';
import { Stat } from './Dashboard';

const RANGES = [
	{ days: 7, label: 'Last 7 days' },
	{ days: 30, label: 'Last 30 days' },
	{ days: 90, label: 'Last 90 days' },
	{ days: 365, label: 'Last 12 months' },
];

/** The three ways a job can end, in the order they are stacked and listed. */
const SERIES = [
	{ key: 'built', label: 'Built' },
	{ key: 'cached', label: 'From cache' },
	{ key: 'unsuccessful', label: 'Unsuccessful' },
] as const;

function percent(part: number, whole: number): string {
	if (whole === 0) return '–';
	return `${Math.round((part / whole) * 100)} %`;
}

export function Statistics() {
	const [days, setDays] = useState(30);
	const stats = useLoad(() => api.get<Stats>(`/api/admin/stats?days=${days}`), [days]);
	const data = stats.data;

	return (
		<>
			<div className="page-head">
				<h1>Statistics</h1>
				<select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Range">
					{RANGES.map((range) => (
						<option key={range.days} value={range.days}>
							{range.label}
						</option>
					))}
				</select>
				<button type="button" className="btn" onClick={() => void stats.reload()} disabled={stats.loading}>
					Refresh
				</button>
			</div>
			<p className="muted">
				Counted from finished jobs and kept after the job history is cleaned up. No IP addresses are stored. Days are
				UTC days.
				{data?.firstEventAt && ` Recorded since ${dateTime(data.firstEventAt)}.`}
			</p>
			<ErrorBox error={stats.error} />

			{!data ? (
				!stats.error && <div className="muted">Loading…</div>
			) : data.totals.jobs === 0 ? (
				<p className="muted">No job finished in this range.</p>
			) : (
				<Report data={data} />
			)}
		</>
	);
}

function Report({ data }: { data: Stats }) {
	const { totals } = data;
	const joined = totals.requests - totals.jobs;
	const failRate = totals.jobs === 0 ? 0 : totals.unsuccessful / totals.jobs;

	return (
		<>
			<div className="stats">
				<Stat
					label="Requests served"
					value={totals.requests.toLocaleString()}
					hint={joined > 0 ? `${joined.toLocaleString()} joined a build in progress` : undefined}
				/>
				<Stat label="Built" value={totals.built.toLocaleString()} hint={`${data.targetCount} targets`} />
				<Stat
					label="From cache"
					value={totals.cached.toLocaleString()}
					hint={`${percent(totals.cached, totals.cached + totals.built)} of successful`}
				/>
				<Stat
					label="Median build time"
					value={seconds(totals.buildSecondsMedian)}
					hint={`95 % under ${seconds(totals.buildSecondsP95)}`}
				/>
				<Stat
					label="Median wait in queue"
					value={seconds(totals.queueSecondsMedian)}
					hint={`95 % under ${seconds(totals.queueSecondsP95)}`}
				/>
				<Stat
					label="Unsuccessful"
					value={totals.unsuccessful.toLocaleString()}
					hint={`${percent(totals.unsuccessful, totals.jobs)} of jobs`}
					tone={failRate >= 0.2 ? 'bad' : failRate >= 0.05 ? 'warn' : undefined}
				/>
			</div>

			<section>
				<h2>{data.bucketDays === 1 ? 'Jobs per day' : 'Jobs per week'}</h2>
				<div className="card">
					<OutcomeChart series={data.series} bucketDays={data.bucketDays} />
				</div>
			</section>

			{data.failures.length > 0 && (
				<section>
					<h2>Unsuccessful jobs</h2>
					<table className="table table-narrow">
						<thead>
							<tr>
								<th>Result</th>
								<th className="num">Jobs</th>
								<th className="num">Share of all jobs</th>
							</tr>
						</thead>
						<tbody>
							{data.failures.map((row) => (
								<tr key={row.result}>
									<td>{RESULT_LABEL[row.result] ?? row.result}</td>
									<td className="num">{row.jobs.toLocaleString()}</td>
									<td className="num">{percent(row.jobs, totals.jobs)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
			)}

			<section>
				<h2>Targets</h2>
				{data.targetCount > data.targets.length && (
					<p className="muted">
						The {data.targets.length} most requested of {data.targetCount} targets.
					</p>
				)}
				<OutcomeTable
					nameHead="Target"
					rows={data.targets.map((row) => ({ name: row.target, ...row }))}
					total={totals.jobs}
				/>
			</section>

			<section>
				<h2>Releases</h2>
				<OutcomeTable nameHead="Release" rows={data.releases.map((row) => ({ name: row.release, ...row }))} total={totals.jobs} />
			</section>

			<section>
				<h2>Compile tags</h2>
				{data.tags.length === 0 ? (
					<p className="muted">No job had a compile tag switched on.</p>
				) : (
					<>
						<p className="muted">How many jobs had the tag switched on, whether by default or by choice.</p>
						<table className="table table-narrow">
							<thead>
								<tr>
									<th>Tag</th>
									<th className="num">Jobs</th>
									<th className="col-share">Share of all jobs</th>
								</tr>
							</thead>
							<tbody>
								{data.tags.map((row) => (
									<tr key={row.tag}>
										<td className="mono">{row.tag}</td>
										<td className="num">{row.jobs.toLocaleString()}</td>
										<td>
											<Share part={row.jobs} whole={totals.jobs} />
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</>
				)}
			</section>

			{data.workers.length > 0 && (
				<section>
					<h2>Workers</h2>
					<table className="table">
						<thead>
							<tr>
								<th>Worker</th>
								<th className="num">Jobs</th>
								<th className="num">Successful</th>
								<th className="num">Unsuccessful</th>
								<th className="num">Median build time</th>
								<th className="num">Time spent building</th>
							</tr>
						</thead>
						<tbody>
							{data.workers.map((row) => (
								<tr key={row.worker}>
									<td>{row.worker}</td>
									<td className="num">{row.jobs.toLocaleString()}</td>
									<td className="num">{row.ok.toLocaleString()}</td>
									<td className="num">
										{row.unsuccessful.toLocaleString()}
										<span className="muted"> · {percent(row.unsuccessful, row.jobs)}</span>
									</td>
									<td className="num">{seconds(row.buildSecondsMedian)}</td>
									<td className="num">{seconds(row.buildSecondsTotal)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</section>
			)}
		</>
	);
}

/** A share as a number with a bar behind it, so a column of them can be compared at a glance. */
function Share({ part, whole }: { part: number; whole: number }) {
	const share = whole === 0 ? 0 : (part / whole) * 100;
	return (
		<div className="share">
			<div className="share-track">
				<div className="share-fill" style={{ width: `${share}%` }} />
			</div>
			<span>{percent(part, whole)}</span>
		</div>
	);
}

function OutcomeTable({
	nameHead,
	rows,
	total,
}: {
	nameHead: string;
	rows: Array<Outcomes & { name: string; buildSecondsMedian: number | null }>;
	total: number;
}) {
	return (
		<div className="table-wrap">
			<table className="table">
				<thead>
					<tr>
						<th>{nameHead}</th>
						<th className="num">Jobs</th>
						<th className="col-share">Share of all jobs</th>
						<th className="num">Built</th>
						<th className="num">From cache</th>
						<th className="num">Unsuccessful</th>
						<th className="num">Median build time</th>
					</tr>
				</thead>
				<tbody>
					{rows.map((row) => (
						<tr key={row.name}>
							<td>{row.name}</td>
							<td className="num">{row.jobs.toLocaleString()}</td>
							<td>
								<Share part={row.jobs} whole={total} />
							</td>
							<td className="num">{row.built.toLocaleString()}</td>
							<td className="num">{row.cached.toLocaleString()}</td>
							<td className="num">{row.unsuccessful.toLocaleString()}</td>
							<td className="num">{seconds(row.buildSecondsMedian)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

/** A round axis maximum at or above `value`, and the step between its grid lines. */
function axis(value: number): { max: number; step: number } {
	const magnitude = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
	const step = [1, 2, 5, 10].map((m) => (m * magnitude) / 2).find((s) => s >= 1 && value / s <= 4) ?? magnitude * 5;
	const whole = Math.max(1, Math.round(step));
	return { max: Math.max(whole, Math.ceil(value / whole) * whole), step: whole };
}

function dayLabel(day: string, long = false): string {
	return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'short',
		year: long ? 'numeric' : undefined,
		timeZone: 'UTC',
	});
}

/** Stacked bars of how jobs ended, one bar per day or week. */
function OutcomeChart({ series, bucketDays }: { series: Stats['series']; bucketDays: number }) {
	const [hover, setHover] = useState<number | null>(null);
	const { max, step } = axis(Math.max(...series.map((d) => d.jobs)));
	const ticks: number[] = [];
	for (let tick = 0; tick <= max; tick += step) ticks.push(tick);

	const labelEvery = Math.ceil(series.length / 10);
	const bucketName = (day: string) => (bucketDays === 1 ? dayLabel(day, true) : `Week from ${dayLabel(day, true)}`);
	const hovered = hover === null ? undefined : series[hover];
	// The tooltip follows the bar but stays inside the plot at both ends.
	const position = hover === null ? 0 : (hover + 0.5) / series.length;
	const anchor = position < 0.2 ? 'start' : position > 0.8 ? 'end' : 'middle';

	return (
		<div className="chart">
			<ul className="chart-legend">
				{SERIES.map((s) => (
					<li key={s.key}>
						<span className={`chart-swatch chart-${s.key}`} />
						{s.label}
					</li>
				))}
			</ul>

			<div className="chart-plot" onMouseLeave={() => setHover(null)}>
				{ticks.map((tick) => (
					<div key={tick} className="chart-grid" style={{ bottom: `${(tick / max) * 100}%` }}>
						<span>{tick.toLocaleString()}</span>
					</div>
				))}
				<div className="chart-bars">
					{series.map((bucket, index) => (
						<div
							key={bucket.day}
							className={`chart-col${hover === index ? ' chart-col-on' : ''}`}
							tabIndex={0}
							aria-label={`${bucketName(bucket.day)}: ${SERIES.map((s) => `${s.label} ${bucket[s.key]}`).join(', ')}`}
							onMouseEnter={() => setHover(index)}
							onFocus={() => setHover(index)}
							onBlur={() => setHover(null)}
						>
							<div className="chart-stack" style={{ height: `${(bucket.jobs / max) * 100}%` }}>
								{SERIES.filter((s) => bucket[s.key] > 0).map((s) => (
									<div key={s.key} className={`chart-seg chart-${s.key}`} style={{ flexGrow: bucket[s.key] }} />
								))}
							</div>
						</div>
					))}
				</div>
				{hovered && (
					<div className={`chart-tip chart-tip-${anchor}`} style={{ left: `${position * 100}%` }}>
						<strong>{bucketName(hovered.day)}</strong>
						{SERIES.map((s) => (
							<div key={s.key} className="chart-tip-row">
								<span className={`chart-swatch chart-${s.key}`} />
								<span>{s.label}</span>
								<span>{hovered[s.key].toLocaleString()}</span>
							</div>
						))}
						<div className="chart-tip-row chart-tip-total">
							<span />
							<span>Total</span>
							<span>{hovered.jobs.toLocaleString()}</span>
						</div>
					</div>
				)}
			</div>

			<div className="chart-x" aria-hidden="true">
				{series.map((bucket, index) => (
					<div key={bucket.day}>{index % labelEvery === 0 && <span>{dayLabel(bucket.day)}</span>}</div>
				))}
			</div>

			<details className="chart-table">
				<summary>Show as a table</summary>
				<table className="table table-narrow">
					<thead>
						<tr>
							<th>{bucketDays === 1 ? 'Day' : 'Week from'}</th>
							{SERIES.map((s) => (
								<th key={s.key} className="num">
									{s.label}
								</th>
							))}
							<th className="num">Total</th>
						</tr>
					</thead>
					<tbody>
						{[...series].reverse().map((bucket) => (
							<tr key={bucket.day}>
								<td>{dayLabel(bucket.day, true)}</td>
								{SERIES.map((s) => (
									<td key={s.key} className="num">
										{bucket[s.key].toLocaleString()}
									</td>
								))}
								<td className="num">{bucket.jobs.toLocaleString()}</td>
							</tr>
						))}
					</tbody>
				</table>
			</details>
		</div>
	);
}
