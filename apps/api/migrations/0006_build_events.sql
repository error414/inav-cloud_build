-- Statistics: one row per finished job, kept independently of the job history.
--
-- The row copies everything it needs (names instead of ids, no foreign keys), so it
-- survives the cleanup of old jobs and the deletion of a build, target or worker.
-- It holds no IP address: only how many requests the job served.
CREATE TABLE build_events (
	id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	-- Not a foreign key on purpose; unique so that a job is never counted twice.
	job_id        uuid NOT NULL UNIQUE,
	finished_at   timestamptz NOT NULL,
	build         text NOT NULL,
	commit_sha    text,
	target        text NOT NULL,
	tags          text[] NOT NULL DEFAULT '{}',
	result        text NOT NULL,
	-- true = answered from the hex cache, nothing was built.
	cached        boolean NOT NULL,
	-- How many requests the job served: 1, plus those that joined it while it was queued or running.
	requests      integer NOT NULL DEFAULT 1,
	-- Time in the queue before a worker took the job (NULL for a cached answer).
	queue_seconds real,
	-- Time on the worker, from the last start to the end (NULL if the job never started).
	build_seconds real,
	worker        text,
	attempts      integer NOT NULL DEFAULT 0
);
CREATE INDEX build_events_finished_at_idx ON build_events (finished_at);

-- A trigger rather than application code: a job ends in several places (worker report,
-- lost worker, queue timeout, cancel, cached answer) and none of them can be forgotten.
CREATE FUNCTION record_build_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status <> 'finished' OR (TG_OP = 'UPDATE' AND OLD.status = 'finished') THEN
		RETURN NULL;
	END IF;
	INSERT INTO build_events
		(job_id, finished_at, build, commit_sha, target, tags, result, cached, requests,
		 queue_seconds, build_seconds, worker, attempts)
	SELECT NEW.id, COALESCE(NEW.finished_at, now()), b.name, b.commit_sha, t.name, NEW.tags, NEW.result, NEW.cached,
	       GREATEST(1, (SELECT count(*) FROM job_requests r WHERE r.job_id = NEW.id)),
	       CASE WHEN NOT NEW.cached
	            THEN extract(epoch FROM COALESCE(NEW.started_at, NEW.finished_at, now()) - NEW.created_at) END,
	       CASE WHEN NEW.started_at IS NOT NULL
	            THEN extract(epoch FROM COALESCE(NEW.finished_at, now()) - NEW.started_at) END,
	       (SELECT w.name FROM workers w WHERE w.id = NEW.worker_id),
	       NEW.attempts
	FROM builds b, targets t
	WHERE b.id = NEW.build_id AND t.id = NEW.target_id
	ON CONFLICT (job_id) DO NOTHING;
	RETURN NULL;
END;
$$;

CREATE TRIGGER jobs_record_build_event
	AFTER INSERT OR UPDATE OF status ON jobs
	FOR EACH ROW EXECUTE FUNCTION record_build_event();

-- Jobs that finished before this migration and are still in the history.
INSERT INTO build_events
	(job_id, finished_at, build, commit_sha, target, tags, result, cached, requests,
	 queue_seconds, build_seconds, worker, attempts)
SELECT j.id, j.finished_at, b.name, b.commit_sha, t.name, j.tags, j.result, j.cached,
       GREATEST(1, (SELECT count(*) FROM job_requests r WHERE r.job_id = j.id)),
       CASE WHEN NOT j.cached THEN extract(epoch FROM COALESCE(j.started_at, j.finished_at) - j.created_at) END,
       CASE WHEN j.started_at IS NOT NULL THEN extract(epoch FROM j.finished_at - j.started_at) END,
       (SELECT w.name FROM workers w WHERE w.id = j.worker_id),
       j.attempts
FROM jobs j
JOIN builds b ON b.id = j.build_id
JOIN targets t ON t.id = j.target_id
WHERE j.status = 'finished' AND j.finished_at IS NOT NULL;
