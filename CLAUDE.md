# Smart Cremation — Order Management & Shipment App

Internal ops tool: import CET spreadsheets, enforce state hold periods, queue and
batch shipments, track them via EasyPost, reconcile invoices against Odoo, and
surface operational anomalies. Full spec lives in `docs/spec/` (SPEC, BLUEPRINT,
TODO, and the original 35-page PDF). Build toward all 8 milestones; UI is
functional-first, polish comes later (explicit user instruction).

## Architecture decisions

- **Cloudflare-native, single Worker** (not classic Pages Functions): Workers with
  `assets` directory serves the React SPA; the same Worker runs the Hono API,
  Cron Triggers, and (later) Queue consumers. Chosen over Pages Functions because
  Pages Functions cannot run Cron Triggers, and this app's spec requires a
  midnight-Central release job, periodic EasyPost/Odoo reconciliation, and an
  anomaly scan — all schedule-driven. `run_worker_first: ["/api/*"]` routes API
  calls to Hono; everything else falls back to the SPA (`not_found_handling:
  single-page-application`).
- **DB**: D1 (SQLite dialect), queried with **Kysely** (typed query builder, not
  an ORM) via `kysely-d1`. Maps the spec's Postgres/Prisma recommendation onto
  Cloudflare's actual SQL offering. IDs are `crypto.randomUUID()` TEXT primary
  keys, generated in application code (SQLite has no server-side UUID default).
  Timestamps are ISO-8601 UTC strings; business-day/hold logic converts to
  `America/Chicago` only at the calculation boundary.
- **Files**: R2 (`FILES` binding) for original CET/invoice uploads and generated
  reports.
- **Background jobs**: Cron Trigger fires every 15 min (`worker/index.ts`
  `scheduled()`); each job (midnight hold release, catch-up, EasyPost/Odoo
  reconciliation, anomaly scan) checks `job_runs` to decide if it's actually due,
  so a 15-min cadence still gives correct once-per-day / N-per-day behavior and
  free catch-up after downtime. CET import is currently processed synchronously
  in the request; move to a Cloudflare Queue if 10k-row imports prove too slow
  for one request (spec target: <2 min for 10k rows).
- **XLSX parsing/writing**: `xlsx` (SheetJS), works in Workers with
  `nodejs_compat`. Never coerce Contract Number or Zip to numbers — always read
  as string (leading zeros matter).
- **Auth**: custom email+password (PBKDF2 via Web Crypto `SubtleCrypto`, not
  bcrypt — bcrypt isn't available in the Workers runtime) + signed session
  cookies backed by a `sessions` D1 table. Satisfies the spec ("secure password
  policy OR managed OIDC provider" — OIDC not required). Role guard
  (`OPERATIONS`/`ADMIN`) enforced in Worker middleware, never just in the UI.
- **AI explanation layer** (spec Layer 3 anomaly engine): Anthropic Claude API,
  called server-side. Never send raw PII (names/addresses/phone/email) — only
  Contract Number / order ID and non-PII features, per spec §11 privacy rules.
- **EasyPost / Odoo**: real credentials not yet supplied (spec's own open
  items). Build behind a clean adapter interface; degrade gracefully (spec
  requires core app to keep working if either integration is down).

## Real CET file quirks (from actual sample files, not just the spec doc)

Two real files were used as schema reference:
`SMART FILE_FL, AZ, NV, OR, WA, TX, & CA_05072026.xlsx` (operational, 8 rows) and
`Legacy Link - SMART FILE_..._06012026.xlsx` (63 rows). Both live on the user's
Desktop — never commit them to the repo (private, contain real PII).

- The operational file **omits `Secondary Address` entirely** (not just blank —
  the column doesn't exist). Header matching must be by name, not position, and
  must tolerate missing optional columns.
- Beneficiary headers are `"Beneficiary -Last Name"`, `"Beneficiary -First Name"`,
  `"Beneficiary -Middle Name"`, `"Beneficiary -Prefix"` — space *before* the
  hyphen, none *after*. This differs from the spec doc's `"Beneficiary - Last
  Name"`. Header canonicalization must strip ALL whitespace + lowercase before
  comparing (not just trim), or these won't match.
- `Sale Date` / `Sale Entry` are stored as **text**, format `M/D/YY` (2-digit
  year, e.g. `"5/7/26"` → 2026-05-07), not Excel date serials. Parser must
  handle both text `M/D/YY`/`M/D/YYYY` and numeric Excel serials defensively.
- `Contract No.` values seen: 12–13 digit numeric-looking strings, no leading
  zeros in the sample — but the spec mandates preserving them if present, so
  always parse with `raw: false` in SheetJS and never let it infer a number type.
- `State` values in real data are already clean 2-letter uppercase codes.
- `Sales Status Cd` was `"Open"` and `Sales Need type Cd` was `"PN"` on every
  sampled row — no observed enum elsewhere in the samples; per spec, preserve
  verbatim, do not validate against an inferred enum.

## Lessons learned

- **Wrangler must be v4+**, not v3. `assets.run_worker_first` only accepts an
  array of route patterns (vs. boolean-only) starting in v4;
  `@cloudflare/workers-types` must be bumped to the matching v5 line or npm's
  peer-dependency resolution fails.
- **The Browser-pane `preview_start({name})` tool resolves `.claude/launch.json`
  relative to the original session's working directory, not any directory
  reached via `Bash cd` mid-session.** For a project living outside that root
  (this app lives in a sibling folder to the original session dir), don't rely
  on it — start the dev server directly via `Bash` with `run_in_background:
  true`, then `preview_start({url: "http://localhost:8787"})` /
  `navigate({url})` instead of `preview_start({name})`.
- Wrangler's local dev **does not auto-fire Cron Triggers**; test with
  `curl http://localhost:8787/cdn-cgi/local/scheduled`.
- `npx wrangler d1 migrations apply order-shipment-db --local` works fully
  offline (no Cloudflare account needed) — use this for all schema iteration;
  only needs real `wrangler login` at actual deploy time.

## Repo / deploy status

- GitHub remote (`nefcolma/Order-Shipment-App`) not yet connected — local `gh`
  and SSH auth are both broken (`gh auth status` shows invalid token, SSH gets
  "Permission denied (publickey)"). User needs to fix auth (or push manually)
  before this can be pushed.
- Never deployed to Cloudflare yet — no real D1 database or R2 bucket created
  in the account, `wrangler.jsonc`'s `database_id` is still a placeholder.

## Milestone status

See `docs/spec/03-TODO.md` for the original checklist. Working through it in
order since later milestones depend on earlier ones (EasyPost needs orders to
exist, anomalies need imports/shipments to exist, etc). Update this section as
milestones land.

- [x] Milestone 0 — scaffold (Worker + assets + D1 + R2 + Hono + React, verified
      booting locally)
- [ ] Milestone 1 — foundation (schema done as part of scaffold; auth, audit
      service, R2 storage service, hold_rules CRUD+seed still open)
- [ ] Milestone 2 — CET import + duplicate prevention
- [ ] Milestone 3 — hold engine + ship queue
- [ ] Milestone 4 — shipping batches + 4-report engine
- [ ] Milestone 5 — EasyPost integration
- [ ] Milestone 6 — dashboard + anomaly engine (rules, stats, AI explanation)
- [ ] Milestone 7 — invoices + Odoo reconciliation
- [ ] Milestone 8 — hardening (security/E2E/load tests, acceptance checklist)
