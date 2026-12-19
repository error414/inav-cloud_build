-- Build workers. Each has its own token (the DB stores only its hash).
CREATE TABLE workers (
	id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	name          text NOT NULL UNIQUE,
	token_hash    text NOT NULL UNIQUE,
	paused        boolean NOT NULL DEFAULT false,
	-- Reported by the worker on registration:
	hostname      text,
	version       text,
	runtime       text,
	capacity      integer NOT NULL DEFAULT 1,
	-- Reported by the worker in the heartbeat:
	accepting     boolean NOT NULL DEFAULT true,
	note          text,
	system        jsonb,
	ip            text,
	registered_at timestamptz,
	last_seen_at  timestamptz,
	created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE jobs
	ADD COLUMN worker_id        bigint REFERENCES workers (id) ON DELETE SET NULL,
	ADD COLUMN heartbeat_at     timestamptz,
	ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false,
	ADD COLUMN stage            text,
	ADD COLUMN log_seq          integer NOT NULL DEFAULT 0,
	ADD COLUMN log_s3_key       text;

CREATE INDEX jobs_running_idx ON jobs (heartbeat_at) WHERE status = 'running';

-- Log of a running build, in chunks. After completion the whole log moves to S3
-- (jobs.log_s3_key) and the chunks are deleted.
CREATE TABLE job_logs (
	job_id     uuid NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
	seq        integer NOT NULL,
	chunk      text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (job_id, seq)
);
