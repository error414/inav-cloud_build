-- A target can give a number tag its own number and its own limits (a smaller cache on a
-- board with less memory). NULL = as in the release. Only an allowed override carries them.
ALTER TABLE release_target_tags
	ADD COLUMN value_default integer,
	ADD COLUMN value_min     integer,
	ADD COLUMN value_max     integer,
	ADD CHECK (allowed OR (value_default IS NULL AND value_min IS NULL AND value_max IS NULL));
