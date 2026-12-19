import type { Db } from '../db.js';
import {
	targetView,
	type GroupSelection,
	type LinkedTag,
	type SelectionGroup,
	type TagOverride,
	type TagVisibility,
	type TagType,
	type TargetView,
	type ValueTag,
} from '@inav-cloud-build/selection';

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

export interface EffectiveTag extends LinkedTag {
	// The number part is always filled in here (LinkedTag leaves it optional).
	type: TagType;
	value: ValueTag['value'];
	min: ValueTag['min'];
	max: ValueTag['max'];
	description: string;
	/** The number that stands for the tag; null = it has none. */
	code: number | null;
	/** Extra defines the tag brings into the compilation. */
	compileWith: string[];
}

export interface EffectiveGroup extends SelectionGroup<EffectiveTag> {
	description: string;
}

/** A release as one target sees it. */
export type TargetCatalog = TargetView<EffectiveTag, EffectiveGroup>;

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

/** Every tag of the release that carries a code, whatever the targets do with it, sorted by code. */
export async function listReleaseCodes(db: Db, releaseId: string): Promise<Array<{ key: string; code: number }>> {
	const { rows } = await db.query<{ key: string; code: number }>(
		'SELECT key, code FROM release_tags WHERE release_id = $1 AND code IS NOT NULL ORDER BY code',
		[releaseId],
	);
	return rows;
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
 * Groups and tags of a release as one target sees them: every tag of the release the target
 * can have (see targetView), with the target's own default where it has one, and the tags
 * it cannot have with the reason.
 */
export async function effectiveGroups(db: Db, releaseId: string, releaseTargetId: string): Promise<TargetCatalog> {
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
		requires: string[];
		requires_if_allowed: string[];
		is_default: boolean;
		value_type: TagType;
		value_default: number | null;
		value_min: number | null;
		value_max: number | null;
		code: number | null;
		override_allowed: boolean | null;
		override_default: boolean | null;
		override_value: number | null;
		override_min: number | null;
		override_max: number | null;
	}>(
		`SELECT g.id AS group_id, g.name AS group_name, g.description AS group_description, g.selection,
		        t.key, t.description, t.compile_with, t.visible, t.depends_on, t.requires, t.requires_if_allowed,
		        t.is_default, t.value_type, t.value_default, t.value_min, t.value_max, t.code,
		        o.allowed AS override_allowed, o.is_default AS override_default,
		        o.value_default AS override_value, o.value_min AS override_min, o.value_max AS override_max
		 FROM release_tags t
		 JOIN release_groups g ON g.id = t.group_id
		 LEFT JOIN release_target_tags o ON o.tag_id = t.id AND o.release_target_id = $2
		 WHERE t.release_id = $1
		 ORDER BY g.position, g.id, t.position, t.id`,
		[releaseId, releaseTargetId],
	);
	const groups = new Map<string, EffectiveGroup>();
	const overrides: TagOverride[] = [];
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
			requires: row.requires,
			requiresIfAllowed: row.requires_if_allowed,
			compileWith: row.compile_with,
			type: row.value_type,
			value: row.value_default,
			min: row.value_min,
			max: row.value_max,
			code: row.code,
		});
		if (row.override_allowed !== null) {
			overrides.push({
				key: row.key,
				allowed: row.override_allowed,
				default: row.override_default,
				value: row.override_value,
				min: row.override_min,
				max: row.override_max,
			});
		}
	}
	return targetView<EffectiveTag, EffectiveGroup>([...groups.values()], overrides);
}
