# API

All endpoints are session-cookie authenticated except `/auth/*`. Everything below is under `/api`.
Scope a request to a subset of mailboxes with `?mailbox=<id>` or `?domain=<id>`; neither means all mailboxes.
Unknown or foreign ids return 404.

## Auth (`/auth`)
- `GET /auth/status` → `{ user, setup_required }`
- `POST /auth/setup` `{ email, name, password }` — first run only
- `POST /auth/login` `{ email, password }` → `{}` or `{ mfa_required, ticket }`
- `POST /auth/login/2fa` `{ ticket, code }`
- `POST /auth/logout`

## Me
- `GET /me` → `{ user, mailboxes, domains: [{id,name}], labels, setup_required }`
- `PATCH /me` `{ name?, settings? }` — `settings`: `{ theme, undoSendSeconds, triage, deleteAfterDays }`
- `POST /me/password` `{ current_password, new_password }`
- `GET/POST /me/2fa[...]` — setup, enable, recovery-codes, disable

## Mail
- `GET /threads?folder=inbox|archive|spam|trash|sent&label=&unread=1&cursor=` → `{ important, threads, next_cursor }`.
  `important` only appears on the first inbox page without a label filter.
- `GET /threads/:id?peek=1` → `ThreadDetail` (marks read unless `peek=1`)
- `POST /threads/actions` `{ ids (≤200), action, folder?, label_id?, on? }` → `{ ok, count }`
  Actions: `move` (inbox|archive|trash), `delete` (permanent, only from trash/spam), `read`, `unread`,
  `spam`, `not_spam`, `label`, `important`.
- `GET /search?q=&cursor=` → `{ threads, next }` — never returns trash or spam
- `GET /counts` → `{ inbox, spam, drafts, scheduled, by_mailbox }` (unread thread counts)
- `GET /contacts/suggest?q=` → `[{ email, name }]`
- `GET /messages/:id/attachments/:attId` — attachment download

## Labels
- `GET/POST /labels`, `PATCH/DELETE /labels/:id` — name ≤ 40 chars (unique, case-insensitive),
  description ≤ 300, max 20 labels, `position` for ordering.

## Drafts & sending
- `GET /drafts`, `GET /drafts/:id`
- `POST /drafts` `{ mailbox_id, to, cc, bcc, subject, body_html, thread_id?, reply_to_message_id?, copy_attachments_from? }`
- `PATCH /drafts/:id`, `DELETE /drafts/:id` — scheduled/sending drafts are locked (409)
- `POST /drafts/:id/attachments` (multipart `file`), `GET|DELETE /drafts/:id/attachments/:attId` — 18 MB total per draft
- `POST /send` `{ draft_id?, mailbox_id?, thread_id?, reply_to_message_id?, to?, cc?, bcc?, subject?, body_html?, send_at?, undo_seconds? }`.
  Omitted fields fall back to the draft's stored values. `undo_seconds` (1–60) stores the draft as
  scheduled for that many seconds so `POST /send/cancel { draft_id }` can pull it back.
- `POST /send/cancel` `{ draft_id }`

## Domains & mailboxes
- `GET /domains`, `POST /domains { name, confirm?, take_over_catch_all? }`
- `POST /domains/:id/verify { take_over_catch_all? }` → domain + `notice` when the catch-all points elsewhere
- `PATCH /domains/:id { catch_all_account_id|null }`, `DELETE /domains/:id`
- `POST /domains/:id/mailboxes { local_part, display_name?, catch_all? }` → `{ mailbox, warning }`
- `PATCH /mailboxes/:id { display_name?, signature? }`, `DELETE /mailboxes/:id`

## Push
- `GET /push/vapid-public-key`, `GET/POST /push/subscriptions`, `DELETE /push/subscriptions`
