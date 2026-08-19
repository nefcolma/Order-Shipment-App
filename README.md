# Smart Cremation — Order Management & Shipment App

Internal ops tool for Smart Cremation: import daily CET spreadsheets, enforce
state-specific hold periods, queue and batch shipments, track them via
EasyPost, and surface operational anomalies automatically. Full product spec
lives in [`docs/spec/`](docs/spec/) (`01-SPEC.md`, `02-BLUEPRINT.md`,
`03-TODO.md`, and the original PDF).

**Live**: https://order-shipment-app.neftali-7ee.workers.dev

For architecture decisions, real-world data quirks discovered while building
this, and lessons learned (including two real production bugs caught and
fixed), see [`CLAUDE.md`](CLAUDE.md) — it's the running engineering log for
this project and the first thing to read before making changes.

## Status

Working end-to-end: upload a CET file → it's validated and deduplicated →
hold periods are calculated per state → orders queue automatically →
"Generate Today's Orders" produces an organized, downloadable spreadsheet →
EasyPost tracking updates flow back in → a dashboard and automatic anomaly
detection surface problems without anyone asking. See the checklist in
`CLAUDE.md` for exactly which spec milestones are done vs. open.

## Tech stack

Cloudflare-native, single Worker (not classic Pages Functions — this app
needs Cron Triggers, which Pages Functions can't run):

| Layer | Choice |
|---|---|
| Frontend | React + TypeScript (Vite), served as static assets from the Worker |
| API | [Hono](https://hono.dev), same Worker |
| Database | Cloudflare D1 (SQLite), queried with [Kysely](https://kysely.dev) |
| File storage | Cloudflare R2 (CET uploads, generated reports) |
| Background jobs | Cloudflare Cron Trigger (every 15 min) — hold release, EasyPost sync, anomaly scan |
| Shipment tracking | EasyPost API (Basic Auth) + webhooks (HMAC-verified) |
| Tests | Vitest (unit tests for the date/hold-math, parser, dedupe, and webhook-signature logic) |

## Getting started on a new machine

```bash
git clone https://github.com/nefcolma/Order-Shipment-App.git
cd Order-Shipment-App
npm install
```

### Local development

1. Copy the secrets template and fill in real values:
   ```bash
   cp .dev.vars.example .dev.vars
   ```
   Edit `.dev.vars` and set `EASYPOST_API_KEY` (ask Neftali, or use your own
   EasyPost test-mode key) and `EASYPOST_WEBHOOK_SECRET` (any random string —
   local dev can't receive real webhooks anyway, since EasyPost can't reach
   `localhost`). `.dev.vars` is gitignored — it never leaves your machine.

2. Apply the database schema to a local, fully offline D1 simulation (no
   Cloudflare account needed for this step):
   ```bash
   npm run db:migrate:local
   ```

3. Build the frontend once, then start the dev server:
   ```bash
   npm run build
   npx wrangler dev
   ```
   Open http://localhost:8787 — since there's no admin account in your local
   database yet, use "Set up the first admin account" on the login page.

4. Run tests / typecheck while developing:
   ```bash
   npm test          # or: npx vitest run
   npm run typecheck
   ```

### Deploying (pushes to the real, live app)

Requires being logged into the correct Cloudflare account:
```bash
npx wrangler whoami   # should show Neftali@colma.com's Account
# if not:
npx wrangler login
```

Then:
```bash
npm run build
npx wrangler deploy
```

Secrets (`EASYPOST_API_KEY`, `EASYPOST_WEBHOOK_SECRET`) are already set on
the deployed Worker — they live on Cloudflare's side, not in the repo, so
you don't need to re-set them unless rotating a key:
```bash
npx wrangler secret put EASYPOST_API_KEY
```

If you ever add a new database migration file:
```bash
npx wrangler d1 migrations apply order-shipment-db --remote
```

### GitHub access on a new machine

```bash
gh auth login
```
Follow the interactive (browser-based) flow — this is safer than reusing a
long-lived personal access token across machines. Once authenticated, `git
push` / `git pull` work normally.

## Project layout

```
src/            React frontend (pages, components, API client)
worker/         Backend: Hono routes, D1 access (Kysely), business logic
  lib/          Pure(ish) domain logic — hold-date math, CET parsing,
                dedupe, EasyPost client/webhook, anomaly rules
  jobs/         Cron-triggered background jobs
  routes/       HTTP route handlers
migrations/     D1 schema migrations (source of truth for the database)
docs/spec/      The original product specification (do not edit — reference only)
```
