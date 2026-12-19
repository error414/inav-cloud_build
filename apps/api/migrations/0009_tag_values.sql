-- A tag is a switch (compiled as -D<KEY>) or a whole number (compiled as -D<KEY>=<number>).
-- A number tag is selected like any other tag; value_default is the number it starts with
-- and value_min / value_max are the limits of what the user may enter (NULL = no limit).
-- Existing tags are switches, so they behave as before.
ALTER TABLE release_tags
	ADD COLUMN value_type    text NOT NULL DEFAULT 'switch' CHECK (value_type IN ('switch', 'int')),
	ADD COLUMN value_default integer,
	ADD COLUMN value_min     integer,
	ADD COLUMN value_max     integer,
	ADD CHECK ((value_type = 'int') = (value_default IS NOT NULL)),
	ADD CHECK (value_type = 'int' OR (value_min IS NULL AND value_max IS NULL));
