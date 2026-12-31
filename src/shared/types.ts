// Shared API types between worker and web.

export type Folder = "inbox" | "archive" | "spam" | "trash";
export type SenderStatus = "pending" | "allowed" | "blocked";

export interface User {
  id: string;
  email: string;
  name: string;
  settings: UserSettings;
  created_at: number;
}

export interface UserSettings {
  theme?: "light" | "dark" | "system";
  undoSendSeconds?: number; // 0 disables
  /** Inbound AI triage (spam/label/importance). Default on when unset. */
  triage?: boolean;
  /** Days to keep Trash and Spam threads (0/unset = keep forever). */
  deleteAfterDays?: number;
}

export interface Mailbox {
  id: string;
  email: string;
  display_name: string;
  domain_id: string | null;
  signature: string;
  created_at: number;
}

export interface Address {
  email: string;
  name: string;
}

export interface Label {
  id: string;
  name: string;
  description: string;
  position: number;
}

export interface ThreadSummary {
  id: string;
  mailbox_id: string;
  subject: string;
  snippet: string;
  folder: Folder;
  unread: boolean;
  important: boolean;
  label_id: string | null;
  has_attachments: boolean;
  participants: Address[];
  last_from: Address;
  message_count: number;
  last_message_at: number;
}

export interface Attachment {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
  is_inline: boolean;
}

export interface Message {
  id: string;
  thread_id: string;
  from: Address;
  to: Address[];
  cc: Address[];
  reply_to: string;
  subject: string;
  date: number;
  snippet: string;
  text_body: string;
  html_body: string; // sanitized-ish (tracker pixels removed). Client must still DOMPurify + sandbox.
  is_from_me: boolean;
  unread: boolean;
  trackers: string[]; // blocked tracker hostnames
  list_unsubscribe: string;
  attachments: Attachment[];
}

export interface ThreadDetail extends ThreadSummary {
  messages: Message[];
  /** Latest sender and their screening decision. */
  sender: { email: string; status: SenderStatus } | null;
  spam_score: number | null;
}

export interface Draft {
  id: string;
  mailbox_id: string;
  thread_id: string | null;
  reply_to_message_id: string | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body_html: string;
  send_at: number | null;
  status: "draft" | "scheduled" | "sending" | "sent" | "failed";
  error: string | null;
  attachments: { id: string; filename: string; mime_type: string; size: number }[];
  created_at: number;
  updated_at: number;
}

export interface Counts {
  inbox: number;
  spam: number;
  drafts: number;
  scheduled: number;
  /** Unread inbox threads per mailbox id. */
  by_mailbox: Record<string, number>;
}

export interface Domain {
  id: string;
  name: string;
  status: "pending" | "active" | "error";
  catch_all_account_id: string | null;
  error: string | null;
  /** Free-text briefing for the domain's assistant (product facts, tone, rules). */
  assistant_instructions: string;
  /** Present on POST /domains and /verify when the catch-all points elsewhere but mail still reaches us. */
  notice?: string | null;
  mailboxes: Mailbox[];
}

export interface TwoFactorStatus {
  enabled: boolean;
  recovery_left: number;
}

// ---------- Endpoint contracts (used by worker routes AND the web client) ----------

export interface ApiErrorBody {
  error: string;
  message?: string;
  mx?: string[];
}

export interface ContactSuggestion {
  email: string;
  name: string;
}
export interface ContactsSuggestResponse {
  contacts: ContactSuggestion[];
}

export interface PasswordChangeBody {
  current: string;
  next: string;
}

export interface TwoFactorSetupResponse {
  secret: string;
  otpauth_url: string;
}
export interface TwoFactorCodeBody {
  code: string;
}
export interface RecoveryCodesResponse {
  ok: boolean;
  recovery_codes: string[];
}
export interface TwoFactorDisableBody {
  password: string;
  code: string;
}

export interface SearchResult {
  threads: ThreadSummary[];
  /** Next page number, or null when this is the last page. */
  next: number | null;
}

export interface KnowledgeItem {
  id: string;
  name: string;
  size: number;
  status: "indexing" | "ready" | "failed";
}

export interface Connection {
  id: string;
  name: string;
  scopes: string[];
  created_at: number;
}
