# Design

Single-owner Cloudflare Worker. Inbound mail arrives through Email Routing → the Worker's `email()`
handler parses it with postal-mime, dedupes on `gmail_message_id` (legacy name for the dedupe key), and stores
messages/threads in D1 with bodies, plus R2 for attachments over ~900 KB.

Sender decisions live on `contacts.screen_status` (pending | allowed | blocked) and are owner-wide: the latest
non-pending decision for an address across all of the owner's mailboxes wins. Mail the owner sends marks its
recipients allowed. Inbound that spoofs one of the owner's own addresses is treated as pending, never allowed or blocked.

Triage (Workers AI Clef 2) runs once per delivered message after dedupe and after the sender check —
blocked senders skip it entirely. A spam verdict only files a thread when the sender is pending and the thread
has no message from the owner; it never blocks the sender. Labels and "needs attention" apply per message
unless the owner set them by hand (`*_source = 'user'`).

Sending goes through the `send_email` binding (Cloudflare Email Sending) with Resend as fallback. A draft is
claimed (`status = 'sending'`) before the provider call so double-clicks and beacon+request can't send twice;
the local sent copy is stored after the provider accepts, and a failure there is logged, not thrown. Scheduled
sends and undo-send are the same path: a draft `send_at` timestamp plus a Workflow timer
(`TIMERS`, one `send` kind), with a daily cron backstop that also flips stale `sending` drafts to `failed`
and sweeps expired trash/spam per `deleteAfterDays`.

Web Push relays new-mail notifications through the service worker (`heyflare:new-mail` → cache invalidation
plus the app badge). Retention and cleanup delete attachment blobs/R2 objects via `deleteThreadsCascade`.

The web UI is one responsive React app (no separate mobile tree): sidebar / list / reader, neutral palette with
the per-domain hue as the only colour, thread lists keyset-paginate on `(last_message_at, id)`.
