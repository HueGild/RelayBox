ALTER TABLE files ADD COLUMN content_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE github_watches ADD COLUMN pending_assets TEXT NOT NULL DEFAULT '{}';
ALTER TABLE github_watches ADD COLUMN checking_until INTEGER;
ALTER TABLE chunk_uploads ADD COLUMN transfer_kind TEXT NOT NULL DEFAULT 'proxy';
CREATE INDEX idx_chunks_pool ON chunk_uploads(pool_id);
