-- The commit a job was requested for. The cache key is made from it, so the job has to be built
-- from the same commit even if the release moves to another one while the job waits in the queue.
-- NULL = a job from before this column; it follows the commit of its release.
ALTER TABLE jobs ADD COLUMN commit_sha text;

UPDATE jobs j SET commit_sha = r.commit_sha
FROM releases r
WHERE r.id = j.release_id AND j.status IN ('queued', 'running');

-- The statistics record the commit the job was really built from.
CREATE OR REPLACE FUNCTION record_build_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status <> 'finished' OR (TG_OP = 'UPDATE' AND OLD.status = 'finished') THEN
		RETURN NULL;
	END IF;
	INSERT INTO build_events
		(job_id, finished_at, release, commit_sha, target, tags, result, cached, requests,
		 queue_seconds, build_seconds, worker, attempts)
	SELECT NEW.id, COALESCE(NEW.finished_at, now()), r.name, COALESCE(NEW.commit_sha, r.commit_sha), t.name, NEW.tags, NEW.result, NEW.cached,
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
