-- Persist an upload's identity and completion state across Worker invocations.
ALTER TABLE chunk_uploads ADD COLUMN file_id TEXT;
ALTER TABLE chunk_uploads ADD COLUMN completed_at INTEGER;
ALTER TABLE chunk_uploads ADD COLUMN touched_at INTEGER;
