-- Which worker gets a job first: a free worker with a higher priority is preferred.
-- Workers of the same priority share the load (the one with fewer running builds goes first).
ALTER TABLE workers ADD COLUMN priority integer NOT NULL DEFAULT 0;
