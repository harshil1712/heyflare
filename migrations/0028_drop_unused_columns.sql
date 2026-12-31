-- Columns left from Gmail sync and removed features that nothing reads.
DROP INDEX IF EXISTS idx_threads_reply_later;
DROP INDEX IF EXISTS idx_threads_set_aside;
DROP INDEX IF EXISTS idx_threads_bubble;
DROP INDEX IF EXISTS idx_threads_bundle;

ALTER TABLE accounts DROP COLUMN provider;
ALTER TABLE accounts DROP COLUMN access_token;
ALTER TABLE accounts DROP COLUMN refresh_token;
ALTER TABLE accounts DROP COLUMN token_expires_at;
ALTER TABLE accounts DROP COLUMN history_id;
ALTER TABLE accounts DROP COLUMN initial_sync_done;
ALTER TABLE accounts DROP COLUMN initial_sync_page_token;
ALTER TABLE accounts DROP COLUMN initial_sync_count;
ALTER TABLE accounts DROP COLUMN sync_status;
ALTER TABLE accounts DROP COLUMN sync_error;
ALTER TABLE accounts DROP COLUMN last_synced_at;
ALTER TABLE accounts DROP COLUMN cover_art;
ALTER TABLE accounts DROP COLUMN avatar_url;
ALTER TABLE accounts DROP COLUMN photos_synced_at;
ALTER TABLE accounts DROP COLUMN contacts_changed_at;
ALTER TABLE accounts DROP COLUMN scopes;
ALTER TABLE accounts DROP COLUMN calendar_error;
ALTER TABLE accounts DROP COLUMN gmail_watch_expiration;
ALTER TABLE accounts DROP COLUMN gmail_watch_resource_id;

ALTER TABLE contacts DROP COLUMN notes;
ALTER TABLE contacts DROP COLUMN avatar_url;
ALTER TABLE contacts DROP COLUMN bundled;
ALTER TABLE contacts DROP COLUMN message_count;

ALTER TABLE threads DROP COLUMN custom_subject;
ALTER TABLE threads DROP COLUMN seen;
ALTER TABLE threads DROP COLUMN reply_later;
ALTER TABLE threads DROP COLUMN reply_later_at;
ALTER TABLE threads DROP COLUMN set_aside;
ALTER TABLE threads DROP COLUMN set_aside_at;
ALTER TABLE threads DROP COLUMN bubble_up_at;
ALTER TABLE threads DROP COLUMN bubbled;
ALTER TABLE threads DROP COLUMN merged_into;
ALTER TABLE threads DROP COLUMN note;
ALTER TABLE threads DROP COLUMN trackers_blocked;
ALTER TABLE threads DROP COLUMN bundle_id;

ALTER TABLE messages DROP COLUMN gmail_labels_json;
ALTER TABLE messages DROP COLUMN size_estimate;

ALTER TABLE attachments DROP COLUMN r2_key;
