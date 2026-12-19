-- A tag allowed on a target always states its own default; "default inherited from the
-- build" is no longer a valid override. Existing rows take the build's current default.
UPDATE build_target_tags o
SET is_default = COALESCE(
	(SELECT b.is_default
	 FROM build_targets bt
	 JOIN build_tags b ON b.build_id = bt.build_id AND b.tag_id = o.tag_id
	 WHERE bt.id = o.build_target_id),
	false)
WHERE o.allowed AND o.is_default IS NULL;

-- A denied tag has no default.
UPDATE build_target_tags SET is_default = NULL WHERE NOT allowed;

ALTER TABLE build_target_tags
	ADD CONSTRAINT build_target_tags_default_check CHECK (allowed = (is_default IS NOT NULL));
