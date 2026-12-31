# heyflare

A one-owner webmail app for custom domains: one Worker (Hono, D1, R2, Workers AI, Workflows) and a React SPA.

## Commands

- `npm run check`: type-check the Worker and the web app
- `npm test`: vitest against a local D1
- `npm run build`: build the web app into `dist/`
- Local app: `npm run build`, then `npx wrangler dev -c wrangler.local.jsonc --port 8787`. The README shows how to deliver a test email.

## Deploying

Pushing to `main` deploys to production through Workers Builds, which runs `npm run build`, then `npm run db:migrate && npx wrangler deploy`. Nothing in the repo refers to `db:migrate`, but the build needs it.

## UI

- Cloudflare Kumo (`@cloudflare/kumo`) and Phosphor icons only. No other component library.
- Kumo tokens (`bg-kumo-*`, `text-kumo-*`, `border-kumo-line`), no raw colours and no `dark:` classes. The one exception is the domain colours in `src/web/lib/domains.ts`.
- Run `npx kumo doc <Component>` before using a component.

## Data

- The Worker applies `migrations/` itself. 0001 to 0028 are already live, so never edit them. New ones also go in `src/worker/migrations.ts`.
- `gmail_thread_id`, `gmail_message_id` and `gmail_attachment_id` are old column names, still in use. Nothing in the app talks to Gmail.
- Attachment bytes are in R2 under `att/` and `drafts/`. Everything else is in D1.
- When storing inbound mail fails, throw. `setReject` bounces the mail for good, so it is only for mail that can never be accepted.
- Spam and label prompts in `src/worker/ai/triage.ts` were checked against real mail. Check them again before changing them. The assistant prompt and model in `src/worker/ai/assistant.ts` were compared on sample mail (made-up facts, false claims, injected instructions). Compare again before changing them.
- MCP tools (`src/worker/mcp.ts`) call the same HTTP routes the web app uses, internally — they can never send mail or delete it for good.
- Each domain's AI Search instance is named by the domain id.
