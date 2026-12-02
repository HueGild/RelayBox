-- Scope new resumable uploads to their account and serialize purge vs. restore.
ALTER TABLE chunk_uploads ADD COLUMN owner_id TEXT;
ALTER TABLE files ADD COLUMN purge_after INTEGER;
ALTER TABLE files ADD COLUMN purge_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_files_purge_after ON files(purge_after) WHERE purge_after IS NOT NULL;
