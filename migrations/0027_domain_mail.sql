-- Domain mail only: ordinary folders, owner-wide labels, importance, and stored draft attachments.
-- Gmail accounts and their mail are left in place (hidden by the app) until they are deleted on purpose.

-- Counts are now a plain indexed query, so drop the trigger-maintained tables first:
-- their triggers would otherwise fire for every row the folder rename below touches.
DROP TRIGGER IF EXISTS counts_threads_ai;
DROP TRIGGER IF EXISTS counts_threads_ad;
DROP TRIGGER IF EXISTS counts_threads_au;
DROP TRIGGER IF EXISTS counts_bundles_ai;
DROP TRIGGER IF EXISTS counts_bundles_au;
DROP TRIGGER IF EXISTS counts_bundles_ad;
DROP TRIGGER IF EXISTS counts_accounts_ad;
DROP TABLE IF EXISTS counters;
DROP TABLE IF EXISTS screener_senders;
DROP TABLE IF EXISTS bundle_match_counts;

-- Folders: inbox | archive | spam | trash.
UPDATE threads SET bucket = 'inbox' WHERE bucket IN ('imbox', 'feed', 'paper_trail', 'screener');
UPDATE threads SET bucket = 'spam' WHERE bucket = 'screened_out';
-- Old junk shouldn't light up a badge: spam and trash threads are read.
UPDATE threads SET unread = 0 WHERE bucket IN ('spam', 'trash');

-- Sender decisions: pending | allowed | blocked.
UPDATE contacts SET screen_status = 'allowed' WHERE screen_status IN ('imbox', 'feed', 'paper_trail');
UPDATE contacts SET screen_status = 'blocked' WHERE screen_status = 'screened_out';
CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts(email);

-- Labels belong to the owner, not to one mailbox. The description tells the classifier when to use the label.
DROP TABLE IF EXISTS thread_labels;
DROP TABLE IF EXISTS labels;
CREATE TABLE labels (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, name)
);
INSERT INTO labels (id, user_id, name, description, position, created_at)
SELECT lower(hex(randomblob(16))), u.id, d.name, d.description, d.position, CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM users u
CROSS JOIN (
  SELECT 0 AS position, 'Support' AS name, 'A user or potential customer of the product asking a question, reporting a problem, requesting a refund or cancellation, or giving feedback' AS description
  UNION ALL SELECT 1, 'Billing', 'Receipts, invoices, payouts, subscriptions, and tax documents from a company or payment service'
  UNION ALL SELECT 2, 'Security & legal', 'Vulnerability reports, abuse, privacy or data deletion requests, copyright, and legal notices'
  UNION ALL SELECT 3, 'Updates', 'Automated messages from an online service: notifications, sign-in links, verification codes, newsletters, and product announcements'
  UNION ALL SELECT 4, 'Outreach', 'An unsolicited pitch: someone selling, promoting, or proposing a partnership, sponsorship, link exchange, guest post, collaboration, job, or investment'
) d;

-- *_source is 'auto' (classifier) or 'user'; the classifier never overwrites a 'user' choice.
ALTER TABLE threads ADD COLUMN label_id TEXT;
ALTER TABLE threads ADD COLUMN label_source TEXT;
ALTER TABLE threads ADD COLUMN important INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN important_source TEXT;
ALTER TABLE threads ADD COLUMN spam_score REAL;
CREATE INDEX IF NOT EXISTS idx_threads_label ON threads(label_id);

-- Attachments on drafts, so scheduled mail can carry files. Bytes live in R2 under drafts/<draftId>/<id>.
CREATE TABLE draft_attachments (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  filename TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_draft_attachments_draft ON draft_attachments(draft_id);

-- Attachment bytes are R2-only now; the D1 blob tier is gone.
DROP TABLE IF EXISTS attachment_blobs;

-- FTS is gone; search is an instr() scan instead. Triggers first, then the virtual tables.
DROP TRIGGER IF EXISTS threads_fts_ai;
DROP TRIGGER IF EXISTS threads_fts_ad;
DROP TRIGGER IF EXISTS threads_fts_au;
DROP TRIGGER IF EXISTS messages_fts_ai;
DROP TRIGGER IF EXISTS messages_fts_ad;
DROP TRIGGER IF EXISTS messages_fts_au;
DROP TABLE IF EXISTS threads_fts;
DROP TABLE IF EXISTS messages_fts;

-- Removed features (all empty in practice, apart from MCP token hashes and the push cooldown log).
DROP TABLE IF EXISTS bundles;
DROP TABLE IF EXISTS api_tokens;
DROP TABLE IF EXISTS push_notify_log;
DROP TABLE IF EXISTS oauth_states;
DROP TABLE IF EXISTS app_secrets;
DROP TABLE IF EXISTS address_book;
DROP TABLE IF EXISTS brand_logos;
