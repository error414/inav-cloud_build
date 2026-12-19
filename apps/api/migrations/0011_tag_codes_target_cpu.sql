-- A tag can carry a code: a number that stands for the tag where a name does not fit, the
-- way Betaflight numbers its build options. The firmware build asks the API for the codes
-- of its target and writes them into a header. Unique within a release; NULL = no code.
ALTER TABLE release_tags
	ADD COLUMN code integer CHECK (code BETWEEN 1 AND 65535);
CREATE UNIQUE INDEX release_tags_code_idx ON release_tags (release_id, code) WHERE code IS NOT NULL;

-- The processor of the board as the release knows it (e.g. STM32F405XG); '' = not known.
-- Only shown and filtered by in the administration.
ALTER TABLE release_targets
	ADD COLUMN cpu text NOT NULL DEFAULT '' CHECK (char_length(cpu) <= 32);
