// Shapes of the API data. The source of truth is the OpenAPI spec at /api/docs.

export type JobStatus = 'queued' | 'running' | 'finished';
export type JobResult = 'ok' | 'failed' | 'timeout' | 'worker_lost' | 'canceled' | 'expired';

export interface Job {
	id: string;
	status: JobStatus;
	result: JobResult | null;
	cached: boolean;
	progress: number;
	stage: string | null;
	queuePosition: number | null;
	release: string;
	target: string;
	tags: string[];
	error: string | null;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	artifact: {
		filename: string;
		sizeBytes: number;
		sha256: string;
		expiresAt: string;
		downloadUrl: string;
	} | null;
	worker: string | null;
	attempts: number;
	cancelRequested: boolean;
	requestedBy: string[];
}

/** A finished firmware file kept in storage. */
export interface HexFile {
	id: string;
	release: string | null;
	target: string;
	tags: string[];
	filename: string;
	sizeBytes: number;
	sha256: string;
	createdAt: string;
	expiresAt: string;
	expired: boolean;
	jobs: number;
	downloadUrl: string;
}

export interface SystemStats {
	cpuPercent?: number;
	cpuCount?: number;
	memTotalBytes?: number;
	memFreeBytes?: number;
	diskTotalBytes?: number | null;
	diskFreeBytes?: number | null;
	diskPath?: string;
}

export interface Worker {
	id: string;
	name: string;
	status: 'new' | 'online' | 'busy' | 'offline';
	paused: boolean;
	priority: number;
	accepting: boolean;
	note: string | null;
	hostname: string | null;
	version: string | null;
	runtime: string | null;
	capacity: number;
	runningJobs: string[];
	ip: string | null;
	system: SystemStats | null;
	registeredAt: string | null;
	lastSeenAt: string | null;
	createdAt: string;
}

export interface Snapshot {
	workers: Worker[];
	running: Job[];
	queued: Job[];
	recent: Job[];
}

export type ReleaseStatus = 'draft' | 'ready' | 'disabled';

export interface ReleaseSummary {
	id: string;
	name: string;
	gitRef: string;
	commit: string | null;
	status: ReleaseStatus;
	targets: number;
	groups: number;
	tags: number;
	updatedAt: string;
}

// GroupSelection: how many tags of a group have to be selected.
// TagVisibility: always = offered; never = hidden, follows its default; depends = offered with the tags of dependsOn.
import type { GroupSelection, TagType, TagVisibility } from '@inav-cloud-build/selection';
export type { GroupSelection, TagType, TagVisibility };

export interface ReleaseTag {
	key: string;
	description: string;
	default: boolean;
	/** Defines the tag has to be compiled with, separated by commas. */
	compileWith: string;
	visible: TagVisibility;
	/** Tag keys of the same release (any group); used when visible = 'depends'. */
	dependsOn: string[];
	/** Tag keys of the same release that are selected, and locked, while this tag is selected. */
	requires: string[];
	/** The same, but a target that denies the required tag still offers this one. */
	requiresIfAllowed: string[];
	/** switch = compiled as -D<KEY>; int = a whole number the user can change, compiled as -D<KEY>=<number>. */
	type: TagType;
	/** For an int tag: the number it starts with, and its limits (null = no limit). null for a switch. */
	value: number | null;
	min: number | null;
	max: number | null;
	/** A number that stands for the tag (1 to 65535, unique in the release); null = none. */
	code: number | null;
}

export interface ReleaseGroup {
	name: string;
	description: string;
	selection: GroupSelection;
	tags: ReleaseTag[];
}

export interface TargetOverride {
	key: string;
	allowed: boolean;
	/** Own default of an allowed tag; null for a denied one. */
	default: boolean | null;
	/** Own number and limits of an allowed number tag; null = as in the release. */
	value: number | null;
	min: number | null;
	max: number | null;
}

export interface ReleaseTarget {
	name: string;
	/** The processor of the board, e.g. STM32F405XG; empty = not known. */
	cpu: string;
	enabled: boolean;
	/** Only the overrides; a tag not listed is inherited from the release. */
	tags: TargetOverride[];
}

export interface ReleaseDoc {
	id?: string;
	name: string;
	gitRef: string;
	commit: string | null;
	status: ReleaseStatus;
	groups: ReleaseGroup[];
	targets: ReleaseTarget[];
}

/** Catalog import and export format (docs/catalog.example.json). */
export interface Catalog {
	releases?: Array<{
		name: string;
		gitRef: string;
		commit?: string | null;
		status?: ReleaseStatus;
		groups?: Array<
			Partial<Omit<ReleaseGroup, 'tags'>> & { name: string; tags?: Array<Partial<ReleaseTag> & { key: string }> }
		>;
		targets?: Array<string | { name: string; cpu?: string; enabled?: boolean; tags?: Array<Partial<TargetOverride> & { key: string }> }>;
	}>;
}

export interface Settings {
	limits: { maxActiveJobsPerIp: number; maxJobsPerHourPerIp: number };
	artifacts: { retentionHours: number; failedLogRetentionHours: number; jobHistoryHours: number };
	jobs: {
		buildTimeoutSeconds: number;
		silenceTimeoutSeconds: number;
		prepareTimeoutSeconds: number;
		queueTimeoutSeconds: number;
		maxAttempts: number;
		maxLogBytes: number;
	};
	workers: { heartbeatSeconds: number; offlineAfterSeconds: number; preferWaitSeconds: number };
}

/** Counts of finished jobs by how they ended. */
export interface Outcomes {
	jobs: number;
	built: number;
	cached: number;
	unsuccessful: number;
}

/** Build statistics for a range of days (GET /api/admin/stats). */
export interface Stats {
	days: number;
	/** Length of one item of `series` in days. */
	bucketDays: number;
	firstEventAt: string | null;
	totals: Outcomes & {
		requests: number;
		buildSecondsMedian: number | null;
		buildSecondsP95: number | null;
		queueSecondsMedian: number | null;
		queueSecondsP95: number | null;
	};
	failures: Array<{ result: string; jobs: number }>;
	series: Array<Outcomes & { day: string }>;
	targetCount: number;
	targets: Array<Outcomes & { target: string; buildSecondsMedian: number | null }>;
	releases: Array<Outcomes & { release: string; buildSecondsMedian: number | null }>;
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

/** An admin account kept in the DB (GET /api/admin/users). */
export interface AdminUser {
	id: string;
	username: string;
	/** null = never expires */
	expiresAt: string | null;
	expired: boolean;
	lastLoginAt: string | null;
	createdAt: string;
}

export interface UserList {
	/** The account from .env; it cannot be changed in the admin UI. */
	builtIn: { username: string; lastLoginAt: string | null };
	users: AdminUser[];
}

/** One attempt to sign in (GET /api/admin/logins). */
export interface LoginEntry {
	id: string;
	at: string;
	username: string;
	ip: string | null;
	userAgent: string | null;
	success: boolean;
	/** Why it failed: unknown_user, wrong_password, expired. */
	reason: string | null;
}
