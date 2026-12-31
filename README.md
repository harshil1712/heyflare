# heyflare

[![License: MIT](https://img.shields.io/badge/license-MIT-black)](LICENSE)

A self-hosted, multi-domain email client that runs entirely on Cloudflare. Add the domains you own,
create addresses on them, and read everything in one calm inbox. Single owner, minimal monochrome UI,
no external services beyond Cloudflare itself.

## Features

- **One inbox for many domains** — every address on every domain, in a single list, filterable by domain or address.
- **Sender screening** — mark a sender blocked and their mail goes to spam, on every mailbox you own.
  Your own addresses can never be blocked.
- **AI triage** — new mail is classified by Workers AI (Clef 2, running in your own Cloudflare account):
  spam score ≥ 0.8 files the thread to spam, a priority ≥ 2 marks it "needs attention", and it can pick one
  of your labels. The subject, sender, snippet, and a slice of the body text go to Workers AI; nothing leaves
  your account. Turn it off in Settings → Mail.
- **Labels** — up to 20, each with a description that tells the filter when to apply it.
- **Compose** — write as any of your addresses, attachments, autosaved drafts, undo send (server-side),
  and scheduled sending up to a year out.
- **Web Push** — notifications on desktop, Android, and installed iOS PWAs, with an app badge.
- Keyboard shortcuts, dark mode, two-factor auth, per-mailbox signatures.

## Stack

Cloudflare Workers (Hono) + D1 + R2 + Workers AI + Workflows (send timers) + Email Routing/Sending + Web Push ·
React 19 + Vite + Tailwind v4 + shadcn/ui · postal-mime parses inbound mail.

## Deploy

1. `npm run build`, then `wrangler deploy` (or connect the repo in the Cloudflare dashboard — build `npm run build`, deploy `npx wrangler deploy`).
   The Worker applies its own D1 migrations on first request.
2. Open the worker URL → `/setup` → create the owner login.
3. **Domains:** add a domain under Settings → Domains. The zone must be on Cloudflare (full setup) —
   that's how Email Routing can hand the mail to the Worker. With `CF_API_TOKEN` set
   (Zone → Email Routing → Edit), heyflare enables Email Routing, sets the MX/SPF records, and points the
   catch-all at the Worker by itself — including a guard that never clobbers an existing catch-all unless
   you confirm the takeover. Without it, follow the DNS records and routing steps shown in Settings.
4. **Sending:** uses the `send_email` binding when the account has Cloudflare Email Sending enabled;
   otherwise set `RESEND_API_KEY` as a fallback.

### Secrets (`.dev.vars.example`)

| Name | Why |
|---|---|
| `CF_API_TOKEN` | Automatic Email Routing + DNS setup |
| `SESSION_SECRET` | Session cookie signing |
| `RESEND_API_KEY` | Fallback for sending when Email Sending isn't enabled |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push — `npm run vapid` generates them |

## Local development

```sh
npm ci
cp .dev.vars.example .dev.vars     # fill in what you need; gitignored
npm run build
npx wrangler d1 migrations apply heyflare-db --local -c wrangler.local.jsonc
npx wrangler dev -c wrangler.local.jsonc --port 8787
```

`wrangler.local.jsonc` is the gitignored scratch config — same bindings as `wrangler.jsonc`
but the AI binding runs locally (no remote/paid calls). Everything else — D1, R2, Workflows,
`send_email` — is simulated by workerd.

Deliver a test message to any configured address:

```sh
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=sender@example.com&to=you@yourdomain.dev" \
  --data-binary @test.eml
```

## Tests

```sh
npm run check   # type-check worker + web
npm test        # vitest against a real (local) D1
npm run build
```
