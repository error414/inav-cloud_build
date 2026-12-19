import { Type, type Static } from 'typebox';
import type { Db } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { resolveCommit } from './git.js';

// JSON format of the catalog (both import and export). An example is in docs/catalog.example.json.
//
// Import rules:
//   - a release listed in the file is replaced as a whole (its groups, tags and targets)
//   - releases not in the file stay unchanged
//   - targets are only added to the global list, nothing is deleted from it
//   - a release in the ready state must have a commit; if it is missing, it is resolved from the git ref

export const ReleaseName = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' });
export const TargetName = Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' });
// A tag key is passed to the compiler as -D<KEY>, so it has to be a valid C macro name.
const TAG_KEY_PATTERN = '^[A-Za-z_][A-Za-z0-9_]{0,63}$';
const TAG_KEY = new RegExp(TAG_KEY_PATTERN);
export const TagKey = Type.String({ pattern: TAG_KEY_PATTERN });
export const GroupName = Type.String({ minLength: 1, maxLength: 100, pattern: '\\S' });

export const GroupSelectionSchema = Type.Union(
	[Type.Literal('any'), Type.Literal('at_least_one'), Type.Literal('only_one')],
	{ description: 'any = no restriction, at_least_one = one or more, only_one = exactly one' },
);
export const TagVisibilitySchema = Type.Union(
	[Type.Literal('always'), Type.Literal('never'), Type.Literal('depends')],
	{
		description:
			'always = the user can pick it; never = hidden, compiled in exactly when "default" is true; ' +
			'depends = offered only while at least one tag of "dependsOn" is selected',
	},
);
export const CompileWithSchema = Type.String({
	maxLength: 2000,
	description: 'Defines added to the compilation whenever the tag is selected, separated by commas',
});
export const ReleaseStatusSchema = Type.Union([Type.Literal('draft'), Type.Literal('ready'), Type.Literal('disabled')]);

const TargetObject = Type.Object({
	name: TargetName,
	enabled: Type.Optional(Type.Boolean()),
	tags: Type.Optional(
		Type.Array(
			Type.Object({
				key: TagKey,
				allowed: Type.Optional(Type.Boolean({ description: 'false = the tag is denied for this target' })),
				default: Type.Optional(
					Type.Union([Type.Boolean(), Type.Null()], {
						description: 'Required (true or false) for an allowed tag; ignored for a denied one',
					}),
				),
			}),
			{ description: 'Overrides of the release tags; a tag not listed is inherited from the release' },
		),
	),
});

const TagObject = Type.Object({
	key: TagKey,
	description: Type.Optional(Type.String({ maxLength: 500 })),
	default: Type.Optional(Type.Boolean()),
	compileWith: Type.Optional(CompileWithSchema),
	visible: Type.Optional(TagVisibilitySchema),
	dependsOn: Type.Optional(
		Type.Array(TagKey, { description: 'Tags of this release (of any group); required for visible = depends' }),
	),
});

const GroupObject = Type.Object({
	name: GroupName,
	description: Type.Optional(Type.String({ maxLength: 500 })),
	selection: Type.Optional(GroupSelectionSchema),
	tags: Type.Optional(Type.Array(TagObject)),
});

export const CatalogSchema = Type.Object({
	releases: Type.Optional(
		Type.Array(
			Type.Object({
				name: ReleaseName,
				gitRef: Type.String({ minLength: 1, maxLength: 200 }),
				commit: Type.Optional(
					Type.Union([Type.String({ pattern: '^[0-9a-f]{40}$' }), Type.Null()], {
						description: 'Full commit SHA. Omitted = resolved from gitRef as soon as the release is ready.',
					}),
				),
				status: Type.Optional(ReleaseStatusSchema),
				groups: Type.Optional(Type.Array(GroupObject, { description: 'Groups of compile tags' })),
				targets: Type.Optional(
					Type.Array(Type.Union([TargetName, TargetObject]), {
						description: 'Supported targets; a name is enough, an object only when the target has overrides',
					}),
				),
			}),
		),
	),
});

export type Catalog = Static<typeof CatalogSchema>;

export const ImportSummarySchema = Type.Object({
	releases: Type.Array(
		Type.Object({
			name: Type.String(),
			action: Type.Union([Type.Literal('created'), Type.Literal('updated')]),
			groups: Type.Integer(),
			tags: Type.Integer(),
			targets: Type.Integer(),
		}),
	),
});

export type ImportSummary = Static<typeof ImportSummarySchema>;

function duplicates(values: string[]): string[] {
	const seen = new Set<string>();
	const dup = new Set<string>();
	for (const v of values) (seen.has(v) ? dup : seen).add(v);
	return [...dup];
}

/** "A, B,C" → ['A', 'B', 'C']; throws when a part is not a valid define. */
export function parseCompileWith(text: string, where: string): string[] {
	const parts = [...new Set(text.split(',').map((part) => part.trim()).filter(Boolean))];
	const bad = parts.filter((part) => !TAG_KEY.test(part));
	if (bad.length > 0) throw new HttpError(400, `${where}: "must be compiled with" has an invalid name: ${bad.join(', ')}`);
	return parts;
}

/** Imports a catalog. Call inside a transaction: on error nothing may be saved. */
export async function importCatalog(db: Db, catalog: Catalog): Promise<ImportSummary> {
	const releases = catalog.releases ?? [];

	const dupReleases = duplicates(releases.map((r) => r.name));
	if (dupReleases.length > 0) throw new HttpError(400, `Release is in the file more than once: ${dupReleases.join(', ')}`);

	const summary: ImportSummary = { releases: [] };

	for (const release of releases) {
		const groups = release.groups ?? [];
		const targets = (release.targets ?? []).map((t) => (typeof t === 'string' ? { name: t } : t));
		const allTags = groups.flatMap((g) => g.tags ?? []);
		const keys = new Set(allTags.map((t) => t.key));

		const dupGroups = duplicates(groups.map((g) => g.name.trim()));
		if (dupGroups.length > 0) {
			throw new HttpError(400, `Release ${release.name}: group listed more than once: ${dupGroups.join(', ')}`);
		}
		const dupTags = duplicates(allTags.map((t) => t.key));
		if (dupTags.length > 0) {
			throw new HttpError(400, `Release ${release.name}: tag listed more than once (a tag belongs to one group): ${dupTags.join(', ')}`);
		}
		const dupTargets = duplicates(targets.map((t) => t.name));
		if (dupTargets.length > 0) {
			throw new HttpError(400, `Release ${release.name}: target listed more than once: ${dupTargets.join(', ')}`);
		}

		const upserted = await db.query<{ id: string; created: boolean; status: string; commit_sha: string | null }>(
			`INSERT INTO releases (name, git_ref, commit_sha, status)
			 VALUES ($1, $2, $3, COALESCE($4, 'draft'))
			 ON CONFLICT (name) DO UPDATE SET
			   git_ref = EXCLUDED.git_ref,
			   commit_sha = CASE WHEN $5 THEN EXCLUDED.commit_sha ELSE releases.commit_sha END,
			   status = COALESCE($4, releases.status),
			   updated_at = now()
			 RETURNING id, (xmax = 0) AS created, status, commit_sha`,
			[release.name, release.gitRef, release.commit ?? null, release.status ?? null, release.commit !== undefined],
		);
		const releaseId = upserted.rows[0]!.id;

		if (upserted.rows[0]!.status === 'ready' && !upserted.rows[0]!.commit_sha) {
			let commit: string | null;
			try {
				commit = await resolveCommit(config.inavRepoUrl, release.gitRef);
			} catch (err) {
				throw new HttpError(502, `Release ${release.name}: failed to resolve the commit from ${config.inavRepoUrl}: ${(err as Error).message}`);
			}
			if (!commit) {
				throw new HttpError(400, `Release ${release.name}: git ref "${release.gitRef}" does not exist in repository ${config.inavRepoUrl}`);
			}
			await db.query('UPDATE releases SET commit_sha = $2 WHERE id = $1', [releaseId, commit]);
		}

		// Tags and target overrides go with the groups (ON DELETE CASCADE).
		await db.query('DELETE FROM release_groups WHERE release_id = $1', [releaseId]);
		await db.query('DELETE FROM release_targets WHERE release_id = $1', [releaseId]);

		const tagIds = new Map<string, string>();
		for (const [groupIndex, group] of groups.entries()) {
			const groupRow = await db.query<{ id: string }>(
				`INSERT INTO release_groups (release_id, name, description, selection, position)
				 VALUES ($1, $2, $3, $4, $5) RETURNING id`,
				[releaseId, group.name.trim(), group.description ?? '', group.selection ?? 'any', groupIndex],
			);
			for (const [tagIndex, tag] of (group.tags ?? []).entries()) {
				const where = `Release ${release.name}, tag ${tag.key}`;
				const visible = tag.visible ?? 'always';
				const dependsOn = visible === 'depends' ? [...new Set(tag.dependsOn ?? [])] : [];
				if (visible === 'depends') {
					if (dependsOn.length === 0) throw new HttpError(400, `${where}: "depends on" needs at least one tag`);
					if (dependsOn.includes(tag.key)) throw new HttpError(400, `${where}: a tag cannot depend on itself`);
					const missing = dependsOn.filter((key) => !keys.has(key));
					if (missing.length > 0) {
						throw new HttpError(400, `${where}: depends on a tag that is not in the release: ${missing.join(', ')}`);
					}
				}
				const compileWith = parseCompileWith(tag.compileWith ?? '', where).filter((key) => key !== tag.key);
				const tagRow = await db.query<{ id: string }>(
					`INSERT INTO release_tags
					   (release_id, group_id, key, description, compile_with, visible, depends_on, is_default, position)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
					[
						releaseId,
						groupRow.rows[0]!.id,
						tag.key,
						tag.description ?? '',
						compileWith,
						visible,
						dependsOn,
						tag.default ?? false,
						tagIndex,
					],
				);
				tagIds.set(tag.key, tagRow.rows[0]!.id);
			}
		}

		for (const target of targets) {
			const where = `Release ${release.name}, target ${target.name}`;
			const dupOverrides = duplicates((target.tags ?? []).map((t) => t.key));
			if (dupOverrides.length > 0) throw new HttpError(400, `${where}: tag listed more than once: ${dupOverrides.join(', ')}`);

			const targetRow = await db.query<{ id: string }>(
				`INSERT INTO targets (name) VALUES ($1)
				 ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
				 RETURNING id`,
				[target.name],
			);
			const releaseTarget = await db.query<{ id: string }>(
				'INSERT INTO release_targets (release_id, target_id, enabled) VALUES ($1, $2, $3) RETURNING id',
				[releaseId, targetRow.rows[0]!.id, target.enabled ?? true],
			);
			for (const tag of target.tags ?? []) {
				const tagId = tagIds.get(tag.key);
				if (!tagId) throw new HttpError(400, `${where}: tag "${tag.key}" is not in any group of the release`);
				const allowed = tag.allowed ?? true;
				// An override either denies the tag or allows it with its own default;
				// a tag without an override is simply inherited from the release.
				if (allowed && typeof tag.default !== 'boolean') {
					throw new HttpError(400, `${where}: tag "${tag.key}" needs "default": true or false (or "allowed": false)`);
				}
				await db.query(
					'INSERT INTO release_target_tags (release_target_id, tag_id, allowed, is_default) VALUES ($1, $2, $3, $4)',
					[releaseTarget.rows[0]!.id, tagId, allowed, allowed ? tag.default : null],
				);
			}
		}

		summary.releases.push({
			name: release.name,
			action: upserted.rows[0]!.created ? 'created' : 'updated',
			groups: groups.length,
			tags: allTags.length,
			targets: targets.length,
		});
	}

	return summary;
}

/**
 * Returns the catalog in a format that can be imported again.
 * `releaseId` limits the output to one release; `expanded` writes every target as
 * an object (for the admin UI editor), otherwise a target without overrides is written as just its name.
 */
export async function exportCatalog(
	db: Db,
	options: { releaseId?: string; expanded?: boolean } = {},
): Promise<Catalog> {
	const only = [options.releaseId ?? null];
	const releases = await db.query<{
		id: string;
		name: string;
		git_ref: string;
		commit_sha: string | null;
		status: 'draft' | 'ready' | 'disabled';
	}>(
		'SELECT id, name, git_ref, commit_sha, status FROM releases WHERE $1::bigint IS NULL OR id = $1 ORDER BY created_at, id',
		only,
	);
	const groups = await db.query<{
		id: string;
		release_id: string;
		name: string;
		description: string;
		selection: 'any' | 'at_least_one' | 'only_one';
	}>(
		`SELECT id, release_id, name, description, selection FROM release_groups
		 WHERE $1::bigint IS NULL OR release_id = $1 ORDER BY position, id`,
		only,
	);
	const tags = await db.query<{
		group_id: string;
		key: string;
		description: string;
		compile_with: string[];
		visible: 'always' | 'never' | 'depends';
		depends_on: string[];
		is_default: boolean;
	}>(
		`SELECT group_id, key, description, compile_with, visible, depends_on, is_default FROM release_tags
		 WHERE $1::bigint IS NULL OR release_id = $1 ORDER BY position, id`,
		only,
	);
	const targets = await db.query<{ id: string; release_id: string; name: string; enabled: boolean }>(
		`SELECT rt.id, rt.release_id, t.name, rt.enabled
		 FROM release_targets rt JOIN targets t ON t.id = rt.target_id
		 WHERE $1::bigint IS NULL OR rt.release_id = $1 ORDER BY t.name`,
		only,
	);
	const overrides = await db.query<{
		release_target_id: string;
		key: string;
		allowed: boolean;
		is_default: boolean | null;
	}>(
		`SELECT o.release_target_id, t.key, o.allowed, o.is_default
		 FROM release_target_tags o JOIN release_tags t ON t.id = o.tag_id
		 WHERE $1::bigint IS NULL OR t.release_id = $1 ORDER BY t.key`,
		only,
	);


	return {
		releases: releases.rows.map((r) => ({
			name: r.name,
			gitRef: r.git_ref,
			commit: r.commit_sha,
			status: r.status,
			groups: groups.rows
				.filter((g) => g.release_id === r.id)
				.map((g) => ({
					name: g.name,
					description: g.description,
					selection: g.selection,
					tags: tags.rows
						.filter((t) => t.group_id === g.id)
						.map((t) => ({
							key: t.key,
							description: t.description,
							default: t.is_default,
							compileWith: t.compile_with.join(', '),
							visible: t.visible,
							dependsOn: t.depends_on,
						})),
				})),
			targets: targets.rows
				.filter((t) => t.release_id === r.id)
				.map((t) => {
					const own = overrides.rows.filter((o) => o.release_target_id === t.id);
					// A target without overrides is written as just its name.
					if (!options.expanded && t.enabled && own.length === 0) return t.name;
					return {
						name: t.name,
						enabled: t.enabled,
						tags: own.map((o) => ({ key: o.key, allowed: o.allowed, default: o.is_default })),
					};
				}),
		})),
	};
}
