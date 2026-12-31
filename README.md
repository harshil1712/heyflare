# heyflare

[![License: MIT](https://img.shields.io/badge/license-MIT-black)](LICENSE)

A self-hosted, multi-domain email client that runs entirely on Cloudflare. Add the domains you own,
create addresses on them, and read everything in one calm inbox. Single owner,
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
- **Per-domain assistant** — give each domain instructions and reference files (stored in its own AI Search
  instance) and the composer drafts or rewrites replies from them (Settings → Assistant).
- **MCP server** — AI apps such as Claude connect to `/mcp` over OAuth: they can read and search mail and
  write drafts, never send or permanently delete. Manage connected apps in Settings → Account.
- Keyboard shortcuts, dark mode, two-factor auth, per-mailbox signatures.

## Stack

Cloudflare Workers (Hono) + D1 + R2 + Workers AI + AI Search + KV + Workflows (send timers) + Email Routing/Sending + Web Push ·
React 19 + Vite + Tailwind v4 + Cloudflare Kumo (with Phosphor icons) · postal-mime parses inbound mail.

## Deploy

1. Run `npx wrangler ai-search namespace create heyflare` once; the deploy fails without it. Then
   `npm run build` and `wrangler deploy` (or connect the repo in the Cloudflare dashboard — build `npm run build`, deploy `npx wrangler deploy`).
   The Worker applies its own D1 migrations on first request.
2. Open the worker URL → `/setup` → create the owner login.
3. **Domains:** add a domain under Settings → Domains. The zone must be on Cloudflare (full setup) —
   that's how Email Routing can hand the mail to the Worker. With `CF_API_TOKEN` set
   (Zone → Email Routing → Edit), heyflare enables Email Routing, sets the MX/SPF records, and points the
   catch-all at the Worker by itself — including a guard that never clobbers an existing catch-all unless
   you confirm the takeover. `CF_API_TOKEN` is required for domain setup.
4. **Sending:** outbound mail goes through Cloudflare Email Sending (`send_email` binding) on a paid Workers
   plan, with the domain onboarded in Email Sending.

### Secrets (`.dev.vars.example`)

| Name | Why |
|---|---|
| `CF_API_TOKEN` | Automatic Email Routing + DNS setup |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push — `npm run vapid` generates them |

Bindings that need no secrets: `OAUTH_KV` (KV, OAuth grants/clients for `/mcp`, auto-provisioned) and
`KNOWLEDGE` (AI Search namespace `heyflare`; each domain's assistant gets an instance named by domain id).

### Connecting an MCP client

Point any MCP-capable AI app at the worker — e.g. Claude Code:

```sh
claude mcp add --transport http heyflare https://<your-worker-host>/mcp
```

The first connect opens heyflare's consent page (`/authorize`): log in, pick the scopes
(`mail:read` and/or `mail:write`), and approve. Disconnect apps under Settings → Account → Connected apps.

## Local development

```sh
npm ci
cp .dev.vars.example .dev.vars     # fill in what you need; gitignored
npm run build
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
