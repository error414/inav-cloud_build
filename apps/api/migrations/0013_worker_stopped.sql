-- A worker that shut down cleanly says goodbye, so it shows as offline right away
-- instead of only after the silence limit. Cleared on the next registration.
ALTER TABLE workers ADD COLUMN stopped boolean NOT NULL DEFAULT false;
