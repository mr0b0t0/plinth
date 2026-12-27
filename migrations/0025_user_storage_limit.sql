-- Per-user override of MAX_STORAGE_BYTES_PER_USER, in bytes; NULL = the instance's default. Set with
-- the admin command (set-storage-limit), like users.artifact_limit.
ALTER TABLE users ADD COLUMN storage_limit_bytes INTEGER;
