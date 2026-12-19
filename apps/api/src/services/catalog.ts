import type { Db } from '../db.js';
import type { GroupSelection, TagVisibility } from './selection.js';

export interface ReleaseRow {
	id: string;
	name: string;
	git_ref: string;
	commit_sha: string;
}

export interface ReleaseTargetRow {
	release_target_id: string;
	target_id: string;
	name: string;
}

export interface EffectiveTag {
	key: string;
	description: string;
	default: boolean;
	visible: TagVisibility;
	dependsOn: string[];
	/** Extra defines the tag brings into the compilation. */
	compileWith: string[];
}

export interface EffectiveGroup {
	name: string;
	description: string;
	selection: GroupSelection;
	tags: EffectiveTag[];
}

const RELEASE_COLUMNS = 'id, name, git_ref, commit_sha';
// A release without a resolved commit can be neither built nor cached, so it is not offered.
const READY = `status = 'ready' AND commit_sha IS NOT NULL`;

/** Releases offered publicly. */
export async function listReadyReleases(db: Db): Promise<ReleaseRow[]> {
	const { rows } = await db.query<ReleaseRow>(
		`SELECT ${RELEASE_COLUMNS} FROM releases WHERE ${READY} ORDER BY created_at DESC, id DESC`,
	);
	return rows;
}

export async function findReadyRelease(db: Db, name: string): Promise<ReleaseRow | null> {
	const { rows } = await db.query<ReleaseRow>(
		`SELECT ${RELEASE_COLUMNS} FROM releases WHERE name = $1 AND ${READY}`,
		[name],
	);
	return rows[0] ?? null;
}

export async function listReleaseTargets(db: Db, releaseId: string): Promise<string[]> {
	const { rows } = await db.query<{ name: string }>(
		`SELECT t.name
		 FROM release_targets rt JOIN targets t ON t.id = rt.target_id
		 WHERE rt.release_id = $1 AND rt.enabled
		 ORDER BY t.name`,
		[releaseId],
	);
	return rows.map((r) => r.name);
}

export async function findReleaseTarget(db: Db, releaseId: string, target: string): Promise<ReleaseTargetRow | null> {
	const { rows } = await db.query<ReleaseTargetRow>(
		`SELECT rt.id AS release_target_id, t.id AS target_id, t.name
		 FROM release_targets rt JOIN targets t ON t.id = rt.target_id
		 WHERE rt.release_id = $1 AND t.name = $2 AND rt.enabled`,
		[releaseId, target],
	);
	return rows[0] ?? null;
}

/**
 * Groups and tags of a release as one target sees them: every tag of the release unless
 * the target denies it, with the target's own default where it has one. A group left
 * without tags is not listed.
 */
export async function effectiveGroups(db: Db, releaseId: string, releaseTargetId: string): Promise<EffectiveGroup[]> {
	const { rows } = await db.query<{
		group_id: string;
		group_name: string;
		group_description: string;
		selection: GroupSelection;
		key: string;
		description: string;
		compile_with: string[];
		visible: TagVisibility;
		depends_on: string[];
		is_default: boolean;
	}>(
		`SELECT g.id AS group_id, g.name AS group_name, g.description AS group_description, g.selection,
		        t.key, t.description, t.compile_with, t.visible, t.depends_on,
		        COALESCE(o.is_default, t.is_default) AS is_default
		 FROM release_tags t
		 JOIN release_groups g ON g.id = t.group_id
		 LEFT JOIN release_target_tags o ON o.tag_id = t.id AND o.release_target_id = $2
		 WHERE t.release_id = $1 AND COALESCE(o.allowed, true)
		 ORDER BY g.position, g.id, t.position, t.id`,
		[releaseId, releaseTargetId],
	);
	const groups = new Map<string, EffectiveGroup>();
	for (const row of rows) {
		let group = groups.get(row.group_id);
		if (!group) {
			group = { name: row.group_name, description: row.group_description, selection: row.selection, tags: [] };
			groups.set(row.group_id, group);
		}
		group.tags.push({
			key: row.key,
			description: row.description,
			default: row.is_default,
			visible: row.visible,
			dependsOn: row.depends_on,
			compileWith: row.compile_with,
		});
	}
	return [...groups.values()];
}
