-- Output of the last build image preparation of a worker (docker build), which runs outside any job.
-- One log per worker: the chunk with seq 1 starts a new one. Kept apart from `workers`,
-- which is read whole for every live overview.
CREATE TABLE worker_image_logs (
	worker_id  bigint PRIMARY KEY REFERENCES workers (id) ON DELETE CASCADE,
	seq        integer NOT NULL,
	log        text NOT NULL,
	started_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);
