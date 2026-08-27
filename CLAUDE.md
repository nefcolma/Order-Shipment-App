# Smart Cremation — Order Management & Shipment App

Internal ops tool: import CET spreadsheets, enforce state hold periods, queue and
batch shipments, track them via EasyPost, reconcile invoices against Odoo, and
surface operational anomalies. Full spec lives in `docs/spec/` (SPEC, BLUEPRINT,
TODO, and the original 35-page PDF). Build toward all 8 milestones; UI is
functional-first, polish comes later (explicit user instruction).

**Language: all UI text and user-facing copy is English, always** — the user's
own prompts are in Spanish and will keep being in Spanish, but that's the
prompt language, not the product's. Confirmed explicitly after the customer
portal first shipped with Spanish copy (a reasonable guess since the portal is
customer-facing and the user writes in Spanish, but wrong) and had to be
translated. Applies to every surface: staff app, customer portal, error
messages returned by the API, audit-log reasons — everything a person reads.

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
- **`kysely-d1`'s `.transaction()`/`.beginTransaction()` throws `"Transactions
  are not supported yet."`** (checked directly in
  `node_modules/kysely-d1/dist/index.js` — not just undocumented, actually
  unimplemented). For anything the spec requires atomic (e.g. CET import:
  batch record + orders + issues must commit together or not at all), build
  each statement with Kysely for type safety via `.compile()` (never touches
  the DB) and execute the array through D1's own native `env.DB.batch()`,
  which Cloudflare's docs confirm is a true atomic transaction. See
  `worker/db/batch.ts` (`runAtomicBatch`).
- **Inside a `d1.batch()` call, avoid Kysely's chunked multi-row
  `INSERT ... VALUES (...), (...), ...` shape** — hit `"too many SQL
  variables at offset 1002"` in local dev with only ~295 total bound
  parameters across 2 statements (SQLite's real limit is ~999, so this
  wasn't an actual parameter-count problem — something about multi-row
  VALUES specifically, mixed with another statement, inside one batch() call
  breaks the local D1 simulator's parameter counting). Fixed by switching to
  Cloudflare's own documented bulk-insert pattern instead: one statement per
  row (same SQL shape, different bound params), not chunked multi-row
  inserts. Confirmed working for both an 8-row and a 63-row real import.
  Re-test this if ever revisiting multi-row inserts — may be fixed in a
  later wrangler/miniflare version, or may also affect real (non-local) D1.
- **The Workers runtime hard-caps PBKDF2 at 100,000 iterations** — Web
  Crypto throws `NotSupportedError: Pbkdf2 failed: iteration counts above
  100000 are not supported` above that (a documented DoS-prevention limit).
  `wrangler dev`'s local simulator does **not** enforce this — the original
  210,000-iteration constant (following OWASP's general guidance, higher
  than Workers actually allows) worked perfectly in every local test and
  only failed the first time it ran on the real platform, on the very
  first production bootstrap call. Always sanity-check platform-specific
  runtime limits like this against real Workers, not just local dev, before
  they're load-bearing. Fixed by lowering `PBKDF2_ITERATIONS` in
  `worker/lib/passwords.ts` to 100,000 (the actual ceiling).
- **This machine has more than one Cloudflare-connected project on different
  accounts** (this app on `neftali@colma.com`; an unrelated "Inversiones"
  project on `josias.martin@hotmail.com`) sharing one global Wrangler OAuth
  session — a `wrangler deploy` from here once silently succeeded against
  the *wrong* account because whichever project last ran `wrangler login`
  wins for every directory. Fixed (2026-08-24) using Wrangler 4's
  per-directory named auth profiles: `npx wrangler auth create shipment`
  (real interactive OAuth login, run by the user — an agent can't complete
  this step) then `npx wrangler auth activate shipment` bound the profile
  to this exact folder; `npx wrangler d1 list --profile shipment` (showing
  the real `order-shipment-db`) was the read-only way to confirm the right
  account *before* activating. `account_id` (`7eec16d3425b7746f801bcb25bacf285`)
  is now also pinned directly in `wrangler.jsonc`, so a deploy from this
  folder can never silently resolve to a different account again even if
  the active-profile bookkeeping ever gets confused. Note: `wrangler whoami
  --profile <name>` is rejected ("only works on the currently active
  profile") — that flag only works with commands that make real API calls
  (`d1 list`, `deploy --dry-run`, etc.), not identity-check commands.

## Repo / deploy status

- **Live**: https://order-shipment-app.neftali-7ee.workers.dev (Cloudflare
  account: Neftali@colma.com's Account). D1 database `order-shipment-db`
  (id `545faca1-6387-4594-8448-eafdafeb45ee`) and R2 bucket
  `order-shipment-files` created and migrated. `EASYPOST_API_KEY` and
  `EASYPOST_WEBHOOK_SECRET` set as Worker secrets (production-mode EasyPost
  key — real key, not a sandbox one). EasyPost webhook `hook_
  579211aa9c0c11f1b8466f83aad53f09` registered against the real deployed
  URL. Admin account bootstrapped immediately after first successful
  deploy (`neftali@updurns.com`) to close the window where the
  self-disabling bootstrap endpoint would otherwise be reachable by anyone
  who found the URL first.
- GitHub remote (`nefcolma/Order-Shipment-App`, private) connected via a
  user-supplied classic PAT (`gh auth login --with-token`, stored in the
  system keychain by `gh` itself — never written to a file in this repo).
  Pushed to `main`.
- Redeploy after any change: `npm run build && npx wrangler deploy`.
  Re-run `npx wrangler d1 migrations apply order-shipment-db --remote`
  after adding new migration files.

## Milestone status

See `docs/spec/03-TODO.md` for the original checklist. Working through it in
order since later milestones depend on earlier ones (EasyPost needs orders to
exist, anomalies need imports/shipments to exist, etc). Update this section as
milestones land.

- [x] Milestone 0 — scaffold (Worker + assets + D1 + R2 + Hono + React, verified
      booting locally)
- [x] Milestone 1 — foundation: PBKDF2 auth + sessions, self-disabling
      bootstrap, RBAC middleware, append-only audit log, R2 storage helpers,
      hold_rules CRUD+seed. Verified end-to-end via curl.
- [x] Milestone 2 — CET import + duplicate prevention: header
      canonicalization (handles real-file quirks), date/state/zip/contract
      normalization, all-or-nothing required-field validation, in-file +
      against-existing + file-hash duplicate detection, atomic commit,
      OPERATIONAL vs HISTORICAL_BACKFILL modes. Verified end-to-end against
      both real sample files (8 and 63 rows) plus synthetic edge-case files
      for every duplicate/rejection/backfill scenario. Hold-date math
      cross-checked against a real Memorial Day skip in the actual data.
      Not yet built at that point: ship queue UI, admin ±1 override endpoint,
      midnight release Cron job (landed in Milestone 3 below).
- [x] Milestone 3 — admin ±1 hold-override endpoint (bounded by
      nextBusinessDay/previousBusinessDay, never earlier than Sale Entry,
      RBAC + audit trail), orders list with filters + detail-with-timeline,
      ship-queue read endpoint, midnight release Cron job (runs every 15 min,
      idempotent, self-catching-up, tracked in job_runs). Verified live: a
      real WA order's release date moved via override with full audit trail;
      the Cron job released 51 real ON_HOLD orders in one tick (confirmed
      idempotent — a second run released 0). UI still pending (functional
      React app comes after the backend loop is complete).
- [x] Milestone 4 — shipping batches + 4-report engine: atomic
      reserve-orders → generate-4-reports → commit-or-rollback (spec §16.4),
      idempotency-key double-click protection, formula-injection sanitizer
      (spec §17, tested), void endpoint (releases orders back to queue,
      records reason, blocks double-void). Report templates are explicit
      placeholders (spec §23 leaves exact columns open) but Report 1
      ("Qualified Shipping List") is real, correct, organized output —
      downloaded and verified an actual generated XLSX: real preserved
      Contract Numbers, correct per-state grouping, correct hold
      days/release dates matching the hand-verified math from Milestone 2.
      This is the "return the organized spreadsheet" half of the user's
      original request, fully working end-to-end; the EasyPost half
      (Milestone 5) still needs to feed tracking data back into these
      reports.
- [x] Functional UI (not a milestone in the original numbering, but
      necessary to actually use everything above): login + self-service
      first-admin bootstrap, sidebar nav, CET upload with history/issues,
      orders search, ship queue with generate-batch, shipping-batch
      detail/download/void, and admin pages for hold rules/users/audit log.
      Plain functional styling (burgundy accent, Inter, light mode) per
      explicit user instruction to skip Bento-grid/glassmorphism polish for
      now. Verified live in-browser (not just curl): logged in, navigated
      every page, confirmed real data renders correctly (75 orders, correct
      status badges, both shipping batches with correct COMPLETE/VOIDED
      status, all 7 hold rules editable). No console errors besides the
      expected pre-login 401 from the session check.
- [x] Milestone 5 — EasyPost integration: client (createTracker/getTracker,
      Basic Auth per their docs), status normalizer, webhook handler with
      HMAC signature verification ported line-for-line from EasyPost's own
      Node SDK source (fetched from GitHub — includes a real, non-obvious
      "weight" field float-serialization quirk their own client works
      around; independently tested against Node's crypto module, not just
      self-consistency), event dedup, shipment-status precedence rules
      (locking RETURN_TO_SENDER/CANCELED, non-locking DELIVERY_EXCEPTION/
      ADDRESS_CHANGE_REQUIRED, monotonic transit progression), automatic
      high-priority anomaly creation for return-to-sender, best-effort
      address-change detection (no dedicated EasyPost status for this —
      keyword-matched against tracking_details messages, flagged as
      needing refinement once real carrier messages are observed),
      reconciliation Cron job with staleness-triggered anomalies, and a
      manual admin resync endpoint. Everything is built and typechecked
      but **not live-tested** — no real EasyPost credentials were available
      while building it. `EASYPOST_API_KEY` / `EASYPOST_WEBHOOK_SECRET` are
      wired as Worker secrets (never sent to the frontend); see `.dev.vars.
      example`. Found and fixed a real routing bug during this work: a
      Hono sub-app mounted at bare `/api/v1` leaked its own `requireAuth`
      wildcard middleware onto sibling routes (including the necessarily-
      public EasyPost webhook) — always mount an auth-gated sub-router at
      its own specific prefix, never at a shared root others also live
      under.
- [x] Milestone 6 (partial: Layers 1-2, dashboard) — anomaly engine +
      dashboard: fixed a real gap found while building this — shipment
      tracking updates were only ever written to the `shipments` row, never
      propagated to the parent `orders.order_status`, so an order would
      stay stuck at LABEL_CREATED forever even after delivery; added
      `propagateStatusToOrder` in shipmentSync.ts with the same
      never-regress/locking-exception shape as the shipment-level sync.
      Layer 1 (deterministic): missing daily upload, orders overdue for
      shipment, inconsistent shipment dates, report not generated by
      cutoff, conflicting duplicates — plus return-to-sender/address-change
      (already reactive from Milestone 5). Layer 2 (statistical): unusual
      daily import volume vs. trailing baseline, elevated return-to-sender
      rate vs. baseline — both explicitly skip evaluation rather than
      false-positive when there isn't enough history yet (spec's
      anti-noise requirement). All thresholds centralized as named
      constants in anomalyRules.ts pending admin-configurability (spec
      wants this eventually; not built). Anomalies are idempotent
      (upsert by finding_type+scope, auto-resolve when the condition
      clears) and never invented. Dashboard covers all 4 required areas
      + data freshness. Anomalies management page (resolve/dismiss) built
      too. Verified live: real conflicting-duplicate finding detected,
      displayed, resolved through the actual UI, confirmed via the
      Resolved filter. **Not built**: Layer 3 (AI explanation/
      prioritization) and STATE_NO_SHIPMENTS_TODAY (needs a historical
      shipping-pattern baseline per state, deferred) — flagged separately,
      not silently dropped.
- [x] Milestone 4.5 — real 4-report format replaces the Milestone 4
      placeholders: the spec's "4 reports" turned out to mean something
      concrete once real bulk label-purchase upload files were provided —
      see "Real bulk-shipping report format" below. `reportTemplates.ts`
      (the old REPORT_1-4 placeholders) is deleted; `report_files.
      template_key` is now one of `SMART_INDIVIDUAL` / `SMART_COMBINED` /
      `LEGACY_INDIVIDUAL` / `LEGACY_COMBINED`, validated at the app layer
      (migration 0004 dropped the DB-level CHECK — this categorization has
      already changed once). CET import now requires a `category` field
      (`SMART` or `LEGACY`, migration 0003) selected at upload time — see
      below for why it can't be inferred from row data. Orders imported
      before migration 0003 have `category = NULL`; `POST /shipping-batches`
      excludes them from every bucket (left in the ship queue, untouched)
      and records a `SHIPPING_BATCH_ORDERS_SKIPPED_UNCATEGORIZED` audit
      entry rather than guessing. Tests: `shipmentGrouping.test.ts` (6),
      `bulkShippingReport.test.ts` (4).
- [x] Admin data-deletion tools (not a milestone in the original numbering,
      but explicitly requested): `DELETE /api/v1/imports/:importId`
      (cascading — the batch plus every order it produced) and
      `DELETE /api/v1/orders/:orderId` (single order), both ADMIN-only, both
      wired into the Imports/Orders pages behind a confirmation card. Both
      share one safety rule: **blocked (409) if a real shipment/label
      already exists** (`shipments` row present) — this is the same
      before-a-label-is-created line the user independently defined for the
      customer portal's own cancel-shipment rule (see "Customer-facing
      tracking portal" below), reused here for consistency. Cascading delete
      handles `shipping_batch_orders` links (recomputing the parent
      `shipping_batches.order_count` afterward), nulls dangling
      `import_issues.existing_order_id`/`prior_batch_id` references, deletes
      the original R2 upload, and records a full pre-delete snapshot to
      `audit_log` (the only remaining record once a row is gone). The 50
      pre-existing NULL-category orders were explicitly left alone per user
      instruction — not touched by this feature. Verified end-to-end against
      local D1 (bootstrap admin, real CET upload, real shipping-batch
      generation, a locally-inserted fake `shipments` row to prove the block
      path, then the unblocked delete path) — confirmed both the DB
      cascade and the R2 object removal, not just the API response.
- [ ] Milestone 7 — invoices + Odoo reconciliation
- [ ] Milestone 8 — hardening (security/E2E/load tests, acceptance checklist)

## Real bulk-shipping report format (supersedes the Milestone 4 placeholders)

The spec's "4 report templates" are not 4 different column layouts — they're
one fixed layout (a bulk label-purchase upload format: master row per order +
item rows for each product line) split into 4 files by two independent
booleans, confirmed against 4 real user-provided sample files
(`legacy-combined`, `legacy-individual`, `smart-combined`,
`smart-individual-aug-19-2026.xls` — inspected via `scripts/inspect-xlsx.mjs`
/ `check-precision.mjs`, never committed, same real-PII policy as the CET
samples above):

- **Smart vs Legacy**: determined by *which CET file an order was imported
  from* (plain "SMART FILE" vs "Legacy Link - SMART FILE"), not derivable
  from row data — both file formats have identical columns. This is why
  `POST /imports/cet` now requires an explicit `category` field from the
  uploader (confirmed with the user) rather than trying to infer it.
- **Combined vs Individual**: two orders ship together ("Combined") only
  when they share **both** the same last name **and** the same normalized
  delivery address — address alone is not enough (user explicitly corrected
  an initial address-only hypothesis, which would wrongly combine unrelated
  people who happen to share an address, e.g. different families at the
  same funeral home). Implemented in `worker/lib/shipmentGrouping.ts` +
  `worker/lib/nameParsing.ts` (last-name extraction prefers
  `beneficiary_last_name` when the recipient source is BENEFICIARY, else
  parses purchaser_name's "Last, First Middle" format, else falls back to
  the last token of shipping_recipient_name).
- **Legacy-specific formatting**: Delivery Address/Name gets a `Legacy_`
  prefix, Delivery Address/Street2 gets a literal `"Legacy Link"`, and
  Legacy orders get one extra product line (a $3 "Legacy Link QR CODE" SKU
  75469) that Smart orders don't — Smart is 2 fixed product lines totaling
  $51.41, Legacy is those same 2 plus the QR line totaling $54.41. All of
  this — the company/invoice-address constants, the fixed product SKUs/
  prices, the Legacy_ /Legacy Link conventions — is hardcoded in
  `worker/lib/bulkShippingReport.ts` as named constants with comments,
  since none of it is derivable from CET data; it's the business's own
  fixed sender info and product catalog.
- Order Number is written as a **string** cell (not a formatted number),
  matching the existing Contract Number convention — avoids Excel's
  `8.476E+12` scientific-notation *display* artifact that the real sample
  files exhibit when opened (confirmed via raw `.v`/`.w` cell inspection
  that the underlying value is never actually corrupted — display-only,
  and only ever affects files opened elsewhere, never this app's own
  exports).

## EasyPost shipment-visibility investigation (2026-08-19)

User reported labels "created yesterday" not appearing anywhere in the app.
Root-caused as **not a bug**: those specific EasyPost shipments (destination
states outside the 7 this app supports, no `shipments` row, no order/name
match against any of the 41 real orders at the time, a different warehouse-
origin/reference-numbering scheme) belong to Updurns' separate general
retail-shipping operation, not the CET-based cremation-order system this app
manages — the webhook handler is correctly ignoring them by original design
(it only tracks shipments created through this app's own association flow).
Separately confirmed: `"Legacy_[Name]"`-prefixed tracking numbers (e.g. a
real UPS tracking code the user provided) come from a bare EasyPost Tracker
registration (no Shipment object) — a different, apparently manual creation
path than this app's own "UPD-"-branded shipments, consistent with "Legacy"
meaning historical/manually-handled cremation orders.

## Customer-facing tracking portal (2026-08-20)

The screenshot promised in the deferred section below arrived (a Mercado
Libre order-detail page) and resolved both open questions from that note,
via `AskUserQuestion`:

- **Lookup key**: Contract Number ("Order Number" on the bulk shipping
  report — same field) is the single public lookup key across all 3 stages
  of an order's life, not a strict EasyPost tracking number — a real
  tracking number doesn't exist until a label is created, so it can't be
  the *only* key if pre-shipment status/cancel needs to work at all.
- **Order-ownership proof when linking to an account**: none beyond
  knowing the Contract Number, for now — explicit user decision ("sin
  verificar contacto, dejando todo listo para una futura migración").
  `customer_order_links.verification_method` is always `'NONE'` today,
  existing specifically so a future migration can record something
  stronger without a schema change.

Fully separate identity realm from staff (own tables `customers`/
`customer_sessions`/`customer_login_attempts`, own session cookie
`osa_customer_session`, own middleware `requireCustomerAuth`) — mirrors the
proven staff-auth pattern (`worker/lib/passwords.ts` reused unchanged,
`worker/lib/sessions.ts` mirrored as `worker/lib/customerSessions.ts` with
a 30-day TTL instead of staff's 12-hour one) but can never satisfy staff
`requireAuth` or vice versa. Migration `0005_customer_portal.sql`.

The one piece of real logic — what stage a customer sees and whether they
can still self-cancel — lives in exactly one place,
`worker/lib/customerOrderView.ts` (`buildCustomerOrderView`, unit-tested),
reused by the anonymous `/api/v1/track/:contractNumber` endpoint, the
authenticated order-detail endpoint, and the cancel endpoint's own guard so
the three can never drift apart:
- **BEFORE** (cancel allowed): no `shipments` row exists yet at all. This
  is deliberately the *same* boundary already used for admin order/import
  deletion (see below) — "no shipment row yet" is this app's one shared
  definition of "nothing irreversible has happened yet," not three
  separately-invented rules.
- **DURING**: a `shipments` row exists and isn't `DELIVERED` — carrier +
  tracking number shown, no cancel.
- **AFTER**: `DELIVERED` (or `HISTORICAL_UNRECONCILED`) — per explicit user
  instruction, *only* "Detalle de la compra" is shown, no actions at all.
- `CANCELED` short-circuits to its own message regardless of shipment data.

Deliberate, stated scope omission: **no payment/price/product-line data**
anywhere in the portal — the screenshot's card/amount line has no backing
data in this schema (Milestone 7 isn't built), and the SMART/LEGACY
product-line constants in `bulkShippingReport.ts` are internal
shipping-label catalog data, not a customer-facing purchase record.
"Detalle de la compra" is order number, recipient, address, and sale date
only.

New public routes: `/track` (anonymous lookup), `/portal/login`,
`/portal/register` (carries a `contract_number` query param over from
`/track` to auto-link on signup), `/portal` ("mis compras" + add-by-number),
`/portal/orders/:id` (the actual before/during/after view with the
dropdown/cancel flow the user asked for) — all outside the staff
`RequireAuth`/`Layout` tree entirely, in `src/pages/portal/` +
`src/components/PortalLayout.tsx` + `src/context/CustomerAuthContext.tsx`.

Verified end-to-end against local D1 (not just unit tests): real CET
upload → anonymous `/track` lookup (confirmed no full address leaks) →
register-with-auto-link → link a second order → generate a shipping batch
→ cancel via the actual browser UI (dropdown → confirm → order flips to
CANCELED and drops out of the ship queue) → confirmed a different customer
account gets 404 (not a different error) trying to view or cancel someone
else's linked order → local-only fake `shipments` rows (no real EasyPost
calls) to prove the DURING block-cancel path and the AFTER
details-only view.

## Home + Shipments Dashboard merge, manual shipment tracking (2026-08-20)

Follow-up to the Shipments Dashboard below, same day: the user asked to
merge Ship Queue, the standalone Shipping Batches page, *and* Shipments
Dashboard into one page — after an initial back-and-forth, confirmed the
survivor is **Shipments Dashboard** (not "Shipping Batches" as an earlier
misreading of the request assumed), now sitting directly below the
renamed **Home** (was "Dashboard") in the sidebar. `ShippingBatchesPage.tsx`
and `ShipQueuePage.tsx` are deleted; their content lives on as tabs inside
`ShipmentsDashboardPage.tsx` (now 6: For Shipping | **Batches** | Shipped |
Tracking | Removed/Cancelled | Smart Charges). The `?tab=` query param
picks the active tab, so Home's own cards can deep-link into a specific
one. The backend `/api/v1/shipping-batches` routes are untouched — only
the frontend consolidated.

Also added **manual shipment tracking**, because the user's real EasyPost
account isn't sending webhook events for the real orders now in the
system — confirmed as the same root cause already documented in the
EasyPost investigation above: a shipment only receives webhook callbacks
if it was created through *this app's own* association flow, and these
labels were purchased through some other channel. Two new pieces, reusing
the "no shipments row yet" boundary already established for admin
deletion and the customer portal's cancel rule:
- `POST /api/v1/orders/mark-shipped` (bulk, `worker/routes/orders.ts`) —
  a checkbox in the For Shipping tab lets staff mark orders as already
  labeled *before* a tracking number is known. Creates a `shipments` row
  with `provider: 'MANUAL'` and a null tracking number (no CHECK
  constraint on `shipments.provider`, so this needed no migration) and
  flips `order_status` to `LABEL_CREATED` — the order then simply
  reappears in the Shipped tab, since that tab's query is just "has a
  shipments row".
- `PATCH /api/v1/shipments/:id/tracking-number` (`worker/routes/
  shipments.ts`) — fills in a blank tracking number from the Shipped tab.
  Always saves the number first, then tries to register a real EasyPost
  tracker for it (reusing `createTracker` + `applyTrackerSnapshot`, the
  exact same helpers the normal creation flow already uses) so the order
  can start getting live updates again. Verified both branches live
  against the real (production, not sandbox) EasyPost API: an invalid
  carrier code correctly gets rejected by EasyPost while the tracking
  number still saves locally (`easypostRegistered: false` — a soft
  warning, not a request failure), and a real carrier code
  (USPS + a well-formed tracking number) correctly creates a real tracker
  (`trk_...`) and upgrades the shipment to `provider: 'EASYPOST'`.

Caught and fixed a real bug during E2E testing: the Shipped tab's
"add tracking number" button was wired to submit the *order* id instead
of the *shipment* id to the PATCH endpoint (a 404 every time) — the
`/shipments-dashboard/shipped` backend query wasn't even selecting
`shipments.id` yet. Fixed by adding that column to the select list and
threading `shipmentId` through the row type instead of reusing `orderId`.

Home's two "more value" additions (deliberately narrow — the user didn't
specify further when asked): the existing "Received, not yet shipped"
card now links into `/shipments-dashboard?tab=for-shipping` instead of the
generic Orders page, and a new "Awaiting tracking number" card (count of
`shipments` where `tracking_number IS NULL`, added to the existing
`GET /api/v1/dashboard` response) links into `?tab=shipped` — both tied
directly to the new manual-tracking workflow rather than invented metrics.

## Shipments Dashboard column spec, taken directly from the real Masterlist (2026-08-21)

Follow-up to the column-parity work above: the user shared 4 screenshots of
their actual "Smart Shipment Masterlist.xlsx" showing the exact column
count/order/names for For_Shipping, Shipped, Tracking, and RemovedCancelled,
explicitly asking to match them precisely rather than approximate.

- **For Shipping**: already matched exactly from the prior pass; fixed the
  header casing to match verbatim ("Days before shipping", "For shipping
  today?" — lowercase, not title case) and added a "Total: N" count next to
  "Date Today" in the page header, mirroring the reference file's own
  top-left summary cell.
- **Shipped**: reordered to the reference's exact column set and added two
  it has that this app didn't yet: **Invoice** and **Combined/Individual**.
  Invoice has no real backing data (no billing/invoice tracking anywhere in
  this app — Milestone 7 isn't built) and is shown as an honest "—", not
  faked. Combined/Individual reuses the *exact* grouping logic already
  proven for the real generated reports (`groupOrdersForShipping`,
  `worker/lib/shipmentGrouping.ts`) — run per-category (Smart vs Legacy
  grouped separately, matching how `shippingBatches.ts` actually buckets
  them) directly in `/shipments-dashboard/shipped`, so this column always
  agrees with what the real reports would say. Deliberately kept the
  existing **Carrier** column and did *not* drop ZIP Code/Phone Number from
  the underlying data (only from this tab's visible columns, to match the
  reference exactly) — removing Carrier would have regressed the manual
  tracking-number-entry UX built two turns ago.
- **Removed/Cancelled**: added the same Order Date / Expected Ship Date /
  Days before shipping / For shipping today? columns as For Shipping
  (reusing a new shared `withShippingCountdown()` helper) — the reference
  file uses an identical template for this sheet, just with `order_status
  = CANCELED` rows.
- **Tracking**: left unchanged. The reference screenshot's own Tracking
  sheet has a "Tracking Reference" column repeating the identical value
  "3.83278E+11" down every row — almost certainly a stuck/un-filled formula
  in their own spreadsheet, not real per-row data, so reproducing it
  literally would just be copying a bug. Flagged to the user rather than
  guessed at.

## Smart Charges wired into the 4 reports; CET column-mapping (2026-08-21)

Two independent follow-ups, both surfaced via `AskUserQuestion` because a
wrong guess on either risked real damage (corrupting the verified bulk-
upload format, or silently importing orders with a null state/zip/address):

- **Smart Charges → report wiring**: the report's real 2-3 product lines
  (SKU 10001 "PREPAID(SMARTS)" $6.26, SKU 18570 "Scheme of Smart USA URN"
  $45.15, Legacy's SKU 75469 QR line $3) don't overlap at all with the 19
  fee-schedule rows already in `smart_charges` (SKU-77635, Shipping,
  PO Box fee, etc. — a different real business concept, unrelated to the
  shipping-label catalog). Per the user's explicit choice, migration
  `0007_smart_charges_product_lines.sql` adds these 3 as *new* rows rather
  than reinterpreting the existing 19, tagged with a stable `code` column
  (`SMART_LINE_1`/`SMART_LINE_2`/`LEGACY_LINE_3`) the generator looks up by
  — `label`/`amount` stay editable (so a price change shows up in the next
  report) but `smartChargesRoutes` now blocks deleting a `code`-tagged row
  (409) since that would silently drop a line from every future report.
  `worker/lib/bulkShippingReport.ts`'s `getProductLinesForCategory(db,
  category)` replaces the old hardcoded `SMART_PRODUCT_LINES`/
  `LEGACY_PRODUCT_LINES` constants; `buildBulkShippingRows`/
  `buildBulkShippingWorkbookBuffer` now take `productLines` as a parameter
  instead of computing it internally, keeping them pure/sync for testing
  (`bulkShippingReport.test.ts` passes fixture `ProductLine[]` matching the
  real seeded values rather than hitting the DB). Verified live: changed a
  price via the API, generated a real batch, downloaded the actual XLSX,
  confirmed the new price printed on the report; confirmed deleting a
  linked row 409s.
- **CET column-mapping**: the reported "Missing required column(s):
  contractNumber, saleEntry, state, zip, primaryStreetAddress" error was
  the uploader trying a file shaped like their own "Smart Shipment
  Masterlist" (Order Number / Order Date / Ship To Address 1 / etc.) —
  different header names than the real CET format this app was built
  against, not a validation bug. Rather than weakening the (deliberate,
  spec-mandated) required-field check — which wouldn't have actually
  fixed anything, since the columns aren't recognized under any known
  name — added a general column-mapping step: `worker/lib/cetParser.ts`
  gained `previewCetColumns()` (dry-run header detection, never throws)
  and `parseCetWorkbook(buffer, manualMapping?)` (applies user-supplied
  raw-header overrides on top of auto-detection before the required-column
  check). New `POST /api/v1/imports/cet/detect-columns` (no DB/R2 writes)
  lets the frontend check a file before committing to it; `POST /imports/
  cet` gained an optional `column_mapping` form field. `ImportsPage.tsx`
  calls detect-columns first — a normal file skips straight to upload with
  zero extra friction, only a mismatched one shows a mapping card (one
  `<select>` per unresolved required field, populated from that file's
  actual headers). Also fixed a real (independent) bug found along the
  way: the error message was showing internal camelCase field identifiers
  (`primaryStreetAddress`) instead of human-readable names (`Primary
  Street Address`) — added `DISPLAY_NAME_BY_CANONICAL_HEADER` for this.
  Verified live end-to-end: a Masterlist-shaped file correctly shows 5
  unresolved fields with zero auto-matches, resolving them via
  `column_mapping` imports successfully with every mapped field landing
  in the right column; a normal real-format file still auto-matches with
  no mapping step at all.

## Editable Remarks + real Smart Charges table (2026-08-20/21)

Two follow-ups to the column-parity work above, same evening:

- **Remarks is now a real editable field**, not a read-only display of
  `special_comments` — every tab's Remarks cell is a text input that saves
  on blur/Enter via a new `PATCH /api/v1/orders/:orderId/remarks`
  (`worker/routes/orders.ts`), audited as `ORDER_REMARKS_UPDATED`. One
  shared `EditableRemarks` component (`src/pages/ShipmentsDashboardPage.tsx`)
  used across all four tabs — required adding `orders.id as orderId` to the
  `/tracking` endpoint's select list, since that tab never needed an order
  id before.
- **Smart Charges is a real editable table now**, not a placeholder — new
  `smart_charges` table (migration `0006_smart_charges.sql`), seeded with
  the user's real default items/amounts (SKU-77635, Shipping, PO Box
  address fee, Handling fee, the two "Return Charge" groups with their own
  sub-items and totals, Overnight Shipping, etc. — 19 rows, `is_header`
  flags the two group-label rows which have no amount). Full CRUD at
  `/api/v1/smart-charges` (`worker/routes/smartCharges.ts`); the frontend
  tab lets staff edit any label/amount inline, add rows, delete rows.
  **Deliberately not wired into `bulkShippingReport.ts` yet** — that
  generator's own hardcoded product constants already export correctly per
  the user's explicit instruction ("por ahora se exporta correctamente...
  no hace falta modificar esa parte"). This table exists specifically so a
  future pass can read from it instead of the hardcoded constants, without
  needing another schema change then.

## Shipments Dashboard: full column parity + select-all + dated reports (2026-08-20)

Follow-up to the merge above, same day: the user shared their real internal
"Smart Shipment Masterlist.xlsx" tracking workbook and asked for column
parity — every tab now shows the same base set of identifying/address
columns their file does (Bill To - Name, Ship To - Name, Ship To Address 1/
City/State/Country, ZIP Code, Phone Number, Remarks), plus a select-all
checkbox in the For Shipping tab's header (bulk-selecting all rows for
"Mark as Shipped" without clicking each one), plus the current date shown
in-app and stamped onto the 4 generated report filenames.

- **Bill To vs Ship To naming**: "Ship To - Name" = `shipping_recipient_name`
  with the "Legacy_" prefix for Legacy orders (matches the verified real
  bulk-shipping report's Delivery Address/Name convention,
  `bulkShippingReport.ts`). "Bill To - Name" = `purchaser_name` (falling
  back to the recipient if null) — also Legacy_-prefixed, even though the
  real bulk report has no per-order equivalent to compare against (its own
  "Bill To"/Invoice Address/Name is always the fixed company name, never
  per-order) — prefixing both keeps every name field on a Legacy order
  consistently flagged rather than leaving one arbitrarily unmarked. Both
  computed once in `worker/routes/shipmentsDashboard.ts` (`billToName`/
  `shipToName`) and reused across all 4 endpoints via `withCommonNames`.
- **Days Before Shipping / For Shipping Today?**: computed server-side in
  the `/for-shipping` endpoint from `eligible_ship_at` vs
  `currentCentralDateKey()` (the same Central-time date helper the hold
  engine already uses) — negative values mean overdue, matching the
  negative/red-highlighted convention in the user's own reference file.
  That endpoint's response shape changed from a bare array to
  `{ todayDateKey, total, orders }` so the page can show "Date Today: …" in
  its header, mirroring the reference file's own top-left cell.
- **Dates on the 4 generated documents**: deliberately did **not** insert a
  "Date Today" row into the actual XLSX files — that would corrupt the
  real, externally-consumed bulk-label-purchase format already verified
  against 4 real reference files (`bulkShippingReport.ts`). Instead, the
  business date is appended to each downloaded file's *name*
  (`SMART_INDIVIDUAL_2026-08-20.xlsx` etc.), both from the dashboard's
  "Generate & download reports" action and from re-downloading an older
  batch's reports in the Batches tab — satisfies "add the date to the 4
  documents" without touching their verified internal structure.

## Shipments Dashboard (2026-08-20)

The other half of the original "live dashboard" ask (the piece the customer
portal's screenshot didn't address) — a new page, `/shipments-dashboard`,
separate from Ship Queue and Shipping Batches per explicit user choice (not
a replacement). UI shape came from a screenshot of the user's own internal
Excel tracking workbook (For_Shipping/Shipped/Tracking/RemovedCancelled/
Smart Charges tabs) — confirmed via `AskUserQuestion` that this was their
own separate file used purely as UI inspiration, not a new data source (the
same 4 real smart/legacy-combined/individual files referenced elsewhere in
this doc were re-checked and still only have one `Sheet1` each, in the bulk
label-purchase format already implemented — nothing there changed).

Renders as one page with a spreadsheet-style tab strip at the *bottom*
(`.sheet`/`.sheet-tabs` in `styles.css`), matching the reference screenshot
rather than the app's usual top-nav pattern:
- **For Shipping**: `READY_TO_SHIP` + `BATCHED` orders (no `shipments` row
  yet) — excludes `ON_HOLD`, which isn't actionable yet.
- **Shipped**: any order with a `shipments` row, columns matching the
  screenshot exactly (Bill To - Name — with the same `Legacy_` prefix
  convention as `bulkShippingReport.ts` — Order Date, Processed Date
  (Shipping), Order Number) plus carrier/tracking/status.
- **Tracking**: carrier + tracking number + normalized/provider status per
  shipment.
- **Removed/Cancelled**: orders with `order_status = CANCELED`.
- **Smart Charges**: explicit placeholder, no fake data — per user's own
  choice, since this app has no billing/invoice data anywhere (Milestone 7
  isn't built). Don't wire this up to anything until that data exists.

"Generate & download reports" on the dashboard doesn't duplicate any report
logic — it just calls the existing `POST /shipping-batches` (unchanged)
and downloads whatever report files come back, exactly like the Shipping
Batches page already does. New backend: `worker/routes/shipmentsDashboard.ts`
(4 read-only GET endpoints, no new tables/migrations — pure views over
`orders`/`shipments`). Verified end-to-end against local D1 including the
generate-and-download action actually creating a real shipping batch.

## Orders page merged in; Ship Today's Orders; Tracking simplified; return-to-sender routing; always-4-reports fix (2026-08-21)

Follow-up to the column-parity work above, same week: the standalone Orders
page (`/orders`, contract-number/name/state/status search + admin single-
order delete) is deleted outright — "todas las ordenes deben de llegar" to
Shipments Dashboard instead of living on their own page. `worker/routes/
orders.ts`'s underlying `GET /api/v1/orders` and `DELETE /api/v1/orders/
:orderId` endpoints are untouched (still real, still callable), only the
frontend page/route/nav item (`src/pages/OrdersPage.tsx`, `/orders` in
`App.tsx`, the sidebar entry in `Layout.tsx`) are gone; `RequireAdmin`'s
non-admin fallback redirect moved from `/orders` to `/home` since the
former no longer resolves to anything.

**Deliberate, flagged capability gap**: the Orders page's own search
(contract number / name / state / status) and its per-order admin-delete
button have no replacement anywhere yet — Shipments Dashboard's tabs are
scoped by lifecycle stage (For Shipping / Shipped / Tracking / Removed-
Cancelled), not a free-text/status filter across every order regardless of
stage. Not rebuilt speculatively per the standing "don't add unrequested
features" rule — flagged to the user as an open question rather than
silently dropped or silently rebuilt.

Four other changes from the same request, all in `worker/routes/
shipmentsDashboard.ts` + `src/pages/ShipmentsDashboardPage.tsx` unless
noted:

- **For Shipping now includes `ON_HOLD` orders** (previously only
  `READY_TO_SHIP`/`BATCHED`) — the only reason a hold-period order was
  ever visible before was the now-deleted Orders page, and "every order
  should arrive" here per the merge above. Their row checkbox is
  `disabled` (title: "Still within its state hold period — can't be
  shipped yet.") and excluded from both select-all and the new Ship-Today
  shortcut, since shipping something still on hold would violate the hold
  period this app enforces elsewhere.
- **"Ship Today's Orders" button**, in the For Shipping tab, independent of
  the existing checkbox-based multi-select: one click bulk-marks every row
  where `forShippingToday === "Yes"` (excluding `ON_HOLD`) as shipped via
  the same `POST /orders/mark-shipped` the manual checkbox flow already
  uses — so both paths land in the exact same place (a `shipments` row
  with `provider: 'MANUAL'`, order flips to `LABEL_CREATED`, appears in
  Shipped/Tracking). Reads "las ordenes que...están listas para enviarse
  hoy" as this specific `forShippingToday` computation already on the row
  (not a re-derivation), and as additive to the existing flow rather than
  a replacement for it, since the request describes both in the same
  breath without saying to remove either.
- **Tracking simplified to exactly 3 columns** — Order Number, Tracking
  Reference, Status — per explicit instruction. "Tracking Reference"
  isn't a separate field that needs syncing from Shipped's "Tracking
  Number": both read `shipments.tracking_number` directly, so filling one
  in Shipped is *already* reflected in Tracking on next load, with no new
  write path needed.
- **Return-to-sender routing**: Shipped and Tracking now both exclude any
  shipment with `normalized_status = 'RETURN_TO_SENDER'`; Removed/Cancelled
  is now the union of `order_status = 'CANCELED'` orders and orders whose
  shipment came back `RETURN_TO_SENDER` (merged by order id in application
  code — two different join shapes, not one SQL UNION). Reads "en removed
  and cancel deben de salir todas las ordenes de shipped" as: once a
  shipment is returned, it exits Shipped/Tracking and surfaces in Removed/
  Cancelled instead, rather than appearing in both.
- **Always 4 reports**: `buildShippingBuckets()` in `worker/routes/
  shippingBatches.ts` now pre-populates all 4 bucket keys (SMART/LEGACY ×
  COMBINED/INDIVIDUAL) before placing any orders, so a category/grouping
  with zero orders that day still gets an empty (headers-only) report file
  instead of being silently omitted — fixes the reported "only 3 reports"
  bug. The `NO_ELIGIBLE_ORDERS` 422 guard is unchanged (still requires at
  least 1 eligible order overall to trigger generation at all).
- **"Generate & download reports" relocated** to render only when
  `activeTab === "shipped"` (pure UI move, page-header conditional) — no
  change to what it calls (`POST /shipping-batches`, unchanged) or what
  it operates on (`READY_TO_SHIP` + unbatched orders). "Mark N as Shipped"
  was already scoped to the For Shipping tab only — confirmed, no code
  change needed there.

Verified end-to-end against local D1: a synthetic `ON_HOLD` test order
showed up in For Shipping with its checkbox correctly disabled and excluded
from "Ship Today's Orders"; clicking "Ship Today's Orders" moved the one
eligible real order (`MAPTEST0002`) into Shipped/Tracking with a
`provider: 'MANUAL'` shipment; flipping a real shipment to
`RETURN_TO_SENDER` made it disappear from both Shipped and Tracking and
appear in Removed/Cancelled in the same request cycle; generating a batch
with only 1 eligible order still returned all 4 report files (3 empty, 1
with a row); confirmed in the browser that "Generate & download reports"
only renders under Shipped and "Ship Today's Orders"/"Mark N as Shipped"
only render under For Shipping. All test mutations (the synthetic order,
the flipped shipment status, the manual-ship and batch-generation side
effects) were reverted afterward to restore local D1 to its prior baseline.

## Batches split back out as "Report History"; single Ship Today's Orders button; wider page layout (2026-08-21)

Same-day follow-up, reacting to a screenshot of the merged dashboard: three
small corrections to the work above.

- **"Batches" is no longer a Shipments Dashboard tab** — split back out into
  its own standalone page, `src/pages/ReportHistoryPage.tsx` at
  `/report-history` (new sidebar entry right below Shipments Dashboard).
  Content/logic is unchanged from the old tab (same `GET /shipping-batches`
  list, detail view, per-report download, admin void flow) — this is a
  pure move, not a rewrite. Renamed from "Batches" to **"Report History"**
  per explicit instruction to use a name that describes what it actually
  does (view and re-download previously generated reports) rather than the
  more abstract "batch" terminology.
- **Consolidated to one button on For Shipping**: the always-visible
  "Ship Today's Orders" button (which auto-picked `forShippingToday ===
  "Yes"` rows regardless of checkbox state) is gone — user feedback was
  that having it alongside "Mark N as Shipped" was redundant once both
  buttons could be visible at the same time. Now there's exactly one
  action, labeled **"Ship Today's Orders"**, which only renders once at
  least one row is checked (same condition "Mark N as Shipped" used) and
  acts on whatever is selected — merges the two previous features into
  one, keeping the more descriptive label but the selection-driven
  behavior. `handleShipSelected` replaces both `handleMarkShipped` and
  `handleShipToday`.
- **Page width**: `.main-content` (`src/styles.css`) had a flat
  `max-width: 1400px` capping every page regardless of viewport size,
  starving the dashboard's wide data tables (15+ columns on For Shipping/
  Removed-Cancelled) of room even on large monitors. Removed the cap
  (added `min-width: 0` instead, the standard flex fix so the panel still
  shrinks correctly rather than forcing the page to scroll horizontally)
  — `.main-content` now simply fills whatever space the sidebar leaves.
  Verified at a 1920px viewport: content area grew from a hard 1400px to
  1680px; other pages (Home's card grid, etc.) unaffected since they size
  by their own grid/card rules, not by the outer container.

Verified in-browser: Report History loads standalone with the real batch
list (including a VOIDED test batch from earlier verification); Shipments
Dashboard's tab strip is now For Shipping/Shipped/Tracking/Removed-
Cancelled/Smart Charges (Batches gone); selecting a row on For Shipping
shows exactly one button ("Ship Today's Orders"); unchanged at zero rows
selected, no button renders at all.

## For Shipping: real status terminology + manual Hold/Awaiting-Shipment dropdown (2026-08-21)

Same-day follow-up, triggered by a screenshot of the user's real Masterlist
showing "Hold" / "Awaiting Shipment" in its Order Status column — the
app's internal enum names (`ON_HOLD`/`READY_TO_SHIP`/`BATCHED`) never
appear in that document, so showing raw `BATCHED` in For Shipping read as
a bug ("el status 'Batched' no existe"). This directly touches the hold-
period enforcement that's the app's core compliance mechanic, so before
building anything, three questions went through `AskUserQuestion`:

1. **What "release from Hold" via the dropdown should actually do**: the
   existing admin hold-override (`POST /orders/:id/hold-override`,
   Milestone 3) only nudges the calculated release date by ±1 business
   day relative to the *nominal* date — it can't jump a long hold straight
   to "ship now." Confirmed: build a new, more permissive "release now"
   action instead of trying to reuse the ±1-day-bounded endpoint.
2. **Whether re-applying Hold needs a new release date**: flagged because
   just flipping `order_status` back to `ON_HOLD` without also moving
   `eligible_ship_at` into the future would have the midnight Cron job
   silently release it again on its very next tick (it releases any
   `ON_HOLD` order whose `eligible_ship_at <= now`). Confirmed: yes,
   re-applying Hold always requires a new release date (plus a reason).
3. **Who can use it**: confirmed any authenticated staff (OPERATIONS +
   ADMIN), not ADMIN-only like the ±1-day override — For Shipping is an
   everyday operations page (the checkbox/"Ship Today's Orders" flow
   already isn't ADMIN-gated), so gating this to ADMIN would leave most
   staff unable to use their own new tool.

Implementation, both confirmed answers combined into one new endpoint,
deliberately separate from the existing bounded override rather than
extending it (different risk profile, different caller):

- **`PATCH /api/v1/orders/:orderId/status`** (`worker/routes/orders.ts`,
  under the router's blanket `requireAuth` — no additional role check).
  Body `{ status: "ON_HOLD" | "READY_TO_SHIP", reason, release_date? }`.
  - `READY_TO_SHIP` target: 409s unless current status is exactly
    `ON_HOLD`; sets `eligible_ship_at` to now and `order_status` directly
    to `READY_TO_SHIP` (no waiting for the Cron job).
  - `ON_HOLD` target: 409s unless current status is exactly
    `READY_TO_SHIP` (a distinct message when it's actually `BATCHED` —
    "void the batch first" — since an order already reserved into an
    active shipping batch shouldn't have its status silently changed out
    from under that reservation); requires `release_date` (YYYY-MM-DD,
    can't be in the past) alongside `reason`.
  - Both directions clear `hold_override_days` (that field specifically
    means "day delta from the nominal date," which stops being meaningful
    once a full manual override has happened) but still populate
    `hold_override_reason`/`by`/`at` and write an
    `ORDER_STATUS_MANUALLY_CHANGED` audit entry — same audit shape as the
    existing override, just a different action name.
- **Frontend** (`ForShippingStatusCell` in
  `src/pages/ShipmentsDashboardPage.tsx`, For Shipping tab only — every
  other tab's status remains pure `StatusBadge`, unchanged, per explicit
  instruction that status elsewhere should only ever move as a side
  effect of For Shipping actions or an EasyPost update): the Order Status
  cell is now a `<select>` with exactly two options, "Hold" and "Awaiting
  Shipment" (both `BATCHED` and `READY_TO_SHIP` display as "Awaiting
  Shipment" — the Masterlist has no third concept for "already in a
  batch"). Picking a different value opens an inline reason field (plus a
  date field only when the target is Hold) with Confirm/Cancel, mirroring
  the existing inline-tracking-number-entry pattern already used in the
  Shipped tab. The dropdown is `disabled` for `BATCHED` rows (same
  disabled-with-tooltip convention as the existing ON_HOLD-checkbox
  guard), since changing status while reserved in an active batch needs
  the batch voided first, not a silent status flip.

Verified end-to-end against local D1: re-applied Hold on a real
`READY_TO_SHIP` order with a future release date (order flipped to
`ON_HOLD`, Expected Ship Date updated to the chosen date) then released it
back with just a reason (order flipped to `READY_TO_SHIP` immediately,
Expected Ship Date reset to today, "For shipping today?" back to "Yes");
confirmed both directions 409 correctly against a `BATCHED` order with the
batch-specific message; confirmed missing-reason, missing-release-date,
and past-release-date all reject with the right status codes; confirmed
in-browser that both dropdown flows work end-to-end and that `BATCHED`
rows render a disabled dropdown. All test mutations reverted afterward.

## Real-time EasyPost auto-linking for labels bought outside this app (2026-08-21)

User reported labels created directly from EasyPost's own web panel never
appearing in Shipped/Tracking, and asked whether the *webhook* connection
itself needed replacing. Diagnosed with the user's own EasyPost dashboard
screenshots rather than guessing:

- **Two stale, unrelated webhooks exist on the account**, both pointing at
  old `*.lovable.app` project URLs (an earlier, pre-Cloudflare-Workers
  prototype of this app, evidently built on Lovable before this rebuild) —
  one explicitly disabled, the other still retrying `tracker.updated`
  deliveries and 404ing. Recommended the user delete both from EasyPost's
  Webhooks page; **not done by this app** — deleting a webhook is a
  third-party account-settings change, left for the user to do themselves
  from the dashboard they already had open.
- **The real webhook (`hook_579211aa9c0c11f1b8466f83aad53f09`, pointing at
  this app's actual production URL) was never the problem.** The actual
  cause, confirmed by inspecting the real `tracker.updated` payload the
  user pasted: a bare EasyPost **Tracker** object carries no recipient
  name or address at all — only `tracking_code`, `carrier`, `status`, and
  city/state-level `origin_location`/`destination_location` (confirmed
  against EasyPost's own Tracker API docs, not assumed). Our webhook
  handler was correctly receiving these events; it just had nothing to
  match them against for a tracker this app didn't create, so it
  discarded them by original design (see the EasyPost shipment-visibility
  investigation above).
- **The fix that makes real-time linking possible after all**: EasyPost's
  Tracker object *does* carry an optional `shipment_id` when the label was
  actually purchased (not just registered) — and a full **Shipment**
  object (confirmed via EasyPost's Shipments API docs, then verified
  directly with a read-only `GET /shipments` call against the real
  account) has a real `to_address` with the recipient's full name and
  street address. So on any unrecognized `tracker.*` event with a
  `shipment_id`, the handler now fetches that Shipment and attempts the
  same two-factor match already proven for Combined/Individual report
  grouping — last name + normalized delivery address
  (`matchOrderForRecipient`, `worker/lib/shipmentAutoLink.ts`, reusing
  `extractLastName`/`normalizeAddress` from the existing grouping code,
  now exported for this second use) — against every order currently in
  the For Shipping set (`ON_HOLD`/`READY_TO_SHIP`/`BATCHED`). Zero or
  multiple matches are never guessed at (returns `null`, event stays
  unmatched) — misattaching a stranger's tracking to the wrong deceased
  person's order is a real, serious mistake in this domain, not just a
  UX annoyance, so only an exact unique match acts.
- On a match: creates the `shipments` row (or fills in an existing blank
  one from a prior manual "mark as shipped," rather than inserting a
  duplicate — but leaves an existing row alone untouched if it already has
  a *real* tracking number, since that's an unexplained conflict, not a
  fill-in), applies the tracker snapshot through the same
  `applyTrackerSnapshot` every other path already uses, flips
  `order_status` to `LABEL_CREATED` (even from `ON_HOLD` — a label that
  genuinely already exists is ground truth regardless of our own hold
  bookkeeping), and records a `SHIPMENT_AUTO_LINKED_FROM_EASYPOST` audit
  entry. `getShipment` added to `worker/lib/easypost.ts`.
- Real "Legacy_" recipient names (confirmed directly in the live account's
  Shipment data, e.g. `to_address.name: "LEGACY_JOAN KATHLEEN FREEMAN"` —
  staff are evidently copy-pasting names straight from the generated
  reports' own `Legacy_` convention when buying labels manually) need no
  special handling: the prefix merges into the first name token when
  split on whitespace, so the last-name extraction lands on the correct
  surname either way.
- `matchOrderForRecipient` unit-tested in isolation
  (`shipmentAutoLink.test.ts`, 7 cases: exact match, case/whitespace
  tolerance, no match, ambiguous match refuses to guess, wrong last name,
  missing address fields, beneficiary-sourced last name). The
  network+DB orchestration was verified against local D1 with **real,
  read-only EasyPost data** — used the account's real (production)
  `GET /shipments` list to find actual `to_address` records, inserted
  matching synthetic local orders, then POSTed hand-signed synthetic
  `tracker.updated` webhook events (real HMAC signature computed with the
  real `EASYPOST_WEBHOOK_SECRET`) referencing those real `shipment_id`s —
  zero writes ever made to the EasyPost account itself, only a read-only
  list call. Confirmed: first event auto-links and creates the shipment +
  flips order_status + writes the audit row; a redelivered duplicate event
  dedupes; a follow-up event for the now-known tracker takes the normal
  (non-auto-link) path with no duplicate row; a shipment with no matching
  local order stays unmatched; an existing blank manual shipment gets
  filled in rather than duplicated; an existing shipment with a real
  tracking number already set is left untouched. All synthetic test data
  removed afterward.

## Manual "Sync now" button + persistent New/Updated badges (2026-08-24)

Follow-up to the auto-link work above, same day: user asked for a button
to actively pull fresh EasyPost data for on-screen orders rather than
waiting on the webhook or the periodic Cron. Confirmed scope via
`AskUserQuestion` before building (both halves — resync known trackers,
and actively search for labels bought outside this app — plus persistent,
dismissible badges rather than a one-off toast), then a follow-up
exchange nailed down three specifics before implementation:

1. **Badges persist across page loads/staff shifts, not just the one
   session that clicked Sync** — a small schema addition
   (`shipments.sync_flag`, migration `0008_shipment_sync_flag.sql`) plus
   an explicit dismiss click, mirroring the existing Anomalies resolve
   pattern, rather than a client-only flash that only the clicking user
   would ever see.
2. **Explicitly declined** auto-appending the tracking number into the
   Remarks free-text field — flagged as a real conflict risk with staff's
   own notes (duplicate text on repeated syncs, clobbering concurrent
   edits) with no benefit over the Tracking Number column already
   showing the same value. User agreed to skip it entirely rather than
   find a workaround.
3. **"New" means "Sync just auto-linked this order into Shipped for the
   first time"** (not related to CET import recency) — confirmed by the
   user's own answer (a).

Implementation:

- **`linkOrderToTracker`** (`worker/lib/shipmentAutoLink.ts`) — the
  create-or-fill-in + snapshot + audit sequence from the webhook auto-link
  work above, extracted into one shared function so the webhook path and
  this new manual path can never drift apart. Sets `sync_flag` itself:
  `'NEW'` when no shipments row existed for the order yet, `'UPDATED'`
  when it filled in an existing blank one. `webhooksEasypost.ts`'s
  `tryAutoLinkUnmatchedTracker` now just finds the match and calls this.
- **`POST /api/v1/shipments-dashboard/sync-now`**
  (`worker/routes/shipmentsDashboard.ts`, open to any authenticated
  staff) does two passes: (1) every shipment with a tracker that isn't
  already in a terminal status (`TERMINAL_SHIPMENT_STATUSES`, now
  exported from `worker/jobs/easypostReconciliation.ts` so the Cron job
  and this manual endpoint share one definition) gets re-fetched via
  `getTracker` and re-applied via `applyTrackerSnapshot`, flagged
  `'UPDATED'` only if the status actually changed; (2) fetches EasyPost's
  most recent 100 purchased shipments via the new
  `listPurchasedShipments` (`worker/lib/easypost.ts` — the List Shipments
  response embeds each Shipment's full Tracker object directly, confirmed
  against the real account, so this needs no per-candidate follow-up
  call) and runs the same `matchOrderForRecipient` + `linkOrderToTracker`
  the webhook uses against every order still in For Shipping, skipping
  any tracker id already known locally. A failed EasyPost list call in
  pass 2 doesn't undo pass 1's already-applied resyncs — the response
  still reports what pass 1 accomplished, plus a `listError`.
- **`POST /api/v1/shipments/:shipmentId/dismiss-sync-flag`**
  (`worker/routes/shipments.ts`) clears the flag — the only way it ever
  goes away.
- **Frontend**: a "Sync now" button in the page header, shown on For
  Shipping/Shipped/Tracking (not Removed/Cancelled or Smart Charges,
  where it has nothing to act on); a small dismissible `SyncFlagBadge`
  pill (green "New" / accent "Updated", with a × that calls the dismiss
  endpoint and reloads) rendered next to the Order Number in both Shipped
  and Tracking — the same underlying `shipments.sync_flag`, so a badge
  dismissed from one tab is correctly gone from the other too.

Verified end-to-end against local D1 with **real EasyPost data**, three
scenarios in one sync-now call: (a) an order matching a real, previously-
unlinked EasyPost shipment → correctly flagged `NEW`, shipment row
created, order flipped to `LABEL_CREATED`; (b) an order with an existing
blank manual shipment matching a different real shipment → correctly
flagged `UPDATED`, existing row filled in rather than duplicated; (c) an
order with an already-tracked shipment whose local status was
deliberately set stale (`PRE_TRANSIT`) against a real tracker now further
along → correctly re-synced, flagged `UPDATED`, order status propagated.
Confirmed live in the browser: both badges render with the right color/
label, dismissing one via its × removes it immediately and the removal is
visible from the other tab (Tracking) on next load, confirming persistence
isn't page-local. All synthetic test data removed afterward.

## Sync proof-of-execution, persistent "Last synced", Shipped-only "Refresh tracking" (2026-08-24)

Same-day follow-up: user ran Sync now, got a "nothing changed" result, and
had no way to tell whether that meant the sync genuinely found nothing or
silently didn't run — the summary only reported outcomes, never effort.
Asked for my opinion before building anything (`Que opinas...`); proposed
reporting checked-counts plus a durable "Last synced" indicator instead of
their own suggested column on For Shipping — a badge column there would
almost always read empty, since the moment Sync *does* find a match, that
order immediately leaves For Shipping for Shipped. User agreed to both,
plus a third ask: a different button on the Shipped tab that only looks
at labels already there, not a search for new ones.

- **Checked-counts in the response**: `POST /sync-now`'s summary now reads
  "Checked N tracked shipment(s) + M recent EasyPost label(s) — X new, Y
  updated" instead of just reporting X/Y — proof the sync actually talked
  to EasyPost even when nothing changed.
- **Persistent "Last synced" indicator**: reuses the existing `job_runs`
  table/`upsertJobRun` helper (the same mechanism already driving Home's
  "data freshness" panel for CET uploads, the midnight release job, etc.)
  under a new `manual_easypost_sync` job name, rather than a client-only
  timestamp — durable across page reloads and different staff logging in
  later, not just the one browser tab that clicked the button. New
  `GET /shipments-dashboard/sync-status` surfaces it; the dashboard's
  `load()` fetches it alongside the four tab endpoints so the label is
  always current. Shown next to "Date Today" on For Shipping/Shipped/
  Tracking, with the full detail string in a title tooltip.
- **Shipped tab gets `POST /refresh-tracking` instead of `POST /sync-now`**:
  the two sync-now passes were split into their own functions
  (`resyncTrackedShipments` / `searchForNewLabels` in
  `worker/routes/shipmentsDashboard.ts`) so Shipped's button can run only
  the first — re-checking the shipments already listed there — without
  the second pass's active search, which has nothing to find on a tab
  that, by definition, only shows orders that already have a shipment.
  Both endpoints write to the same `manual_easypost_sync` job_runs record,
  so "Last synced" reflects whichever action actually last talked to
  EasyPost, regardless of which button or tab triggered it.

Verified against local D1 with real EasyPost calls: `sync-status` starts
null before any sync; `POST /sync-now` returns real checked-counts
(`checkedTracked`/`checkedRecent`) and updates `sync-status`'s
`lastRunAt`/`lastDetail`; `POST /refresh-tracking` updates the *same*
job_runs record with its own narrower detail string, confirmed by calling
`sync-status` again; confirmed live in the browser that Shipped shows
"Refresh tracking" while For Shipping/Tracking show "Sync now", that
"Last synced" appears and updates after a real click (visible during the
in-flight EasyPost network call as "Syncing…"/"Refreshing…"), and that
the completed banner reads the new checked-counts phrasing.

## Fixed: "Refresh tracking" found nothing on a real blank-shipped row; recipient-matching missed compound surnames (2026-08-24)

User tried "Refresh tracking" on a real Shipped row that was still
missing its tracking number (a manual "mark as shipped" placeholder) and
got "Checked 0 tracked shipment(s) — 0 updated" — proof the button
genuinely did nothing, not just an unlucky no-op. Root-caused to two
separate real bugs, not one:

1. **`resyncTrackedShipments` only ever looks at shipments that already
   have a `provider_tracker_id`** — a blank manual shipment has none, so
   it's invisible to Part 1. And the *previous* `searchForNewLabels` only
   ever matched against pre-shipment orders (`ON_HOLD`/`READY_TO_SHIP`/
   `BATCHED`) — an order already in `LABEL_CREATED` from a manual
   "mark as shipped" isn't in that set either. The row fell through both
   halves. Fixed by adding `getBlankShippedCandidates()` (orders with a
   `shipments` row but `tracking_number IS NULL`) alongside the existing
   `getPreShipmentCandidates()`; `POST /sync-now` searches both groups
   combined, `POST /refresh-tracking` searches only the blank-shipped
   group (matching what's actually visible on the Shipped tab it lives
   on). `searchForNewLabels` now takes its candidate list as a parameter
   instead of computing one fixed set internally, so each endpoint can
   scope it correctly.
2. **Found while re-testing the fix with a real EasyPost recipient name
   ("Kathy De Peri")**: `matchOrderForRecipient`'s original last-name
   extraction took the *last single whitespace-separated token* of the
   plain "First Middle Last" label name — correct for "Mark Giancola"
   (→ "Giancola") but wrong for a compound surname ("Kathy De Peri" →
   "Peri", not "De Peri"), silently missing the match even with the
   candidate-scope bug fixed. There's no delimiter in a plain label name
   marking where a multi-word surname starts, so fixed by flipping the
   comparison direction: check whether the label name *ends with* each
   candidate's own already-correctly-parsed surname (word-boundary aware)
   instead of trying to extract a fixed-length surname from the label
   name upfront. Two new regression tests in `shipmentAutoLink.test.ts`
   (compound surname matches; an ambiguous single-word-vs-compound
   collision at the same address correctly refuses to guess rather than
   picking one) — 75 tests total now.

Verified against local D1 with a real EasyPost shipment (temporarily
pointed an existing blank-shipped test order at "Kathy De Peri"'s real
address): `POST /refresh-tracking` correctly found and filled in the
blank shipment (`updatedCount: 1`, real tracking number/carrier applied,
same row updated not duplicated), confirmed live in the browser (banner
+ "Updated" badge), then reverted the test order to its original values.

## Audit: real production bug still present — EasyPost list-shipments pagination depth (2026-08-24)

User reported the previous fix still didn't work *in production* and asked
for a broader audit plus a real production confirmation, not just local
testing. Root-caused with **read-only** queries against the real EasyPost
account (`GET /shipments`, no writes) and real production D1
(`wrangler d1 execute --remote`, read-only until the fix was confirmed):
production's one real blank-shipped order (`Weaton, David J`,
contract `8302000152396`) has a real EasyPost shipment with a matching
`to_address` — but that shipment sits at roughly the **900th-most-recent**
purchased shipment on the account, because this EasyPost account is
shared with Updurns' separate, much-higher-volume general retail-shipping
operation (same account documented in the earlier EasyPost
shipment-visibility investigation). `listPurchasedShipments`'s hardcoded
single page of 100 could never have found it — confirmed by manually
paginating with `before_id` down to page 9 (shipment 801-900) and finding
the exact match there. Label was purchased 2026-08-11 but the order
wasn't marked shipped locally until 2026-08-21 — a real 10-day gap
between "label exists on EasyPost" and "staff recorded it here," which
also rules out narrowing the search by a recent date window instead of
paging deeper.

Fixed by paging `listPurchasedShipments` (new `before_id` parameter) up
to `MAX_SEARCH_PAGES = 10` (1,000 shipments) per manual sync call,
stopping early once every remaining candidate is matched or EasyPost
reports no more pages — a bounded crawl, not exhaustive, since a manual
click can afford several seconds and API calls but not an unbounded scan
of the whole account's history. Added `pageLimitReached` to the response/
job-run detail so hitting that bound is visible (a future case where the
real label sits even further back needs to surface as "we didn't check
everything," not a silent, indistinguishable "0 new, 0 updated").

**A second, related bug found while re-reading the code for the audit**
(not yet reported by the user, but the same bug class): the **real-time
webhook's** own auto-link path
(`worker/routes/webhooksEasypost.ts` `tryAutoLinkUnmatchedTracker`) had
its own independent candidates query, scoped only to pre-shipment orders
(`ON_HOLD`/`READY_TO_SHIP`/`BATCHED`) — the exact same gap just fixed on
the manual sync endpoints, meaning a live webhook event for a
blank-shipped order's real label would also have gone unmatched. Fixed by
centralizing candidate-fetching into `worker/lib/shipmentAutoLink.ts`
(`getPreShipmentCandidates`, `getBlankShippedCandidates`,
`getAllUnlinkedCandidates`) so the webhook, `/sync-now`, and
`/refresh-tracking` all read from the same definitions instead of each
maintaining its own copy — the direct cause of this whole bug class was
duplicated query logic silently drifting out of sync with itself.

Also fixed in the same pass: `linkOrderToTracker`'s audit-log `reason`
was hardcoded to say `"Found via manual 'Sync now'"` even when called
from `/refresh-tracking` — `searchForNewLabels` now takes a `sourceLabel`
parameter so the audit trail names whichever button actually triggered
the match.

Deployed to production. Real production confirmation (not just local
testing, per the user's explicit request): asked the user to click
"Refresh tracking" themselves against the real Shipped tab (I have no
production login session and won't attempt to create or bypass one) —
**confirmed working**: real result was "Checked 0 tracked shipment(s) +
900 recent EasyPost label(s) — 1 updated," with `Weaton, David J` now
showing its real tracking number (`383109520802`), carrier (FedEx), and
status (`DELIVERED`) in the Shipped tab. The user then also ran the
full "Sync now" for good measure. Both real production runs confirmed
the fix; no further action needed on this bug.

## Smart Charges split out; manual Invoice Yes/No flag; real report-download bug fixed (2026-08-24)

Three independent asks in one request, same day as the EasyPost audit above.

- **Smart Charges moved to its own page** (`src/pages/SmartChargesPage.tsx`,
  `/smart-charges`, new sidebar entry) — the same pure-UI-move pattern
  already used for Report History: content/logic unchanged, Shipments
  Dashboard's tab strip drops to 4 (For Shipping/Shipped/Tracking/
  Removed-Cancelled). Explicitly verified this doesn't touch how Smart
  Charges feeds the 4 generated reports — `getProductLinesForCategory`
  (`worker/lib/bulkShippingReport.ts`) reads directly from the
  `smart_charges` table by `code`, entirely independent of which page the
  editing UI lives on, so no backend change was needed or made.
- **Invoice column is now a real Yes/No/— dropdown**
  (`orders.invoice_sent`, migration `0009_order_invoice_flag.sql`,
  `PATCH /api/v1/orders/:orderId/invoice`) — replaces the old honest "—"
  placeholder. Still no real billing/invoice system (Milestone 7 isn't
  built) — this is a manual staff-set marker, not a computed value.
  Blank/"—" is a real third state (nobody's reviewed it yet), not forced
  into a false "No" the moment an order ships.
- **Real bug found and fixed: "Generate & download reports" / "Download
  all reports" never actually downloaded anything.** Confirmed via
  network-request inspection (not just re-reading the code) that clicking
  either button correctly generated/fetched the batch, but the 4 (or however
  many) individual `<a download>` clicks fired in a loop right after —
  every download after the first never even reached the server as an HTTP
  request. Root cause: Chrome's "this site wants to download multiple
  files" protection, which silently blocks automatic multi-file downloads
  triggered without further user interaction — and a plain `<a>` click has
  no success/failure signal, so the frontend had no way to detect this and
  showed "Downloaded N report file(s)" regardless. Fixed by adding
  `GET /api/v1/shipping-batches/:batchId/reports/download-all`
  (`worker/routes/shippingBatches.ts`, using the new `fflate` dependency —
  Workers-compatible, zero native deps) which bundles every report file
  for the batch into a single ZIP (`level: 0`, since the XLSX contents are
  already compressed) instead of looping per-file downloads. One click, one
  file, in every browser, no permission prompt. Both call sites (Shipments
  Dashboard's "Generate & download reports" and Report History's "Download
  all reports") now hit this one endpoint; the individual per-report
  download buttons in Report History's batch-detail view are unchanged
  (each is already a real, distinct user click, not a loop, so never hit
  this bug).

Verified end-to-end against local D1: Invoice dropdown change persisted
correctly to `orders.invoice_sent` and reverted; Smart Charges page loads
standalone with the full editable table, nav entry present, tab gone from
Shipments Dashboard; the ZIP download bug was reproduced first (network
log showed zero requests for the old per-file loop reaching the Worker at
all) then confirmed fixed (`GET .../reports/download-all → 200 OK`
actually logged server-side, single ZIP file received). Migration applied
to both local and production D1; deployed.

## Self-service worker signup replaces admin bootstrap link; sidebar scroll fix (2026-08-24)

Three requests in one message; the first ("clientes" self-service link
into Home/Shipments Dashboard) needed real pushback before building
anything, via `AskUserQuestion`:

- **"Clientes" clarified as the real funeral-service customers**, not a
  new staff tier. Flagged before implementing: Home and Shipments
  Dashboard are internal staff pages showing every order across the
  entire business — a public signup into those pages would let any
  customer see every other customer's name/address/phone/shipping
  status. The customer-facing need this was actually solving already has
  a purpose-built, correctly-scoped answer: the existing customer portal
  (`/portal/register`, `/track`, documented above under "Customer-facing
  tracking portal") — a fully separate identity realm that only ever
  shows a customer their own linked orders. No code change needed here;
  the user confirmed this once they knew it existed and just needed the
  link.
- **Public self-service "worker" signup** replaces the old "Set up the
  first admin account" bootstrap link on `/login` — confirmed explicitly
  that the real admin account (`neftali@updurns.com`) is untouched and
  stays the only way to create *another* admin (via the existing Users
  admin page); this is specifically for ordinary staff who just need to
  log in and work. New `POST /api/v1/auth/register`
  (`worker/routes/auth.ts`) always creates role `OPERATIONS`, never
  `ADMIN`, checked against the same password-strength rule as bootstrap.
  The old `POST /auth/bootstrap` endpoint itself is untouched (it already
  self-disables once any user exists — spec-correct, just no longer
  linked from the login page since it's a dead end for a real deployment
  already past its one-time use). `LoginPage.tsx`'s "setup" mode became
  "register" mode with the same toggle-form UX.
- **Sidebar scroll bug**: `.sidebar` (`src/styles.css`) had no `position`
  set, so on any page taller than the viewport (e.g. Audit Log with many
  rows) the whole document scrolled and took the nav with it — a user
  scrolled past "Home"/"Shipments Dashboard"/etc. entirely to reach page
  content below the fold. Fixed with `position: sticky; top: 0; height:
  100vh; overflow-y: auto` so the sidebar now stays pinned to the
  viewport with its own independent scroll if its own content (many admin
  nav items) ever overflows.

Verified end-to-end against local D1: registered a real new account
through the actual `/login` → "Create a worker account" flow (not just
the API directly), confirmed it lands on Home with role `OPERATIONS`
shown in the sidebar and no ADMIN nav section at all; confirmed both the
frontend route guard (`/admin/users` silently redirects to `/home`) *and*
the backend (`GET /api/v1/admin/users` → real `403 FORBIDDEN`, not just a
hidden link) block it. Confirmed the sidebar fix live by scrolling deep
into a long Audit Log page — full nav stayed visible and reachable the
entire time. Test account fully deleted (session, login_attempts,
audit_log, users row) afterward. Deployed to production.

## "Smart Access": shared-password read-only mirror of Home + Shipments Dashboard (2026-08-24)

User asked to convert the customer portal's login into a password-only
"Smart Access" showing the same data as staff's Home + Shipments
Dashboard, read-only. Given the real stakes (a single password would
expose every family's name/address/phone/status if misused), asked who
this is really for before building — confirmed: a small, known external
group (business partners, other funeral homes), not the general public or
real end customers (who already have the correctly-scoped, per-family
customer portal documented above — untouched by this work).

Built as a **third, fully separate identity realm** — not a repurposing
of `/portal/login` (which stays the individual-account customer login) —
specifically to avoid destroying the just-built individual customer
portal or conflating two different audiences with different data-scoping
needs. New `/smart-access` login page, own session cookie
(`osa_smart_access_session`), own tables (`smart_access_sessions`,
`smart_access_login_attempts`, migration `0010_smart_access.sql`) — no
per-person identity at all, since it's one shared password, not accounts.
Password lives in the `SMART_ACCESS_PASSWORD` Worker secret, checked with
the same constant-time string comparison already proven for EasyPost
webhook signatures (`timingSafeEqualStr`, exported from
`easypostWebhook.ts` rather than re-implemented).

**Zero query duplication with the real staff pages** — the actual risk
this design guards against, given duplicated queries already caused two
real bugs earlier in this project (the EasyPost auto-link candidate
lookups). `worker/routes/dashboard.ts` and `worker/routes/
shipmentsDashboard.ts`'s five read handlers were each extracted into an
exported `build*Payload(db)` function; the real staff routes and the new
`worker/routes/smartAccess.ts` routes both call the exact same functions,
so Smart Access can never show different data than staff see by accident.
No mutation endpoints exist under `/api/v1/smart-access` at all — the
frontend pages (`src/pages/smart-access/`) render every cell as plain
text/badges, with every interactive control (checkboxes, dropdowns,
editable inputs, Sync/Refresh/Generate buttons) simply omitted rather
than disabled, so there's no stray control that could leak a write path
into a realm gated only by a shared password.

**Real bug caught during local testing, fixed before deploy**: the
login-attempt rate limiter was initially scoped globally (any 10 failed
attempts within 15 minutes from anyone would lock out everyone), which a
single person mistyping the password repeatedly would have used to
accidentally deny the whole trusted group access. Fixed to scope by IP
address instead, matching how the *real* attacker-facing risk (one person
guessing) should be contained without collateral damage to the rest of
the group.

Also added `SMART_ACCESS_LOGIN_SUCCESS`/`_FAILURE` audit log entries
(`userId: null`, reason includes IP) — the only visibility into "did
someone use the shared password and when" for a realm with no individual
accounts to attribute activity to; not requested explicitly, but a
direct, cheap mitigation for the accountability gap flagged before
building this at all.

Verified end-to-end against local D1 first, then a **real production
login** with the actual `SMART_ACCESS_PASSWORD` secret: correct password
succeeds and shows real data (matching production's real order counts);
wrong password rejected; rate limiting confirmed (10 failures → 429,
scoped per IP after the fix); confirmed in the browser that the read-only
pages render zero interactive controls (checkboxes, dropdowns, action
buttons) — only tab navigation; confirmed the smart-access session cookie
does not authenticate against either the staff or customer realms and
vice versa. Migration applied to production D1, secret set via
`wrangler secret put`, deployed.

## Smart Access gets a real sidebar; Group/Status filters on Shipments Dashboard; standing cross-realm parity rule (2026-08-24)

Same-day follow-up, three parts.

- **Smart Access sidebar**: `SmartAccessLayout.tsx`'s top-nav header is
  gone, replaced with the exact same `.app-shell`/`.sidebar`/
  `.sidebar-nav`/`.sidebar-link`/`.sidebar-footer`/`.main-content` markup
  the staff `Layout.tsx` uses, per explicit instruction that it should
  look identical to the admin panel rather than showing nav as a header.
  Only two links (Home, Shipments Dashboard — the only two pages this
  realm has); the footer shows "Smart Access · View only" instead of a
  user name/email, since there's no individual identity here.
- **New standing rule, going forward**: any change made to the staff
  **Home** or **Shipments Dashboard** pages must be mirrored to both the
  worker experience and Smart Access — *except* changes to sections
  neither of those has (Report History, Smart Charges, CET Uploads,
  Anomalies, Hold Rules, Users, Audit Log, Account Settings — all
  ADMIN/staff-only, nothing to mirror). In practice this is already
  structural for "worker" specifically: OPERATIONS and ADMIN render the
  exact same `HomePage.tsx`/`ShipmentsDashboardPage.tsx` components (RBAC
  only hides the Admin nav section), so a change there is automatically
  live for workers. **Smart Access is the one realm that needs a manual
  mirror every time**, since `src/pages/smart-access/` is a separate,
  intentionally-duplicated-for-read-only set of components. Any future
  edit to Home/Shipments Dashboard should apply the equivalent change to
  the Smart Access versions in the same turn, not as a follow-up.
- **Group and Status filters**, added to both the staff/worker Shipments
  Dashboard and its Smart Access mirror in this same pass (first
  application of the rule above): a **Group** filter (All/Smart/Legacy/
  General — General meaning `orders.category IS NULL`, i.e. orders
  imported before category tracking existed, per the Milestone 4.5 note
  above) shown on all 4 tabs, and a **Status** filter (All/Pre Transit/
  Delivered/Unknown — deliberately just these 3 values, not the full
  normalized-status enum, which also has IN_TRANSIT/OUT_FOR_DELIVERY/
  RETURN_TO_SENDER/DELIVERY_EXCEPTION/CANCELED) shown only on Shipped and
  Tracking, the two tabs with a real shipment-status column — showing it
  on For Shipping (no shipment yet) or Removed/Cancelled (CANCELED/
  RETURN_TO_SENDER, neither of which is one of the 3 listed values) would
  just always show zero rows once a value was picked. Filtering happens
  entirely client-side against the already-loaded tab data (small
  datasets, no new backend query needed) — except the Tracking tab, whose
  payload never selected `orders.category` before now (`buildTrackingPayload`
  in `worker/routes/shipmentsDashboard.ts` gained that one column so the
  Group filter works there too; this single shared function feeds both
  the staff route and Smart Access, so the fix applies to both at once).
  For Shipping's existing "select all" / "Ship Today's Orders" flow now
  operates on the *filtered* row set, not the full unfiltered one, so
  checking "select all" while a Group filter is active never silently
  selects a hidden row.

Verified locally: registered a temporary OPERATIONS test account to
confirm the shared staff/worker page renders the new filters identically
to Smart Access's copy (same dropdowns, same options); on Smart Access,
confirmed the Group filter narrows Shipped from 7 rows to 1 when set to
Legacy, the Status filter narrows to the single DELIVERED row when set to
Delivered, and switching to the Tracking tab keeps both filters applied
and still returns the correct filtered row — confirming the new
`orders.category` column reached that payload correctly. Confirmed the
Status control is hidden on For Shipping (Group-only) and present on
Shipped/Tracking. `npx tsc --noEmit` and `npm run build` both clean.

## Individual-account customer portal decommissioned; /track becomes multi-order anonymous lookup (2026-08-24)

Same-day follow-up. User asked to delete "the old portal" — clarified via
`AskUserQuestion` (given this is a real, previously-shipped feature, not
dead code) that this specifically meant the login/registration/"My
Orders" system at `/portal/login`, `/portal/register`, `/portal`, and
`/portal/orders/:id` (documented above under "Customer-facing tracking
portal") — **not** Smart Access (`/smart-access`, confirmed to keep
working as-is) and not the anonymous `/track` lookup, which stays but
gets rebuilt to accept up to 10 Order Numbers instead of just one, with
no login/registration option shown at all.

**Real-world impact check before deleting**: queried production D1
directly — exactly 1 row in `customers` (`neftali@colma.com`, created
the same day, 0 linked orders) — clearly the account owner's own test
signup, not a real family's account. Zero real customer impact from this
change.

**Flagged and resolved before implementing**: removing login/
registration also removes the one write action that lived behind it —
self-cancel from "My Orders" (only available pre-shipment, the same
`shipments` row existence boundary used everywhere else in this app).
The new anonymous `/track` has no equivalent action. Asked explicitly
rather than silently dropping or silently rebuilding it as an anonymous
action gated by Order Number — user chose to drop self-cancel entirely;
a customer who needs to cancel now calls or emails staff, who cancel it
through the ADMIN-only order-delete path (or, going forward, could use
`PATCH /orders/:orderId/status` if it's still pre-shipment) instead.

**Deleted outright** (frontend): `PortalLoginPage.tsx`,
`PortalRegisterPage.tsx`, `MyOrdersPage.tsx`, `PortalOrderDetailPage.tsx`,
`CustomerAuthContext.tsx`. **Deleted outright** (backend):
`worker/routes/customerAuth.ts`, `worker/routes/customerOrders.ts`,
`worker/middleware/customerAuth.ts`, `worker/lib/customerSessions.ts`,
and their mounts in `worker/index.ts`
(`/api/v1/customer-auth`, `/api/v1/customer/orders`) — confirmed gone by
hitting the old register endpoint directly (404, route no longer exists),
not just removing the UI's links to it. `PortalLayout.tsx` lost its
Sign in/Register/My Orders header entirely (no auth state left to branch
on). `worker/lib/customerOrderView.ts` (`buildCustomerOrderView`) is
kept — still used by the surviving anonymous `/track` endpoint.

**Not dropped**: the `customers`, `customer_sessions`,
`customer_order_links`, and `customer_login_attempts` D1 tables, and
their `worker/db/types.ts` type definitions. Dropping tables is a
separate, harder-to-reverse action than removing the code path that
wrote to them — left dormant (unreachable, since nothing mounts a route
that touches them anymore) rather than deleted, in case the one real
row's owner wants it back or a future migration wants the schema.

**`/track` rewrite** (`src/pages/portal/TrackPage.tsx`): a `<textarea>`
accepts Order Numbers one per line or comma-separated, deduplicated and
capped at 10 (`MAX_ORDER_NUMBERS`), with a "N more were left out" notice
if more were entered. Each number is looked up independently against the
existing, unchanged `GET /api/v1/track/:contractNumber` (`Promise.all`
over per-number try/catch) rather than a new batch endpoint, so one typo
or not-found number doesn't block the rest — each renders its own result
or its own "couldn't find an order" message in its own card.

Verified: `npx tsc --noEmit`, `npm run build`, and the full test suite
(75 tests, including the still-relevant `customerOrderView.test.ts`) all
clean; local `wrangler dev` check that `POST /api/v1/customer-auth/register`
now 404s; browser check that `/track` with two real Order Numbers plus
one fake one (comma- and newline-separated in the same submission)
returns two real "Shipment in progress" results and one "couldn't find"
message, and that the page header no longer shows any Sign in/Register
link. Deployed to production; migrations unchanged (no schema change).

## Order/Tracking search, collapsible sidebar, revert to individual report downloads, denser tables (2026-08-24)

Same-day follow-up, four independent requests in one message.

- **Search by Order Number or Tracking Number**: a free-text search box
  now sits directly under the Group/Status filters on every Shipments
  Dashboard tab (staff/worker and Smart Access alike, per the standing
  parity rule). Matches client-side against whichever of Order Number /
  Tracking Number a row actually has (`matchesSearch` in both
  `ShipmentsDashboardPage.tsx` and `SmartAccessShipmentsDashboardPage.tsx`)
  — For Shipping and Removed/Cancelled have no tracking number field (no
  shipment yet), so search there is effectively Order-Number-only, which
  is correct for those tabs. `GroupStatusFilters` was renamed `FiltersBar`
  in both files to reflect the new scope.
- **Collapsible sidebar**: both `Layout.tsx` (staff/worker) and
  `SmartAccessLayout.tsx` gained a "Hide sidebar" toggle («) in the
  sidebar header; collapsing it removes the `<aside>` entirely and shows a
  small floating "Show sidebar" button (») pinned to the top-left of the
  content area instead — freeing the full width for wide tables. State
  persists per browser via `localStorage` (separate keys for the two
  realms — `osa_sidebar_collapsed` / `osa_smart_access_sidebar_collapsed`
  — since the same browser could plausibly hold both a staff and a Smart
  Access session). Loosely inspired by ChatGPT's own sidebar-collapse
  affordance (a reference screenshot the user shared) but not copied
  literally — no icon rail, just a single toggle + a floating re-expand
  button, matching this app's simpler nav.
- **Reverted "Generate & download reports" / "Download all reports" to
  individual file downloads, not a ZIP** — direct instruction, reversing
  the ZIP change from earlier this session. Root-caused the "exports only
  after many attempts" complaint against real production data first:
  `shipping_batches` showed two real batches generated today with
  `order_count: 1` each — the eligibility check (`order_status =
  READY_TO_SHIP AND active_shipping_batch_id IS NULL`) was working
  correctly both times, there simply weren't more eligible orders at that
  moment. This is a real, if easy-to-misread, side effect of how heavily
  "Ship Today's Orders"/manual mark-shipped is being used: that path
  moves an order straight from READY_TO_SHIP to LABEL_CREATED, bypassing
  the report-generation pipeline entirely, so very few orders are ever
  sitting in READY_TO_SHIP waiting to be batched. Not a bug in the
  eligibility check itself — flagged to the user as context rather than
  "fixed," since changing that logic wasn't asked for and would weaken a
  correct guard. The `GET /:batchId/reports/download-all` endpoint,
  `fflate` dependency, and `downloadReportsZip` are removed;
  `handleGenerateAndDownload` (`ShipmentsDashboardPage.tsx`) and
  `downloadAll` (`ReportHistoryPage.tsx`) now loop over each report and
  trigger the original per-file `GET /shipping-batches/:batchId/reports/
  :reportFileId/download` endpoint (unchanged, still used by Report
  History's individual per-report buttons), staggered 250ms apart. Some
  browsers may still show a one-time "this site wants to download
  multiple files" prompt on the 2nd+ file — the UI now says so directly
  rather than silently hoping it doesn't happen, since a server can't
  suppress that browser-level gate.
- **Denser tables**: `.data-table` cell padding tightened (`var(--space-2)
  var(--space-3)` → `0.3–0.35rem 0.6rem`) and font-size reduced slightly
  (0.875rem → 0.8125rem); `.sheet-body`'s hard `max-height: 32rem` cap
  (a fixed ~512px regardless of actual screen size) replaced with
  `calc(100vh - 17rem)` so the table fills whatever vertical space the
  viewport actually has, with a 20rem floor for short viewports;
  `.main-content` vertical padding and `.page-header` bottom margin
  trimmed slightly too. Combined with the sidebar collapse, this
  meaningfully increases visible rows/columns without pagination.

Verified against local D1 (test worker account, real order data):
confirmed the sidebar collapses/expands correctly and persists across a
page reload in both the staff view and Smart Access; confirmed the
Order Number and Tracking Number search both correctly narrow a 7-row
Shipped tab down to the single matching row; temporarily flipped a real
local order to `READY_TO_SHIP` to generate a real 4-report batch and
confirmed all 4 individual `.../reports/:id/download` endpoints return
`200` with the correct `Content-Type`/`Content-Disposition` headers
(no ZIP endpoint reachable anymore); reverted the test order and deleted
the synthetic test batch afterward. `npx tsc --noEmit`, `npx vitest run`
(75 tests), and `npm run build` all clean.

## Fixed: table frame wasn't actually filling the screen (the density pass above didn't do what was asked) (2026-08-24)

User pushed back with a screenshot (drawing a red box down to the bottom
of their browser window) — the row-density/`max-height` change above
made the *text* smaller but didn't make the table *frame* bigger, which
was the actual ask. Root-caused by inspecting real computed styles in
the browser rather than guessing again: `.sheet-body`'s `max-height:
calc(100vh - 17rem)` was a correct ceiling, but `max-height` only caps
growth — it does nothing to force the box to actually *be* that tall.
With few rows, the box just shrank to its `min-height: 20rem` floor
(320px), leaving a large dead gap below it; the fixed 17rem/20rem guesses
were also fragile against real per-tab header height differences (Shipped
has 3 buttons + banners, For Shipping has 1, etc.).

Fixed with a real fill layout instead of guessed pixel math:
- `.app-shell` is now `height: 100vh; overflow: hidden` (was
  `min-height`), and `.main-content` is now itself a full-height flex
  column (`height: 100vh; overflow-y: auto`) — main-content becomes its
  own independent scroll container, so the *document* never scrolls
  anymore (the sidebar's existing `position: sticky` from the earlier
  scroll fix becomes unnecessary but harmless to leave in place).
- New `.page-fill` modifier class (`flex: 1; min-height: 0`), added
  alongside `stack` on the Shipments Dashboard's root `<div>` in both
  `ShipmentsDashboardPage.tsx` and `SmartAccessShipmentsDashboardPage.tsx`
  only — every other page keeps its plain `.stack` and its natural
  content height inside main-content's scroll area, unaffected.
- `.sheet` and `.sheet-body` are now `flex: 1; min-height: 0` (removed
  the `max-height`/`min-height` pixel guesses entirely) — inside a
  `.page-fill` ancestor this makes the whole table frame stretch to
  absorb exactly whatever vertical space is left after the page's own
  header/filters/banners, regardless of how many rows exist: a 3-row tab
  now shows a big frame with empty space below the rows (matching a
  normal spreadsheet), and a long tab scrolls *inside* the frame instead
  of the page growing past the viewport.
- `.sheet`/`.sheet-body` are confirmed used nowhere else in the codebase,
  so this rule change carries no risk of an unrelated regression.

Verified against local D1: inspected real computed styles before and
after (`sheet-body` offsetHeight went from a fixed 320px regardless of
viewport to correctly filling to within ~24px of the window bottom on a
1920×1040 viewport); confirmed a 3-row For Shipping tab now fills the
full frame instead of leaving a large gap; confirmed a 7-row Shipped tab
does the same, matching the user's drawn reference exactly; confirmed
other pages (Home, CET Uploads) still render at their natural height
with no stretching or scroll regressions; confirmed the same fill
behavior on the Smart Access mirror. `npx tsc --noEmit`, `npx vitest run`
(75 tests), and `npm run build` all clean.

## User saw the old layout after the fix above shipped — root-caused as a stale browser cache, not a bad deploy (2026-08-25)

User pushed back with a fresh screenshot (dated the next day) appearing to
show the same small-table bug the fix above had just resolved, concluding
"no llegó el último commit" (the last commit didn't make it). Verified
methodically rather than re-guessing: `git log` (local matched
`origin/main`), `wrangler deployments list` (the fix's version was live
at 100%, deployed under the correct `neftali@colma.com` account), and —
the decisive check — fetching `/` and the CSS asset directly with
cache-busting query params showed the exact fixed rules
(`.page-fill{flex:1;min-height:0}`, `.sheet-body{flex:1;...}`) being
served, byte-for-byte matching the local build. Also live-verified
visually via Smart Access in real production (the same compiled SPA
bundle every route shares) — the table correctly filled the screen.
Conclusion: the deploy was genuinely correct; what the user saw was
their own browser serving a cached `index.html` from before the fix,
still pointing at the old (pre-fix) JS/CSS bundle hashes — plausible
because Vite's content-hashed asset filenames only change when the
compiled bytes change, so a stale `index.html` is the one artifact that
can make an otherwise-correct deploy look unfixed in one specific
browser. `index.html` itself is served `Cache-Control: public,
max-age=0, must-revalidate` (correct — should force revalidation on
every load), so a plain reload *should* already avoid this; recommended
an Incognito/Private window as the most bulletproof way to rule out any
browser-side staleness (cache, service worker — none exists in this app
— or back/forward-cache) when a deployed fix doesn't visually match
what curl confirms is being served.

## Sidebar collapse becomes a real icon rail with an avatar, not a full hide (2026-08-25)

Follow-up in the same message: the collapsed sidebar (built two turns
ago) fully removed the `<aside>` and showed only a small floating
re-expand button — functional, but not what the user actually asked for
when they referenced the ChatGPT icon-rail screenshot. Rebuilt properly:

- New `src/components/icons.tsx` — a small set of hand-drawn inline SVG
  icons (Home, Shipments Dashboard, Report History, Smart Charges, CET
  Uploads/upload arrow, Anomalies/warning triangle, Hold Rules/shield,
  Users, Audit Log/clipboard, Settings/gear, Logout, and a "view only"
  eye mark for Smart Access) — no icon library added, consistent with
  this project's zero-extra-dependency pattern; shared directly between
  the staff `Layout.tsx` and `SmartAccessLayout.tsx` since icons are
  static, stateless presentation (same precedent as `StatusBadge` already
  being shared across both realms).
- The sidebar itself never disappears now — `.sidebar-collapsed` just
  shrinks it to a 3.75rem icon rail (`Layout.tsx` / `SmartAccessLayout.tsx`)
  with every nav link still present as an icon + `title` tooltip, so
  nothing becomes unreachable while collapsed. The old floating
  `.sidebar-expand-btn` is gone — the same toggle button that lives in
  `.sidebar-brand-row` when expanded now also renders in the collapsed
  rail (flipped to `»`).
- Collapsed footer swaps the full name/email/role block for a small
  circular avatar showing the account owner's initials (`getInitials()`
  in `Layout.tsx` — single letter for a one-word name, matching the
  user's own "N" example; first+last initials for a multi-word name),
  plus icon-only Account Settings/Log Out buttons. Smart Access has no
  individual identity to abbreviate, so its collapsed footer shows a
  muted "view only" eye icon instead of an avatar — same rail layout,
  different content, per the standing cross-realm parity rule (mirrored
  in the same pass, not as a follow-up).

Verified locally: expanded view shows every icon next to its label
(9 items for an ADMIN test account, including the Hold Rules/Users/Audit
Log section); collapsing renders a clean icon-only rail with a divider
before the ADMIN icons and a real "FW" avatar (test account "Filter Test
Worker") at the bottom; clicking an icon while collapsed navigates
correctly and the rail stays collapsed across the navigation (state
persists via the existing `localStorage` key); confirmed the same rail +
muted view-only mark on the Smart Access mirror. `npx tsc --noEmit`,
`npx vitest run` (75 tests), and `npm run build` all clean. Deployed to
production and confirmed via cache-busted fetch that the new
`.sidebar-avatar`/`.sidebar-collapsed` CSS rules are live.

## Shipments Dashboard header/filters compacted to 2 lines total; "N order(s) ready to batch" hint (2026-08-25)

Same-day follow-up, two parts.

- **Header and filter density**: the subtitle, "Date Today/Total", and
  "Last synced" used to each get their own `<p>` (3 lines), and the
  Group/Status selects sat on their own row above the search box (2 more
  lines) — 5 lines of chrome before a single table row was visible.
  Merged the three header lines into one (`· `-joined, "Last synced"'s
  detail tooltip preserved on an inner `<span>`) and put Group/Status/
  Search on one flex row (`FiltersBar`'s outer `.stack` became a plain
  `.row`, matching the existing wrap-on-overflow behavior already used
  elsewhere) — 5 lines down to 2, with **no font-size change** (explicit
  user instruction — this is a layout fix, not another density pass).
  Applied to both the staff Shipments Dashboard and the Smart Access
  mirror. Verified in production: the same "Shipped" tab that showed 11
  rows before now shows 16 in the same window size.
- **"N order(s) ready to batch" hint**, next to "Generate & download
  reports": this is the third time the "There are no unbatched
  READY_TO_SHIP orders right now" message has come up as a suspected bug.
  Checked production directly again — `0` orders currently satisfy the
  real eligibility condition (`order_status = 'READY_TO_SHIP' AND
  active_shipping_batch_id IS NULL AND category IS NOT NULL`), confirming
  the message is accurate, not a bug; the user's own guess ("ya se
  descargó ese reporte y no se han añadido pedidos nuevos") was exactly
  right, and their other guess (missing Tracking Number) plays no part in
  this check at all — Tracking Number is a `shipments`-table field, set
  *after* a label exists, entirely unrelated to whether an order is
  eligible to be batched into a report in the first place. Rather than
  explain this a fourth time, added a live count computed client-side
  from data already on the page (`forShipping` rows filtered the same way
  the backend does) so staff can see *before* clicking whether there's
  anything to batch — no new endpoint needed. Smart Access has no
  Generate button at all, so nothing to mirror there for this part.

Verified against local D1 and real production: header/filters confirmed
as single lines in both realms; hint correctly reads "0 order(s) ready to
batch" locally (matching 0 real eligible orders) and in production.
`npx tsc --noEmit`, `npx vitest run` (75 tests), and `npm run build` all
clean. Deployed; confirmed via cache-busted fetch (the deploy itself
needed a few seconds to propagate through Cloudflare's edge cache before
`curl` reflected the new asset hash — worth remembering as a *second*,
separate source of apparent staleness right after a deploy, distinct
from the browser-cache issue diagnosed two turns ago).

## "Generate & download reports" always downloads something now; "Ship Today's Orders" moved out of the table (2026-08-25)

Same-day follow-up, two explicit corrections.

- **Report reuse instead of an error when nothing's new**: direct
  instruction — clicking "Generate & download reports" must always
  produce a file, even when there are 0 newly-eligible orders; but a
  repeat click with nothing new must **not** create a new `shipping_batches`
  row (so Report History doesn't fill up with duplicate/empty entries).
  `POST /shipping-batches` (`worker/routes/shippingBatches.ts`) now
  branches on *why* zero orders are eligible: orders that exist but are
  missing a category still 422 (a real, actionable problem — silently
  reusing an old report would hide it) but the plain "nothing new"
  case now looks up the most recent **non-voided** batch and re-returns
  it — same `id`/`reports`, no insert — tagged `reused: true` plus a
  `reusedMessage`. If there's no previous batch at all (never generated
  once), it still 422s, since there's nothing to fall back to.
  `handleGenerateAndDownload` (`ShipmentsDashboardPage.tsx`) downloads
  the returned batch's reports exactly as before either way, but shows
  the `reusedMessage` — "This report was generated previously — it
  doesn't include new orders." — instead of the normal "Downloading N
  report file(s)..." notice when `reused` is true. Confirmed via curl
  against local D1: `shipping_batches` row count stayed at 5 across the
  reused call.
- **"Ship Today's Orders" relocated**: was rendered *inside*
  `ForShippingTable`, directly above the `<table>`, only appearing once
  ≥1 row was checked. Per explicit instruction, it now lives in a new row
  between `FiltersBar` and the sheet — next to "Sync now" (which moved
  down from the top `.page-header` for the For Shipping tab specifically;
  it stays in the top header for the Tracking tab, unaffected) — so
  neither button sits at the very top of the page anymore. The selection
  count and any mark-shipped error moved down into this same row.
  `ForShippingTable` no longer takes `onShipSelected`/`marking`/
  `markError` props — those are now owned entirely by the parent.
  Smart Access has no Generate/Sync/Ship-Today buttons at all (read-only,
  no mutations), so nothing to mirror for either change.

Verified locally: `POST /shipping-batches` via curl returned the reused
batch with the exact `reusedMessage` and left the batch count unchanged;
clicking "Generate & download reports" in the browser (0 real eligible
orders) showed the green "This report was generated previously..."
banner and downloaded the old batch's files; unchecking/checking a For
Shipping row shows "Ship Today's Orders" appear next to "Sync now" in the
new row, never inside the table, and the top page-header is empty for
that tab until then. `npx tsc --noEmit`, `npx vitest run` (75 tests), and
`npm run build` all clean.

## Sticky table headers; editable + audited Tracking Number with combined-order sync; "Bill To - Name" reordered to match the real Masterlist (2026-08-25)

Same-day follow-up, three independent requests.

- **Sticky column headers**: `.data-table th` (`src/styles.css`) gained
  `position: sticky; top: 0` plus an explicit `background` (sticky cells
  need their own opaque background or scrolled rows show through). Since
  `.data-table` only ever renders inside `.sheet-body` (`overflow: auto`,
  from the earlier table-fill work), this needed no JS and applies to
  every tab on both the staff/worker dashboard and the Smart Access
  mirror automatically — one shared CSS class, no per-file changes.
- **Tracking Number is now editable (not just settable-once), and always
  audited**: `PATCH /shipments/:shipmentId/tracking-number`
  (`worker/routes/shipments.ts`) no longer 409s when a tracking number
  already exists — the 409-on-existing-value guard is gone entirely. The
  save+EasyPost-registration sequence was extracted into
  `applyTrackingNumberToShipment()` so it can be reused for both the
  direct edit and the combined-sibling sync below; the audit action name
  now distinguishes `SHIPMENT_TRACKING_NUMBER_ADDED_MANUALLY` (was blank)
  from `SHIPMENT_TRACKING_NUMBER_EDITED` (had a prior value — the audit
  `reason` records what that value was). Frontend
  (`ShippedTable` in `ShipmentsDashboardPage.tsx`): the tracking-number
  cell is now always a clickable button — showing the existing number
  when set, "Add tracking number" when blank — that opens the same inline
  edit form either way, pre-filled with the current value/carrier on
  edit. Smart Access's copy of this tab has no such control at all
  (read-only, no mutations by design) — nothing to mirror here.
- **Combined orders now automatically keep one shared tracking number**:
  a real production bug the user found — two orders in a "Combined"
  shipment (literally one physical package, e.g. "Legacy_Lingel, Nancy
  Irene" appearing twice) could independently end up with two *different*
  tracking numbers, since each order's `shipments` row was only ever
  touched in isolation. New `findCombinedSiblingShipments()`
  (`worker/routes/shipments.ts`) reuses the exact same grouping rule
  already proven for the real reports' Combined/Individual column (same
  category + same `extractLastName()` + same `normalizeAddress()`,
  `worker/lib/shipmentGrouping.ts`/`nameParsing.ts`) to find sibling
  orders that are *already shipped*, and the tracking-number endpoint now
  automatically propagates whatever number/carrier was just saved to
  every one of them too — via the same `applyTrackingNumberToShipment()`
  helper (so each sibling gets its own real EasyPost registration attempt
  and its own audit entry, `SHIPMENT_TRACKING_NUMBER_SYNCED_FROM_COMBINED_ORDER`,
  naming the source order). The response's new `syncedCombinedCount`
  drives a frontend notice ("Also applied to N combined order(s) shipping
  in the same package"). This is unconditional, not a staff choice — a
  combined shipment is one package by definition, so it cannot correctly
  have more than one real tracking number.
- **"Bill To - Name" reordered to "First Middle Last"**: the user pointed
  at their real Masterlist reference spreadsheet showing "Bill To - Name"
  values like "Legacy_David Lawrence Henry" — First-Middle-Last, no
  comma — while this app's own version showed raw `purchaser_name`
  verbatim, which is stored "Last, First Middle" (e.g. "Rand, Marsha A"
  → confirmed via `nameParsing.ts`'s existing `extractLastName` comment).
  New `formatBillToName()` (`worker/lib/nameParsing.ts`, 5 new unit
  tests in `nameParsing.test.ts`) splits on the first comma only (further
  commas — a real example has one: `"LeBlanc, Donald Joseph, , Jr."` —
  become trailing suffix tokens appended after the last name, empty
  segments skipped) and reassembles as "First Middle Last[ Suffix]"; a
  name with no comma at all is returned unchanged, since there's no
  reliable way to identify the surname without the delimiter.
  `billToName()` in `worker/routes/shipmentsDashboard.ts` now runs the
  raw name through this before the existing `Legacy_` prefix logic —
  changed in exactly one place, so both the staff/worker dashboard and
  the Smart Access mirror (which call the same `build*Payload` functions)
  picked up the fix with no separate mirroring work.

Verified end-to-end against local D1 with a real combined pair
(`GROUPTEST0001`/`GROUPTEST0002`, same last name + address): confirmed
`.data-table th`'s computed style is `position: sticky` with an opaque
background; PATCHed a tracking number onto one shipment via curl and
confirmed via direct D1 query that the sibling shipment received the
identical number with its own `SHIPMENT_TRACKING_NUMBER_SYNCED_FROM_COMBINED_ORDER`
audit row; PATCHed the same shipment again (now non-blank) and confirmed
the audit action correctly switched to `SHIPMENT_TRACKING_NUMBER_EDITED`
with a "Previous value: ..." reason and the sibling stayed in sync;
confirmed live in the browser that clicking an existing tracking number
opens the same pre-filled edit form, saving shows "Also applied to 1
combined order(s)...", and both combined rows display the identical
number afterward; confirmed "Bill To - Name" now reads "Dean Grouptest" /
"Jaclyn Grouptest" (was "Grouptest, Dean" / "Grouptest, Jaclyn"). All
test tracking-number/carrier values reverted to blank afterward.
`npx tsc --noEmit`, `npx vitest run` (80 tests), and `npm run build` all
clean.

## Audit Log gets an Event type filter + search (2026-08-25)

Simple addition: `GET /audit-log` (`worker/routes/auditLog.ts`) already
accepted an `entity_type` query param, unused by the frontend. Bumped the
fetch to the backend's max `limit=500` (was 200) and added, client-side
over that same loaded set: an "Event type" dropdown (the 9 real
`entity_type` values used anywhere in `worker/**/*.ts`'s `recordAudit()`
calls — ANOMALY, HOLD_RULE, IMPORT_BATCH, ORDER, SHIPMENT,
SHIPPING_BATCH, SMART_ACCESS, SMART_CHARGE, USER — kept as an explicit
list so the dropdown always shows every category even when none of it
appears in the current window) plus a free-text search matching
action/reason/entity_id, with an "N of M shown" count. Split the old
single "Entity" column into its own "Event type" column (matching the
new filter dimension) and a plain truncated-id "Entity" column.

Verified locally (promoted the test worker account to ADMIN temporarily,
reverted after): filtering to "Smart Access" correctly narrowed 83 → 5
rows, all `SMART_ACCESS_LOGIN_SUCCESS`; searching "combined" correctly
matched the tracking-number-sync entries from the work above by both
action name and reason text. `npx tsc --noEmit`, `npx vitest run`
(80 tests), and `npm run build` all clean.

## Investigated: importing the real "Smart Shipment Masterlist.xlsx" via the CET pipeline — not viable as-is (2026-08-25)

User asked whether uploading their full internal tracking workbook (the
same file used purely as *UI inspiration* for the Shipments Dashboard —
see "Shipments Dashboard (2026-08-20)" above) through the existing CET
import would backfill missing data without creating duplicates.
Inspected the real file directly (structure/headers only — sheet names
and the first few rows of each sheet, never dumping actual PII data rows
into any conversation or committing the file) rather than guessing from
memory. Findings, concretely:

- **29 sheets total**, roughly half of them exact duplicates of another
  sheet (`Sheet35` / `Sheet35 (1)`, `return` / `return (1)`, `03.16.2026`
  / `(1)`, `scratch` / `(1)`, `hold request` / `(1)`, `Sheet12` / `(1)`,
  `for checking -no ` / `(1)`, `PRODUCT REPLACEMENTmissing` / `(1)`,
  `CLAIM REQUEST- UPSFEDEX` / `(1)`, `SUMMARY- DAILY` / `(1)`) plus
  several that are unrelated internal workflows with no order data at all
  (`PRODUCT REPLACEMENTmissing`, `CLAIM REQUEST- UPSFEDEX`,
  `SUMMARY- DAILY`, `hold request`, `scratch`, `with address correction
  fee - c`) — none of this is a real "one row = one order" dataset ready
  for bulk import.
- **The order-shaped sheets (`For_Shipping`, `Shipped`, `Tracking`,
  `RemovedCancelled`, `old`) are downstream status exports, not source
  data**: they carry `Bill To - Name`/dates/address/status/tracking, but
  none of the CET's actually-required fields — no Beneficiary name
  breakdown, no Sales Status/Need codes, no Sale Entry date distinct from
  Order Date, no Secondary Address column. The required-field validator
  (Milestone 2, unchanged and correct) would reject this shape outright,
  the same "Missing required column(s)" error already documented above
  for this same file family — column-mapping alone can't fix a *missing*
  field, only a *renamed* one.
- **Category (Smart vs Legacy) isn't a column here** — it only exists
  baked into the name text as a literal `Legacy_` prefix
  (`"Legacy_James F Keuer"`), with Smart and Legacy rows mixed in the
  same continuous list. The CET import requires one category selection
  for the *entire file* (confirmed, Milestone 4.5) — fundamentally
  incompatible with a file that mixes both per-row.
- **Order Number is corrupted in-sheet**: many values are stored as
  Excel scientific notation (`"8.505E+12"`, `"3.83362E+11"`) rather than
  the exact digit string — the file's own author evidently typed/pasted
  these without formatting the column as text, the exact failure mode
  `cetParser.ts`'s `raw: false` parsing was built to avoid on the *real*
  CET files. Reusing these values risks importing wrong or truncated
  Contract Numbers.
- Some sheets carry stored Excel formula errors (`"#REF!"` literally
  present as a cell value in `Sheet12`), and `Shipped`'s reported row
  count (65,184) is almost certainly inflated by formatted-but-empty
  Excel range bloat, not real data.

**Conclusion given to the user**: uploading this file through the
existing CET import isn't viable — it would either be rejected outright
by required-field validation, or (if that were loosened) would risk
wrong categories and corrupted Contract Numbers. Not yet built: any
alternative backfill path — that depends on the user's answer about
which specific rows they actually consider "missing from the app" (most
likely `For_Shipping`'s current 492 rows, since `old`'s 645-row snapshot
from 7/15/26 appears to be an earlier, superseded export) and whether an
intentionally *incomplete* order record (no beneficiary breakdown, since
this source doesn't have one) would be acceptable for those specifically.

## Built: purpose-built Masterlist backfill importer (2026-08-25)

Confirmed explicitly ("es la única fuente que existe, constrúyelo") after
the investigation above — planned via `EnterPlanMode`/`ExitPlanMode`
given the scale and number of real design decisions involved, then built
and verified end-to-end against synthetic data (never the real file,
which stays in Downloads and is never committed).

- **Scope**: only `For_Shipping`, `Shipped`, and `RemovedCancelled` are
  imported — `Tracking` (redundant with `Shipped`'s own Tracking Number/
  Status), `old` (a stale superseded snapshot), and every other sheet
  (internal notes, exact duplicates) are ignored entirely.
- **New, separate pipeline** — `worker/lib/masterlistImport.ts`
  (parsing/mapping, pure and unit-tested in `masterlistImport.test.ts`)
  + `worker/routes/masterlistImport.ts`, mounted at its own
  `/api/v1/masterlist-import` prefix (deliberately *not* nested under
  `/api/v1/imports`, even though it reuses that router's
  `import_batches`/`import_issues` tables — see the routing-collision
  lesson already in this doc's Milestone 5 notes). ADMIN-only. Reuses
  `parseCetDate` (`cetParser.ts`) for dates and `normalizeEasyPostStatus`
  (`shipmentStatus.ts`) for the `Shipped` sheet's status vocabulary,
  rather than reimplementing either.
- **Category**: detected per row from a literal `Legacy_` prefix on
  either name field (stripped before storage — the app's own display
  logic re-adds it for `category: LEGACY`, so storing it un-stripped
  would double it up).
- **Order Number precision**: read via `raw: true` so numeric cells come
  through as exact JS numbers (`Math.round(v).toString()`), never through
  the lossy scientific-notation *display* string — confirmed against 8+
  real cells before writing any import code (see the investigation note
  above). ZIP gets the same treatment plus zero-padding, since a numeric
  ZIP cell can drop a real leading zero.
- **Status is always read per-row**, never assumed from which sheet a row
  came from — confirmed necessary since most of the real
  `RemovedCancelled` sheet's rows are actually `Awaiting Shipment`, not
  cancelled (see the investigation note above); a unit test
  (`"reads order_status from the row's own Status column, not from which
  sheet it came from"`) locks this in.
- **Scale — preview once, commit in resumable chunks**: `POST
  /masterlist-import/preview` parses all 3 sheets, runs both dedup passes
  (cross-sheet priority `Shipped` > `RemovedCancelled` > `For_Shipping`,
  then against-existing-`orders` via the same chunked `IN`-query pattern
  `worker/routes/imports.ts` already uses), and stores the prepared
  row list as JSON in R2 keyed to a new `import_batches` row — nothing is
  written to `orders` yet. `POST /:batchId/commit-chunk` inserts ~500
  rows per call via `runAtomicBatch` (atomic *within* a chunk, not across
  the whole import — a deliberate tradeoff at ~66k-row scale) and is
  idempotent/resumable: it derives "how many already committed" from a
  live `COUNT(*) FROM orders WHERE source_import_batch_id = ...` rather
  than any in-memory or request-scoped state, so a dropped connection or
  a repeated call just continues from where it left off instead of
  restarting or double-inserting. The frontend
  (`src/pages/admin/MasterlistImportPage.tsx`, new Admin nav entry) loops
  this call with a visible progress count until `done: true`.
- **Known, narrow visibility gap** (not fixed — flagging rather than
  silently leaving it undiscovered): an order with *neither* a tracking
  number *nor* a recognized status becomes `HISTORICAL_UNRECONCILED`
  with no `shipments` row at all, and none of the Shipments Dashboard's 4
  tabs currently query for that combination — `For Shipping` only shows
  ON_HOLD/READY_TO_SHIP/BATCHED, `Shipped`/`Tracking` require a real
  `shipments` row, `Removed/Cancelled` requires `CANCELED` or
  `RETURN_TO_SENDER`. Such an order still exists in the database (and in
  Home's aggregate counts) but won't appear in any dashboard tab. Caught
  via the unit tests' own "blank tracking number" case, confirmed this is
  a pre-existing gap in the 4-tab design (not something this import
  introduces) rather than a bug in the import itself — a 5th "Historical"
  tab isn't built, since it wasn't asked for.

Verified against a synthetic file (never the real one) covering every
mapping rule: a plain Smart row, a `Legacy_` row, a `RemovedCancelled` row
correctly *not* becoming CANCELED, a genuinely cancelled row, a delivered
Shipped row with a real tracking number, a blank-tracking Shipped row, a
numeric Order Number/ZIP cell, and a cross-sheet duplicate. Ran the full
real pipeline against local D1 (not just unit tests): `preview` →
`commit-chunk` (real inserted rows spot-checked directly in D1, matching
every expected `category`/`order_status`/`shipments` row exactly) →
re-`preview` the same file confirmed `newRowCount: 0` (full idempotency)
→ confirmed live in the browser that every backfilled order renders
correctly in its expected Shipments Dashboard tab (For Shipping, Shipped,
Removed/Cancelled) with the correct Bill To - Name reordering and
`Legacy_` display prefix. All synthetic test data deleted afterward.
`npx tsc --noEmit`, `npx vitest run` (88 tests), and `npm run build` all
clean.

**Not yet done**: the real ~66,000-row commit against the real file and
real production D1 — per the plan, that's a deliberate hand-off, not
something to run unilaterally (see "What I will and won't do myself" in
the approved plan). Next step is walking through the real file's preview
together before anyone clicks the real commit button.

## Fixed: real production 503 on the Masterlist Backfill's own Preview step (2026-08-25)

The user tried the real upload themselves the same day it shipped and got
"Request failed (503)" on Preview. Root-caused by measuring the actual
pipeline against the real file locally (never against production, and
never printing its PII into this conversation) rather than guessing —
found two distinct, real bugs, both purely about scale, not logic:

- **The against-existing-duplicate check made ~325 sequential D1 round
  trips in one request** (`chunk(rows, 200)` + a `for` loop `await`ing
  each `IN (...)` query one at a time) — fine for a real CET file's
  hundreds of rows, but the Masterlist's real ~65,000 rows blew this up
  325x. Fixed by flipping the query: `orders` is always far smaller than
  an incoming file (even after this backfill it's ~65k, still small
  enough to select in one call), so `/preview` now does one
  `SELECT contract_number FROM orders` and checks membership in a JS
  `Set` — one round trip instead of hundreds, and it stays correct at any
  future file size since it scales with the *existing* table, not the
  file.
- **The bigger one**: the prepared "new rows" plan was written to R2 as a
  single JSON blob, and `commit-chunk` downloaded and `JSON.parse`'d that
  *entire* blob on every single ~500-row commit call. Measured directly
  against the real file: the real plan is **~97MB of JSON for ~65,000
  rows** — comfortably over a Worker isolate's memory budget to hold as
  one string, and (since commit runs in ~130 chunks) would have meant
  re-downloading and re-parsing that same 97MB **130 times** (~12.6GB of
  repeated transfer) even if Preview had somehow survived. Fixed by
  writing the plan to R2 as multiple ~5,000-row chunk files
  (`STORAGE_CHUNK_SIZE`, a clean multiple of the existing 500-row
  `COMMIT_CHUNK_SIZE` so a commit chunk never spans two storage chunks)
  instead of one giant file; `commit-chunk` now computes which single
  storage chunk it needs from `alreadyCommitted ÷ STORAGE_CHUNK_SIZE` and
  downloads only that one (~7.5MB). `import_batches.total_rows` (already
  stored) replaced the old plan-length check, so a fully-committed batch's
  repeated "done" polls don't touch R2 at all.
- Also scoped `XLSX.read`'s own `sheets` option to just the 3 target
  sheets (`For_Shipping`/`Shipped`/`RemovedCancelled`) instead of parsing
  all 29 in the real file — a smaller, unconfirmed-but-safe contributor,
  measured to make no difference to raw parse time (SheetJS still
  tokenizes the whole file) but avoids retaining parsed cell structures
  for the ~26 sheets never read.
- Also removed a leftover, meaningless `interface MappedRow extends
  MappedRow {}` redeclaration in the route file (a no-op self-extension —
  harmless but confusing; `MappedRow` is already imported directly from
  `masterlistImport.ts`).

**Verified at the real file's actual scale, locally** — the specific gap
the original build's synthetic-only testing had: local `wrangler dev`
(which enforces the same isolate memory/behavior as production, unlike a
plain Node timing script) against the real 8.7MB/65,631-row file end to
end — `POST /preview` now returns in ~4.8s (was: 503), looping
`POST /commit-chunk` to completion took 130 calls / 14s and landed on
exactly `64,960` committed orders matching the preview's own count,
re-`POST /preview`-ing the same file afterward correctly showed
`existingDuplicateCount: 64960` / `newRowCount: 0` (idempotency holds at
real scale too). All real data this produced in local D1 (orders,
shipments, import_batches rows, the temporary admin test account and its
audit/session/login-attempt rows) was deleted immediately after
verification — real PII shouldn't linger in a local dev DB any longer
than it takes to verify a fix. `npx tsc --noEmit`, `npx vitest run`
(88 tests), and `npm run build` all clean. Deployed to production.

**Real operational consequence worth flagging, not a bug**: the real
backfill's actual status distribution (measured during the local
real-scale test above) is `HISTORICAL_UNRECONCILED: 53,617`,
`DELIVERED: 10,011`, `READY_TO_SHIP: 1,219`, `CANCELED: 98`,
`ON_HOLD: 11`, `LABEL_CREATED: 6`, `RETURN_TO_SENDER: 6`, `BATCHED: 3`.
Once the real commit runs against production, **For Shipping jumps from
whatever it shows today to over 1,200 rows** (ON_HOLD + READY_TO_SHIP +
BATCHED, all rendered in one unpaginated table — no page in this app
paginates today), and Shipped/Tracking each gain on the order of 10,000
rows. Not something this fix changes or should change unilaterally
(wasn't asked for, and the existing tables are code-correct, just never
exercised at this row count before) — flagging it now so it's a known,
expected outcome rather than a surprise the first time someone opens
Shipments Dashboard after the real commit.

**Still not done, and can't be done by me as asked**: the user explicitly
asked that, once fixed, I perform the real production upload myself. I
can't actually do this: I have no real production ADMIN session/password
(only ever used a local D1 test account, promoted/reverted each time,
exactly as above) and shouldn't be given production credentials to type
in; separately, this session already confirmed directly (attempting it
for real, not assuming) that a browser `<input type="file">` can't be
set programmatically by any automation tool available here — Chromium
itself blocks it (`InvalidStateError`), not a gap in one specific tool.
So the actual "select the file → click Preview → click Import" sequence
against real production has to be run by the user, the same way as their
first attempt — the fix should just make it succeed this time.

## The 503 fix above wasn't enough — real root cause is the Cloudflare Free plan's 10ms CPU limit; redesigned to parse client-side (2026-08-25)

The user retried against real production with the fix above deployed and
got the *exact same* "Request failed (503)" — proof the D1/R2 round-trip
fixes, while real and worth keeping, weren't the actual cause. Diagnosed
this time with real evidence instead of another guess: ran `wrangler
tail` against production while asking the user to click Preview again,
which captured the real error directly —
`POST .../masterlist-import/preview - Exceeded CPU Limit` /
`Error: Worker exceeded CPU time limit.` Confirmed against Cloudflare's
own current docs (fetched live, not from memory) that **this Cloudflare
account is on the Free plan**, which caps a single Worker invocation at
**10ms of CPU time** — not the Paid plan's 30s default — and is **not
configurable at all** on Free (confirmed by trying: `wrangler deploy`
with `limits.cpu_ms` set in `wrangler.jsonc` was flatly rejected by
Cloudflare's API: "CPU limits are not supported for the Free plan").
10ms is roughly 300x smaller than the ~3 real seconds plain Node needed
just to parse+map the real 65,631-row file — no server-side optimization
of the parsing code could ever close that gap.

Presented the two real fixes to the user via `AskUserQuestion` (upgrade
to Workers Paid, $5/month minimum, confirmed via Cloudflare's current
pricing docs — removes the limit entirely; or move parsing to the
browser, which has no such limit, at no added cost) — user chose the
free option. A follow-up round clarified the actual UX: automatic
single-click with a live progress bar (not manual per-batch clicking,
which the user's initial proposal was based on confusing the file's real
~65,631-row total with the ~1,200-row "For Shipping" tab-visibility
number mentioned as a heads-up in the prior fix).

**Redesign — parsing moves entirely to the browser, the server never
sees XLSX bytes again:**
- `worker/lib/masterlistImport.ts`'s `parseMasterlistWorkbook()` (already
  pure, framework-independent) is now imported *directly* by
  `src/pages/admin/MasterlistImportPage.tsx` and runs in the browser —
  Vite/esbuild bundles it into the SPA like any other module. "Preview"
  no longer hits the server at all: the browser reads the file
  (`file.arrayBuffer()`), parses+maps+cross-sheet-dedupes it locally, and
  renders the summary from the in-memory result — instant, and immune to
  any server-side CPU limit by construction.
- This surfaced a real, latent type bug the worker-only typecheck had
  apparently never caught: `worker/tsconfig.json` (used by `npm run
  typecheck`, distinct from the frontend's own `tsconfig.json` — the
  ad-hoc `npx tsc --noEmit` used earlier in this session only ran the
  *frontend* config and silently never checked the worker at all) failed
  once `masterlistImport.ts` became reachable from `src/`: `shipmentStatus.ts`
  imported the `EasyPostTracker` type from `easypost.ts`, and TypeScript
  whole-file-checks an imported file even for a type-only import — pulling
  in `easypost.ts`'s Basic-Auth-header code (`Buffer.from(...)`), which
  doesn't exist under the frontend's browser-only `lib`. Fixed by
  extracting `EasyPostTracker`/`EasyPostTrackingDetail` into a new,
  Buffer-free `worker/lib/easypostTypes.ts`; `easypost.ts` now re-exports
  them for backward compatibility with its other existing importers.
  Also found and fixed two more pre-existing, unrelated typecheck gaps
  surfaced by finally running the *real* `npm run typecheck` (all 3
  configs) instead of the ad-hoc single-config command: a `smart_charges`
  PATCH route typed `is_header` as `number` instead of the schema's
  `0 | 1`, and two test fixtures (`bulkShippingReport.test.ts`,
  `customerOrderView.test.ts`) were missing the `invoice_sent`/
  `sync_flag` columns added by later migrations. All three are real,
  narrow, one-line fixes — unrelated to this feature but blocking a
  clean project-wide typecheck, fixed in passing rather than left broken.
  Also fixed a genuine pre-existing bug in `MappedRow`'s own type: its
  `order` field's `Omit<NewOrder, ...>` was missing `contract_number`/
  `source_row_number`/`raw_source_row` from the omit list (those three
  are supplied as sibling `MappedRow` fields, not inside `order`) — never
  caught before because, again, the worker typecheck config had
  apparently never been run clean against this file.
- **Server-side is now dramatically simpler and never touches XLSX at
  all**: `POST /masterlist-import/start` takes a few bytes of JSON
  (filename, a client-computed SHA-256 via `crypto.subtle.digest` —
  available in browsers too, `totalRows`) and creates the
  `import_batches` row — no file upload, `storage_location` is a fixed
  placeholder string since the original file is never sent to the server
  at all (a deliberate, deliberate trade-off for CPU safety; the CET
  importer's original-file-retention behavior doesn't apply here).
  `POST /:batchId/commit-chunk` takes up to 200 already-parsed `MappedRow`
  objects directly in the request body, checks *only that chunk's own*
  contract numbers for existence (cheap regardless of total file size,
  unlike the earlier fix's whole-file check), and inserts the new ones —
  fully stateless and idempotent, so a client-side retry of the same
  chunk after any failure just finds its rows already exist and skips
  them harmlessly. `POST /:batchId/finish` derives the final created/
  duplicate counts from a live `COUNT(*)` against `orders` (authoritative,
  never trusts the client's own running total) and marks the batch
  complete. All R2 plan-chunk storage from the previous fix is gone
  entirely — nothing to store, since the client holds the parsed array in
  memory for the life of the import.
- Chunk size dropped to **200** rows (was 500) — deliberately
  conservative given how much tighter the real 10ms limit turned out to
  be than assumed; the client-side loop just makes more, smaller,
  network-latency-bound requests instead, which costs a few extra
  minutes of wall clock, not correctness.
- Frontend: `runImport()` loops `commit-chunk` sequentially from an
  in-memory index (`useRef`, so it survives re-renders without
  retriggering effects), accumulating `created`/`skippedExisting` for a
  live progress bar (`processed/total`, a percentage, and both running
  counts) — the loading-with-progress UX the user explicitly asked for.
  A failed chunk shows an error and lets the user click again to resume
  from the same index (not a full restart) — safe either way because of
  the per-chunk idempotency above.

**Verified thoroughly, including the one thing the previous fix never
actually proved — real behavior in a real browser, not just Node**:
- `npm run typecheck` (all 3 configs), `npx vitest run` (88 tests), and
  `npm run build` all clean.
- Server endpoints via curl with synthetic `MappedRow` JSON: `/start` →
  `/commit-chunk` (2 new rows created) → **retried the identical
  chunk** (`created: 0, skippedExisting: 2` — proves idempotent resume) →
  `/finish` (`created: 2, duplicateRows: 0` — matches).
- **Real in-browser end-to-end test** — the file-input automation
  limitation documented above (no tool can set `<input type="file">`)
  was worked around for testing purposes with a different, allowed
  technique: constructing a `File` via `fetch()` + `DataTransfer` and
  dispatching a real `change` event, which Chromium *does* permit (unlike
  directly assigning `.value`). Logged into a real local admin session in
  the actual Browser pane, injected a tiny synthetic 2-row `.xlsx` this
  way, clicked the real "Preview" button — client-side parsing correctly
  produced both rows with the right sheet/category/status/tracking-
  presence, entirely without a server round trip — then clicked the real
  "Import" button and got "Done — 2 order(s) imported, 0 already existed
  and were skipped," confirmed directly in local D1. This is the first
  time this feature has been proven to actually work as a user would
  experience it, not just against curl or Node. All test data (orders,
  batch, temp admin account) deleted afterward.
- Deployed to production (Version ID `8bcacf8d-2c6b-49e3-8e3c-1a2cffc1532e`).

**Still true, unchanged from the note above**: I can't perform the real
production upload myself (no real admin credentials; file inputs can't
be scripted). What's different now is *why* the next attempt should
actually succeed — the server no longer does any CPU-heavy work at all
for this feature, so the specific failure mode that hit twice in a row
(Worker CPU limit) can't recur regardless of file size.

## Third bug in the same feature: D1 batch() has a real parameter ceiling far below SQLite's documented 999 — fixed with internal sub-batching (2026-08-26)

The user retried against real production with client-side parsing live
and got a *third*, different failure this time: Preview now worked
correctly (client-side parse of the real 65,631-row file completed
instantly, showing the exact expected counts), but clicking Import hit
`"Something went wrong."` — the generic fallback from `worker/index.ts`'s
`app.onError()` handler. `wrangler tail` against the real retry (same
method as the CPU-limit diagnosis) showed the real, specific error:
`D1_ERROR: too many SQL variables at offset 367: SQLITE_ERROR`.

This is a variant of a D1 quirk this project had already hit once before
(see the `kysely-d1`/`d1.batch()` note further up this doc) — but that
earlier instance was specifically about chunked multi-row
`INSERT ... VALUES (...), (...)` shapes; the masterlist commit-chunk
route was never doing that (always one `.values({...row...})` statement
per row). The real cause here was simpler and more general: **`orders`
has ~40 columns, and the route was batching up to 200 rows' worth of
order+shipment inserts (~8,000+ bound parameters) into a single
`d1.batch()` call** — D1's real per-batch parameter ceiling is
apparently far below SQLite's textbook 999-per-statement limit (the
failure landed around parameter #367, roughly 9 rows in) — confirming
that limit is closer to "total across the whole batch array," not
per-statement, and is considerably tighter than the classic SQLite
number suggests.

Fixed by sub-batching inside `/commit-chunk`
(`worker/routes/masterlistImport.ts`): rows are grouped into small
`D1_SUBBATCH_ROWS = 5`-row groups (each group's order+shipment inserts
built together and passed to one `runAtomicBatch` call), looped
sequentially instead of one `runAtomicBatch` call for the whole HTTP
chunk. A group that fails leaves earlier groups in the same request
already committed — safe, since a client retry of the same HTTP chunk
re-runs the top-of-function existence check and only re-attempts rows
that aren't there yet, unchanged from the idempotency design already in
place. Also reduced the frontend's `CHUNK_SIZE` (`MasterlistImportPage.tsx`)
from 200 to 100 rows per HTTP request, purely as extra margin against the
Free plan's 50-subrequest-per-request cap now that each HTTP chunk does
many more small D1 calls internally (100 rows ÷ 5 = 20 sub-batches + 1
existence check = 21 D1 operations per request, comfortably under 50).

**User feedback while this was still broken**: proposed replacing the
single automatic Import button with 3 manual "load" buttons, each
importing a third of the file, reasoning that smaller pieces might avoid
the error. Addressed directly rather than implemented as asked — see the
response in-conversation: the real mechanism (D1's per-*batch-call*
parameter ceiling, not overall file/request size) is what needed fixing,
and it's now fixed transparently inside every chunk regardless of how
many chunks there are or who triggers them, so restructuring the UI into
multiple manual buttons wouldn't address the actual cause and would just
mean 3x more manual clicking for the same underlying (now-fixed) risk.
The original single-click automatic design (with a real progress bar)
the user already chose earlier stays as-is.

**Verified against real data before redeploying** — extracted an actual
300-row slice from the real file (150 rows with a shipment, 150 without,
interleaved for a realistic mix — not just synthetic placeholder data)
via a throwaway script, split into 3 HTTP chunks of 100 to match the new
frontend chunk size, and ran the full `start` → `commit-chunk` ×3 →
`finish` sequence against local D1: all 3 chunks succeeded
(`created: 100` each), `finish` reported `created: 300, duplicateRows: 0`,
and a direct D1 query confirmed exactly 300 orders and 150 shipments
landed correctly. `npm run typecheck` and `npx vitest run` (88 tests)
both clean. All test data deleted afterward. Deployed to production
(Version ID `a28cae59-6e05-4eeb-88cd-7789a693f52a`).

## Fourth issue, same feature: commit-chunk itself occasionally still hits the 10ms CPU ceiling — smaller chunks + client-side auto-retry (2026-08-26)

The real ~65,631-row import ran live against production with the fix
above and actually worked for a good stretch — got to row 8,200 (13%,
8,133 created) before hitting `Request failed (503)`. Watched a resumed
retry live via `wrangler tail` (per-thread monitor, not just a one-off
check this time) and caught it again: `Worker exceeded CPU time limit`,
this time on `/commit-chunk` itself, not `/preview`. Not deterministic —
succeeded ~82 times in a row before failing, then failed again after
only a partial run on retry. Best explanation: a chunk's real cost
depends on how many of its rows have a `shipment` (each is an extra
query to build/compile), so some 100-row windows land closer to the
ceiling than others purely by chance, and a cold isolate likely adds
further variance outside this app's control.

Two changes, both in `src/pages/admin/MasterlistImportPage.tsx`:
- `CHUNK_SIZE` dropped from 100 to **25** — real margin under whatever
  the actual variable ceiling is, at the cost of ~4x more HTTP requests
  for the same file (acceptable for a one-time background import with a
  progress bar).
- **Client-side auto-retry**: each `commit-chunk` call gets up to 3
  attempts with a 1.5s delay between them before surfacing an error to
  the user at all — since the failure mode is transient/isolate-specific
  rather than deterministic per-chunk, most occurrences should now
  self-heal without the user needing to click "Reintentar / continuar"
  at all. That manual button remains as the last resort if all 3
  automatic attempts fail.

Confirmed the resumable design held up under real, live, partial-failure
conditions exactly as intended: the user's already-committed ~8,133 real
orders were never at risk and were correctly left alone (the per-chunk
existence check skips anything already there) — clicking "Reintentar /
continuar" (and, after this fix, a full page refresh + re-clicking
Import from scratch, since the client-held progress index doesn't
survive a reload) both correctly resume/re-verify from real D1 state
rather than either restarting blind or duplicating anything.
`npm run typecheck` clean. Deployed to production (Version ID
`7c24fe1a-ae82-467c-a8b6-6d74ecd5e1e1`). Not yet confirmed complete — the
real full-file import was still in progress against production when
this was written; picking back up once it either finishes or hits
another real failure to diagnose.

## Scope narrowed to 2026-only, mid-import (2026-08-26)

While the real full-file import was still running (had reached 31,253
real orders committed, 7,663 with a real shipment attached), the user
said the business need changed: only orders placed in 2026 are actually
needed going forward, not the full historical file. Before touching
anything, checked production D1 directly (read-only) since the CET
Uploads page's "Imported" column read 0 for the in-progress batch (this
new design only updates that column at `/finish`, never reached yet) —
confirmed the real state was 31,253 orders / 7,663 shipments already
committed under that batch id, not 0. Also caught and corrected a real
misunderstanding: the user asked whether "Delete" would remove data from
"Supabase" — this project has never used Supabase, only Cloudflare D1.

**The standard `DELETE /api/v1/imports/:importId` (`worker/routes/
imports.ts`) cannot clean this up at all**: it refuses to delete a batch
if *any* single order in it already has a `shipments` row (409
`ORDERS_ALREADY_SHIPPED`) — correct, deliberate protection for the
normal CET-import case, but since 7,663 of these 31,253 orders have one,
clicking the button would do nothing. Actually clearing this batch to
start over requires deleting directly in D1, bypassing that guard on
purpose — flagged clearly to the user as a real, irreversible action on
real production data before doing it, and NOT attempted before the new
2026-only filter was built and verified (user explicitly asked for that
order: filter first, then delete — since deleting first would leave the
app with neither the old backfill nor a working replacement if the
filter build hit a snag).

**2026-only filter**: added directly in `src/pages/admin/
MasterlistImportPage.tsx` (not in the shared `worker/lib/
masterlistImport.ts` — parsing stays a pure, unopinionated library
function; the year scope is this specific import run's business
decision) — after `parseMasterlistWorkbook()` returns, rows are filtered
to `order.sale_date` starting with `"2026-"` before anything else uses
them (preview counts, sample table, the import loop). A null/unparseable
`sale_date` is excluded rather than guessed into either bucket (measured
against the real file: 0 rows actually hit this case). `TARGET_YEAR` is
a hardcoded `"2026"` constant, not "current year" — this is a one-time,
already-scoped backfill, not a rule that should silently point at a
different year if the tool is ever opened again later. Preview now shows
both the filtered and true total counts side by side so the reduction is
visible, not silent.

**Measured against the real file** (never printing PII, same discipline
as every other check against this file): of 64,960 total deduped rows,
**10,267 have `sale_date` in 2026** — real year breakdown: 2022: 5,694 /
2023: 16,184 / 2024: 15,405 / 2025: 17,408 / 2026: 10,267 (plus 2 stray
rows from 2010/2021). `npm run typecheck`, `npx vitest run` (88 tests),
`npm run build` all clean. Deployed to production (Version ID
`a015cba0-3f8c-4b05-a6de-35ce80a1bacc`).

**Not yet done**: the actual cleanup delete (31,253 orders / 7,663
shipments from the abandoned full-file batch) and the real 2026-only
import. Per the user's own requested order, waiting for their explicit
go-ahead on the delete specifically, now that the real before/after
numbers (31,253 → 10,267) are known — this is exactly the kind of
irreversible, real-production-data action this project's own standing
practice treats as requiring a fresh confirmation at the moment of
action, not just the earlier general agreement to eventually do it.

**Update, same day**: explicit go-ahead received. Deleted directly in
production D1 (bypassing the standard `DELETE /imports/:importId`
endpoint's shipment-block guard on purpose, since it refuses the whole
batch if any single order has a shipment): 31,253 orders, 7,663
shipments, and all 3 abandoned `import_batches` rows (the main one plus
two empty ones from earlier failed attempts) — confirmed a fresh
`orders`/`shipments`/`shipping_batch_orders`/`import_issues` read
immediately before deleting (nothing had changed since the earlier
check), and a post-delete read confirming 0 remaining orders under any
of the 3 batch ids and 144 real orders left untouched. Recorded a
summary `MASTERLIST_IMPORT_BATCH_CLEANUP_DELETED` audit_log entry
(counts + reason, not a full per-row dump — 31,253 rows of JSON would be
~47MB, impractical for one column, and unnecessary here since the real
source of truth is the original file, about to be re-imported anyway)
attributed to the real admin account. Ready for the real 2026-only
import to be tried fresh.

## Sidebar rename, chart, and Tracking-tab/Sync-now removal (2026-08-26)

Same day, a batch of small UI requests before the user re-tries the
2026-only import: sidebar "Home" → "Dashboard" and "Shipments Dashboard"
→ "Shipments" (route paths unchanged, only the visible labels/`<h1>`s/
in-page "View in Shipments →" links), the Tracking tab removed entirely
from Shipments (`ShipmentsDashboardPage.tsx` + its Smart Access mirror —
`TrackingRow`/`TrackingTable` deleted, `SYNC_TABS` now just `["shipped"]`,
`showStatusFilter` now just `activeTab === "shipped"`), and the For
Shipping tab's "Sync now" button removed per explicit instruction. Since
Sync now's *only* two call sites were For Shipping and the
now-deleted Tracking tab, `handleSyncNow` itself is gone too — flagged
directly to the user that this isn't quite a like-for-like swap (Sync
now actively searches pre-shipment orders for newly-purchased outside
labels; Refresh tracking only re-checks shipments already on the Shipped
tab), but removed exactly as asked since it was a direct instruction,
not a judgment call. The backend `POST /shipments-dashboard/sync-now`
endpoint itself is untouched and still callable — same "remove the
frontend surface, leave the backend endpoint" precedent already
established for the old standalone Orders page.

New shared `src/components/StatusBreakdownChart.tsx` — a plain
CSS flexbox stacked bar + legend table (no charting library added,
consistent with this project's zero-extra-dependency icon/badge
precedent), colored via the *same* semantic CSS variables `StatusBadge`
already uses per status (warning/success/accent/muted) rather than the
unrelated palette in the reference screenshot the user shared, so it
reads as part of this app rather than a pasted-in foreign widget. Reads
`receivedNotShipped.byStatus` — data the `/dashboard` endpoint already
returned, previously only shown as tiny inline badge+count pairs on the
KPI tile; the new "Shipment status breakdown" card is additive, not a
replacement of that tile. Added to both the staff Home/Dashboard page
and its Smart Access mirror in the same pass, per the standing
cross-realm parity rule.

**Not done in this pass**: replacing the sidebar's "Smart Cremation" text
with the two logo images the user attached — no file path was available
for either (pasted/attached images in chat aren't written to disk in
this environment, confirmed by searching common temp/paste locations
directly rather than assuming) — asked the user for the actual file
path(s) rather than approximating the logos as hand-drawn SVG, since
brand-identity accuracy matters more here than for the small hand-drawn
icon set already in `components/icons.tsx`.

Verified end-to-end in the browser (not just typecheck/build) against
local D1, both realms: confirmed the new "Shipment status breakdown"
card renders correctly with real data on both staff Dashboard and Smart
Access Dashboard; confirmed Shipments' tab strip is now For Shipping/
Shipped/Removed-Cancelled (no Tracking) on both realms; confirmed no
"Sync now" button renders anywhere (top header or the For Shipping
selected-row action row), with or without a row selected; confirmed
"Refresh tracking" still renders normally on Shipped, unaffected. No new
console errors beyond the expected pre-login 401s. `npm run typecheck`,
`npx vitest run` (88 tests), and `npm run build` all clean. Deployed to
production (Version ID `d0c0ea93-ba03-435d-8157-1e4e2158959d`).

## Real logos in the sidebar; By-state chart; dashboard icons; status-chart color/label fix (2026-08-26)

Same-day follow-up, closing out the item left open above (no file path
for the two logo images) plus three more requests from a screenshot of
the new "Shipment status breakdown" card.

- **Logos**: user provided the real path (`~/Downloads/Logos/45.png` =
  "smart cremation", `46.png` = "UPD Urns"). Both files turned out to be
  1920×1080 canvases with the actual logo content occupying a small
  region against a **fully transparent** background (confirmed via
  Pillow's alpha-channel `getbbox()` — a naive white-background trim
  found nothing, since the "white" was transparency being rendered
  against a white viewer, not real white pixels; the underlying RGB
  under that transparent region was actually black). Auto-cropped both
  to their real content bounds with a small padding
  (`smart-cremation-logo.png` 1432×231, `upd-urns-logo.png` 967×705) and
  committed the cropped copies to `src/assets/` — the originals stay in
  Downloads. New shared `src/components/BrandLogos.tsx` (both logos
  stacked, height-constrained so the wide wordmark and the more-square
  urn mark both render at a sane size) replaces the plain-text
  `sidebar-brand` in both `Layout.tsx` and `SmartAccessLayout.tsx`;
  hidden while the sidebar is collapsed, same as the text it replaced.
- **Fixed a real bug in `StatusBreakdownChart.tsx`**: `BATCHED` and
  `LABEL_CREATED` shared the exact same accent color, so the "chart"
  looked like one solid block with no visible seam between them, and the
  inline percentage label was hard-coded to hide below 8% (silently
  dropping `BATCHED`'s 5% in the user's own real data — visible only via
  the native title-tooltip, which the user's screenshot showed rendering
  as an ugly, cut-off dark box). Gave `BATCHED` its own muted-teal color
  distinct from every other status, and removed the inline-label
  size gate entirely (small segments now get a smaller font instead of
  no text) — also replaced parent-level `overflow:hidden` (which would
  have clipped a small segment's label) with per-segment corner-rounding
  on just the first/last bars, so a narrow segment's text is never cut
  off by its neighbors' rounding.
- **New `src/components/StateBreakdownChart.tsx`**: per-state horizontal
  stacked bars (Received/Pending/Shipped, reusing the same
  accent/warning/success semantic colors as everywhere else in this
  app), each state's bar length scaled relative to the state with the
  largest total, with a legend row and a total at the end of each row —
  replaces the "By state" card's plain table. Deliberately skipped a
  numeric axis-tick scale (the reference screenshot's 0/20/40.../120
  ruler) to manage scope; the relative bar-length comparison plus exact
  per-segment/total numbers already convey the same information.
- **Icons on every Dashboard card**: two new shared components,
  `src/components/CardTitle.tsx`'s `KpiCardTitle` (colored icon-box,
  for the 3 top KPI tiles) and `SectionCardTitle` (small inline icon, for
  the chart/list cards) — plus 5 new hand-drawn icons in
  `components/icons.tsx` (`PackageIcon`, `TruckIcon`, `CalendarIcon`,
  `PieChartIcon`, `LocationPinIcon`, same stroke-based style as the
  existing nav icon set, still zero icon-library dependency).
  "Top possible errors" reuses the existing `AnomaliesIcon` rather than
  adding a redundant new one.

All of the above landed in both the staff Dashboard and its Smart Access
mirror in the same pass, per the standing cross-realm parity rule.
Verified end-to-end in the browser against local D1, both realms:
confirmed both real logos render correctly and disappear when the
sidebar is collapsed; confirmed `BATCHED`/`LABEL_CREATED` now show two
visibly distinct colors with both percentages readable directly on the
bar (67%/33% in the real local data); confirmed the new By-state bars
render with the right per-segment values and total; confirmed every KPI
tile and section card shows its new icon. No new console errors beyond
the expected pre-login 401s. `npm run typecheck`, `npx vitest run`
(88 tests), and `npm run build` all clean. Deployed to production
(Version ID `8a07d291-aaf4-4745-94ea-d8971a093bdd`).

## Real 2026 backfill completed; found and fixed a real Dashboard undercount, plus a chart math bug from earlier today (2026-08-26)

The real production Masterlist Backfill finally ran to completion with
the 2026-only filter: "Done — 10171 order(s) imported, 96 already
existed and were skipped" — the whole chain of fixes above (client-side
parsing, D1 sub-batching, smaller chunks, auto-retry) held up for the
real ~10,267-row run. The user then asked, reasonably, whether the
Dashboard's unchanged-looking numbers meant they were hardcoded — a fair
question given a 10,171-row import had just landed. Verified with
read-only queries against real production D1 rather than guessing:

- **Not hardcoded — a real, stale filter.** `worker/routes/dashboard.ts`'s
  `buildDashboardPayload` (Areas 1 and 3) filtered `import_mode =
  'OPERATIONAL'` — written before the Masterlist Backfill importer
  existed, so every one of the 10,171 newly-imported `HISTORICAL_BACKFILL`
  orders was silently excluded from the Home/Dashboard summary. Real
  impact, measured directly: **556 real orders** (553 `READY_TO_SHIP` +
  3 `ON_HOLD`) invisible from "Received, not yet shipped" (132 shown,
  688 real), and the "By state" breakdown showing only the 7 states with
  `OPERATIONAL` orders while the backfill alone spans **23 more**. The
  actual operational workflow was never broken by this — confirmed
  `worker/routes/shipmentsDashboard.ts` has no such filter at all, so
  these 556 orders were already visible and shippable from Shipments →
  For Shipping the whole time; the gap was specifically the summary
  dashboard undercounting.
- **Fix**: widened Areas 1 and 3's filter to
  `import_mode IN ('OPERATIONAL', 'HISTORICAL_BACKFILL')`. Deliberately
  left Area 2 ("Shipped year-to-date") and the "Last CET upload"
  freshness check OPERATIONAL-only — the former tracks the live
  day-to-day shipping process (and is moot regardless right now, since
  the Masterlist import never populates `shipments.shipped_at`), the
  latter specifically means "last daily CET file," a different concept
  from a one-time historical backfill.
- **Also fixed a real bug in the "By state" chart I'd built earlier the
  same day**: `stateBreakdown[state].received` (`worker/routes/
  dashboard.ts`) is the state's true grand total, incremented for every
  order regardless of status — `pending`/`shipped` are *subsets* of it,
  not separate additive categories. `StateBreakdownChart.tsx` summed all
  three as "total," double-counting every pending/shipped order (only
  invisible earlier because the local test data happened to have
  pending == received). Fixed to use `received` directly as the total,
  with `pending`/`shipped` as sub-segments and a new "Other" segment
  (`received − pending − shipped`, clamped ≥0) for orders in neither
  bucket (`HISTORICAL_UNRECONCILED`, `CANCELED` — the dominant status in
  backfilled data) — legend relabeled from "Received/Pending/Shipped" to
  "Pending/Shipped/Other" to match what the bar actually shows.

**Verified locally with synthetic data matching the exact real scenario**
(mixed `OPERATIONAL`/`HISTORICAL_BACKFILL`, including a
`HISTORICAL_UNRECONCILED` row) rather than just re-reading the code: a
test state showed `received:4, pending:2, shipped:1` via direct API
response (2 `READY_TO_SHIP` — one from each import mode, correctly
combined — 1 `DELIVERED`, 1 `HISTORICAL_UNRECONCILED`), and the browser
rendered exactly "2 (Pending) · 1 (Shipped) · 1 (Other) = 4" — matching
by hand-calculation, not just "looks reasonable." `npm run typecheck`,
`npx vitest run` (88 tests), `npm run build` all clean. Deployed to
production (Version ID `00f6f98f-4446-4ed7-92e2-07a1bf61b6d9`). Expected
real-world effect once the user refreshes: "Received, not yet shipped"
should jump from 132 to 688, and "By state" should show up to 23 states
instead of 7 — concrete numbers to check against, not just "should look
different."

## "By state" groups non-primary states into "Others"; the two chart cards get their own wider row (2026-08-26)

Same-day follow-up after the fix above: the user saw the newly-widened
"By state" breakdown and flagged real cities from states like MI, OH, NY
outside the business's actual 7-state sales footprint (FL, AZ, NV, OR,
WA, TX, CA — per the real CET file naming convention). Investigated with
real, read-only data before concluding anything — sampled several
non-primary-state orders directly (state/city/status only, no PII beyond
that): every one had a real, valid city matching its state (Novi/Saint
Clair Shores MI, Alexandria VA, Horseheads NY, etc.), all `DELIVERED`,
`state_raw` matching `state` exactly — confirming this is **not** an
import mapping bug, just real historical orders where the physical urn
was mailed to a family member living outside the business's primary
sales states (small in scale: dozens total vs. thousands per primary
state). Presented this finding to the user rather than silently
"fixing" data that turned out to be genuine.

Per the user's explicit choice (keep the real historical rows, but
declutter the chart): `StateBreakdownChart.tsx` now has a
`PRIMARY_STATES` constant (`CA, TX, FL, AZ, WA, NV, OR`) and collapses
every other state into one trailing "Others" row (summed
received/pending/shipped), always sorted last regardless of its own
magnitude — the standard long-tail convention, and avoids the "Others"
row landing confusingly in the middle of the real per-state ranking on
a day it happens to be sizeable.

**Layout**: per explicit request, "Shipment status breakdown" and "By
state" moved out of the main 4-column KPI grid into their own row
(`repeat(auto-fit, minmax(22rem, 1fr))`, 2 cards instead of 4-per-row),
roughly doubling each chart's width so the now-denser per-state bars
stay legible; "Top possible errors" moved into the KPI row in their old
slot. Applied to both the staff Dashboard and the Smart Access mirror in
the same pass, per the standing parity rule.

Verified locally with a synthetic non-primary-state order (`GA`) mixed
into real seed data: confirmed it correctly aggregated into a single
"Others: 1" row rather than appearing as its own line, and confirmed the
new 2-column chart row renders visibly wider than the original 4-column
placement, in both realms. `npm run typecheck`, `npx vitest run`
(88 tests), `npm run build` all clean. Deployed to production (Version ID
`0f4f1805-a2b6-4e62-905e-3ebe12ed4f73`).

## State filter on Shipments; fixed a real number-overflow bug in the By-state chart (2026-08-26)

Same-day follow-up: the user reported "By state" numbers looking cut off
(a real bug — California's ~74-order "Other" sliver, ~1.9% of its
~3,900-wide bar, had no room for a 2-character label and was overflowing
into the total column next to it) and asked for a matching State filter
on the Shipments page (7 primary states individually + an 8th "Others"
option, same grouping as the chart).

- **New shared `src/lib/primaryStates.ts`** (`PRIMARY_STATES`,
  `isPrimaryState()`) — extracted the 7-state list out of
  `StateBreakdownChart.tsx` so the chart's "Others" grouping and the new
  Shipments filter's "Others" option can never define "primary state"
  differently from each other (the exact failure mode — duplicated
  candidate-query logic drifting apart — that already bit this project
  twice before with EasyPost auto-linking).
- **Fixed the overflow**: `StateBreakdownChart.tsx` now computes each
  segment's *effective* width (its share of the row's own scaled bar
  width, not just its share of that state's total — a state with a huge
  total needs a much lower threshold than one with a small total) and
  hides the inline number below ~4% effective width, relying on the
  existing hover tooltip instead of rendering text that can't fit.
  Added `overflow: hidden` per-segment and right-edge corner rounding on
  the last visible segment (previously only the first segment was
  rounded) so a narrow tail segment can never visually bleed into its
  neighbor or the total label.
- **New "State" filter** on the Shipments page (`ShipmentsDashboardPage.tsx`
  + its Smart Access mirror): a second dropdown next to "Group" —
  All / CA / TX / FL / AZ / WA / NV / OR / Others — filtering all 3 tabs
  (For Shipping, Shipped, Removed/Cancelled) client-side against the
  `state` field already present on every row (`CommonOrderFields`), so no
  backend change was needed.

Verified locally with a targeted synthetic scenario matching the real
shape of the bug (80 California-state orders: 40 pending / 38 shipped /
2 "other," reproducing a ~2.5% sliver) before deploying: confirmed the
narrow "Other" segment no longer renders a cut-off/overlapping number
(count still reachable via its tooltip); confirmed the new State filter
narrows the Shipments table correctly (`TX` → exactly the 3 real TX test
rows) in both the staff and Smart Access views. `npm run typecheck`,
`npx vitest run` (88 tests), `npm run build` all clean. Deployed to
production (Version ID `26e4f205-9144-47ce-9b80-b5717d318614`).
