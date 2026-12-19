-- Catalog: what can be built -----------------------------------------------

-- Global list of targets (boards).
CREATE TABLE targets (
	id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	name text NOT NULL UNIQUE
);

-- Global list of allowed build tags.
CREATE TABLE tags (
	id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	key         text NOT NULL UNIQUE,
	description text NOT NULL DEFAULT '',
	grp         text NOT NULL DEFAULT ''
);

-- Build = one firmware version offered by the service.
CREATE TABLE builds (
	id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	name         text NOT NULL UNIQUE,
	git_ref      text NOT NULL,
	commit_sha   text,
	image        text,
	image_digest text,
	status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ready', 'disabled')),
	created_at   timestamptz NOT NULL DEFAULT now(),
	updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Tags allowed for a build (they apply to all its targets unless a target overrides them).
CREATE TABLE build_tags (
	build_id   bigint NOT NULL REFERENCES builds (id) ON DELETE CASCADE,
	tag_id     bigint NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
	is_default boolean NOT NULL DEFAULT false,
	PRIMARY KEY (build_id, tag_id)
);

-- Targets supported by a build.
CREATE TABLE build_targets (
	id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	build_id  bigint NOT NULL REFERENCES builds (id) ON DELETE CASCADE,
	target_id bigint NOT NULL REFERENCES targets (id) ON DELETE CASCADE,
	enabled   boolean NOT NULL DEFAULT true,
	UNIQUE (build_id, target_id)
);

-- Tag overrides for a specific target:
--   allowed = false     the tag is disallowed for the target
--   allowed = true      the tag is allowed (even if the build does not have it in general)
--   is_default = NULL   the default state is inherited from the build (false for an added tag)
CREATE TABLE build_target_tags (
	build_target_id bigint NOT NULL REFERENCES build_targets (id) ON DELETE CASCADE,
	tag_id          bigint NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
	allowed         boolean NOT NULL DEFAULT true,
	is_default      boolean,
	PRIMARY KEY (build_target_id, tag_id)
);

-- Results and queue ---------------------------------------------------------

-- A finished hex in S3. cache_key = hash of (commit, target, tags, image); it serves as the cache.
CREATE TABLE artifacts (
	id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	cache_key  text NOT NULL UNIQUE,
	build_id   bigint REFERENCES builds (id) ON DELETE SET NULL,
	target     text NOT NULL,
	tags       text[] NOT NULL DEFAULT '{}',
	filename   text NOT NULL,
	s3_key     text NOT NULL,
	log_s3_key text,
	size_bytes bigint NOT NULL,
	sha256     text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL
);
CREATE INDEX artifacts_expires_at_idx ON artifacts (expires_at);

-- Job queue. Status: queued → running → finished; result says how the job ended.
CREATE TABLE jobs (
	id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	build_id     bigint NOT NULL REFERENCES builds (id) ON DELETE CASCADE,
	target_id    bigint NOT NULL REFERENCES targets (id) ON DELETE CASCADE,
	tags         text[] NOT NULL DEFAULT '{}',
	cache_key    text NOT NULL,
	status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished')),
	result       text CHECK (result IN ('ok', 'failed', 'timeout', 'worker_lost', 'canceled', 'expired')),
	cached       boolean NOT NULL DEFAULT false,
	progress     smallint NOT NULL DEFAULT 0,
	attempts     integer NOT NULL DEFAULT 0,
	error        text,
	artifact_id  bigint REFERENCES artifacts (id) ON DELETE SET NULL,
	created_at   timestamptz NOT NULL DEFAULT now(),
	started_at   timestamptz,
	finished_at  timestamptz,
	CHECK ((status = 'finished') = (result IS NOT NULL))
);
-- The same build may be queued or running only once; further requests join it.
CREATE UNIQUE INDEX jobs_active_cache_key_idx ON jobs (cache_key) WHERE status IN ('queued', 'running');
CREATE INDEX jobs_queue_idx ON jobs (created_at) WHERE status = 'queued';

-- Who requested a job. Basis for the per-IP limits (concurrent jobs, jobs per hour).
-- client_ip is an IPv4 address or an IPv6 /64 prefix.
CREATE TABLE job_requests (
	job_id     uuid NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
	client_ip  text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (job_id, client_ip)
);
CREATE INDEX job_requests_ip_idx ON job_requests (client_ip, created_at);
