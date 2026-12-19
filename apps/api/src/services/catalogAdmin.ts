import { Type, type Static } from 'typebox';
import { pool, transaction, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import {
	CompileWithSchema,
	GroupName,
	GroupSelectionSchema,
	OverrideMaxSchema,
	OverrideMinSchema,
	OverrideValueSchema,
	ReleaseName,
	ReleaseStatusSchema,
	RequiresIfAllowedSchema,
	RequiresSchema,
	TagCodeSchema,
	TagKey,
	TagMaxSchema,
	TagMinSchema,
	TagTypeSchema,
	TagValueSchema,
	TagVisibilitySchema,
	TargetCpuSchema,
	TargetName,
	exportCatalog,
	importCatalog,
} from './importer.js';

// Catalog management from the admin UI. The editor works with a whole release (its groups,
// tags and targets) and saves it at once, so the writes are "replace all".

function isUniqueViolation(err: unknown): boolean {
	return (err as { code?: string }).code === '23505';
}

export const ReleaseDocSchema = Type.Object({
	name: ReleaseName,
	gitRef: Type.String({ minLength: 1, maxLength: 200 }),
	commit: Type.Union([Type.String({ pattern: '^[0-9a-f]{40}$' }), Type.Null()], {
		description: 'null = resolve from gitRef (done as soon as the release is ready)',
	}),
	status: ReleaseStatusSchema,
	groups: Type.Array(
		Type.Object({
			name: GroupName,
			description: Type.String({ maxLength: 500 }),
			selection: GroupSelectionSchema,
			tags: Type.Array(
				Type.Object({
					key: TagKey,
					description: Type.String({ maxLength: 500 }),
					default: Type.Boolean(),
					compileWith: CompileWithSchema,
					visible: TagVisibilitySchema,
					dependsOn: Type.Array(TagKey),
					requires: RequiresSchema,
					requiresIfAllowed: RequiresIfAllowedSchema,
					type: TagTypeSchema,
					value: TagValueSchema,
					min: TagMinSchema,
					max: TagMaxSchema,
					code: TagCodeSchema,
				}),
			),
		}),
		{ maxItems: 500 },
	),
	targets: Type.Array(
		Type.Object({
			name: TargetName,
			cpu: TargetCpuSchema,
			enabled: Type.Boolean(),
			tags: Type.Array(
				Type.Object({
					key: TagKey,
					allowed: Type.Boolean(),
					default: Type.Union([Type.Boolean(), Type.Null()]),
					value: Type.Optional(OverrideValueSchema),
					min: Type.Optional(OverrideMinSchema),
					max: Type.Optional(OverrideMaxSchema),
				}),
			),
		}),
	),
});

export const ReleaseDocWithIdSchema = Type.Intersect([Type.Object({ id: Type.String() }), ReleaseDocSchema]);

export const ReleaseSummarySchema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	gitRef: Type.String(),
	commit: Type.Union([Type.String(), Type.Null()]),
	status: Type.String(),
	targets: Type.Integer(),
	groups: Type.Integer(),
	tags: Type.Integer(),
	updatedAt: Type.String({ format: 'date-time' }),
});

export type ReleaseDoc = Static<typeof ReleaseDocSchema>;
export type ReleaseDocWithId = Static<typeof ReleaseDocWithIdSchema>;

export async function listReleases(): Promise<Array<Static<typeof ReleaseSummarySchema>>> {
	const { rows } = await pool.query<{
		id: string;
		name: string;
		git_ref: string;
		commit_sha: string | null;
		status: string;
		targets: number;
		groups: number;
		tags: number;
		updated_at: Date;
	}>(
		`SELECT r.id, r.name, r.git_ref, r.commit_sha, r.status, r.updated_at,
		        (SELECT count(*)::int FROM release_targets rt WHERE rt.release_id = r.id AND rt.enabled) AS targets,
		        (SELECT count(*)::int FROM release_groups g WHERE g.release_id = r.id) AS groups,
		        (SELECT count(*)::int FROM release_tags t WHERE t.release_id = r.id) AS tags
		 FROM releases r ORDER BY r.created_at DESC, r.id DESC`,
	);
	return rows.map((r) => ({
		id: r.id,
		name: r.name,
		gitRef: r.git_ref,
		commit: r.commit_sha,
		status: r.status,
		targets: r.targets,
		groups: r.groups,
		tags: r.tags,
		updatedAt: r.updated_at.toISOString(),
	}));
}

export async function getRelease(id: string, db: Db = pool): Promise<ReleaseDocWithId | null> {
	const catalog = await exportCatalog(db, { releaseId: id, expanded: true });
	const release = catalog.releases?.[0];
	if (!release) return null;
	// With the expanded option, targets are always objects and all fields are filled in.
	return { id, ...release } as ReleaseDocWithId;
}

export async function createRelease(doc: ReleaseDoc): Promise<ReleaseDocWithId> {
	return transaction(async (db) => {
		const exists = await db.query('SELECT 1 FROM releases WHERE name = $1', [doc.name]);
		if ((exists.rowCount ?? 0) > 0) throw new HttpError(409, `Release "${doc.name}" already exists`);
		await importCatalog(db, { releases: [doc] });
		const { rows } = await db.query<{ id: string }>('SELECT id FROM releases WHERE name = $1', [doc.name]);
		return (await getRelease(rows[0]!.id, db))!;
	});
}

/** Saves the whole release (including a rename, if any). */
export async function saveRelease(id: string, doc: ReleaseDoc): Promise<ReleaseDocWithId | null> {
	try {
		return await transaction(async (db) => {
			const current = await db.query<{ name: string; git_ref: string; commit_sha: string | null }>(
				'SELECT name, git_ref, commit_sha FROM releases WHERE id = $1 FOR UPDATE',
				[id],
			);
			const row = current.rows[0];
			if (!row) return null;
			if (row.name !== doc.name) await db.query('UPDATE releases SET name = $2 WHERE id = $1', [id, doc.name]);

			// After the git ref changes the old commit is no longer valid; it is resolved again.
			const refChanged = row.git_ref !== doc.gitRef && doc.commit === row.commit_sha;
			await importCatalog(db, { releases: [{ ...doc, commit: refChanged ? null : doc.commit }] });
			return getRelease(id, db);
		});
	} catch (err) {
		if (isUniqueViolation(err)) throw new HttpError(409, `Release "${doc.name}" already exists`);
		throw err;
	}
}

export async function deleteRelease(id: string): Promise<boolean> {
	const result = await pool.query('DELETE FROM releases WHERE id = $1', [id]);
	return (result.rowCount ?? 0) > 0;
}

export async function listTargetNames(): Promise<string[]> {
	const { rows } = await pool.query<{ name: string }>('SELECT name FROM targets ORDER BY name');
	return rows.map((r) => r.name);
}
