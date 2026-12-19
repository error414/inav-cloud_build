-- A tag can require other tags of the same release: while it is selected they are selected
-- too and cannot be deselected.
--   requires             the required tag has to exist; a target that denies it loses this tag as well
--   requires_if_allowed  applies only on targets that have the required tag
-- Existing tags require nothing, so they behave as before.
ALTER TABLE release_tags
	ADD COLUMN requires            text[] NOT NULL DEFAULT '{}',
	ADD COLUMN requires_if_allowed text[] NOT NULL DEFAULT '{}';
