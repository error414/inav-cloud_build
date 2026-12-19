-- Builds become releases. A release has its own groups, a group has its own compile tags;
-- the global tag list is gone. Targets inherit every tag of the release and keep only
-- their overrides (deny, or a different default).

ALTER TABLE builds RENAME TO releases;
ALTER TABLE build_targets RENAME TO release_targets;
ALTER TABLE release_targets RENAME COLUMN build_id TO release_id;
ALTER TABLE jobs RENAME COLUMN build_id TO release_id;
ALTER TABLE artifacts RENAME COLUMN build_id TO release_id;
ALTER TABLE build_events RENAME COLUMN build TO release;

-- Defines a job is compiled with on top of its tags ("must be compiled with" of the chosen tags).
ALTER TABLE jobs ADD COLUMN defines text[] NOT NULL DEFAULT '{}';

-- selection: how many of the group's tags the user has to pick
--   any            no restriction
--   at_least_one   one or more
--   only_one       exactly one (the client shows a select)
CREATE TABLE release_groups (
	id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	release_id  bigint NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
	name        text NOT NULL,
	description text NOT NULL DEFAULT '',
	selection   text NOT NULL DEFAULT 'any' CHECK (selection IN ('any', 'at_least_one', 'only_one')),
	position    integer NOT NULL DEFAULT 0,
	UNIQUE (release_id, name)
);

-- visible:
--   always    the user can pick the tag
--   never     the user never sees it; it is compiled in exactly when is_default is set
--   depends   shown only while at least one of depends_on (tag keys of the same release) is picked
CREATE TABLE release_tags (
	id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	release_id   bigint NOT NULL REFERENCES releases (id) ON DELETE CASCADE,
	group_id     bigint NOT NULL REFERENCES release_groups (id) ON DELETE CASCADE,
	key          text NOT NULL,
	description  text NOT NULL DEFAULT '',
	-- Extra defines added to the compilation whenever this tag is picked.
	compile_with text[] NOT NULL DEFAULT '{}',
	visible      text NOT NULL DEFAULT 'always' CHECK (visible IN ('always', 'never', 'depends')),
	depends_on   text[] NOT NULL DEFAULT '{}',
	is_default   boolean NOT NULL DEFAULT false,
	position     integer NOT NULL DEFAULT 0,
	UNIQUE (release_id, key),
	CHECK ((visible = 'depends') = (cardinality(depends_on) > 0))
);
CREATE INDEX release_tags_group_idx ON release_tags (group_id);

-- Tag overrides of one target: denied, or allowed with its own default.
CREATE TABLE release_target_tags (
	release_target_id bigint NOT NULL REFERENCES release_targets (id) ON DELETE CASCADE,
	tag_id            bigint NOT NULL REFERENCES release_tags (id) ON DELETE CASCADE,
	allowed           boolean NOT NULL DEFAULT true,
	is_default        boolean,
	PRIMARY KEY (release_target_id, tag_id),
	CHECK (allowed = (is_default IS NOT NULL))
);

-- Existing data ---------------------------------------------------------------

-- Every tag a release used: its own tags, plus tags that only some target allowed.
CREATE TEMP TABLE old_release_tags ON COMMIT DROP AS
SELECT bt.build_id AS release_id, bt.tag_id, bt.is_default, true AS release_wide
FROM build_tags bt
UNION ALL
SELECT DISTINCT rt.release_id, o.tag_id, false, false
FROM build_target_tags o
JOIN release_targets rt ON rt.id = o.build_target_id
WHERE o.allowed
  AND NOT EXISTS (SELECT 1 FROM build_tags bt WHERE bt.build_id = rt.release_id AND bt.tag_id = o.tag_id);

INSERT INTO release_groups (release_id, name, position)
SELECT x.release_id, x.name, row_number() OVER (PARTITION BY x.release_id ORDER BY x.name)
FROM (
	SELECT DISTINCT o.release_id, COALESCE(NULLIF(t.grp, ''), 'Other') AS name
	FROM old_release_tags o JOIN tags t ON t.id = o.tag_id
) x;

INSERT INTO release_tags (release_id, group_id, key, description, is_default, position)
SELECT o.release_id, g.id, t.key, t.description, o.is_default,
       row_number() OVER (PARTITION BY g.id ORDER BY t.key)
FROM old_release_tags o
JOIN tags t ON t.id = o.tag_id
JOIN release_groups g ON g.release_id = o.release_id AND g.name = COALESCE(NULLIF(t.grp, ''), 'Other');

-- Overrides that still make sense (a denial of a tag the release never had is dropped by the join).
INSERT INTO release_target_tags (release_target_id, tag_id, allowed, is_default)
SELECT o.build_target_id, nt.id, o.allowed, o.is_default
FROM build_target_tags o
JOIN release_targets rt ON rt.id = o.build_target_id
JOIN tags t ON t.id = o.tag_id
JOIN release_tags nt ON nt.release_id = rt.release_id AND nt.key = t.key;

-- A tag that only some targets allowed now belongs to the release, so the other targets deny it.
INSERT INTO release_target_tags (release_target_id, tag_id, allowed, is_default)
SELECT rt.id, nt.id, false, NULL
FROM old_release_tags o
JOIN tags t ON t.id = o.tag_id
JOIN release_tags nt ON nt.release_id = o.release_id AND nt.key = t.key
JOIN release_targets rt ON rt.release_id = o.release_id
WHERE NOT o.release_wide
ON CONFLICT DO NOTHING;

DROP TABLE build_target_tags;
DROP TABLE build_tags;
DROP TABLE tags;

-- The statistics trigger reads the renamed table and columns.
CREATE OR REPLACE FUNCTION record_build_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status <> 'finished' OR (TG_OP = 'UPDATE' AND OLD.status = 'finished') THEN
		RETURN NULL;
	END IF;
	INSERT INTO build_events
		(job_id, finished_at, release, commit_sha, target, tags, result, cached, requests,
		 queue_seconds, build_seconds, worker, attempts)
	SELECT NEW.id, COALESCE(NEW.finished_at, now()), r.name, r.commit_sha, t.name, NEW.tags, NEW.result, NEW.cached,
	       GREATEST(1, (SELECT count(*) FROM job_requests q WHERE q.job_id = NEW.id)),
	       CASE WHEN NOT NEW.cached
	            THEN extract(epoch FROM COALESCE(NEW.started_at, NEW.finished_at, now()) - NEW.created_at) END,
	       CASE WHEN NEW.started_at IS NOT NULL
	            THEN extract(epoch FROM COALESCE(NEW.finished_at, now()) - NEW.started_at) END,
	       (SELECT w.name FROM workers w WHERE w.id = NEW.worker_id),
	       NEW.attempts
	FROM releases r, targets t
	WHERE r.id = NEW.release_id AND t.id = NEW.target_id
	ON CONFLICT (job_id) DO NOTHING;
	RETURN NULL;
END;
$$;
