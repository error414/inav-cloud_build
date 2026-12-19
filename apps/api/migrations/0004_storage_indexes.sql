-- Storage cleanup checks whether anything in the DB still references a file in S3.
CREATE INDEX jobs_log_s3_key_idx ON jobs (log_s3_key) WHERE log_s3_key IS NOT NULL;
CREATE INDEX artifacts_log_s3_key_idx ON artifacts (log_s3_key) WHERE log_s3_key IS NOT NULL;
CREATE INDEX artifacts_s3_key_idx ON artifacts (s3_key);
