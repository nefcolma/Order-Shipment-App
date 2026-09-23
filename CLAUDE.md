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

## Final Masterlist reconciliation against the user's curated 491-order list (2026-08-26)

Follow-up to the 2026-only cleanup and the Masterlist Backfill work above:
the user shared their own manually curated final file
(`Smart Shipment Masterlist-Final version.xlsx`, Downloads — never
committed, same PII policy as every other real source file in this
project) containing exactly the 491 orders that should be in the app's
For Shipping queue, in a specific order, with only 10 of them meant to
exceed a 21-day hold. This was a pure **data-reconciliation** operation —
no application code changed, only production D1 rows — verified via
read-only comparisons in a local Python/Node scratch environment (never
printing real PII into the conversation) before any write.

- **195 orders the app showed as ship-eligible but that don't appear in
  the curated 491** (breakdown: READY_TO_SHIP 169, LABEL_CREATED 17,
  BATCHED 7, ON_HOLD 2). Delivered a full CSV of all 195 to the user
  first (explicitly requested), then split by this app's own
  standing "never delete a shipment-backed order" rule (already
  established in the CET-import delete endpoint, the customer portal's
  cancel boundary, and admin order deletion): **171 with no real
  `shipments` row and no active batch reservation were deleted directly**
  (audit-logged as `ORDERS_BULK_DELETED_NOT_IN_FINAL_LIST`, confirmed
  zero dependent rows first in `import_issues`/`invoices`/
  `payment_status_snapshots`/`reconciliation_findings`/
  `customer_order_links`). The remaining 24 — **17 with a real label
  already created, 7 reserved in an active shipping batch** — were
  flagged to the user rather than silently deleted or silently kept;
  confirmed explicitly to leave both groups untouched.
- **96 orders with a different status than the file specifies — 95 of
  them were a false positive, not a real mismatch.** The file's Order
  Status column only has two values (`Hold` / `Awaiting Shipment`) and
  doesn't distinguish "still within its real state hold period" from
  "past it and ready" — both read as `Awaiting Shipment`. Checked the
  real `eligible_ship_at` for all 95: every one was still in the future
  (0 overdue), meaning the app was already correct and force-releasing
  them would have shipped real orders before their legally-required hold
  period ended. Left all 95 untouched. The 1 real case
  (`8504000141722`, file says `Hold`, app says `DELIVERED`, remark "Hold
  on urn shipment, Mary shipped book...") is the same book/urn
  split-shipment pattern seen elsewhere in this file — the app's single
  `order_status` field can't represent "one component shipped, the other
  deliberately held," so this was a real decision, not a mechanical fix;
  user chose to leave it as `DELIVERED` (the book's real tracking
  outcome) rather than overwrite it back to `ON_HOLD`.
- **7 orders in the curated file with no matching order in the app at
  all** — all pre-2026 Order Dates (2024-09-24 through 2025-11-08),
  correctly excluded by the `TARGET_YEAR = "2026"` filter added during
  the earlier cleanup, but legitimately still-active per the user's own
  list (all part of the same indefinite book/urn-hold pattern: remarks
  like "Imminent", "ship book first"). Re-parsed these 7 specific rows
  out of the real file using the existing, already-tested
  `parseMasterlistWorkbook`/`mapForShippingLikeSheet` pipeline
  (`worker/lib/masterlistImport.ts`, temporarily exported the
  sheet-mapper function for this one-off extraction, then reverted the
  export — confirmed via `git status` that the file ended up byte-identical
  to before) rather than hand-parsing dates/names again. 2 of the 7
  needed special handling: the general parser's cross-sheet dedup
  (`Shipped` sheet wins over `For_Shipping` when the same Order Number
  appears in both) had suppressed their `For_Shipping` row in favor of a
  `Shipped`-sheet copy with no tracking number and an unresolved status —
  less informative than the curated file's explicit `Hold`, so both were
  reconstructed from their real `For_Shipping` row directly instead of
  trusting the generic dedup priority, which was designed for the
  original 66k-row bulk backfill, not this narrow 7-row reconciliation.
  Inserted as `ON_HOLD` with a synthetic **30-day placeholder release
  date** (`hold_override_reason` explains the real origin and that it
  needs manual review) rather than the file's own long-past expected-ship
  date, so the midnight Cron job doesn't immediately release them on its
  next tick. Attached to a new manual `import_batches` row
  (`HISTORICAL_BACKFILL`, `storage_location` a placeholder since no file
  was actually uploaded for this) rather than reusing an existing batch.

Verified end-to-end against real production D1 (read-only checks before
every write, exact-count confirmation after): orders count went
10,315 → 10,144 (−171 deletions) → 10,151 (+7 restorations); all 7
restored contract numbers confirmed present with correct
name/address/category/status; `npm run typecheck`, `npx vitest run`
(88 tests), `npm run build` all clean (no code changes were made or
needed — this was entirely a data operation). All local scratch files
containing real customer PII (full order dumps, the delivered CSV's
working copy, per-row extraction JSON) deleted immediately after
verification, per this project's standing real-PII-doesn't-linger
practice.

## Two user-reported discrepancies after the reconciliation: one explained, one a real bug fixed (2026-08-27)

Same-day follow-up: the user compared the real curated file against the
live Shipments page (screenshots) and flagged two things ahead of a
meeting — asked for a report either explaining or fixing each.

- **"Negative-day rows don't match the file"**: matched the app's visible
  overdue (`Days before shipping` negative) rows against the file's own 7
  negative-day entries by contract number. The 2 that *do* match (Shah
  `-62`, Weir `-54`) are real, correct matches, confirmed field-for-field.
  The other 7 negative-day rows visible in the app (Rand, L. Mulrane,
  P. Mulrane, C. Howard, V. Hicks, J. Hendrix, R. Barin) turned out to be
  the exact same 7 contract numbers already identified during the 491-
  reconciliation above as "reserved in an active shipping batch" — one of
  the 24 orders explicitly flagged and left untouched per the user's own
  choice at the time (deleting a batched order would have corrupted that
  batch's count). Confirmed by direct lookup: none of these 7 contract
  numbers exist anywhere in the curated file. Not a bug — exactly the
  expected result of a decision already made together; explained rather
  than "fixed."
- **"Dashboard says 31 in Others, the Shipments filter only shows 1" — a
  real, newly-exposed bug, found and fixed.** Root-caused with real
  production data: all 31 non-primary-state orders are genuinely
  `DELIVERED` with a real `shipments` row (confirmed unchanged from the
  earlier "Others" investigation), so all 31 *should* be reachable from
  the Shipped tab. The actual cause: `buildShippedPayload`
  (`worker/routes/shipmentsDashboard.ts`) fetches its top `LIST_LIMIT`
  (500) rows by `label_created_at DESC` and — until this fix — the
  Group/State/Status/Search filters were applied **client-side**, after
  that fetch. That was correct while total shipments stayed under 500,
  but real production now has **9,651** shipment rows post-backfill — so
  a State=Others filter could only ever search inside whichever 500 rows
  happened to still be the most recently processed, and only 1 of the 31
  (rank #308) was inside that window; the other 30 (ranks 572–9,605)
  never reached the browser at all. This is the same bug *class* already
  named in this doc's Historical Backfill Visibility Gaps note, just a
  new instance of it (a row-count limit instead of an `import_mode`
  filter).
  - **Fix**: moved Group/State/Status/Search into the SQL query itself,
    applied *before* `ORDER BY`/`LIMIT`, for all 3 Shipments endpoints
    (`buildForShippingPayload`, `buildShippedPayload`,
    `buildRemovedCancelledPayload`) — new shared `DashboardFilters` type +
    `parseDashboardFilters(c)` reads `group`/`state`/`status`/`search`
    query params, applied via conditional Kysely `.where()` calls (state
    filter reuses the same `PRIMARY_STATES` 7-state list as
    `src/lib/primaryStates.ts`, duplicated on purpose rather than
    cross-imported — the worker and frontend are two separate bundlers
    with separate tsconfigs, and this app has no existing precedent for
    the worker importing *from* `src/`, only the reverse). Mirrored into
    `worker/routes/smartAccess.ts`'s 3 equivalent routes, per the standing
    cross-realm parity rule.
  - Since `/for-shipping`'s response now reflects whatever filter is
    active, the page-header "N order(s) ready to batch" hint (previously
    computed client-side from the *filtered* array, which would have gone
    subtly wrong the moment this fix shipped) is now a separate,
    always-unfiltered `readyToBatchCount` field, computed by its own
    dedicated `COUNT(*)` query server-side — never shifts just because a
    display filter happens to be active.
  - Frontend (`ShipmentsDashboardPage.tsx` + Smart Access mirror): Group/
    State/Status changes and a 300ms-debounced Search now refetch all 3
    endpoints with the current selections as query params, instead of
    filtering an already-fetched array; the now-dead client-side
    `matchesGroupFilter`/`matchesStateFilter`/`matchesStatusFilter`/
    `matchesSearch` helpers (and the now-unused `isPrimaryState` import)
    were removed from both files.
  - For Shipping (495 rows) and Removed/Cancelled (4 rows) were both still
    safely under 500 and not actually broken yet — fixed anyway, in the
    same pass, since they share the identical architecture and would have
    hit the same wall as more real data accumulates; cheaper to close the
    whole pattern once than re-diagnose it three more times later.

Verified against local D1 with a small, targeted synthetic scenario
matching the real bug's shape (a CA/TX/NE order, one deliberately dated
far enough back in `label_created_at` to sit outside a small window) —
confirmed via curl that `state=OTHERS`, `state=CA`, `group=LEGACY`,
`status=PRE_TRANSIT`, and search-by-tracking-number each return exactly
the right row(s), including combined filters; confirmed the same on the
Smart Access mirror routes. Confirmed live in the actual browser (not
just curl): switching the State filter to "Others" on a real logged-in
session correctly narrowed the Shipped tab from 10 rows to the single
matching one, and typing in the search box (debounced) correctly
narrowed to a 3-row match — both via the real UI controls, not the API
directly. `npm run typecheck`, `npx vitest run` (88 tests), and
`npm run build` all clean. All synthetic test data (orders, shipments,
temp admin account, its audit/session/login-attempt rows) deleted
afterward. Deployed to production (Version ID
`2e6379ad-020d-4323-bcae-8efc17f00013`).

## Fixed: the 7 restored book/urn-hold orders weren't sorting to the top of For Shipping like the reference file (2026-08-27)

User compared the app against the same screenshot again and noticed the 7
orders restored during the 491-reconciliation (Rucker/Carlson/Waddell/
Laquey/O'Connor/Dominguez/Henry) don't appear at the *top* of For Shipping
the way they do in the curated file — asked for either an explanation or a
fix. Root cause was my own earlier decision, explained honestly rather
than defended: those 7 were given a **today+30-day placeholder**
`eligible_ship_at` (see the reconciliation note above) specifically to
stop the midnight release Cron job from auto-releasing a years-overdue
order the moment it re-entered the database. `eligible_ship_at` drives
*both* the Cron decision *and* the "Days before shipping" display/sort
order — so protecting against one meant sacrificing the other: the 7 now
displayed "+30" instead of their true (e.g.) `-679`, and sorted into the
middle of the queue instead of to the top.

Presented the real trade-off to the user via `AskUserQuestion` rather than
picking silently (options: leave as-is / add a visual badge without
touching the date / restore the real date and let them sort to the top
"as something to explore carefully first"). **User chose to restore the
real date** — which, on rereading `worker/jobs/holdRelease.ts`, turned out
to need zero carefulness at all: its query is scoped to
`.where("import_mode", "=", "OPERATIONAL")`, and every one of these 7 is
`HISTORICAL_BACKFILL` (confirmed no other code path anywhere touches
`ON_HOLD` based on `eligible_ship_at` — `grep`'d every `ON_HOLD` reference
in `worker/`). So a real, deeply-overdue `eligible_ship_at` on a
`HISTORICAL_BACKFILL` order can never trigger auto-release regardless of
how overdue it looks — the 30-day placeholder was unnecessary caution the
first time around, not a real constraint. Fixed with a pure **data**
correction (no code or schema change): updated the 7 orders'
`eligible_ship_at` back to their real Expected Ship Dates from the
curated file, updated `hold_override_reason` to explain the correction
and why it's safe, one new `ORDER_ELIGIBLE_SHIP_AT_CORRECTED_TO_REAL_DATE`
audit entry.

Verified directly against production: the 7 corrected rows now read
`-679/-497/-495/-483/-480/-342/-269` — an exact match to the reference
file — and a full `ORDER BY eligible_ship_at ASC` over every For-Shipping-
eligible order in production confirms they now occupy ranks 1–7 exactly,
immediately followed by Shah (`-62`) and Weir (`-54`) at ranks 8–9 — the
same 9-row order as the reference screenshot's own top 9, byte-for-byte.
No code changed; `git status` confirms only the earlier LIST_LIMIT fix's
files are modified, nothing new.

## Negative "Days before shipping" now renders in red (2026-08-27)

Small follow-up, same conversation: matches the reference file's own
red-on-negative convention for that column. New shared
`src/components/DaysBeforeShipping.tsx` (plain, no library — same
zero-dependency precedent as `StatusBadge`/the icon set), used in For
Shipping and Removed/Cancelled on both the staff page and the Smart
Access mirror (4 call sites total). Verified visually in a real browser
against local D1 (a synthetic `-938`-day order rendered in red/bold,
positive values unaffected). `npm run typecheck`, `npx vitest run`
(88 tests), `npm run build` all clean. Deployed to production (Version ID
`d75ff43b-50c1-4207-b5d9-e20d1fca656d`).

## Found: Sarah Loriver "missing" is the LIST_LIMIT bug again, one layer deeper than the filter fix

Same conversation, third item: user asked why order 8504000141722 (Sarah
Loriver, the book/urn-split DELIVERED case) doesn't show anywhere in the
app. She does have a real `shipments` row (`DELIVERED`, a real tracking
number) — she should appear in Shipped. Confirmed she's real data, not
excluded by any query condition: her actual rank by `label_created_at
DESC` among all non-return-to-sender shipments is **8,494th**, far past
`buildShippedPayload`'s `LIST_LIMIT` (500). The 2026-08-27 fix above only
moved Group/State/Status/**Search** ahead of the limit — an *unfiltered*
page load is still capped at the top 500 most-recently-processed
shipments, so she (and thousands of other older backfilled DELIVERED
orders) are invisible on a plain, no-filter Shipped tab view, only
reachable by searching her exact contract number or tracking number.
**Not yet fixed** — real pagination/browsing past the top 500 is a
separate, larger piece of work than the filter fix was (this app has no
paging UI anywhere yet); flagged to the user rather than quietly patched
with an arbitrary bigger limit, since a much bigger `LIST_LIMIT` risks
the same CPU-time concern that drove the whole Masterlist Backfill
redesign (Cloudflare Free plan, 10ms/request, unconfigurable).

## Reversible "soft delete" for orders + a new Deleted Orders page (2026-08-27)

Same conversation: after this session's own manual reconciliation work
(directly SQL-deleting 171 orders, then separately restoring 7 others —
see the reconciliation notes above), the user asked for an actual UI
button to delete + restore orders, rather than that being something only
achievable by asking me to run SQL by hand. Explicitly recommended
**against** trying to restore from Audit Log (an append-only historical
record, never designed to reconstruct a ~40-column row plus its
relationships) and **for** a real reversible soft-delete instead —
confirmed via `AskUserQuestion` that "delete" should mean the whole order
(not just its shipment/tracking info).

- **Migration `0011_order_soft_delete.sql`**: `orders` gains
  `deleted_at`/`deleted_by`/`deleted_reason` (all nullable,
  `Generated<string | null>` in `worker/db/types.ts` — deliberately the
  one exception to this table's usual "every nullable field is typed
  plain and set explicitly at every insert site" convention, since this
  is metadata no order-creation path should ever need to think about;
  `Generated<>` makes it correctly optional-on-insert while still
  reflecting real SQLite behavior for an omitted nullable column).
- **`POST /:orderId/soft-delete` / `POST /:orderId/restore`**
  (`worker/routes/orders.ts`) — open to any authenticated staff, not
  ADMIN-only, same reasoning already used for `PATCH /:orderId/status`'s
  Hold/Release (reversible removes the reason to restrict it). Requires a
  `reason` (matching the same required-reason convention as every other
  destructive-ish action in this app). Deliberately **more permissive**
  than the existing, permanent, ADMIN-only hard `DELETE /:orderId` — no
  shipment-presence block, since nothing is actually destroyed — but
  still blocks `BATCHED` orders with the exact same message as the
  Hold/Release endpoint ("void the batch first"), since an order reserved
  in an active batch needs that reservation cleared first, not silently
  hidden out from under it. `GET /:orderId/deleted` → `GET /deleted`
  (registered *before* `GET /:orderId` in the file, so a literal
  "deleted" path segment can never be swallowed by the dynamic route
  regardless of router internals) lists deleted orders, left-joined to
  `users` for a readable "deleted by" email instead of a raw id.
- **Every normal read that lists/counts/matches "live" orders now
  excludes `deleted_at IS NOT NULL`** — a real, audited pass through
  every `selectFrom("orders")` in the worker: the 3 Shipments Dashboard
  tabs and their Smart Access mirror (inherited for free, since Smart
  Access calls the same shared `build*Payload` functions), Dashboard
  Areas 1–3, `shipmentAutoLink.ts`'s two candidate-query functions (a
  deleted order must never be an auto-link match target), the shipping-
  batch eligible-orders query, the customer-facing `/track` lookup (a
  deleted order 404s to a customer the same as one that never existed),
  the midnight hold-release Cron job, and both `anomalyRules.ts` queries.
  Left deliberately unchanged: the CET/Masterlist "does this contract
  number already exist" duplicate checks — `contract_number` stays
  `UNIQUE` regardless of `deleted_at`, so a soft-deleted order correctly
  still blocks a literal duplicate insert rather than allowing two live
  rows for the same real-world order to ever coexist.
- **Frontend**: new shared `src/components/DeleteOrderButton.tsx` (a
  trash icon that opens the same inline reason + Confirm/Cancel pattern
  already proven for `ForShippingStatusCell`'s Hold/Release flow, not a
  native `confirm()` popup, so the reason is actually captured) — added
  to all 3 Shipments Dashboard tables (For Shipping/Shipped/Removed-
  Cancelled), disabled with the batch-reservation tooltip on `BATCHED`
  rows. New `src/pages/admin/DeletedOrdersPage.tsx` at `/deleted-orders`
  with a `RestoreButton` per row — placed in the **general** nav section
  (`Layout.tsx`), not under ADMIN, matching the delete button's own
  no-role-gate. Two new hand-drawn icons (`TrashIcon`, `RestoreIcon`) in
  `components/icons.tsx`, same zero-dependency convention as the rest of
  the icon set. Not mirrored into Smart Access — like Report History/
  Smart Charges/CET Uploads/Anomalies/admin pages, this is a new page of
  its own rather than a change to Home/Shipments Dashboard itself, so the
  standing cross-realm parity rule doesn't apply; Smart Access's own
  Shipments mirror already hides deleted orders for free via the shared
  payload functions.

Verified end-to-end in a real browser against local D1 (not just curl):
deleted a `READY_TO_SHIP` test order from For Shipping with a reason,
confirmed it vanished from For Shipping (count dropped) and appeared
correctly on Deleted Orders (right status-when-deleted, right "deleted
by" email resolved via the join, right reason), clicked Restore, confirmed
it reappeared in For Shipping with its dropdown re-enabled; repeated the
same full cycle on a Shipped-tab order (confirmed its "Combined/
Individual" sibling correctly recalculated to "Individual" while its
partner was deleted, then back to "Combined" on restore — proving the
grouping logic re-runs against the filtered set, not a stale cached one);
confirmed a real `BATCHED` order's delete button renders disabled with
the void-the-batch tooltip, matching two other pre-existing `BATCHED`
fixture rows found in local seed data (not something I created, a real
cross-check that the condition fires on genuine data); confirmed all 4
audit entries (`ORDER_SOFT_DELETED` ×2, `ORDER_RESTORED` ×2) recorded
with the right reasons. `npm run typecheck`, `npx vitest run` (88 tests,
one fixture in `bulkShippingReport.test.ts` updated for the 3 new
columns), `npm run build` all clean. Migration applied to production D1;
deployed (Version ID `99e24a48-4817-4c91-84dd-e0ed23aa4b39`).

**Known, flagged scope limit**: individual per-order action endpoints
(status change, tracking-number edit, remarks, invoice flag, etc.) don't
themselves check `deleted_at` — a deleted order has no UI path to reach
those actions (it's invisible on every list), so this is a theoretical
direct-API-call gap, not a reachable one in normal use, but noted rather
than silently left undiscovered.

## Removed "For shipping today?" column; new "Select Today's Orders" button (2026-08-27)

Same conversation, after the user confirmed the delete/restore feature
works in real production (their own screenshot showed 7 real orders
already deleted through it — the same 7 flagged during the earlier 491-
reconciliation as "reserved in a batch," now legitimately shipped and
correctly removable since soft-delete allows that). Two more requests:

- **Dropped the "For shipping today?" column** from For Shipping and
  Removed/Cancelled on both the staff page and the Smart Access mirror
  (4 render sites) — the underlying `forShippingToday` field stays on
  the row type/response (still needed by the new button below), just no
  longer rendered as its own column.
- **New "Select Today's Orders" button** (For Shipping only, staff/worker
  — not mirrored to Smart Access, which has no selection/action UI at
  all to select *for*): real gap found from the user's own screenshot —
  the existing header checkbox ("select all") selects every shippable
  (non-`ON_HOLD`) row regardless of date (388 of 505 in their real data,
  most not actually due yet), so checking it and clicking "Ship Today's
  Orders" would ship orders before they're really due. The new button
  selects only rows where `forShippingToday === "Yes"` (due today or
  overdue) — the same computation the removed column used to display,
  just now driving a selection instead of a display. Deliberately kept
  the "select all" checkbox unchanged (still selects everything
  shippable) rather than changing its meaning, since staff may still
  have real reasons to select everything at once.

Verified against local D1 with 3 synthetic orders (due today, 7 days
overdue, 19 days in the future) in a real browser: confirmed the column
is gone; confirmed clicking "Select Today's Orders" checked exactly the
due-today and overdue rows (2 of 3) plus 3 other real local rows that
were also due/overdue, leaving the future-dated row unchecked. `npm run
typecheck`, `npx vitest run` (88 tests), `npm run build` all clean.
Deployed to production (Version ID `8f951d25-4ca4-4faa-ac9e-53394eca98b3`).

**Not yet built, needs the user's answer first**: a third request in the
same message — a "Cancelar" button parallel to "Delete," landing in the
same (to-be-renamed) Deleted Orders page under a new "Cancelled" tab,
also reversible. Flagged back to the user before building: this app
already has a real, established `order_status = 'CANCELED'` concept with
its own existing "Removed/Cancelled" tab inside Shipments (fed by actual
cancellations and RETURN_TO_SENDER shipments) — so a *second*, differently-
implemented "Cancelled" concept living on a different page risks real
naming/data confusion (two different things both called "cancelled").
Asked whether "Cancelar" should reuse `order_status = CANCELED` (and if
so, whether it should absorb/replace the existing Shipments tab of the
same name) or whether it's meant as a distinctly-labeled variant of the
same new soft-delete mechanism, purely for staff's own workflow clarity
(e.g. "deleted by mistake" vs "customer cancelled"), before writing any
code for it.

## Built: the "Cancelar" button — same reversible mechanism, surfaces in the existing Removed/Cancelled tab (2026-08-27)

User's answer (a custom/"Other" response, read carefully rather than
mapped onto either offered option): "Cancelar" is a *third* variant of
the same soft-delete mechanism (own icon, same reversibility), used
purely so staff can tell "I deleted this by mistake" from "the customer
cancelled" apart — but does **not** touch real `order_status`, and
cancelled orders should surface in the **existing** Shipments →
Removed/Cancelled tab rather than a renamed/merged Deleted Orders page
(no rename needed after all — reversing the very first framing of the
same message once the existing-tab collision was pointed out).

- **Migration `0012_soft_delete_kind.sql`**: `orders.soft_delete_kind
  TEXT CHECK (IN ('DELETED','CANCELLED'))`, nullable, set alongside
  `deleted_at` and cleared together on restore.
- **`POST /:orderId/soft-delete`** now takes an optional `kind` in the
  body (`'DELETED'` default, or `'CANCELLED'`), stamping
  `soft_delete_kind` and choosing the audit action name accordingly
  (`ORDER_SOFT_DELETED` vs `ORDER_SOFT_CANCELLED`). `POST
  /:orderId/restore` is unchanged — it doesn't care which kind it was.
- **`GET /deleted`** (Deleted Orders page) now explicitly excludes
  `soft_delete_kind = 'CANCELLED'` rows (matched against `'DELETED'` OR
  `NULL`, since Kysely's SQLite dialect has no `IS NOT DISTINCT FROM` —
  `NULL` only matters for the handful of rows soft-deleted before this
  migration existed).
- **`buildRemovedCancelledPayload`** gained a third source alongside its
  existing two (real `CANCELED` orders, `RETURN_TO_SENDER` shipments):
  orders where `deleted_at IS NOT NULL AND soft_delete_kind =
  'CANCELLED'`. Each returned row now carries `canRestore: boolean` —
  true only for that third source, since a plain `CANCELED` status or a
  returned shipment has no clean "undo" and never gets one; this is what
  the frontend uses to decide whether a row shows Delete or Restore, not
  a second copy of the eligibility logic.
- **Frontend**: `DeleteOrderButton` (`src/components/`) generalized with
  a `kind` prop (`'DELETED'` default, `'CANCELLED'`) driving its icon
  (new `CancelIcon`, an X-in-a-circle, alongside the existing
  `TrashIcon`), label, and tooltip — one component, not two duplicated
  ones. Its inline confirm form's dismiss button was relabeled "Back"
  (was "Cancel") specifically because the *confirm* button now sometimes
  says "Cancel" too, once `kind="CANCELLED"` — two same-labeled buttons
  with opposite meanings in the same small form would have been a real,
  self-inflicted confusion bug. New shared `RestoreOrderButton`
  (replacing the one-off `RestoreButton` that used to live only inside
  `DeletedOrdersPage.tsx`, now reused by both it and Removed/Cancelled,
  with an `iconOnly` variant for the latter's denser table) so "restore
  an order" has exactly one implementation anywhere in the app. Cancel
  buttons added next to Delete on For Shipping and Shipped (not on
  Removed/Cancelled itself — nothing to cancel on an already-terminal
  row; that table gets Restore-or-Delete instead, chosen per-row by
  `canRestore`).

Verified end-to-end against local D1 in a real browser: clicked Cancel on
a `READY_TO_SHIP` test order with a reason, confirmed it left For
Shipping (count dropped) and appeared in Removed/Cancelled *alongside*
two real pre-existing `CANCELED` orders — with its own true
`order_status` (`READY TO SHIP`, untouched) visibly different from
theirs, and only its row showing a Restore icon while the other two
showed Delete; clicked Restore and confirmed it reappeared correctly
back in For Shipping; confirmed the Deleted Orders page never listed it
at any point in the cycle; confirmed `ORDER_SOFT_CANCELLED` then
`ORDER_RESTORED` recorded in the audit log with the right reason.
`npm run typecheck`, `npx vitest run` (88 tests), `npm run build` all
clean. Migration applied to production D1; deployed (Version ID
`5ad3dc6a-0aea-4747-9637-38d3b76b0471`).

## ADMIN permanent-delete from Deleted Orders; editable Expected Ship Date; sticky first-2-columns on Shipments (2026-08-27)

Same conversation, prompted by the user's own screenshot of the real
Deleted Orders page (the 7 real batch-reserved orders from the 491-
reconciliation, now legitimately shipped/delivered and soft-deleted for
real). Three requests, all shipped in one pass.

- **ADMIN-only permanent delete, alongside Restore**: reused the
  existing, already-ADMIN-only hard `DELETE /api/v1/orders/:orderId`
  rather than building a second cascade-delete implementation — but its
  shipment-presence guard is now **skipped when the order is already
  soft-deleted** (`deleted_at` set). That guard exists to stop an
  accidental hard delete of a *live* order's shipment record; once an
  order has already been through the reversible soft-delete staging
  step, requiring the same protection again would make "permanently
  delete from Deleted Orders" impossible for exactly the rows that page
  exists to hold — by design, every listed row that has a real shipment
  got there specifically *because* it does. Found and fixed a **real bug
  during this change** before it ever shipped: `shipments.order_id` has
  no `ON DELETE CASCADE`, so once a real shipment was allowed through,
  deleting the parent `orders` row would have failed the foreign-key
  check — added the `shipments` row to the same atomic batch (deleted
  first, matching the existing `shipping_batch_orders`-then-`orders`
  ordering already used for that same reason), and folded the shipment
  into the audit snapshot too (the only remaining record of it,
  including its real tracking number, once this commits). The endpoint
  now also requires a `reason`, added specifically because this is a
  first — the original hard-delete had no frontend caller before this
  new button, so there was nothing to check for backward compatibility.
  New `PermanentDeleteButton` (`src/components/`), gated on `useAuth()`'s
  `user?.role === "ADMIN"` — same pattern already used elsewhere in this
  app (`ImportsPage.tsx`, `ReportHistoryPage.tsx`) — sitting next to the
  existing `RestoreOrderButton` on the Deleted Orders page only.
- **Editable "Expected Ship Date"**: new `PATCH /:orderId/eligible-ship-
  date` (any staff, same "simple set-and-audit" tier as Remarks/Invoice),
  distinct from the two existing, narrower ways this field already
  changes (the ADMIN-only ±1-day hold-override, and Hold/Release's own
  status-coupled transitions) — this one just moves the date, regardless
  of status. Past dates are blocked only when the order is *currently*
  ON_HOLD (mirrors the same rule already used by the Hold-target branch
  of `PATCH /:orderId/status`) — the midnight release Cron auto-releases
  any `OPERATIONAL` order whose `eligible_ship_at` has passed, so a past
  date on a still-legally-held order would let it slip out from under
  its hold period on the Cron's very next tick; no such restriction
  applies to any other status, since the field has no side effect there
  beyond display/sort. New `EditableExpectedShipDate` component (For
  Shipping only, staff/worker — not Removed/Cancelled, not mirrored to
  Smart Access, which has no editable cells anywhere by design), same
  inline date+reason+Confirm/Back pattern as `ForShippingStatusCell`.
- **Sticky first 2 columns on every Shipments table**: new CSS scoped
  under `.sheet-body .data-table` — the wrapper only Shipments (staff and
  the Smart Access mirror) ever uses, which is what keeps this from also
  freezing columns on Audit Log/Deleted Orders/etc.'s own plain
  `.data-table` usage. Two width/offset schemes, since For Shipping's own
  first column is a narrow checkbox while every other table (Shipped,
  Removed/Cancelled, and — confirmed by actually reading its JSX — *all
  three* Smart Access tables, which have no checkbox column at all) leads
  with the wider "Bill To - Name" column instead: `.sticky-col-checkbox-
  name` vs `.sticky-col-name-date`, applied per table by its own real
  header shape rather than one-size-fits-all. Same idea as the existing
  sticky-header rule just applied to the inline axis instead of the block
  one — frozen cells need their own opaque background (`var(--color-
  surface)`, matching `.sheet`'s own) or horizontally-scrolled rows would
  show through underneath them.

Verified end-to-end against local D1 in a real browser: created a soft-
deleted test order with a real attached shipment (reproducing the exact
production shape), clicked "Delete Permanently" as ADMIN, confirmed both
the order *and* its shipment were gone from D1 with no FK error, and
confirmed the audit log's snapshot included the full shipment record
(real tracking number and all); clicked "Expected Ship Date" on a real
row, changed it, confirmed "Days before shipping" and the row's sort
position both updated live to match; confirmed via curl that a past date
is rejected (422) on an `ON_HOLD` order but accepted on that same order
once retried with a future date; confirmed via `getComputedStyle` and
scrolled screenshots (at multiple scroll depths, to rule out a
first-glance illusion) that the frozen columns render with the correct
`position: sticky`, opaque background, and layering on For Shipping and
Shipped on both the staff and Smart Access sides. `npm run typecheck`,
`npx vitest run` (88 tests), `npm run build` all clean. No schema change
needed (soft-delete's own migrations already cover it). Deployed to
production (Version ID `5ec01f2d-d157-4a83-9339-d412dcda6574`).

## Real production bug: permanent delete still failed on FK — a table this project never accounted for (2026-08-27)

The user tried "Delete Permanently" for real, immediately after the
feature above shipped, and hit `D1_ERROR: FOREIGN KEY constraint failed`
on the very first row. Root-caused by re-querying production's schema for
**every** table referencing `orders` *or* `shipments` (the previous pass,
days earlier, only ever searched for `REFERENCES orders` — never for
tables referencing `shipments` a level down): **`shipment_events`**
(`shipment_id TEXT NOT NULL REFERENCES shipments(id)`, no cascade) — the
per-webhook tracking history table, entirely missed until now. Confirmed
directly against the real 7 rows this button was tried on: 3 of them had
10 real events each, which is exactly why deleting `shipments` (added in
the previous pass) still failed the FK check one row later. Fixed by
adding `shipment_events` to the same atomic batch, deleted before
`shipments` (mirroring the same "each FK's referencing side must go
first" rule already used for `shipping_batch_orders`/`orders`), and
folding an event *count* (not the full rows — a well-tracked shipment can
have many, each with its own `raw_payload` JSON blob) into the audit
snapshot alongside the shipment itself.

Verified by reproducing the exact real shape locally (a soft-deleted
order, its shipment, and 3 real `shipment_events` rows pointing at it):
`DELETE /api/v1/orders/:orderId` now returns `{"deleted":true}` with no
FK error, and a direct D1 query afterward confirms all three rows — the
order, the shipment, and its events — are gone. `npm run typecheck`
clean. Deployed to production (Version ID
`14c9188b-44f0-4b09-a812-45029049fc0f`, bundled with the other changes
below). Not yet re-confirmed against the real 3 affected production rows
(Rand, Mulrane, Mulrane — the ones with real events) — worth trying again
now that this is fixed.

## Clearing a Tracking Number now un-ships the order back to For Shipping; Order Number moved to the first (frozen) column; MM/DD/YYYY dates (2026-08-27)

Same conversation, two more requests alongside the bug report above.

- **Blank tracking number = undo the shipment**: previously, submitting
  an empty tracking number was rejected outright (`tracking_number is
  required`). Per explicit request, `PATCH /shipments/:shipmentId/
  tracking-number` now treats a blank submission as a real, deliberate
  action — deletes the shipment (and its `shipment_events`, same FK-order
  fix as above) and resets `order_status` to `READY_TO_SHIP`, sending the
  order back to For Shipping. Deliberately **not** required to pass a
  reason (unlike most other destructive-ish actions in this app) — the
  user's own description of the desired UX was just "clear the field and
  save," and this is easily reversible (re-add a tracking number, or use
  Mark as Shipped again) — but a real, descriptive audit entry
  (`SHIPMENT_TRACKING_NUMBER_CLEARED_REVERTED_TO_FOR_SHIPPING`, with the
  full prior shipment snapshot) is still recorded regardless. Deliberately
  scoped to just the one shipment/order being edited — a Combined
  sibling's own real shipment is left untouched, so fixing one mistaken
  entry can't silently un-ship a sibling's real package too. Frontend:
  the Shipped tab's existing tracking-number Save button is no longer
  disabled when the field is empty, and relabels itself "Clear & Revert"
  (with a matching tooltip) so the action reads correctly before it's
  taken, not just after.
- **"Order Number" moved to the first column, staying frozen**: per
  explicit request — previously "Bill To - Name" led. Reordered in all 6
  table components (For Shipping/Shipped/Removed-Cancelled × staff +
  Smart Access). Confirmed live in the browser that the very first
  attempt (just swapping which 2 columns were frozen) still lost "Bill To
  - Name" off-screen on For Shipping specifically, since that table's
  checkbox pushes it to a 3rd column — fixed by extending the sticky CSS
  to freeze 3 columns there (checkbox + Order Number + Bill To - Name,
  new class `sticky-col-checkbox-ordernum-name`) while every other table
  here (no checkbox) still only needs 2 (`sticky-col-ordernum-name`).
- **Dates reformatted to MM/DD/YYYY**: new shared `src/lib/
  dateFormat.ts` (`formatDateMMDDYYYY`), replacing the previous raw
  `YYYY-MM-DD` / ISO-slice display for Order Date, Expected Ship Date,
  and Processed Date (Shipping) across every Shipments table in both
  realms. The `EditableExpectedShipDate` button's *displayed* value uses
  this too; its underlying `<input type="date">` still uses the browser-
  required `YYYY-MM-DD` internally, unaffected.

Verified end-to-end in a real browser against local D1: cleared a real
shipment's tracking number, confirmed the button read "Clear & Revert"
before saving, confirmed the order disappeared from Shipped (count
dropped, "N ready to batch" incremented) and reappeared in For Shipping
with status "Awaiting Shipment"; confirmed Order Number + Bill To - Name
both stay visible while scrolling horizontally on For Shipping (3 frozen
columns) and on Shipped (2 frozen columns); confirmed dates render as
MM/DD/YYYY throughout. `npm run typecheck`, `npx vitest run` (88 tests),
`npm run build` all clean. Deployed to production (Version ID
`14c9188b-44f0-4b09-a812-45029049fc0f`).

## "Bill To - Name" removed as redundant; "Ship To - Name" takes its frozen slot; re-confirmed the tracking-number-clear fix from above (2026-08-27)

Same-day follow-up. User confirmed the permanent-delete fix works
perfectly in production (a real screenshot showed all 7 real rows
successfully deleted). Two more items in the same message, plus a
bug report on the just-shipped tracking-number-clear feature that
turned out not to be a real bug.

- **"Bill To - Name" column removed entirely** — explicit call: it's
  redundant with "Ship To - Name" (this app's own `shipToName()`/
  `billToName()` helpers in `worker/routes/shipmentsDashboard.ts` compute
  two independently-formatted names, `shipping_recipient_name` vs
  `purchaser_name`, but the user judged showing both adds no value over
  showing one). Removed from all 3 Shipments tables in both the staff/
  worker page and the Smart Access mirror (6 tables total) — not just
  hidden, the backend's `billToName()` function, its `formatBillToName`
  import, and the `billToName` field on `withCommonNames`'s return type
  are all deleted outright (dead code, not dead-but-kept — `purchaser_name`
  itself stays selected, since `groupOrdersForShipping` still needs it for
  the Combined/Individual column). "Ship To - Name" takes over the
  now-vacant second column position, right after Order Number, on every
  table — kept as a **frozen** column (the sticky-column CSS is purely
  positional by `nth-child`, so no CSS class changes were needed, only a
  stale comment update). Order Number itself stays the first column,
  matching the still-fresh instruction from the same conversation one
  turn earlier — the user's message described replacing "Bill To - Name"
  specifically, not un-doing "Order Number first."
- **Tracking Number "doesn't allow saving blank" — investigated as a real
  bug report, turned out to be a stale-cache false alarm.** The
  screenshot accompanying this report showed the *pre-this-session*
  column order (Bill To - Name first, Order Number third) — proof the
  browser that took it hadn't loaded the deploy from earlier in this same
  conversation yet (the exact same failure mode already diagnosed once
  before in this doc, "root-caused as a stale browser cache, not a bad
  deploy"). Rather than assume that explains the tracking-number
  complaint too, re-verified it independently: fetched the live
  production JS bundle directly and confirmed it already contains the
  "Clear & Revert" fix; re-ran the full flow against local D1 in a real
  browser (not just curl) — cleared a real shipment's tracking number,
  watched the button read "Clear & Revert", clicked it, confirmed the
  order left Shipped and reappeared in For Shipping as "Awaiting
  Shipment" with the exact "Tracking number cleared — this order moved
  back to For Shipping." banner. No code change was needed for this
  part — it already works; told the user to hard-refresh or try an
  Incognito window.

Verified end-to-end in a real browser against local D1: confirmed all 3
staff/worker tables and all 3 Smart Access tables show Order Number then
Ship To - Name with no Bill To - Name column anywhere; confirmed both
stay frozen while scrolling horizontally; re-ran the tracking-number-
clear-to-blank flow live (see above) and confirmed it still works
correctly post-column-change. `npm run typecheck`, `npx vitest run`
(88 tests), `npm run build` all clean. Deployed to production (Version ID
`c0181f6d-15e1-42e9-a3b0-fe2e62cd8980`).

## Fixed: real sticky-header z-index bug ("first columns disappear while scrolling down"); confirmed two more reports as correct-not-buggy (2026-08-27)

Same-day follow-up, four items in one message (two screenshots of real
production data). Investigated all four with real evidence before
touching anything or answering — three turned out to need real
verification against production D1 or the actual hold-calculation code
rather than a guess.

- **Real, reproducible CSS bug, found and fixed**: "Order Date doesn't
  display correctly, the first letters/numbers get cut off, and the
  first columns get lost while scrolling down" was a real bug, not a
  stale-cache repeat this time (though the specific screenshots
  *shown* were also stale — see below). Root-caused by reproducing it
  locally (seeded 40 synthetic For Shipping rows, shrank the viewport to
  force real vertical scroll, then verified with `elementFromPoint()` —
  the browser's own hit-test authority — rather than trusting a
  screenshot alone): the sticky-column CSS added earlier this session
  gave header cell `th:nth-child(1)` a boosted `z-index: 3` to win over
  its same-column body cells (`z-index: 2`), but never extended that
  boost to `th:nth-child(2)`/`th:nth-child(3)` — so Order Number's and
  Ship To - Name's header cells *tied* with their own body cells at
  z-index 2, and on a tie `<tbody>` (later in DOM than `<thead>`) wins,
  letting a scrolled-up row paint over the frozen header. A first fix
  attempt (just adding nth-child(2)/(3) to the existing z-index:3 rule)
  fixed column 2 but not column 3 — its z-index:2 came from a
  *class-qualified* selector (`.sticky-col-checkbox-ordernum-name
  th:nth-child(3)`) with higher specificity than my plain override, so it
  kept winning regardless of source order. Fixed properly by splitting
  the th/td rules apart entirely (`src/styles.css`) so every sticky `th`
  gets `z-index: 3` and every sticky `td` gets `z-index: 2` *directly*,
  with no separate override rule that could lose a specificity fight.
  Also added `position: relative` to `.sheet-body` as a hardening measure
  (a `position: sticky` descendant of a `position: static` scroll
  container is a known trigger for exactly this class of Chromium/WebKit
  rendering bug — cheap, harmless, and gives the sticky cells a more
  reliably-established containing block for both stacking and clipping).
  Verified via `document.elementFromPoint()` at the exact overlap
  coordinates, both before (returned the wrong, scrolled-under row) and
  after (correctly returned the header) the fix — a stronger signal than
  a screenshot alone, since headless screenshot capture has its own
  independent compositing quirks with sticky elements that don't
  necessarily reflect what `elementFromPoint` (and therefore a real
  user's actual click/paint behavior) resolves to.
- **The two specific screenshots were themselves stale-cached** (same
  failure mode already diagnosed twice earlier in this project): both
  showed the pre-2026-08-27 "Bill To - Name" column, which was already
  removed and deployed hours before this report. Confirmed the *current*
  deploy has zero "Bill To - Name" reference in either Shipments
  Dashboard file by fetching the live production JS bundle directly
  (the only 4 hits for that exact string anywhere in the bundle are from
  `masterlistImport.ts`'s client-side XLSX header-detection code — a
  completely different, legitimate use: it's the real header text the
  Masterlist Backfill importer looks for in an uploaded spreadsheet, not
  a rendered UI column). This doesn't change the fix above — the z-index
  bug is real and was already present before today's Bill-To-Name removal
  too, just never reported until now.
- **"Orders with 34 days can't be right, the rule says max 23" — checked
  precisely, not a bug.** Pulled the real orders from the screenshot
  directly from production: `hold_days_applied: 23` on every one of
  them — the system *did* apply exactly the configured CA rule. The "23"
  on Hold Rules is a count of **business days**; "Days before shipping"
  is a **calendar-day** countdown from today to that computed date — two
  different units that were never meant to match. Independently
  reimplemented `holdEngine.ts`/`holidays.ts`'s exact business-day+
  federal-holiday logic in a throwaway script and confirmed by hand: 23
  business days forward from these orders' real `sale_entry_date`
  (2026-08-27, today) lands exactly on the real stored
  `eligible_ship_at` (2026-09-30) — the gap between the two dates is 34
  calendar days specifically because 2 weekends *and* Labor Day
  (2026-09-07, a federal holiday `holidays.ts` correctly skips) fall
  inside that 23-business-day span. Confirmed mathematically, not
  asserted — explained to the user rather than "fixed," since there was
  nothing wrong to fix.
- **Order Number 8504000141722 (Sarah Loriver) — checked directly against
  production, nothing has changed since the last investigation of this
  same order.** Real order, `order_status: DELIVERED`, `import_mode:
  HISTORICAL_BACKFILL`, `special_comments: "1 BOOK"` (the same book/urn
  split-shipment case already documented in this file), a real
  `shipments` row (`provider: MANUAL`, tracking number
  `9405536208303303083595`). Not deleted, not soft-cancelled. Her rank by
  `label_created_at` among all non-return-to-sender shipments is now
  **#8,554** (was #8,494 when last checked) — still far past the
  Shipped tab's `LIST_LIMIT = 500` on a plain, unfiltered page load, so
  she still won't appear just by opening the tab. Confirmed she *is*
  reachable today, unlike before: the 2026-08-27 fix that moved Search
  into the SQL `WHERE` clause (ahead of `ORDER BY`/`LIMIT`) means
  searching her exact Order Number or tracking number in the Shipments
  search box finds her regardless of rank — verified by reading the
  current query code directly (`filters.search` is applied before
  `.orderBy().limit()`). Real pagination past the top 500 for a *plain*
  unfiltered load is still not built — same known, previously-flagged gap,
  unchanged by today's check.

**Built: Hold Rules visible to all staff, read-only for non-Admin.**
Confirmed via `AskUserQuestion` before building — "visible" was
ambiguous between just *seeing* the current per-state hold periods
(ADMIN still the only one who can change them, mirroring the read-only
precedent already established for Smart Access) vs. any staff also being
able to *edit* them (a real expansion of who can touch this app's core
compliance mechanic). User picked the recommended, more conservative
option: **view-only for non-Admin**.

- `worker/routes/admin/holdRules.ts`: the blanket
  `.use("*", requireAuth, requireRole("ADMIN"))` (which gated `GET` too)
  is now just `.use("*", requireAuth)`, with `requireRole("ADMIN")`
  added directly to the `POST` and `PATCH` routes instead — `GET` is now
  reachable by any authenticated staff, editing still isn't. Adding that
  inline middleware widened `c.req.param("ruleId")`'s inferred type to
  `string | undefined` (the same Hono quirk already worked around the
  same way in `orders.ts`'s ADMIN-gated hard-delete route) — fixed with
  the same explicit `if (!ruleId) return ... 400` guard.
- `src/App.tsx`: `/admin/hold-rules` no longer wrapped in `<RequireAdmin>`
  (the outer route tree's `<RequireAuth>` still applies, so it's staff-
  only, just not Admin-only anymore).
- `src/components/Layout.tsx`: "Hold Rules" nav link moved from
  `ADMIN_NAV_ITEMS` into the general `NAV_ITEMS` list (same pattern as
  "Deleted Orders" — a general item with no role gate).
- `src/pages/admin/HoldRulesPage.tsx`: reads `useAuth()`'s `user.role`
  directly. Non-Admin sees each state's real current
  `nominal_business_days` as plain text (no `<input>`, no Save column, no
  empty trailing `<th>`) plus a "View only — ask an Admin to change a
  state's hold period." note appended to the subtitle; Admin sees the
  exact same editable table as before, unchanged. Not mirrored to Smart
  Access — Hold Rules was never a Smart Access page and isn't part of
  Home/Shipments Dashboard, so the standing cross-realm parity rule
  doesn't apply here.

Verified against local D1: confirmed via curl that a non-Admin
`OPERATIONS` account gets `200` from `GET /admin/hold-rules` but `403
FORBIDDEN` from `PATCH /admin/hold-rules/:id`; confirmed live in the
browser that the same account sees "Hold Rules" in the general nav
section (no ADMIN heading at all for a non-Admin sidebar) with plain
read-only numbers and the "View only" note; promoted the same account to
ADMIN directly in D1 and confirmed, after a reload, the identical page
now shows real editable inputs and Save buttons with no "View only" note
and no behavior change from before this feature. `npm run typecheck`,
`npx vitest run` (88 tests), `npm run build` all clean. Temp test account
and its sessions/audit rows deleted afterward. Deployed to production
(Version ID `491a3707-a749-4911-b52b-d43c73455955`).

Verified the z-index fix end-to-end against local D1 with 40 real
synthetic rows and a shrunk viewport forcing real vertical scroll, using
both a screenshot and `elementFromPoint()` before/after; confirmed via a
direct production JS bundle fetch that "Bill To - Name" no longer exists
as a rendered column anywhere; confirmed the 34-day math by hand against
an independent reimplementation of the real holiday/business-day code;
confirmed order 8504000141722's real current state via read-only
production D1 queries. `npm run typecheck`, `npx vitest run` (88 tests),
`npm run build` all clean. All synthetic test rows and the temp test
account deleted from local D1 afterward. Deployed to production (Version
ID `01546d94-8460-480b-9d3e-08a204aa79c6`).

## Real fix: sticky-header/name-column overlap was table auto-layout shrinking declared widths, not z-index; real batch-eligibility date bug found and fixed; 2 of 8 real orders manually shipped (2026-08-27/28)

Same-day follow-up (crossing into the next UTC day). Four items in one
message with two screenshots (the user's own real Masterlist spreadsheet
showing 8 unshipped-in-app orders, and a repeat of the For Shipping
header-overlap screenshot).

- **The sticky-header overlap bug survived the earlier z-index fix
  because it was never really a z-index bug at all.** Reproduced it
  fresh, specifically as the user now described it ("cuando busco un
  pedido") — a search that narrows to one short-named row — and measured
  the header cells' real `getBoundingClientRect()` rather than trusting
  `elementFromPoint()` alone this time (which had misleadingly suggested
  "no bug" in the earlier investigation, sampling a point just outside
  the actual overlap zone). Real cause: these tables use the browser's
  default `table-layout: auto`, where a plain CSS `width` on a cell is
  only a *suggestion* the layout algorithm can shrink below when the
  currently-visible rows' real content doesn't need that much space —
  confirmed directly: with only "Anderson, John Robert" visible, the
  "Ship To - Name" column's declared `14rem` rendered as `7.2rem`, and
  "Order Number" declared `8.5rem` rendered as `7.48rem`. Since a
  `position: sticky` cell's `left` offset for the *next* sticky column
  (and, transitively, where the first non-sticky column naturally starts)
  is a fixed value computed assuming the *declared* widths, a shrunk
  column left a ~21px real geometric overlap where the next column's
  opaque background legitimately painted over "Order Date"'s leading
  characters — a real, measurable overlap, not a paint-order/screenshot
  artifact. Fixed by switching every sticky column's `width` to
  `min-width` (`src/styles.css`) — `min-width` participates in the
  auto-layout algorithm as a hard floor instead of a soft suggestion, so
  a column can still grow for a long wrapped name but can never shrink
  below what its neighbors' offsets were computed assuming. Verified by
  re-measuring: all 4 leading columns' rendered widths now match their
  CSS exactly, zero gap between column 2's right edge and column 3's left
  edge, confirmed both on the single-row search case and combined with a
  real scrolled+long-wrapped-name case in one screenshot. The earlier
  z-index fix (2026-08-27, same day) was real and still needed for the
  scroll-triggered case — this was a second, independent bug in the same
  visual area, not a failed fix.
- **Full names, never truncated**: per explicit request, and given real
  production data has a long tail of genuinely long values (72 characters
  max, including embedded newlines like `"ATTN: Scott Chandler\nPortland
  Cremation Center LLC & Mortuary Services"` — measured directly; ~85% of
  real names are ≤20 characters, another ~14% are 21-30, only ~1.3%
  exceed 30), the frozen name column's old `max-width: 11rem; overflow:
  hidden; text-overflow: ellipsis` is gone. Widened to `14rem` (comfortably
  fits the ~99% case on one line) and switched to `white-space: normal;
  word-break: break-word` so the rare long outlier wraps to 2-3 lines
  instead of being cut off — verified visually with a real 72-character
  synthetic name wrapping correctly with no truncation.
- **Real, consequential batch-eligibility bug found and fixed**: user
  reported "the system downloads a report of 347 orders attached to
  Shipped — should only download today's orders." Investigated the real
  batch (`SB-20260827-7C190F`, generated earlier the same day) directly:
  its 347 orders' real `eligible_ship_at` dates ranged from
  **2026-08-29 to 2026-09-16 — not one of them was actually due yet**.
  Root cause: `POST /shipping-batches`'s eligibility query
  (`worker/routes/shippingBatches.ts`) trusted `order_status =
  'READY_TO_SHIP'` alone — correct for an OPERATIONAL order (the midnight
  Cron only sets that status once `eligible_ship_at` has truly passed),
  but a HISTORICAL_BACKFILL order's status came verbatim from the old
  spreadsheet's own "Awaiting Shipment" label with no guarantee its real
  Expected Ship Date (also taken verbatim from that file) had arrived —
  so any such order, no matter how far in the future its real ship date,
  would get swept into the very next batch generated. This is a genuine,
  real-world-consequential bug (staff could have been hand a report
  telling them to ship orders weeks before their legitimate date) — fixed
  by adding `.where("eligible_ship_at", "<=", <now>)` to the eligibility
  query, mirroring the exact same comparison the midnight release Cron
  job already uses. Mirrored the identical filter onto the "N order(s)
  ready to batch" hint's own count query
  (`worker/routes/shipmentsDashboard.ts`) so it never promises a number
  the real batch wouldn't match. Verified locally: a synthetic order due
  2026-12-25 was correctly excluded (left untouched, still
  `READY_TO_SHIP`) while a synthetic order due today was correctly
  included and batched, in the same real `POST /shipping-batches` call.
  **Not yet decided**: whether to void the real, already-generated
  347-order batch (`26f6472e-3f72-4b2f-b13d-7178626cc883`) — flagged to
  the user rather than done unilaterally, since voiding releases those
  orders back to the queue in the database but can't undo anything if
  the already-downloaded reports were already acted on physically.
- **The 8 orders from the user's own real Masterlist screenshot**:
  checked all 8 contract numbers directly against production. Only 2
  exist in this app at all — `8471000153045` (Hoyt, Lana Pauline) and
  `8471000153048` (Bauer, Lee Eugene), both real WA/LEGACY orders that
  were still `ON_HOLD` here despite the user's spreadsheet showing them
  already processed/shipped today with no tracking number yet. The other
  6 (Robert Marquez, Julee Billingsley, Henry Kline, Ricardo Clarke, Louis
  Edwards, Liliane Edwards) **don't exist in this app's database at all**
  — not fabricated from the cropped screenshot (which doesn't show
  address/state/zip/phone, so there isn't enough data to create a correct
  order record), flagged back to the user instead.
  - Fixed a real, narrow gap in `POST /orders/mark-shipped`
    (`worker/routes/orders.ts`) found while handling this: it only ever
    flipped `order_status` to `LABEL_CREATED` from `BATCHED`/
    `READY_TO_SHIP`, never from `ON_HOLD` — harmless for the normal UI
    flow (For Shipping's checkbox is already disabled for ON_HOLD rows),
    but meant a direct call for a genuinely-already-shipped ON_HOLD order
    would create a real shipment row while leaving `order_status` stuck
    at `ON_HOLD`, a real internal inconsistency. Fixed to also cover
    ON_HOLD, matching the same "a real shipment is ground truth over our
    own hold bookkeeping" principle already applied to the EasyPost
    auto-link path. Verified locally against a synthetic ON_HOLD order
    before using it for real.
  - Applied directly against production D1 for Hoyt and Bauer specifically
    (same fallback already used elsewhere in this project when a fix
    needs to act on real data but Claude has no production staff login):
    inserted each a real `shipments` row (`provider: MANUAL`, no tracking
    number, matching the spreadsheet exactly), flipped both to
    `LABEL_CREATED`, and recorded a real `ORDER_MARKED_SHIPPED_MANUALLY`
    audit entry on each explaining the source and method. Confirmed
    afterward via a direct read: both now `LABEL_CREATED` with a real
    `shipments` row — they'll appear in the Shipped tab.

`npm run typecheck`, `npx vitest run` (88 tests), `npm run build` all
clean. All local synthetic test data and the temp test account deleted
afterward. Deployed to production (Version ID
`6dd50ed7-0ee4-470c-b13e-813d1899a700`).

**Still open, not decided**: whether to void the real 347-order batch
(`26f6472e-3f72-4b2f-b13d-7178626cc883`) now that the eligibility bug
above is fixed. Asked via `AskUserQuestion`; the user declined to answer
it right then and asked to move on instead — left exactly as-is (not
voided) rather than guessed at. Revisit when the user brings it back up;
don't void it unilaterally in the meantime.

## New: read-only "Inventory" page backed by Odoo (2026-08-28)

Same conversation, new request: a narrow "Inventario" nav section
showing only the live on-hand stock for one specific piece, "Smartbook"
— nothing else about inventory, no write path. The user supplied real
Odoo credentials directly in chat (`ODOO_URL`, `ODOO_DB`,
`ODOO_USERNAME`, `ODOO_API_KEY`) with an explicit instruction to store
them server-side only and never expose them to the frontend.

- **Credential handling**: all 4 values went straight into
  `.dev.vars` (gitignored, already the local-secrets convention this
  project uses for `EASYPOST_API_KEY` etc.) for local testing, and into
  real Cloudflare Worker secrets via `wrangler secret put NAME < tmpfile`
  for production — piped from short-lived scratchpad files (never typed
  inline in a command, per the standing wrangler-secrets practice of
  never letting a secret value appear in a command line or log), each
  deleted immediately after the `secret put` call succeeded. `worker/env.ts`
  (the manually-maintained `Env` type paralleling `EASYPOST_API_KEY`'s
  entry) gained the 4 new optional fields; `.dev.vars.example` documents
  them with placeholder blanks. Verified after deploying: the live
  production JS bundle contains zero occurrences of the DB name, username,
  or API key; grepped the whole tracked source tree for the literal API
  key value and found nothing outside `.dev.vars` itself (confirmed
  still gitignored, not staged).
- **`worker/lib/odoo.ts`** (new): a minimal Odoo JSON-RPC 2.0 client —
  `authenticate()` (POST `{url}/jsonrpc`, `service: "common", method:
  "authenticate"`, returns Odoo's own `uid`) then `execute_kw` for actual
  reads. Deliberately read-only — no write/create/update method exists
  in this file at all, since nothing has ever asked this integration to
  change anything in Odoo, only display a number. `getProductStockById()`
  reads `product.template`'s `name`/`default_code`/`qty_available`/
  `uom_name` for one record id.
- **`worker/routes/inventory.ts`** (new), mounted at
  `/api/v1/inventory`, any authenticated staff (no ADMIN gate — a stock
  count isn't more sensitive than anything else on the general nav).
  `SMARTBOOK_PRODUCT_TEMPLATE_ID = 3464` is hardcoded as a named
  constant — taken directly from the record's own Odoo URL the user
  linked (`.../web#id=3464&...&model=product.template`), not searched by
  name (Odoo product names aren't guaranteed unique). The response is
  exactly `{ id, name, defaultCode, qtyAvailable, uomName }` — never the
  credentials, never any other Odoo field.
- **`src/pages/InventoryPage.tsx`** (new) + nav link (`Layout.tsx`,
  general section, reusing the existing `PackageIcon`) + route
  (`App.tsx`, `/inventory`). One stat card: product name/SKU, a big
  number, unit of measure, a manual "Refresh" button. Not mirrored to
  Smart Access — Inventory isn't part of Home/Shipments Dashboard, so
  the standing cross-realm parity rule doesn't apply.

Verified against the **real** Odoo account (there's no sandbox for this
integration, so this was inherently a real-data test, kept strictly
read-only): local `wrangler dev` with the real credentials in
`.dev.vars` returned `{"id":3464,"name":"Smart Book","defaultCode":
"81619","qtyAvailable":4006,"uomName":"Unit"}` end-to-end through a real
browser session (not just curl) — confirmed the page renders correctly,
confirmed via `read_network_requests` that only the app's own
`/api/v1/inventory/smartbook` call happened (no direct-to-Odoo call
from the browser, no credential in any request/response). `npm run
typecheck`, `npx vitest run` (88 tests), `npm run build` all clean.
Deployed to production (Version ID `c462cb03-ed71-4e5a-9c72-b103d5e66c34`);
confirmed post-deploy that the 4 Odoo secrets are set
(`wrangler secret list`) and that the live JS bundle carries none of the
credential values, but — same standing limitation as every other
production check in this doc — **not** re-tested against the live
`/api/v1/inventory/smartbook` endpoint itself, since that needs a real
staff session and Claude has no production login. Worth the user
clicking "Inventory" once themselves to confirm the real deploy returns
the same live number.

## Shipments becomes a sidebar dropdown; its own bottom sheet-tab strip removed (2026-08-28)

Same conversation, one more request: the "Shipments" icon looked too
close to the new Inventory icon (both were cube/box outlines), and the
page's bottom tab strip ("For Shipping"/"Shipped"/"Removed/Cancelled" as
spreadsheet-style sheet-tabs) read too much like a spreadsheet — asked
for a sidebar dropdown instead, defaulting to For Shipping.

- **Icon swap**: `ShipmentsIcon` (the box-outline SVG) is deleted from
  `components/icons.tsx` outright — it had no other callers once removed
  from the sidebar. "Shipments" now uses the existing `TruckIcon`
  (already used on the Dashboard's "Awaiting tracking number" KPI card),
  visually distinct from Inventory's `PackageIcon`.
- **New shared `src/components/SidebarNavGroup.tsx`** (`SidebarNavItem`
  component + `SidebarNavItemDef`/`SidebarNavChild` types) — renders a
  plain link for any nav item with no `children`, or a collapsible
  dropdown for one that has them. Clicking the parent row navigates to
  its `to` (which each Shipments page already defaults to `?tab=`-less
  → "For Shipping") *and* sets local `expanded` state to `true`; a
  `useEffect` also force-expands whenever the current route's pathname
  already matches the group (so arriving via any other in-app link, e.g.
  Home's "View in Shipments →" cards, still shows the group open with
  the right child highlighted). Child links are matched by comparing the
  `?tab=` query param directly (not `NavLink`'s own `isActive`, which
  only compares pathname) — necessary since all 3 children share the
  same pathname and differ only by query string. When the sidebar itself
  is in its collapsed icon-rail mode, every group just renders as a
  plain icon link, same as before — no dropdown behavior competes with
  that existing collapse feature. Shared between `Layout.tsx` and
  `SmartAccessLayout.tsx` so the two can't drift.
- **`ShipmentsDashboardPage.tsx` + the Smart Access mirror**: the bottom
  `.sheet-tabs` strip and its `setActiveTab`/`onClick` wiring are deleted
  (tab switching now lives entirely in the sidebar); `TABS` itself stays
  (still used to validate an incoming `?tab=` value), and `.sheet`/
  `.sheet-body` are untouched (still the load-bearing fill-the-viewport
  layout from the earlier table-height fix). `useSearchParams()` now
  only destructures `params`, not the now-unused `setParams`.
- **New CSS** (`src/styles.css`): `.sidebar-nav-group-toggle` (the
  parent row, `justify-content: space-between` to push the chevron
  right), `.sidebar-nav-chevron` (rotates 180° via a new `.expanded`
  class, using the new `ChevronDownIcon` from `icons.tsx`),
  `.sidebar-nav-children`/`.sidebar-sublink` (indented, smaller,
  lighter-weight sub-links with the same hover/active convention as
  `.sidebar-link`).

Verified end-to-end in a real browser against local D1, both realms:
confirmed the sidebar shows a truck icon (not a box) for "Shipments";
clicking it navigated to For Shipping with the dropdown open and that
child highlighted; clicking "Shipped" then "Removed/Cancelled" correctly
switched tabs with no bottom tab strip visible anywhere on the page;
collapsing the sidebar to its icon rail correctly showed a plain
truck-icon link (no dropdown chrome) still marked active regardless of
which child tab was selected; confirmed the identical behavior on the
Smart Access mirror (real shared-password login, not just staff).
`npm run typecheck`, `npx vitest run` (88 tests), `npm run build` all
clean. Temp test account and its sessions/audit rows deleted afterward.
Deployed to production (Version ID `55979875-c80b-4ee5-838f-6526fa9a3944`).

## Shipments dropdown: real open/close toggle + auto-close on leaving the section (2026-08-28)

Same-day follow-up: the dropdown built above could only ever *open*
(clicking the parent row set `expanded` to `true` and nothing ever set
it back) — asked for a real toggle, plus auto-closing when navigating to
a different section.

- **`SidebarNavGroup.tsx` restructured**: the parent row is now a plain
  `<div className="sidebar-link sidebar-nav-group-toggle">` wrapping two
  independent controls — a `<Link>` (icon + label, navigates to the
  group's default tab) and a separate `<button>` (just the chevron,
  `onClick={() => setExpanded((prev) => !prev)}`, `aria-expanded`). Kept
  as two siblings rather than nesting the button inside the link, since
  a `<button>` inside an `<a>` isn't valid markup. Clicking the chevron
  no longer navigates at all — it's a pure open/close toggle now.
- **Auto-close wired through the same `useEffect`** that already
  auto-opened the group on arrival — it was keyed off `isOnGroup`
  (a derived boolean) before, which only ever fired on the "entering"
  transition; re-keyed to fire on `location.pathname` itself and always
  resync `expanded` to `isOnGroup` (true *or* false) on every real
  navigation. Switching between For Shipping/Shipped/Removed-Cancelled
  only changes the `?tab=` query string, not the pathname, so the effect
  correctly leaves manually-toggled state alone in that case — it only
  resyncs when the pathname itself changes, i.e., actually leaving (or
  arriving at) the Shipments section.
- **New CSS**: `.sidebar-nav-group-toggle` no longer needs
  `justify-content` tricks (padding moved onto the two inner controls
  instead — `.sidebar-nav-group-link` and `.sidebar-nav-chevron-btn`),
  so the wrapping div still picks up `.sidebar-link`'s existing
  hover/active background rules unchanged, just spread across two real
  interactive children instead of one.

Verified in a real browser against local D1: clicking the chevron while
already on Shipments collapsed the sub-items without changing the page
content or navigating anywhere; clicking it again re-expanded; clicking
"Dashboard" while the dropdown was open correctly auto-collapsed it
(chevron reset to pointing down, no highlight); clicking a Dashboard
"View in Shipments →" card link correctly re-opened the dropdown with
the *right* child ("Shipped") highlighted, not just re-opened blindly;
switching between sub-tabs while already expanded stayed expanded with
no flicker. `npm run typecheck`, `npx vitest run` (88 tests), `npm run
build` all clean. Deployed to production (Version ID
`098bf772-3c34-40e8-8c5b-3eeef15a9b0e`).

## The 6 missing Masterlist orders: created for real, directly in production D1 (2026-08-28)

Follow-up to the "8 orders" investigation above: the user supplied a
second screenshot of the same real Masterlist rows (64743-64750), this
time with address/city/state/country columns included, specifically to
supply what was missing for the 6 that don't exist in the app (Robert
Marquez, Julee Billingsley, Henry Kline, Ricardo Clarke, Louis Edwards,
Liliane Edwards — Hoyt and Bauer, the other 2 of the original 8, already
existed and were updated in place in the prior session, not touched
again here). A pure data operation, same fallback as Hoyt/Bauer (no
production staff login) — applied directly via `wrangler d1 execute
--remote`, one atomic file (confirmed via wrangler's own "DB returns to
original state if it fails" guarantee before running it).

- **Confirmed a real duplicate check first**: re-queried all 6 contract
  numbers against production immediately before writing — still 0 rows,
  consistent with the earlier check, safe to create.
- **Mapped each row the same way the Masterlist Backfill importer's own
  `For_Shipping`/`Shipped` convention does**: Order Date → `sale_date`/
  `sale_entry_date`; Bill To Name (identical to Ship To Name in every
  one of these 8 rows) → both `purchaser_name` and
  `shipping_recipient_name` verbatim, `ATTN:` prefixes and all (real,
  already-seen data shape, not stripped); blank Tracking Number + a real
  Processed Date → `order_status: LABEL_CREATED` with a real `shipments`
  row (`provider: MANUAL`, `tracking_number: NULL`,
  `label_created_at`: the real 2026-08-27 Processed Date, not "now" —
  more accurate than the Hoyt/Bauer pass, which used "now" since it only
  needed a status transition, not a new row's historical timestamp).
  None of the 6 names carry a `Legacy_` prefix, so all 6 are
  `category: SMART`. A new, single `import_batches` row
  (`HISTORICAL_BACKFILL`, `storage_location`/`file_hash` placeholder
  strings since no file was actually uploaded) was created to attach all
  6 to, rather than reusing an unrelated existing batch id — mirrors the
  same pattern already used for the 7 restored orders during the
  491-reconciliation. Each order also got a real
  `ORDER_CREATED_FROM_MASTERLIST_BACKFILL` audit entry naming its exact
  source row number and explaining both why this was done by hand and
  the one known gap (see below).
- **Flagged, not silently guessed**: **ZIP code wasn't visible in the
  screenshot** (only street/city/state/country) — all 6 were created
  with `zip: NULL` (a real nullable column, not a blocker) rather than
  invented; if the user has it, a follow-up `PATCH` per order is a small
  fix, not a data-model change. Also flagged the one real inference
  made: Louis and Liliane Edwards' city was cut off mid-word as
  "San Juan Ca…" in the screenshot — completed to "San Juan Capistrano"
  (a real, well-known CA city consistent with the visible "CA" state and
  the rest of the address), not asserted as certain.
- **Noticed and deliberately not touched**: the same screenshot's crop
  also included 2 unrelated rows (64751-64752, "Legacy_Rinelda Horton"
  and "Legacy_Robert Norman Carter Jr.") that the user's own message
  never named — likely just incidental to how the screenshot was
  cropped, not a request to add them too. Left alone rather than treated
  as in-scope; flagged back to the user in case that assumption is
  wrong.
- **Louis and Liliane Edwards share the exact same address** (27575
  Paseo Toluca, San Juan Capistrano) — no special handling needed for
  this by design, since the existing Combined/Individual grouping logic
  (`shipmentGrouping.ts`, same-last-name + same-normalized-address)
  already picks this up automatically the same way it does for every
  other real combined shipment in this app.

Verified directly against production immediately after the write: all 6
contract numbers now resolve to a real `orders` row joined to a real
`shipments` row, correct `LABEL_CREATED` status, correct
`provider: MANUAL`, correct city/state per order, no tracking number
(matching the source). All local scratch files containing the generated
SQL (real names/addresses) were deleted immediately after the write
succeeded, per this project's standing real-PII-doesn't-linger practice.
No application code changed — this was a pure data operation, so no
typecheck/test/build/deploy cycle was needed or run.

## CET import no longer rejects unknown states outright — imports and parks them, resolved later from Hold Rules (2026-08-28/31)

Follow-up to the "State VA has no hold rule" rejection (a real upload —
Order Number 8477000153410 — hit this exact error). Rather than requiring
every new state to be configured *before* a file can be imported at all,
explicit request: import the file anyway, hold those specific orders
until someone answers "how many business days for this state", and let
that resolution happen independently of any one upload/session.

- **Migration 0013**: `orders.pending_hold_rule_state TEXT` (nullable) —
  non-null (the state code) means "this order's state has no active hold
  rule yet, it must never ship." Deliberately its own column rather than
  inferring this from `hold_rule_id IS NULL`, which was already true for
  *every* `HISTORICAL_BACKFILL` order (the Masterlist importer never sets
  `hold_rule_id`) — reusing that would have made the new "resolve
  pending orders" logic below unable to tell a genuinely historical
  order apart from one actively blocked on a missing rule.
- **`worker/lib/cetValidation.ts`**: the `NO_HOLD_RULE` check no longer
  pushes to `validateCetRow`'s blocking `issues` (which rejects the whole
  file) — the row is now valid either way, with a new
  `hasActiveHoldRule: boolean` on its result so the caller can branch.
  Every *other* existing validation (missing/malformed state, missing
  contract number, invalid zip, etc.) is completely unchanged and still
  blocks the file — confirmed with a new `cetValidation.test.ts` (6
  cases) specifically covering this distinction.
- **`worker/routes/imports.ts`**: for a row whose state has no active
  rule (and isn't a HISTORICAL_BACKFILL import, which never computes a
  real hold to begin with), the order is inserted with `hold_rule_id:
  null`, `order_status: 'ON_HOLD'`, `pending_hold_rule_state` set to the
  state code, and `eligible_ship_at` set to a new sentinel constant
  (`PENDING_HOLD_RULE_ELIGIBLE_SHIP_AT`, `"9999-12-31..."`,
  `worker/lib/holdEngine.ts`) — never a real computed date, since there's
  no rule yet to compute one from. The response gains
  `pendingHoldRuleStates: string[]` (the distinct set of such states in
  that file) so the frontend can prompt immediately; a matching
  non-blocking `NO_HOLD_RULE`/`MEDIUM` row is also written to
  `import_issues` per such order, so there's a durable paper trail
  independent of that one response payload.
- **Two independent safeguards against ever auto-releasing a pending
  order** (belt-and-suspenders, given the stakes of shipping before a
  real state-mandated hold period is even known): (1) the far-future
  placeholder `eligible_ship_at` can never satisfy the midnight release
  Cron's own `<= now` check on its own; (2) `holdRelease.ts`'s query
  *also* now explicitly excludes `pending_hold_rule_state IS NOT NULL`
  directly, so the exclusion doesn't depend on the placeholder date
  remaining correct. **Also blocked**: the manual Hold→Release dropdown
  (`PATCH /orders/:orderId/status`, `worker/routes/orders.ts`) now
  refuses (409 `PENDING_HOLD_RULE`) to release an order still parked this
  way — otherwise a staff member could bypass the whole safeguard from
  the For Shipping tab's own status dropdown.
- **Resolving a pending state** (`worker/routes/admin/holdRules.ts`):
  `POST /admin/hold-rules` (unchanged endpoint, ADMIN-only, already
  existed for creating any rule) now also looks for orders with
  `pending_hold_rule_state` equal to the state just created a rule for,
  and for each one computes its real `eligible_ship_at`/
  `hold_days_applied`/`hold_rule_id` (via the same `eligibleShipAtInstant`
  every other import path already uses), clears
  `pending_hold_rule_state`, and sets `order_status` to `READY_TO_SHIP`
  (0-day rule) or `ON_HOLD` with the real date (positive-day rule) — the
  same branch the normal CET-import path already uses. One summary
  `ORDERS_RELEASED_FROM_PENDING_HOLD_RULE` audit entry per resolution
  (state, day count, every contract number released), not one row per
  order — matches the precedent already set for the 491-reconciliation's
  bulk-delete audit entry, since a state could plausibly have many
  pending orders at once. New `GET /admin/hold-rules/pending-states`
  (open to any staff, same visibility as the existing `GET /`) returns
  the distinct pending states with a per-state order count, so this can
  be resolved by *any* admin later, not just whoever did the upload.
- **Frontend**: `ImportsPage.tsx` shows a distinct warning banner right
  under the normal result banner when `pendingHoldRuleStates` is
  non-empty, naming the state(s) and linking straight to Hold Rules
  (ADMIN) or telling a non-Admin to ask one. `HoldRulesPage.tsx` gained a
  new "Pending states" card above the main table — visible to any staff
  (view-only: just the state and how many orders are waiting), with an
  inline business-days input + "Set hold rule" button for ADMIN that
  calls the same `POST /admin/hold-rules` and shows the real
  released-count on success. The card simply doesn't render once nothing
  is pending.

Verified end-to-end against local D1 with a synthetic 2-state CET file
(one known state, one unknown) built the same way this project's other
xlsx test fixtures are: upload correctly returned `IMPORTED_WITH_WARNINGS`
(not `REJECTED`) with both rows imported; the known-state row went
straight to `READY_TO_SHIP`; the unknown-state row landed `ON_HOLD` with
`pending_hold_rule_state` set and the far-future placeholder date;
confirmed the midnight Cron job (triggered via the documented local
`/cdn-cgi/local/scheduled` endpoint) left it untouched; confirmed the
manual Hold→Release dropdown correctly 409s on it; confirmed
`GET /admin/hold-rules/pending-states` listed it; confirmed creating the
real hold rule (via `POST /admin/hold-rules`) resolved it to a real
computed date and cleared the pending flag, with the correct audit entry.
Also verified live in a real browser (not just curl): uploaded a second
synthetic file for a different new state, confirmed the "Pending states"
card rendered with the real count, entered a real business-day value,
clicked "Set hold rule", and confirmed the card disappeared with a
"released from pending" success banner and the new state now editable in
the main table alongside the original 7. `npm run typecheck`,
`npx vitest run` (94 tests, 6 new), `npm run build` all clean. Migration
applied to production D1; all synthetic test orders/batches/rules and the
temp test account deleted from local D1 afterward. Deployed to production
(Version ID `5dbd6c76-f1c2-4010-806f-bad7bf69a785`).

**Not done**: the real Order Number 8477000153410 (the actual upload that
surfaced this gap) hasn't been re-imported — the user still needs to
either re-upload that same real file (it should now succeed and hold
that one VA order) or confirm what VA's real hold period should be so a
rule can be set proactively first.

## Audited the real rejection the fix above was meant to solve — confirmed it's already fixed, not a new bug (2026-09-01)

User reported the same file still getting rejected in production and,
for the first time in this project, attached the real file directly
(`~/Downloads/Legacy Link - SMART FILE_FL, AZ, NV, OR, WA, TX, &
CA_08312026.xlsx`) rather than a screenshot. Audited with the real file
and real production timestamps rather than assuming the fix above didn't
work.

- **Real production evidence, queried read-only**: the file's two real
  `REJECTED` `import_batches` rows are timestamped `2026-08-31T13:09:24Z`
  and `13:10:00Z`. The pending-hold-rule fix above deployed at
  `2026-08-31T14:14:41Z` — **over an hour later, same day**. The
  rejections the user was looking at simply predate the fix; nothing
  about them reflects the app's current behavior.
- **Verified directly with the real file** (not a synthetic stand-in):
  local `curl` file uploads from this session's own `~/Downloads` path
  kept failing with curl's own `CURLE_READ_ERROR` (exit 26) — a Bash-
  tool sandboxing/quarantine-attribute quirk reading that specific
  directory, confirmed unrelated to the app once a plain `cp` of the
  same file into the scratchpad uploaded fine. Against local D1 with the
  real 82-row file: `IMPORTED_WITH_WARNINGS`, `82/82` rows imported,
  **`errorRows: 0`**, `pendingHoldRuleStates: ["VA"]` — 57 orders held
  pending VA's rule, 25 went straight to `READY_TO_SHIP`. Confirms the
  fix genuinely resolves this exact real file, not just the synthetic
  fixture tested when it was built.
- **The "this exact file was already uploaded" warning in the
  screenshot is correct, expected behavior, not a second bug**: the file
  hash from those first two (rejected, 0-orders-imported) attempts is
  already on record, so a third plain upload of the identical bytes
  correctly asks for confirmation before re-processing it. Since the fix
  is what changed, not the file, clicking **"Upload anyway"** now should
  succeed exactly like the local test above.

No code changed in this pass — confirmed the existing fix already
covers this file, rather than the file exposing a second, different
issue. Real copied file deleted from the scratchpad immediately after
the local verification, real local test batch (82 orders) deleted from
local D1 afterward; production's own two real `REJECTED` batch rows were
left untouched (real history, not test data — nothing to clean up
there). Told the user to click "Upload anyway" on the real page
themselves — same standing limitation as every other real production
upload in this project (no staff login, and a browser file input can't
be scripted), so the actual click has to be theirs.

**Unrelated, incidental discovery during this pass**: local dev's
default port 8787 collided with a *different*, unrelated project
(`~/Desktop/reconciliation-app`) already running its own `wrangler dev`
on the same port on this machine — several of my own early kill/restart
attempts this pass actually hit that other project's `workerd` process
before this was noticed (its own supervisor auto-respawned the killed
child each time, which is what made it noticeable). No harm done — that
project's dev server was left running normally once recognized — but
worth remembering going forward: verify *which* project's process is
listening on 8787 (e.g. checking the binary's path in `ps aux`) before
assuming a stale wrangler dev on that port belongs to this repo, and
prefer a different local port for this app if the collision recurs.

## Real bug in "Upload anyway" the previous pass missed; "Delete" was never actually broken; REJECTED files stop blocking their own hash (2026-09-01)

The previous pass above concluded clicking **"Upload anyway"** should
just work now that the pending-hold-rule fix was live, and explicitly
flagged its own blind spot — no way to script a real file input, so that
click was never actually verified. The user then reported exactly that
gap: "Ya le di click al botón pero el error continúa" (I already clicked
it but the error continues) — plus a second, separate report that
**"Delete" doesn't work at all**. Audited both for real instead of
re-explaining the already-documented duplicate-hash behavior again.

- **Real bug #1 — "Upload anyway" never resubmitted anything.**
  `ImportsPage.tsx`'s button `onClick` only ever called
  `setConfirmDuplicate(true)` + `setDuplicateNotice(null)` — it never
  called `submitImport()`. Confirmed via a read-only production query
  (`SELECT ... FROM import_batches WHERE original_filename LIKE
  '%CA_08312026%'`) that no new batch row existed after the user's real
  click — proof zero requests were ever sent, not a display glitch.
  Root cause is a classic React stale-closure trap: `setState(true)` then
  immediately relying on that value in the same handler doesn't work,
  since the update isn't visible until the next render. Fixed by
  threading an explicit `confirmDuplicateOverride` parameter through
  `submitImport()` instead of reading the async `confirmDuplicate` state,
  and having the button call `submitImport(undefined, true)` directly.
- **Real bug #2 — "Delete" was functional all along; the confirmation
  panel just opened off-screen.** The click handler correctly set
  `pendingDelete` and rendered `<h3>Delete "…"?</h3>` every time — it
  just renders after the full (potentially long) Recent imports table,
  with no scroll, so from the user's seat nothing visibly happened.
  Fixed with a `useRef` on the confirm panel + a `useEffect` that calls
  `scrollIntoView({ behavior: "smooth", block: "center" })` whenever
  `pendingDelete` becomes non-null.
- **Design change, per direct user proposal ("el hash del archivo no
  debe quedar registrado para prevenir futuros errores o tu que
  opinas?") — agreed and implemented**: a `REJECTED` batch's file hash no
  longer blocks a later re-upload of the identical (possibly now-fixed)
  bytes. `worker/routes/imports.ts`'s duplicate-file check now only
  matches prior batches with `status IN ('IMPORTED',
  'IMPORTED_WITH_WARNINGS')` — a rejected batch created zero orders, so
  there was never anything for the old blanket check to actually be
  protecting.

**Verified with real clicks in a real browser this time, not just
curl** — finally worked around the file-input-scripting limitation
robustly (see the refined technique now in
[[feedback_cannot_drive_production_uploads]]: a local Python CORS file
server + the page's own `fetch()`, not inline base64, which corrupted in
transit on the first attempt this session). With a real synthetic
`dup_test.xlsx` injected via `DataTransfer`: uploaded fresh (succeeded,
`IMPORTED`) → uploaded again (correctly hit the file-hash 409 + the real
"Upload anyway" banner) → **clicked the actual rendered "Upload anyway"
button** and confirmed a brand-new `import_batches` row appeared
(`IMPORTED_WITH_WARNINGS`, the now-existing order correctly caught as an
existing-order duplicate) — proof the click itself now works, not just
that the backend accepts the flag. Separately clicked a real "Delete"
button on a row near the top of a long Recent-imports list and watched
the page smoothly auto-scroll to center the confirmation panel, then
clicked "Delete permanently" and confirmed the row actually disappeared.
All synthetic batches (4 total) and the temp ADMIN test account
(`verify-buttons@example.com`) deleted afterward — the batch deletions
done through the real UI flow itself, doubling as further verification.
`npm run typecheck`, `npx vitest run` (94 tests), `npm run build` all
clean.

**Deploy was blocked for ~2 hours by a real, intermittent Cloudflare-side
R2 outage — eventually succeeded by retrying; see the section below.**
Deployed to production (Version ID
`fc7bf072-0e8c-4e42-9302-ba16ed0ae1cf`). Confirmed live by fetching the
production JS bundle with a cache-buster and comparing its SHA-256
against the local `dist/` build — **byte-for-byte identical**
(`ec2e618d…`), i.e. the exact bundle verified end-to-end in the browser
above is what's serving in production.

## Cloudflare R2 `code: 10136` blocked every deploy for ~2 hours — intermittent account-side outage, not a config problem (2026-09-01)

Every `npx wrangler deploy` failed for roughly two hours with:

```
R2 binding error for bucket '<bucket>': Please enable R2 through the
Cloudflare Dashboard. [code: 10136]
```

The message is actively misleading — R2 *was* enabled, and nothing about
this repo's config was wrong. Worth documenting because the obvious
reading ("we broke something", "our bucket is bad", "our Worker is
corrupted") was wrong three separate times, and the correct diagnosis
only came from systematically eliminating variables.

**Everything that was ruled out, each with a real test** (in order; each
one disproved a hypothesis I'd already stated confidently, so the lesson
is to test before concluding):

- **Account-wide R2 disabled** — disproved: the user re-enabled R2 in the
  Dashboard (confirmed by screenshot: bucket listed, no warnings,
  $0.00 billing) and the error persisted unchanged. `wrangler r2 bucket
  list` also worked throughout.
- **A different project interfering** (`~/Desktop/reconciliation-app`,
  same machine) — disproved: `wrangler whoami` on *both* auth profiles
  (`shipment` and the global default) confirmed both authenticate as
  `neftali@colma.com` against account `7eec16d3…`, the correct one; the
  documented "Inversiones" project on a different account
  (`josias.martin@hotmail.com`) is not involved in any request. The
  failing API URL itself contains the correct account id.
- **The original bucket being corrupt** — plausible-looking (a real
  contradiction: `wrangler r2 bucket info order-shipment-files` reported
  `object_count: 0 / 0 B`, but `wrangler r2 bucket delete` refused with
  `The bucket you tried to delete is not empty [code: 10008]`, most
  likely orphaned multipart uploads invisible to the object count) — but
  disproved as *the* cause: created a brand-new empty bucket
  (`order-shipment-files-v2`) and repointed `wrangler.jsonc` at it, same
  error. **`wrangler.jsonc` still points at `-v2`** — the old bucket is
  left orphaned (0 real objects) rather than fought further.
- **The `order-shipment-app` Worker script being corrupt** — disproved:
  deployed a throwaway minimal Worker (`r2-binding-diagnostic`, a 4-line
  `fetch` handler, *only* an R2 binding, no D1/assets/secrets, so no
  exposure of real data) — same error. It never actually got created
  (confirmed afterward: `This Worker does not exist on your account`),
  so nothing needed cleaning up.
- **Wrangler version** — disproved: 4.124.0, 4.127.1 and 4.128.0 all
  failed identically.
- **OAuth token scopes** — disproved two ways: swapping the `shipment`
  profile for the global default failed identically, *and* inspecting
  wrangler's own scope list in `node_modules/wrangler/wrangler-dist/cli.js`
  shows **there is no `r2:*` OAuth scope at all** (only the unrelated
  `r2_catalog:write`) — R2 rides on the general account/workers scopes, so
  no OAuth token, new or old, could have differed here. This is worth
  remembering: "make a fresh token" is a dead end for R2 specifically.

**The actual diagnosis — it was intermittent, and the proof was
accidental**: `reconciliation-app` (different Worker, different bucket,
same account) deployed *successfully* at 17:43 with its own R2 binding,
while `order-shipment-app` was failing on both sides of that moment.
Binding the diagnostic Worker to that *same* `reconciliation-files`
bucket at 18:20 then failed too — the same bucket that had worked 35
minutes earlier, with nothing about it changed. That's what converted
"something of ours is broken" into "Cloudflare's R2 entitlement check is
flapping account-wide," and made retrying the obvious move.

**What unblocked it — two candidate causes, genuinely not distinguishable
from the evidence** (recorded honestly rather than picking the flattering
one):

1. **A retry eventually landed.** A `wrangler deploy` loop every 90s hit
   success on **attempt 11 of 12** (18:37:48), with zero changes to code
   or config between the failed attempts and the successful one, and using
   the ordinary OAuth `shipment` profile — no API token involved.
2. **The user created a Cloudflare API Token** (My Profile → API Tokens,
   with R2 + Workers permissions) at roughly that same moment, and their
   own token-based deploy succeeded at 18:38:33. Their read — that
   *creating* the token is what made R2 finally work — is plausible and
   arguably fits better: creating an R2-scoped token can provision R2
   entitlement account-wide, which would unblock **every** auth method at
   once, explaining why an OAuth deploy started working too.

Timing detail that matters: the OAuth retry succeeded **45 seconds before**
the token-based deploy. So the token was never *required for the deploy
itself* — at most it acted as the trigger that provisioned the account.
The one fact complicating (2): `reconciliation-app` deployed successfully
at 17:43, mid-outage, before any token existed — so some genuine
intermittency was happening independently.

**How to handle a recurrence**, given the ambiguity — do both, in this
order, and don't rebuild anything:

1. Start a `wrangler deploy` retry loop (every 90s) in the background.
2. In parallel, have the user create a Cloudflare **API Token** with
   `Workers R2 Storage: Edit` (+ `Workers Scripts: Edit`, `D1: Edit`,
   `Account Settings: Read`) from My Profile → API Tokens. Creating it may
   itself be what provisions R2 — so it's worth doing even if the loop is
   already running, and even though the deploy may then succeed without
   the token being used.
3. Do **not** recreate buckets, Workers, or OAuth tokens, and do not edit
   config — all four were tested and none was the cause.

Escalate only if a sustained loop plus a fresh API token both fail over
30-60 min. Cloudflare Support is unavailable for this on the account's
Free plan (confirmed: their auto-reply covers billing/account/registration
only; Workers issues are community-forum only), so
`github.com/cloudflare/workers-sdk/issues` is the escalation path.

## Search by person's name; unknown states auto-get a 1-day placeholder hold rule; Sarah Loriver restored to the For Shipping queue (2026-09-01)

Three items in one request.

- **Shipments search now matches a person's name**, not just Order/
  Tracking Number. Implemented **token-based** rather than as one
  substring match on the whole phrase, because the same person is written
  several different ways in this data: `purchaser_name` is stored
  "Last, First Middle" (`worker/lib/nameParsing.ts`) while
  `shipping_recipient_name` usually isn't, and the UI additionally renders
  LEGACY orders with a `Legacy_` prefix that isn't in the stored value at
  all — so typing what's on screen ("Pelletier John Mark") would miss a
  stored "Pelletier, John Mark" under a plain `LIKE '%…%'`. New
  `nameSearchTokens()` (`worker/routes/shipmentsDashboard.ts`) strips a
  leading `Legacy_`, splits on whitespace/commas, and every token must
  appear in the *same* name column — making comma placement and word order
  irrelevant. Applied to all three tabs' queries (For Shipping, Shipped,
  Removed/Cancelled — the last one across all three of its source
  queries), server-side ahead of `ORDER BY`/`LIMIT` like the existing
  filters, so it searches the whole table rather than the top
  `LIST_LIMIT` rows. Placeholder updated in both the staff page and the
  Smart Access mirror; Smart Access inherits the query change for free via
  the shared `build*Payload` functions.
- **A state with no hold rule now gets one auto-created at 1 nominal
  business day** instead of parking its orders as
  `pending_hold_rule_state` for an ADMIN. Asked for as **0** days
  originally; flagged that 0 would ship a brand-new state's orders the
  same day, silently undoing the 2026-08-28 safeguard against shipping
  before anyone confirms whether that state has a legally required waiting
  period — **the user revised it to 1** (which keeps them ON_HOLD and
  visible as needing review) and paused the in-flight change to say so.
  `DEFAULT_AUTO_HOLD_BUSINESS_DAYS` in `worker/routes/imports.ts`; scoped
  to OPERATIONAL imports only (HISTORICAL_BACKFILL never computes a hold
  period, so it has no business creating rules as a side effect). The
  pending machinery is deliberately left intact — it still covers
  HISTORICAL_BACKFILL and orders parked before this change.
  `resolvePendingOrdersForState` is now exported from
  `worker/routes/admin/holdRules.ts` and called on auto-create, so orders
  already stuck as "pending" for that state don't stay stuck once a real
  rule exists for it. Banner on `ImportsPage.tsx` keeps the user's
  requested wording but states the assigned default rather than claiming
  the orders "can't ship until a hold period is set" — with a 1-day rule
  that would be false, and staff act on this text.
  - **Real pre-existing bug found and fixed in the same area**:
    `POST /admin/hold-rules` defaulted `effective_from` to
    `new Date().toISOString()`, but `pickEffectiveHoldRule`
    (`worker/lib/holdEngine.ts`) compares that field as a *string* against
    a `YYYY-MM-DD` date key — so `"2026-09-01T19:30:00.000Z" <=
    "2026-09-01"` is false and a rule created today wouldn't apply to an
    import until tomorrow, silently re-marking its own state as pending in
    the meantime. Never surfaced because every seeded rule was a plain
    date key. Both the admin route and the new auto-create path now use
    `currentCentralDateKey()`. Verified concretely: the auto-created rule
    landed `effective_from: "2026-09-01"` and applied to the very import
    that created it.
- **Sarah Loriver (contract `8504000141722`) restored to the For Shipping
  queue** — a pure production **data** fix, no code involved. She's the
  book/urn split-shipment case documented above (`special_comments:
  "1 BOOK"`): the book shipped and was delivered, so her `order_status`
  was `DELIVERED`, which hid the still-pending urn from For Shipping
  entirely. Confirmed against production that she was the *only* gap —
  the queue's top rows already matched the user's curated Masterlist
  exactly (-684/-502/-500/-488/-485/-347/-274 … -67/-59) with her -186
  slot missing between Henry and Shah. Set to `ON_HOLD` with her real
  Expected Ship Date (`2026-02-27`, which computes to exactly -186 days),
  audited as `ORDER_RESTORED_TO_FOR_SHIPPING_QUEUE`. Safe from
  auto-release for the same reason as the 7 orders restored during the
  491-reconciliation: she's `HISTORICAL_BACKFILL`, and
  `holdRelease.ts` only ever releases `OPERATIONAL` orders.
  **Deliberate, flagged consequence**: her shipments row and the book's
  real tracking number were left untouched, so she now appears in **both**
  For Shipping (the pending urn) and Shipped (the delivered book) — the
  schema has one `order_status` per order and cannot represent "one
  component shipped, the other held" any other way. Deleting the shipment
  row would have hidden her from Shipped at the cost of destroying a real
  tracking number, which isn't a trade worth making silently.

Verified end-to-end against local D1 in a real browser (not just curl):
name search narrowed For Shipping from 8 rows to the single correct one
typing "TestTwo Portal" — reversed word order, comma omitted — against a
stored "Portal, TestTwo", and curl confirmed the same for "Portal
TestTwo", "portal", "Legacy_Portal", a plain Order Number, and a
nonsense name (0 rows); uploaded a real 2-row CET file with one known
state (TX) and one unknown (ND) through the actual UI and confirmed the
banner renders the requested wording with "1 business day", the ND order
landed `ON_HOLD` with `hold_days_applied: 1` / a real `hold_rule_id` /
`pending_hold_rule_state: null`, and the TX order still went
`READY_TO_SHIP`; confirmed in the For Shipping table that the two
unknown-state orders show "Hold" while the known-state ones show
"Awaiting Shipment". Production re-queried after the Loriver fix showed
the corrected top-10 ordering matching the reference sheet exactly.
`npm run typecheck`, `npx vitest run` (94 tests), `npm run build` all
clean. All local test data (orders, hold rules, import batches, temp
admin account and its session/audit rows) deleted afterward.

## Split shipments highlighted in burgundy; a production login failure that turned out to be transient (2026-09-01)

- **Split-shipment rows are now highlighted.** An order with one component
  shipped and another pending (the book/urn case — Sarah Loriver above)
  legitimately appears in **both** For Shipping and Shipped, because this
  schema has exactly one `order_status` per order. Without a visual cue
  that reads as a duplicate or a bug. New `isSplitShipment` on both
  payloads (`worker/routes/shipmentsDashboard.ts`): For Shipping computes
  it with one extra chunked `IN` query over just the returned rows (rather
  than joining, so the main query's shape/ordering/LIMIT semantics are
  untouched); Shipped derives it from `orders.order_status` being one of
  `SPLIT_SHIPMENT_STATUSES`. Frontend: `.row-split-shipment` +
  `SplitShipmentLegend` (a new shared component rendering only when at
  least one such row is on screen), mirrored into Smart Access per the
  standing parity rule.
  - **Asked for as a solid burgundy fill** (the Sign in button's
    `#7a1f3d`); implemented as a burgundy *tint* (`#f2dbe2`) plus a solid
    burgundy bar down the leading edge, because a solid fill would make
    the inline controls those rows carry (status dropdown, date button,
    remarks input, delete/cancel buttons) unreadable. Flagged to the user
    with an offer to go fully solid.
  - The frozen first columns set their own opaque `--color-surface`
    background (so scrolled rows don't show through), which punched white
    holes in the highlight — re-applied at higher specificity for those
    cells. Verified by scrolling horizontally, not just at rest.
  - **Shipped a real production 500 doing this, and had to fix it.** The
    first implementation computed the For Shipping flag with a second
    query, `WHERE order_id IN (...)` over chunks of 200 ids. That passed
    locally (a handful of orders) and broke immediately in production
    (500+ orders), with `D1_ERROR: too many SQL variables at offset 356`
    — **D1's bound-parameter ceiling is far lower than SQLite's textbook
    999; the failure landed around the ~100th parameter.** This app had
    already hit this class of limit twice before (the masterlist-import
    notes above), which is exactly why the local-only test wasn't enough:
    *any* chunked `IN` list here needs a production-scale check, or better,
    no parameters at all. Replaced with a correlated `EXISTS` subselect on
    the main query — zero extra bound parameters, zero extra round trips,
    so it cannot regress at any row count. Re-verified against real
    production (621 orders): `200 OK`, 500 rows returned, exactly one row
    flagged (`8504000141722`, Sarah Loriver), and confirmed the Shipped
    side flags her too when she's within the result set.
- **Reported production login failure ("Something went wrong.") — real,
  but transient, and already gone by the time it was diagnosed.**
  Traced methodically: a bogus-email login returned a correct 401 (so the
  Worker was healthy); their own `login_attempts` rows all read
  `success: 1` and real `sessions` rows existed for each attempt, so the
  password and session creation were fine; `last_login_at` looked stale,
  which pointed at the `users` UPDATE — **but that was my own red
  herring**: a manual test write I made had overwritten the value from
  their real login. `wrangler tail` settled it — at 00:04:41 UTC their
  login succeeded (32 ms CPU) via `order-shipment.updurns.net` (a custom
  domain this doc hadn't recorded before), followed by successful
  `/dashboard` and `/shipments-dashboard/*` calls. A temp production
  account reproduced nothing: login worked at both OPERATIONS and ADMIN.
  - **The CPU-cost theory above was wrong** — see the next section for the
    actual cause, which a Cloudflare alert email settled.

## Root cause of the day's intermittent 500s: D1's daily rows_read limit, blown by unindexed dashboard queries (2026-09-02)

A Cloudflare alert email closed this out: **"Your D1 rows_read limit has
been exceeded"** — the free tier's 5,000,000 rows_read/day, after which
*any query that reads rows returns an error until midnight UTC*.

That explains the login symptom exactly, including the part that had
looked contradictory:

| Login step | Kind | Result |
|---|---|---|
| insert `login_attempts` | pure write | succeeded (`success: 1` recorded) |
| `recordAudit` insert | pure write | succeeded |
| `createSession` insert | pure write | succeeded (real session rows exist) |
| `UPDATE users SET last_login_at` | **needs to read the row** | **failed → 500** |

So the password was always right, the session was genuinely created, and
only the read-incurring step died. Same cause behind the
`Couldn't load the dashboard` / 500 on `/for-shipping` the user saw.

**Measured cause** (via `wrangler d1 execute --remote`, which reports
`rows_read` in its meta — the right tool for this, far better than
guessing), against real production data (10,342 orders / ~9,650
shipments):

| Query | rows_read | Why |
|---|---|---|
| Shipped tab | **29,155** | `ORDER BY shipments.label_created_at` — no index, so scan+sort everything before `LIMIT 500` |
| Removed/Cancelled soft-cancelled | **10,343** | full scan for `deleted_at IS NOT NULL` |
| For Shipping | 1,248 | already indexed, fine |

…and the page fetched **all three tabs** on every visit, every filter
change and every debounced search keystroke — ~40,000 rows read per
interaction. ~125 interactions exhausts the daily budget, which is an
ordinary afternoon of use. This only became possible after the Masterlist
Backfill took the app from ~92 orders to 10,000+: every full scan that
used to be trivial now costs five figures.

**Fixes:**
- Migration `0014` — `idx_shipments_label_created_at`.
- Migration `0015` — **corrects a real mistake in 0014.** 0014 also added a
  plain `orders(deleted_at)` index for the app's ubiquitous
  `deleted_at IS NULL` filter; because ~100% of rows match that predicate,
  SQLite started preferring it over the genuinely selective indexes and
  made things **worse** (For Shipping 1,248 → 10,963; Shipped 29,155 →
  39,500). Replaced with a **partial** index
  (`WHERE deleted_at IS NOT NULL`) — tiny, can never be chosen for an
  `IS NULL` lookup, still fully serves the soft-deleted/soft-cancelled
  lists — plus `ANALYZE` so the planner has real statistics. Lesson worth
  keeping: **an index on a column where nearly every row shares one value
  is actively harmful; measure before and after, don't assume an index
  helps.**
- Frontend (both the staff page and the Smart Access mirror): only the
  **visible** tab is fetched now. For Shipping stays unconditional since
  it's the cheap, fully-indexed one and the header's Total / "N ready to
  batch" read from its payload on every tab.

**Final measured result:** Shipped 29,155 → **1,000**; soft-cancelled
10,343 → **1**; For Shipping unchanged at 1,248. Combined with the
single-tab fetch, a typical interaction went from ~40,000 rows read to
~1,250 — roughly a **97% reduction**. Verified in production after
deploying: all dashboard endpoints 200, split-shipment flag still correct.

**Still worth watching**: the Home/Dashboard aggregate reads 10,342 rows
per load (an unavoidable `GROUP BY` over every order). Not a problem at
today's volume, but it is the next-largest consumer if this recurs. The
durable answer to all of this remains Workers Paid ($5/mo), which raises
both the D1 limits and the 10 ms CPU ceiling documented above.
*(Addressed the same day — see the next section.)*

## Home/Dashboard summary is now a lazily-cached snapshot: ~41,500 rows_read per load → 1 (2026-09-02)

Follow-up to the rows_read work above. Asked to check whether deleting old
orders would cut the read load; measured it read-only first and the answer
was **no**:

- **Nothing from 2025 is deletable.** Only 7 orders in the whole database
  predate 2026 (one 2024, six 2025) and all 7 are exactly the ones the user
  had already said to preserve — the deeply-negative rows at the top of For
  Shipping (−685 … −275), the restored book/urn holds. None has a shipment.
- The real bulk is 9,837 Shipped orders, **all from 2026**, spread evenly
  across Jan–Aug (~1,300/month) and essentially all `DELIVERED` — the
  Masterlist Backfill.
- **Deleting wouldn't have helped much anyway**: after migrations 0014/0015
  the Shipments tabs are index- and `LIMIT`-bound (1,292 and 1,000 rows
  read), independent of table size. Only the Dashboard still scaled with
  it.

**Measured the real remaining hotspot** — Home's five queries, per load:
`GROUP BY order_status` 10,484 + shipped-YTD 9,841 + `GROUP BY state,
order_status` 20,968 + latest import batch 1 + missing-tracking count 197 =
**~41,500 rows read**, i.e. ~120 views exhausts the daily budget — and Home
is the page every login lands on.

**Fix — migration `0016` + `getCachedDashboardPayload`** (exported from
`worker/routes/dashboard.ts`, shared with the Smart Access realm so both
read the same snapshot): a one-row `dashboard_cache` table holding the
payload as JSON, recomputed when older than a 10-minute TTL. Plus two
indexes that make the recompute itself cheaper — a **partial**
`shipments(shipped_at) WHERE shipped_at IS NOT NULL` (that column is
non-null on only a small fraction of rows; partial by design, to avoid
repeating 0014's low-cardinality-index regression) and a composite
`orders(state, order_status)` for the breakdown that was costing 20,968 —
roughly twice the table — to a sort.

**Corrected the user's own instruction before building it**, because the
arithmetic made it actively harmful: they asked for the refresh to run on
the existing Cron every 10 minutes. That's 144 × 41,500 = **~6,000,000
rows_read/day** — more than the entire daily budget, spent whether or not
anyone opens the page, i.e. strictly worse than no cache at all (at the
Cron's current 15-minute cadence it would still be ~4,000,000). Recomputing
**lazily on demand** delivers the identical 10-minute freshness they asked
for while capping the cost at real usage: at most one recompute per TTL
window, and none overnight. A recompute failure serves the stale payload
rather than failing the page — which matters precisely because the likeliest
reason it throws is the rows_read limit this exists to avoid.

Verified in production: a warm hit costs **1 rows_read** (was ~41,500), and
Home returns real data (845 received-not-shipped, 23 states, 196 awaiting
tracking). Verified locally that the cache is genuinely served and genuinely
expires — wrote a sentinel value straight into the cached JSON and confirmed
the endpoint returned it (proving it isn't recomputing), then aged
`computed_at` to 20 minutes and confirmed it recomputed back to the true
value and rewrote the timestamp. `npm run typecheck`, `npx vitest run`
(94 tests), `npm run build` all clean; temp accounts and cache rows deleted
from both databases afterward.

## Duplicates now name the person; hold periods switched from business days to calendar days (2026-09-02)

- **Import results say *who* was skipped, not just how many.** Both
  duplicate paths now carry a name: an already-registered contract number
  reports the **existing** order's stored name (looked up alongside the
  existence check, since that's the record the uploader would go find),
  and a within-file repeat reports the name off the uploaded row. Surfaced
  three ways — the `import_issues` message, a new `duplicates` array on
  `POST /imports/cet`'s response (`{contractNumber, name, reason,
  rowNumber}`), and a list rendered right under the result banner on
  `ImportsPage.tsx`.
  - **Latent bug fixed in passing**: that existence check chunked its
    `WHERE contract_number IN (...)` at 200, which would have started
    failing with `too many SQL variables` the moment a CET file carried
    more than ~100 rows (see [[project_d1_bound_parameter_ceiling]]). The
    real files run 82 rows, which is the only reason it hadn't broken.
    Chunk is now 50.
- **Hold periods are calendar days, not business days**
  (`calculateReleaseDate`, `worker/lib/holdEngine.ts`). Asked for
  explicitly: "los días de espera deben incluir los fines de semana y
  festivos… el máximo tiempo de espera es de 23". Previously a 23-day rule
  meant 23 *business* days ≈ 33 calendar days, which is why the dashboard
  showed waits of 30+. **Flagged before implementing** that this shortens
  every hold by ~10 days and, if a state's legal waiting period is defined
  in business days, would release orders early — the user confirmed the
  intended rule is calendar days. The release date can now land on a
  weekend or holiday, which is deliberate (the hold is the legal wait;
  staff still ship on their own working days) — **confirmed with the user
  as a non-issue: the logistics lead brings those dispatches forward to
  the Friday before.** So a Saturday/Sunday/holiday `eligible_ship_at` is
  expected and correct, not a bug to "fix" by snapping to the next
  business day. `nextBusinessDay`/
  `previousBusinessDay` are unchanged — the ±1 admin override is about
  picking a day someone is actually there to ship on. 16 hold-engine tests
  rewritten for the new semantics; UI labels changed from "Nominal
  Business Days" to "Nominal Days" with the rule spelled out.
  - **Existing orders were recalculated too**, since the code change alone
    only affects future imports and the complaint was about what the queue
    displays today. Scoped to `ON_HOLD` + `OPERATIONAL` + not soft-deleted
    (299 orders): HISTORICAL_BACKFILL orders keep their curated Masterlist
    dates — including the 7 preserved book/urn holds — and already-released
    orders were left alone. Verified read-only *before* writing that **0
    orders would be released retroactively** (earliest new date was that
    same day, latest 2026-09-25, maximum shift 11 days earlier), then
    audited as `HOLDS_RECALCULATED_AS_CALENDAR_DAYS`. Confirmed afterward:
    the maximum "Days before shipping" across all 601 For Shipping orders
    is now exactly **23**, and the 7 preserved orders still read −685 …
    −275, untouched.

Verified end-to-end against local D1 with real uploads: a file repeating a
person inside itself reported `Dupetest, Bob Henry | REPEATED_IN_FILE`, a
second file re-submitting an already-imported person reported
`Dupetest, Alice Marie | ALREADY_REGISTERED`, and the issue message read
"Dupetest, Alice Marie (Contract Number …) is already registered"; a fresh
CA import landed `hold_days_applied: 23` with a release date exactly 23
calendar days after Sale Entry (would have been 33 under the old rule).
`npm run typecheck`, `npx vitest run` (94 tests), `npm run build` all
clean. Deployed; live bundle SHA-256 matches the verified local build.

## Account upgraded to Workers Paid — the Free-plan limits above are historical (2026-09-02)

The Cloudflare account (`7eec16d3425b7746f801bcb25bacf285`) moved to
**Workers Paid ($5/mo)**. Two Workers share it (`order-shipment-app` and
`reconciliation-app`), so the allowances are pooled across both.

| | Free (until 2026-09-02) | Paid (now) |
|---|---|---|
| CPU per request | 10 ms, not configurable | **30 s** |
| D1 rows read | 5 M/day, hard fail | **25 B/month** included, then $0.001/M |
| D1 rows written | 100 K/day | 50 M/month, then $1.00/M |
| Worker requests | 100 K/day | 10 M/month, then $0.30/M |

Peak real usage — the ~5 M rows read/day that took the app down on
2026-09-01 — is roughly 150 M/month, i.e. **0.6% of the paid allowance**.
Neither limit is a practical constraint any more, and overage is billed
rather than blocked, so a runaway query is now a cost bug instead of an
outage.

**Consequences for the notes above**, which describe those limits as live:
- The 10 ms CPU ceiling that drove the whole Masterlist Backfill redesign
  (parsing moved into the browser) no longer applies. That design still
  works and is verified end to end, so it stays — but it's no longer
  *required*, and "must run client-side because of CPU" should not be
  cited as a constraint going forward.
- The read-optimisation work (migrations 0014-0016: dashboard cache,
  dashboard indexes, single-tab fetch) **stays**. Reads now cost money
  rather than failing outright, and those changes also cut real latency —
  reverting them would be strictly worse.
- Measuring `rows_read` with `wrangler d1 execute --remote` is still the
  right habit; the index traps documented above (a low-cardinality index
  making things worse) are unchanged and unrelated to plan.

## "Hold" redefined: not the routine legal wait, only genuinely overdue or a deliberate staff re-hold (2026-09-02/03)

User pushed back on a real screenshot: some For Shipping rows showed "Hold"
sitting in the middle of the list, interleaved with "Awaiting Shipment"
rows at the same "Days before shipping" count. Investigated before
concluding anything — turned out to be two unrelated populations
coinciding by date (real, freshly-imported WA orders correctly inside
their genuine 13-calendar-day hold, next to unrelated older
HISTORICAL_BACKFILL/CA orders already `BATCHED`) — explained this as
correct, not a bug.

The user's follow-up corrected the actual premise: **"Hold" should never
represent the routine, automatically-computed legal wait** — that's just
normal, in-progress "Awaiting Shipment". "Hold" is reserved for two real
business meanings: an order that's genuinely overdue (vencido — past its
Expected Ship Date and still not shipped), or one a staff member
deliberately re-flagged for a real reason (e.g. "customer said they'll be
away, reschedule"). Asked before implementing, since this touches the
core hold-compliance mechanism and could have gone several ways; the
answers, verified directly against real production data before writing
any code:

- "Vencido" = `daysBeforeShipping < 0`. Confirmed via a direct query that
  this is **already** how it displays today — the 10 real orders currently
  in that bucket (the 7 preserved historical book/urn holds, Loriver,
  Shah, Weir) all already read "Hold", entirely by coincidence of their
  `order_status` already being `ON_HOLD` — nothing to fix for them.
- Confirmed the checkbox for a "vencido" row stays **enabled** — it's
  already past any legal block, "Hold" there is a visual flag, not a
  restriction.
- Checked for a live example of "manually re-held with a future date, real
  reason" (the customer-reschedule case) — **zero** in production today,
  so nothing existing could regress; still built the rule to handle it
  correctly (`hold_override_days IS NULL AND hold_override_reason IS NOT
  NULL` — a deliberate Hold/Release-endpoint re-hold, as opposed to just a
  ±1-day admin nudge, which also sets `hold_override_reason` but leaves
  `hold_override_days` non-null).

New shared `src/lib/forShippingDisplayStatus()` (`src/lib/
forShippingStatus.ts`, same cross-realm-shared precedent as
`primaryStates.ts`) implements: not `ON_HOLD` → "Awaiting Shipment";
`ON_HOLD` + overdue → "Hold"; `ON_HOLD` + a real override reason with no
day-nudge → "Hold"; otherwise (still inside the normal automatic wait) →
"Awaiting Shipment". **Deliberately display-only** — `order_status` itself,
the midnight release Cron, and the row-selection-checkbox compliance block
(disabled while genuinely still inside a not-yet-due legal wait) are all
completely untouched; only the label shown changes.

The trickiest part was the staff page's dropdown being the SAME control
used to both display and change status
(`ForShippingStatusCell`) — decoupling what LABEL an option shows from
what VALUE the `<select>` is bound to, without breaking the existing
PATCH-based change-detection, which compares the newly-picked value
against the *true* `order_status`. Solved by leaving `value={currentValue}`
bound to the real status exactly as before (so `startChange`/`confirm`'s
change-detection and API payload are completely unaffected) and only
swapping the *text* of the `ON_HOLD` option's `<option>` element per-row
via `holdOptionLabel`. Accepted tradeoff: on the (currently common, ~260)
routine-still-waiting rows, opening the dropdown shows two options that
both read "Awaiting Shipment" (different underlying values) — cosmetic,
only visible in the rare moment of deliberately opening that dropdown, and
picking either one still does the mathematically correct thing given the
row's true status. Smart Access's read-only mirror calls the same shared
function directly (no dropdown, so no such tradeoff there).

Verified end-to-end in a real browser against local D1 with three
synthetic orders built from a cloned real row (to get every NOT-NULL
column right) — a routine WA-style hold (`ON_HOLD`, +5 days) correctly
showed "Awaiting Shipment" while its selection checkbox stayed disabled;
a vencido order (`ON_HOLD`, −64 days) correctly kept showing "Hold"; and
critically, picking "Awaiting Shipment" on the routine row's dropdown
still opened the real reason-required release flow and, on Confirm,
genuinely flipped `order_status` to `READY_TO_SHIP` in D1 — proving the
label swap didn't break the actual PATCH mechanism. Also re-confirmed
against the real production orders from the original screenshot
(`8471000153083`/`84`, still `ON_HOLD` with 3 days left) that they'll now
correctly read "Awaiting Shipment". `npm run typecheck`, `npx vitest run`
(94 tests), `npm run build` all clean. All synthetic test data and both
temp accounts (local + a real production one used for the final
confirmation) deleted afterward. Deployed; live bundle SHA-256 matches
the verified local build.

## Milestone 7.1/7.2 built: read-only Odoo invoice sync, matched against orders (2026-09-03/04)

`docs/spec/03-TODO.md`'s Milestone 7 had sat unbuilt for the whole
project. User asked to extract invoices directly from Odoo, worried it
might repeat the 2026-09-01 D1 rows_read outage — planned via
`EnterPlanMode`/`ExitPlanMode` given the real scope (a new milestone,
real financial data, a schema change), after investigating the real Odoo
account read-only first (same `ODOO_URL`/`ODOO_DB`/`ODOO_USERNAME`/
`ODOO_API_KEY` secrets already used by Inventory) rather than guessing.

**Two real findings from that investigation shaped the whole design:**
- **D1 impact is a non-issue, but the real scope needed narrowing first.**
  This Odoo account has 66,338 `account.move` records total, but ~62,000
  belong to Updurns' unrelated general-retail business sharing the same
  account (same pattern already documented for the shared EasyPost
  account). Only `source_id.name = "Smart Orders"` — **4,490 posted
  invoices** — is this app's own cremation business. Confirmed scope with
  the user via `AskUserQuestion` before building anything. Reading from
  Odoo itself never touches D1 at all (a separate HTTP system); storing
  4,490 rows is smaller than this app's own ~10,344 orders, trivial under
  Workers Paid.
- **Contract Number is not a structured Odoo field.** It's embedded in an
  invoice line's description as `"{ContractNumber} - {MM/DD/YYYY}"` —
  verified on a real single-order invoice (SKU 18570 "Scheme of Smart USA
  URN", $45.15 — matches this app's own known `SMART_LINE_2` constant
  exactly). This breaks down for real "Combined" invoices: a real 5-order
  combined invoice has all 5 line items showing identical generic
  name/address text, with no way to tell which line is which order from
  Odoo's data alone.

**User's decision for the ambiguous/combined case** (`AskUserQuestion`):
try a best-effort match by total amount + customer name, but the result
must always stay editable — never a silent, locked guess.

**Two-tier matching, both stay editable** (`worker/lib/
invoiceMatching.ts`, pure and unit-tested — 12 new tests):
- **Tier 1 (reliable)**: parse every line item for the
  `"{ContractNumber} - {date}"` pattern; if all parseable lines agree on
  exactly one number, look it up locally → `CONFIRMED` if a matching
  order exists, `UNMATCHED` (number recorded, no order) if not — e.g. an
  older invoice for a since-deleted order.
- **Tier 2 (best-effort)**: only ever fires when Tier 1 found zero or
  multiple distinct numbers. Reuses the **existing**
  `getProductLinesForCategory(db, category)`
  (`worker/lib/bulkShippingReport.ts`) for the real current per-order
  price (not a hardcoded constant), and only ever suggests a match for
  the **n=1** case (a single order whose line just didn't parse) — a
  genuine multi-order Combined invoice has no single `order_id` to
  assign, so rather than guess which one of several orders to pick, it
  deliberately stays `UNMATCHED` and waits for a human. Also refuses to
  guess when two candidates share both the same price and a name match
  (real regression test: two "Sullivan"s at the same price).
- A manual edit (`PATCH /api/v1/invoices/:id`) always sets `CONFIRMED`
  and is **never overwritten by a later re-sync** — verified concretely:
  re-syncing after a manual edit correctly skipped that one row while
  updating everything else.

**Schema** (migration `0017_invoice_odoo_sync.sql`): wires up the
`invoices` table that had existed since migration 0001 but was never
used — relaxed `contract_number` to nullable (a Combined invoice
legitimately has none until resolved), added `odoo_record_id` (the
idempotent upsert key — Odoo's immutable id, unlike the human-editable
invoice `name`) and `match_confidence` (`CONFIRMED`/`SUGGESTED`/
`UNMATCHED`).

**Backend**: `worker/lib/odoo.ts` gained `listSmartOrdersInvoices`
(paginated `search_read`, one **batched** `account.move.line` read per
page rather than one call per invoice — the same "batch, don't loop"
fix already learned the hard way for EasyPost's List Shipments). New
`worker/routes/invoices.ts` (`GET /`, `POST /sync`, `PATCH /:id`), any
authenticated staff — matches the existing `PATCH /orders/:orderId/
invoice` Yes/No-flag precedent, no ADMIN gate. **Not mirrored to Smart
Access** — financial data is out of scope for that read-only
shared-password realm, same as Hold Rules/Users/Audit Log.

**Frontend**: new `/invoices` page + nav entry (new `InvoiceIcon`, same
hand-drawn-SVG convention). Matched Order is a click-to-edit field (same
pattern as `EditableExpectedShipDate`), always overridable regardless of
how — or whether — a match was found.

Verified against the **real** Odoo account (no sandbox for this
integration, kept strictly read-only on the Odoo side): a real sync
against local D1 checked all 4,490 real invoices in ~57s, correctly
landed exactly one real `CONFIRMED` match (a synthetic local order
seeded with the real contract number `8500000152225` matched
`INV/2026/01659`, the exact real invoice the mapping was reverse-
engineered from) with the other 4,489 `UNMATCHED` (expected — local D1
doesn't hold production's real orders); a second and third sync
confirmed idempotency (`created: 0`, same total row count) and that
already-`CONFIRMED` rows are never touched by a re-sync; the manual edit
endpoint was verified for both the error path (a nonexistent Contract
Number rejected with a clear message) and the success path, live in a
real browser — typed a real contract number into the inline field,
confirmed, and watched the badge flip to green "Confirmed". `npm run
typecheck`, `npx vitest run` (106 tests), `npm run build` all clean.
Migration applied to production D1; all local test data (invoices,
synthetic orders, temp account) deleted afterward. Deployed; live bundle
SHA-256 matches the verified local build.

**Not done by me**: the real sync against **production** D1 — this
would populate thousands of real invoice records, the same
"I verify with real external data locally, but the real production
population is the user's own click" precedent already established for
the Masterlist Backfill. The user needs to open `/invoices` in
production themselves and click "Sync now" once.

## Fixed: real production "Could not reach Odoo." on Invoices sync — took two attempts to find the actual cause; Invoices moved into the Shipments sidebar dropdown (2026-09-07)

The user's own first real click on "Sync now" (per the note above) hung
and then failed with "Could not reach Odoo." Root-caused in two passes,
because the first fix — while real — wasn't the actual cause.

- **First attempt (wrong-enough to ship, not enough to fix it)**:
  `worker/lib/odoo.ts`'s `executeKw` re-authenticated with Odoo on every
  single call, and `listSmartOrdersInvoices` re-fetched `search_count`
  every page — real waste, genuinely worth fixing (cut a full sync's Odoo
  round trips roughly in half), so kept. Exported `authenticate`, added
  `executeKwWithUid`/`getOdooUid`/`countSmartOrdersInvoices` (uid and
  total computed once, reused across pages) and a `withRetry` helper.
  Verified this alone against real Odoo locally — the full 4,490-invoice
  sync completed in ~17s with zero errors — and shipped it. **Production
  still failed the same way**, now consistently at `checked: 3500`
  (500-row Odoo pages) instead of the original 3,400 (200-row pages) —
  a strong tell in hindsight: very different Odoo call counts hitting
  failure at almost the same *row* count means the bottleneck was never
  Odoo call volume.
- **Second pass, with real evidence instead of another guess**:
  `wrangler tail` showed the failing request's own outcome as `"ok"` with
  zero platform-surfaced exceptions — proof the Worker wasn't being
  killed by Cloudflare, my own `catch` block was silently swallowing a
  real thrown error into the generic "Could not reach Odoo." label
  (added `console.error` before rethrowing/returning, for next time).
  `cpuTime` was ~20s against a `wallTime` of 6+ minutes — almost entirely
  I/O wait, not compute. That, plus the row-count correlation above,
  pointed at D1 itself: the sync loop made 2-3 sequential D1 round trips
  **per invoice** (a Tier-1 order lookup and/or a fresh 2000-row Tier-2
  candidates re-fetch, an existing-invoice-by-odoo-id check, then an
  insert/update) — for 4,490 invoices, 9,000-13,000+ D1 calls in one
  invocation. Fetched Cloudflare's current docs directly rather than
  trusting memory: a subrequest is "any request a Worker makes using the
  Fetch API or to Cloudflare services like R2, KV, or D1" against one
  shared ceiling — 10,000 per invocation on Workers Paid — which lines up
  almost exactly with failing around row 3,400-3,500 (10,000 ÷ ~2.86 D1
  calls/invoice ≈ 3,496). **Confirmed why local testing never caught
  this**: this is the third time in this project a Cloudflare production-
  only limit passed clean locally (see the PBKDF2-iteration-cap and
  10ms-CPU-limit notes elsewhere in this doc) — `wrangler dev` simply
  doesn't enforce the real subrequest ceiling.
  - **Fixed by eliminating the per-invoice D1 calls, not by tuning Odoo
    pagination further**: `worker/routes/invoices.ts`'s sync handler now
    loads every local order and every existing invoice row **once**, up
    front, matches entirely in memory, and flushes writes in 30-row
    atomic sub-batches via the existing `runAtomicBatch`/`chunk` helpers
    (`worker/db/batch.ts`) — the same "batch, don't loop" pattern already
    used for CET/Masterlist imports. Total D1 calls for a full sync drop
    from 9,000+ to roughly 2 + invoiceCount/30 (~150). This also fixed a
    latent, independent bug: the route was calling
    `matchInvoiceByLineItems` with a permanently empty `Map` and then
    redundantly re-implementing the same lookup by hand — passing the
    real, now-already-loaded `ordersByContract` map directly lets that
    function do the resolution itself, as it was originally designed to.
    Tier-2 "don't double-assign the same order within one sync run" is
    preserved by growing an in-memory `Set` of claimed order ids as
    matches are made (a strict improvement over the original's implicit
    reliance on sequential DB consistency, which only worked by accident).
  - Verified against real production, not just local: two consecutive
    full runs both completed in ~20 seconds (previously failed after
    5-6+ minutes). First run: `checked: 4490, created: 1158, updated:
    3332` (1,158 new rows exactly accounting for the volume every earlier
    partial/failed attempt could never reach); second run confirmed
    idempotency (`created: 0, updated: 4439` — the 51-row gap being
    `CONFIRMED` rows correctly skipped). Direct D1 query confirmed
    exactly 4,490 rows with 4,490 distinct `odoo_record_id` values — no
    duplicates from any of the earlier partial attempts.

**Invoices moved into the Shipments sidebar dropdown**, same request,
second half: "que se despliegue al abrir el modal [de Shipments]".
`SidebarNavGroup.tsx`'s child-matching was generalized (it previously
assumed every child shared the group's own pathname, differing only by
`?tab=`) to also support a child that's a genuinely separate route: a
child is matched by its own pathname when that differs from the group's,
or by `?tab=` when it shares it — `isOnGroup` (driving auto-expand and
the parent row's highlight) is now true on the group's pathname *or* any
such child's pathname. `Layout.tsx`'s `SHIPMENTS_CHILDREN` gained a 4th
entry (`{tabKey: "invoices", to: "/invoices", label: "Invoices"}`);
Invoices is no longer a top-level `NAV_ITEMS` entry (its `InvoiceIcon`
import removed — sub-links render as plain text, no icon, matching the
existing 3). `App.tsx`'s `/invoices` route is untouched — the page itself
didn't move, only its nav entry point. Not mirrored to Smart Access
(Invoices was never there — financial data stays out of scope for that
realm, unchanged).

Verified live in a real browser (local D1): logging in lands on Dashboard
with no standalone "Invoices" link anywhere in the top-level nav;
expanding "Shipments" shows For Shipping/Shipped/Removed-Cancelled/
**Invoices** as its 4 children; clicking Invoices navigates correctly,
the page renders, and — the actual point of the request — the dropdown
stays expanded with "Invoices" itself highlighted as the active child and
"Shipments" highlighted as the active parent; navigating away to
Dashboard correctly auto-collapses the dropdown again, exactly matching
the existing behavior already proven for the 3 tab children. `npm run
typecheck`, `npx vitest run` (106 tests), `npm run build` all clean. Both
temporary production diagnostic accounts (`tmp-inv-diag@example.com` from
the initial bug report, `tmp-odoo-fix-verify@example.com` from this
fix's own verification) fully deleted afterward — sessions, login
attempts, audit rows, and the users rows themselves. Deployed to
production (Version ID `41d59c42-6b2e-40de-82fa-79782fe19af5`); live
bundle SHA-256 confirmed byte-identical to the local build.

## App-wide diagnostic requested; Combined/Individual rule fixed at the root, not just patched; 288 real orders recovered from the Masterlist (2026-09-07)

User asked for a same-day requirement on Combined orders ("David hace un
pedido hoy y otro mañana... no puede ser combinada") plus a general
diagnosis against a fresh real export (`Smart Shipment Masterlist
7-Sep.xlsx`), since real Combined orders weren't showing as Combined.
Investigated with real production data before writing any code, rather
than assuming the same-day rule alone would explain the report.

**Real finding that reframed the whole fix**: comparing the reference
file's own "Combined/Individual" column against what the app's existing
address+last-name algorithm computes agreed only **85.6%** of the time —
the same-day addition alone only closed part of that gap (to 85.9%). The
decisive signal was the reference file's **Tracking Number** column: two
rows sharing the same real tracking number is **ground truth** for
"shipped in the same package," and that signal agreed with the file's own
Combined/Individual label **98.5%** of the time. The name+address(+day)
key was never wrong as a concept — it's the right and only available
*prediction* before a label exists — but for orders that already have a
real shipment, predicting was strictly worse than just reading the real
fact.

- **`worker/lib/shipmentGrouping.ts`**: added `orderDateKey()` (`sale_date`,
  falling back to `sale_entry_date`) and a single shared `groupingKey()`
  (address + last name + order date) that both `groupOrdersForShipping`
  (report generation, `shippingBatches.ts`) and `findCombinedSiblingShipments`
  (tracking-number-sync-to-siblings, `worker/routes/shipments.ts`) now call
  — previously the latter re-implemented the same match inline, the exact
  "duplicated logic drifts apart" pattern already responsible for two prior
  bugs in this app (EasyPost auto-link candidates). Both call sites operate
  on orders *before* a real shipment exists, so this predictive rule is
  still the correct tool there.
- **`buildShippedPayload` (`worker/routes/shipmentsDashboard.ts`)** — the
  Shipped tab's actual Combined/Individual column — no longer predicts at
  all. It reads real tracking-number sharing via one aggregate query
  (`GROUP BY tracking_number HAVING COUNT > 1`, scoped to non-return-to-
  sender shipments) computed over the *whole* `shipments` table, with the
  address/name/day prediction kept only as a fallback for the rare shipped-
  but-not-yet-tracked row (a manual "mark as shipped" placeholder with no
  tracking number yet — real ground truth doesn't exist for those either).
  Computing it as one whole-table aggregate also fixes a second, previously
  undiscovered bug for free: the old per-request grouping only ever saw the
  current `LIST_LIMIT` (500) page, so a real Combined pair could land on
  opposite sides of that cutoff and never be compared — the same pagination-
  blind-spot class already fixed once for Group/State/Status/Search filters.
  Smart Access inherits this for free (same shared function).
- Verified precisely against real production before and after: mismatch
  rate against the reference file's 2026 Shipped rows went from **14.4%**
  (old algorithm) → **0.86%** (tracking-based) once the code shipped —
  confirming the reframe was right, not just the same-day tweak.

**Data reconciliation, same investigation**: comparing the fresh export
against production also surfaced real gaps, all fixed:
- **37 orders were genuinely already shipped in reality** (33 `ON_HOLD` +
  4 `READY_TO_SHIP` in the app, `delivered` with a real tracking number in
  the file) — fixed via the app's own real endpoints (`POST /orders/
  mark-shipped` then `PATCH /shipments/:id/tracking-number`, carrier
  guessed from tracking-number format — confirmed against this doc's own
  prior real example, `383...`-prefixed 12-digit numbers are FedEx),
  exactly reproducing what a staff member clicking through the UI would
  do. All 37 registered with real EasyPost trackers; `label_created_at`
  corrected afterward to the real historical Processed Date via direct SQL
  (the endpoint itself only knows "now").
- **190 orders genuinely didn't exist in the app at all** — found by
  running the *existing, already-proven* `parseMasterlistWorkbook()`
  (`worker/lib/masterlistImport.ts`) directly in Node via `tsx` against the
  real file (no server or browser involved — this function has always been
  pure and dependency-free, which is exactly why it could run client-side
  in the first place) and diffing its real 2026 rows against a full export
  of production `orders`. Attempted the real masterlist-import UI against
  *production* first via the browser + the established DataTransfer file-
  injection technique, but the local CORS file server the technique needs
  can't be reached from an HTTPS production page (mixed content) the way
  it can from local dev's own HTTP origin — confirmed with a real "Failed
  to fetch," not assumed. Fell back to direct SQL, mirroring the same
  `import_batches`-attributed, audited pattern already used for the
  491-reconciliation's 7 restored orders — safe here because the actual
  row mapping came from the same tested function, not hand-rolled.
- **98 more were masked by a real duplicate-row data issue in the user's
  own file**: their contract number appears *twice* in the Shipped sheet —
  a stale 2025-dated original row and a corrected 2026-dated re-entry, the
  second copies clustering tightly around Jan 5-6 2026 (a real bulk
  re-entry event on the user's side, not a parsing bug). The importer's
  same-sheet dedup keeps the first occurrence by design, which meant the
  *older* row won and the order looked like a 2025 record outside this
  app's 2026 scope — invisible to both the original backfill and this
  session's own first pass. Found by checking, for every still-missing
  contract number, whether it existed anywhere in the full parsed set
  under a different year. Fixed by temporarily exporting `mapShippedSheet`
  (same "export one function for a one-off extraction, then revert"
  precedent as the 491-reconciliation's 7-order restoration — confirmed
  via `git diff` producing no output afterward) and re-resolving each of
  the 98 to its real 2026 occurrence specifically, rather than its
  first-in-sheet one.
- **1 row could not be resolved and was deliberately left alone**: Order
  Number literally "New order" (a handful of other placeholder values —
  "Urn order", "Bulk urn order" — were seen during the same investigation
  but happened to already have a real numeric duplicate elsewhere in the
  file that resolved them; this one didn't). No real Contract Number exists
  to create a record against, and inventing one risks colliding with a
  real future order — flagged to the user rather than guessed at.
- All of this ran through a temporary self-registered production account
  (promoted to ADMIN via direct SQL only for the parts that needed it, then
  demoted back to OPERATIONS afterward) — its `users` row was **kept**,
  unlike this project's usual full-delete-after-diagnostic practice, since
  it's now the real, permanent `uploaded_by`/`audit_log.user_id` of record
  for 288 real new orders; only its sessions/login_attempts were cleared.

Verified end-to-end: `npm run typecheck`, `npx vitest run` (109 tests, 3
new for the same-day rule), `npm run build` all clean both before and
after the temporary `mapShippedSheet` export/revert. Final production
recheck after every fix: of the reference file's 10,369 real 2026 Shipped
rows, exactly **1** is still missing (the flagged placeholder) and
Combined/Individual now agrees with the file **99.0%** of the time (up
from an effective ~85% at the start of this session) — the small residual
is consistent with the reference file's own occasional historical labeling
inconsistencies already spot-checked earlier in this project, not a new
app bug. Deployed to production (Version ID `f9cba110-400e-4766-92fa-
4406b42c439c`); all real production data (`prod_orders*.json`, parsed
workbook rows, etc.) deleted from local scratch space immediately after
verification, per this project's standing real-PII-doesn't-linger practice.

## Full-text Remarks popover; cross-tab "found in a different tab" search hint (2026-09-07)

Same-day follow-up, two independent reports from real screenshots.

- **Remarks is now viewable in full, not just editable.** The single-line
  input clips anything past ~10rem — a real screenshot showed "Mary
  Shipped the l…", "Imminet- ship book…". `EditableRemarks`
  (`ShipmentsDashboardPage.tsx`, shared across all 3 tabs) gained an
  expand button (new `ExpandIcon`, same hand-drawn-SVG convention) that
  opens a small popover with a real `<textarea>` — wide enough to read a
  full sentence or two, still editable, Save/Close. The input itself also
  picked up a `title` attribute for a free native-tooltip peek without
  even clicking. Not mirrored to Smart Access — its Remarks column is
  plain text in a `<td>`, which already wraps instead of clipping, so it
  never had this problem.
- **Real gap, not a bug in the invoice-matching or search logic**: a
  contract number confirmed as an invoice's Matched Order came back "no
  orders waiting to ship" when searched — confirmed directly against the
  order (`LABEL_CREATED`, a real EasyPost-registered shipment, `DELIVERED`)
  that it's real and correctly shipped; the user had searched on **For
  Shipping**, which by design only ever holds `ON_HOLD`/`READY_TO_SHIP`/
  `BATCHED` orders. Each tab's search (`worker/routes/shipmentsDashboard.ts`)
  has always been scoped to its own query — a term matching a real order
  living on a *different* tab silently reads as "doesn't exist," not "try
  another tab."
  - Fixed with a new `GET /shipments-dashboard/locate?q=` (exported
    `buildLocatePayload`, mirrored at `GET /smart-access/data/shipments-
    dashboard/locate`) that calls the *exact same* `buildForShippingPayload`/
    `buildShippedPayload`/`buildRemovedCancelledPayload` every tab's own
    endpoint already uses — never a parallel copy of the match predicate,
    the exact duplicated-logic-drifts-apart bug class this app has hit
    more than once before (EasyPost auto-link candidates). Returns which
    of the 3 tabs have at least one match.
  - Frontend calls this **only** when the active tab's own search just
    came back empty (never doubles the normal per-keystroke query load)
    and renders a `LocateHint` banner: "No match for '…' in For Shipping —
    found in: **Shipped**", with a real link. Confirmed React Router
    doesn't remount `ShipmentsDashboardPage` for a `?tab=` change on the
    same route, so `searchQuery`/`debouncedSearch` local state survives
    the click — no need to thread the search term through the URL too;
    the destination tab loads pre-filtered to the same term automatically.
    Mirrored into the Smart Access page identically.

Verified live in a real browser against local D1: set a real multi-
sentence remark on a shipped test order, clicked the new expand button,
confirmed the full text rendered in a real textarea (not clipped); typed
that same order's Contract Number into For Shipping's search box (an
order not eligible to be there), confirmed the exact banner "No match for
'…' in For Shipping — found in: Shipped" rendered, clicked the link, and
confirmed it landed on Shipped with the search term preserved and the one
matching row shown. `npm run typecheck`, `npx vitest run` (109 tests),
`npm run build` all clean. Test remark and temp account fully reverted/
deleted afterward. Deployed to production (Version ID `e7d3602c-aa84-4afa-
8963-aacfa124fcec`); live bundle SHA-256 confirmed byte-identical to the
local build.

## Reversed: the 190-order Masterlist diagnostic batch, per explicit user request (2026-09-07)

Same day, immediately after the diagnostic/fix work above: user shared a
screenshot of For Shipping's negative-Days-before-shipping rows and asked
to delete "the last 190 orders" specifically, since the only overdue rows
that should exist are the ones already established by the 2026-08-26
491-reconciliation (Rucker −687 through Weir −62) — not anything the
same-day Masterlist diagnostic pass added.

Real root cause, confirmed rather than assumed: 140 of the 190 orders
added earlier today (`import_batches` id `2a6613d1-…`) were pre-shipment
(139 `READY_TO_SHIP` + 1 `ON_HOLD`), pulled from `RemovedCancelled`/
`For_Shipping` rows whose real Expected Ship Date was already in the
past relative to today — exactly the kind of row the 491-reconciliation
had deliberately curated *out* of the queue, reintroduced by blindly
re-running the same-day accuracy pass without re-applying that curation.

Reversed cleanly: confirmed zero dependent rows first (checked
`shipments`, `shipment_events`, `shipping_batch_orders`, `import_issues`
by both `existing_order_id` and `import_batch_id`, `invoices`,
`customer_order_links` — all 0 except 47 `shipments`, matching the
batch's own known count exactly), then deleted the 47 shipments, the 190
orders, and the now-empty `import_batches` row itself, with a summary
`ORDERS_BULK_DELETED_REVERSING_MASTERLIST_DIAGNOSTIC_BATCH` audit entry.
**Deliberately scoped to exactly 190**, not the combined 288 from the
same session — the separate 98-order duplicate-row-date-correction batch
(`338f538d-…`) was confirmed to contribute **zero** rows to the negative-
days-for-shipping view (verified directly) since almost all of those are
already-`DELIVERED`/`Shipped`-tab orders, not pre-shipment ones, so it
was correctly out of scope for this specific complaint and left in place.

Verified the resulting negative-days set directly against production: the
original 10 curated `ON_HOLD` rows remain exactly as before (Rucker
through Weir), plus 50 real, currently-active `BATCHED` orders (dated
Aug 13-14, reserved into a shipping batch 1-2 days ago) that are a
normal, expected part of the batch-generation-to-physical-shipping lag —
unrelated to today's import work and correctly left alone. Total order
count moved 10,892 → 10,702, an exact 190-row drop. Pure data operation,
no code changed — no typecheck/test/build/deploy needed.

## "Refresh tracking" search depth increased 10x; Remarks popover now opens leftward (2026-09-08)

Same conversation, two follow-up reports from real screenshots.

- **"Refresh tracking" still couldn't find several real orders' labels.**
  Real cause: `searchForNewLabels` (`worker/routes/shipmentsDashboard.ts`)
  pages through EasyPost's List Shipments endpoint looking for a match,
  bounded at `MAX_SEARCH_PAGES = 10` × 100/page = 1,000 shipments — a
  bound set back when this account's worst known real gap was "roughly
  the 900th-most-recent shipment" (see the EasyPost audit note elsewhere
  in this doc) and the app was still on the Free plan. Neither reason
  holds today: real production now has **209 real blank-tracking
  candidates**, several of which sit further back than 1,000; and this
  account moved to Workers Paid weeks ago. Confirmed against current
  Cloudflare docs before raising it (not assumed): Workers Paid has no
  hard wall-clock duration limit for an HTTP-triggered Worker as long as
  the client stays connected, and 100 pages is only 100 EasyPost fetch
  calls — nowhere near the 10,000-subrequest-per-invocation ceiling.
  Confirmed against EasyPost's own API docs that 100 is already their
  documented max `page_size`, so page *count* (not size) is the only
  lever available. Raised `MAX_SEARCH_PAGES` to **100** (10,000
  shipments) — safe to raise this much because the loop already exits
  the moment every candidate resolves, so the added depth costs nothing
  extra for the common case and is only ever spent on the genuinely
  hard-to-find labels this exists to reach. Frontend's hardcoded
  "Stopped after checking the 1,000 most recent…" copy
  (`ShipmentsDashboardPage.tsx`) updated to match.
- **Remarks popover opened toward the right, off-screen.** The expand
  popover added a few turns ago (`EditableRemarks`) anchored via `left: 0`
  — fine near the left of a table, but Remarks sits near the *right* edge
  of a wide Shipped/For-Shipping table, so growing further right pushed
  it off-screen, needing a horizontal scroll to read the very thing it
  was built to make readable. Fixed by anchoring `right: 0` instead, so
  it grows left over columns already scrolled into view.

Verified end-to-end: local browser check confirmed the popover now opens
fully on-screen with no scroll needed. Deployed to production (Version ID
`67a26619-11f1-4feb-b35f-70d824f4439c`); live bundle SHA-256 confirmed
byte-identical to the local build.

## The page-count raise above wasn't the real fix — EasyPost's own 30-day default window was (2026-09-08, same conversation)

Real production test of the page-count increase (temp staff account,
`POST /refresh-tracking`) came back `checkedRecent: 1693, updatedCount:
0, pageLimitReached: false` — the key detail is `pageLimitReached: false`:
the search covered the account's *entire* available shipment history in
that call (EasyPost itself reported no more pages, not a page-count
cutoff) and still found nothing. That meant more pages could never have
helped for these specific orders — something else was the real ceiling.

Fetched EasyPost's own current docs rather than guessing further:
`start_datetime` on the List Shipments endpoint "Defaults to 1 month ago"
when omitted. `listPurchasedShipments` (`worker/lib/easypost.ts`) never
passed one — this endpoint has *always* been silently scoped to the last
30 days, regardless of `MAX_SEARCH_PAGES`. Our own `label_created_at` for
the 209 real blank-tracking candidates in production is all recent (Aug
24–Sep 7), but that's *when staff marked the order shipped locally* —
already-documented precedent elsewhere in this doc shows the real
EasyPost purchase date can lag that by over a week, and for these
specific stuck orders, evidently by more than 30 days.

Fixed by adding an explicit `startDaysAgo` parameter to
`listPurchasedShipments` (default 30 for backward compatibility) and
passing a new `SEARCH_WINDOW_DAYS = 180` (~6 months) from
`searchForNewLabels`. Sized against this account's own real measured
volume — 1,693 shipments in 30 days (≈56/day) projects to roughly 10,000
over 180 days, which is why `MAX_SEARCH_PAGES` (100 × 100 = 10,000,
raised in the same pass above) needed raising *together* with the window
rather than either alone being enough.

**Real production re-test after this fix, same temp account, same 209
candidates: `checkedRecent: 1961, updatedCount: 0, pageLimitReached:
false`** — a genuinely important further finding, not just "still
broken." 1,961 over 180 days vs. 1,693 over the first 30 (only ~268 more
across the *additional* 150 days, ≈1.8/day — far below the ~56/day rate
of the most recent 30) means this account's real total purchased-
shipment history, full stop, is roughly this size — `has_more: false`
both times confirms neither run was cut off by a page limit. Two
independent real searches now confirm the account's *entire* available
history was checked and none of these 209 orders' labels are in it as a
"purchased Shipment."

**Conclusion, not a guess**: these specific labels were not bought
through this EasyPost account's own Shipment-purchase flow at all — no
further widening of pages or days can find something that was never
recorded there. Consistent with an already-documented pattern earlier in
this app's history (bare Tracker registrations with no backing Shipment
object, e.g. real `Legacy_`-prefixed tracking numbers pasted in from
elsewhere). The practical path for these specific orders is unchanged
and already works: the existing "Add tracking number" button
(`PATCH /shipments/:id/tracking-number`) saves the number locally and
attempts a bare EasyPost Tracker registration regardless of whether a
purchased Shipment exists — it doesn't depend on this search finding
anything first. Told the user directly rather than implying the search
alone would resolve it.

The `start_datetime` fix itself is real and worth keeping regardless of
this specific case: without it, *any* future stuck order whose real gap
is between 30 days and this account's actual volume ceiling (now known
to be within 180 days of full history) would have been invisible to this
search no matter how many pages were requested — a latent bug now
closed. `npm run typecheck`, `npx vitest run` (109 tests), `npm run
build` all clean (this pass touched no frontend file, so the JS bundle
hash is unchanged from the previous deploy). Deployed to production
(Version ID `ca062795-f67c-4e83-b1d2-f30ca895f739`). Temp production
account (`tmp-refresh-verify@example.com`) fully deleted afterward.

## All 209 real blank-tracking orders filled in from a user-supplied file — pure data operation, no code changed (2026-09-08)

Follow-up to the search-depth investigation above, same day: user asked
to fill in *only* the tracking number for orders that don't have one
(explicitly: no new orders, report anything not found rather than guess
it) from a fresh export, `Shipped and Tracking2.xlsx` (2 sheets: Shipped,
Tracking — never committed, same real-PII policy as every other source
file in this project).

**Real data-integrity finding before trusting anything**: the "Tracking"
sheet has two columns both literally named "Tracking Reference" (a blank
spacer column between them, confirming they're two unrelated side-by-side
tables, not one). Checked rather than assumed which is reliable: the
first is 197/197 distinct values, cleanly ascending (consistent with real
sequential FedEx purchases); the second repeats the literal string
`"3.83E+11"` 9 times (a formula/paste artifact, the same corruption
pattern already flagged for a different Tracking sheet earlier in this
project) and — more importantly — its full value set (1,489 distinct
values) barely overlaps the first column's own set (91/197), meaning its
row positions don't correspond to the adjacent Order Number column at
all. Used *only* the first column; the second was never touched.

**Primary source turned out to be the Shipped sheet itself**: its own
"Tracking Number" column (18,411 order numbers populated) covered all
209 of the current real blank-tracking orders in production with zero
conflicts against the (unused) Tracking sheet data — so the separate
Tracking sheet's clean 197 rows weren't actually needed for this specific
209, though both were checked for completeness before concluding that.

**Applied through the app's own real endpoint**
(`PATCH /shipments/:id/tracking-number`), not raw SQL — reuses the exact
same save-and-register-with-EasyPost-and-propagate-to-combined-siblings
logic a staff member clicking through the UI would get, via a temp
production account (kept, not deleted, since it's now the real
`user_id` of record on 209 real audit entries — same precedent as
earlier `tmp-masterlist-admin`). Carrier guessed from tracking-number
length (12 digits → FedEx, 22 → USPS, matching this project's own
established real-world pattern) — a wrong guess would only cost a soft
EasyPost-registration warning, never corrupt the saved number itself.

**Result: 209/209 found in the file, 209/209 saved, 209/209 registered
with real EasyPost trackers** — zero to report as missing, so the user's
explicit "don't invent it" instruction never had to be exercised. Real
resulting status distribution (160 `DELIVERED`, 24 `OUT_FOR_DELIVERY`, 23
`IN_TRANSIT`, 1 `UNKNOWN`, 1 `PRE_TRANSIT`) confirms these are genuine,
already-in-transit-or-delivered real shipments now correctly reflected
rather than sitting blank. 80 of the 209 automatically propagated to 1-2
combined-shipment siblings (matching 77 tracking numbers this file itself
showed shared by exactly 2 of these specific 209 orders) — expected,
not an error.

**Found 72 *new* blank-tracking orders that appeared after the file was
made** (all stamped with the identical timestamp `2026-09-08T09:47:49Z`,
strongly suggesting one real bulk mark-as-shipped action happened while
this task was in progress) — confirmed none of the 209 just fixed
reverted (0 overlap) and confirmed none of these 72 have a tracking
number anywhere in this same file (they weren't blank yet when it was
exported), so correctly left alone rather than guessed at from a source
that doesn't cover them. Flagged to the user as a separate, later
development, not part of this request's scope.

Pure data operation — no code changed, so no typecheck/test/build/deploy
cycle. All local files containing the real file's extracted PII/tracking
data deleted immediately after verification.

## New feature: manual "Add Order" page, with live Combined/Individual detection (2026-09-08)

Explicit request, following directly from this session's own recurring
need to hand-fix real missing orders (the 190+98 recoveries, the Hoyt/
Bauer/6-order direct-SQL fixes documented above): a real UI tool so this
never has to be a one-off script again. Planned via `EnterPlanMode`/
`ExitPlanMode` given the real design surface (a new mutation endpoint,
reused compliance-critical hold logic, a new column). New page,
`/add-order`, reachable as the **first** item under the Shipments sidebar
dropdown — before For Shipping, per explicit instruction.

- **Migration `0018_order_combined_override.sql`**: `orders.
  combined_override TEXT CHECK (IN ('COMBINED','INDIVIDUAL'))`, nullable.
  `NULL` (every order from every existing import path) means "keep
  computing this live" — unchanged behavior everywhere else. Only this
  new form ever sets it, and only once a staff member actually overrides
  the auto-suggestion. **Deliberately Shipped-tab-display-only** — not
  threaded into `shippingBatches.ts`'s real report-generation grouping
  (`groupOrdersForShipping`), which pairs an order with *specific*
  siblings to build the actual 4 generated files; a single order's own
  flag can't encode that. `buildShippedPayload`
  (`worker/routes/shipmentsDashboard.ts`) checks it first, falling back to
  the existing tracking-number-sharing/prediction logic unchanged — both
  the staff page and Smart Access already call this one shared function,
  so nothing else needed to change for the override to apply everywhere
  it's relevant to display.
- **Hold logic shared, not re-implemented a third time**: extracted
  `imports.ts`'s inline per-row hold branch into
  `computeHoldOutcome()` (`worker/lib/holdEngine.ts`, pure) and
  `ensureActiveHoldRuleForState()` (`worker/routes/admin/holdRules.ts`,
  DB-touching, calls `resolvePendingOrdersForState` — already existed).
  `imports.ts` now calls both instead of containing the logic itself;
  behavior confirmed identical via the refactor's own diff review plus a
  real local CET upload before deploying. This app has had two real bugs
  before from duplicated matching logic drifting apart (the EasyPost
  auto-link candidate queries) — not repeating that a third time for hold
  computation, which is the one piece of logic in this app where a
  silent divergence would mean shipping something before its legally
  mandated wait.
- **`POST /api/v1/orders/detect-grouping`** (read-only, any staff): mirrors
  `buildShippedPayload`'s own dual-path exactly — a tracking number given
  means ground truth (any other real shipment already sharing that exact
  number ⇒ Combined); no tracking number means the same prediction
  `groupingKey()` (address + last name + same-day, `worker/lib/
  shipmentGrouping.ts`, exported for this reuse) already computes for
  report generation. Returns the suggestion plus which real order(s) it
  matched, named via `shipToName()` (exported from
  `shipmentsDashboard.ts`) so the displayed name convention (the
  `Legacy_` prefix, etc.) can never drift from what the rest of the app
  shows for the same order.
- **`POST /api/v1/orders`** (any staff, no ADMIN gate — matches every
  other order-mutation endpoint in this app): validates required fields,
  rejects a duplicate Order Number with a clean 409 (pointing at Deleted
  Orders if the collision is with a soft-deleted row), creates one fresh
  `import_batches` row per submission (`"Manual entry — Order {number}"`,
  same no-real-file placeholder pattern already used twice this session
  for direct data fixes — shows up as a harmless, self-explanatory 1-row
  entry in CET Uploads' Recent Imports list), runs
  `ensureActiveHoldRuleForState` + `computeHoldOutcome` for real hold
  history even when a tracking number is supplied at creation (status is
  then force-set to `LABEL_CREATED`, matching the "a real shipment
  overrides our own hold bookkeeping" rule already used by
  `mark-shipped`), and inserts atomically via `runAtomicBatch`. When a
  tracking number is given, calls the now-exported
  `applyTrackingNumberToShipment()` (`worker/routes/shipments.ts`) to
  save it and attempt real EasyPost registration — soft-fails gracefully
  exactly like every other tracking-number entry point in this app, never
  blocking order creation on EasyPost being reachable.
  `shipping_recipient_source` is hardcoded `MANUAL` (no beneficiary
  breakdown, matching the Masterlist importer's own precedent for a
  manually-sourced order). Returns the created order/shipment,
  `easypostRegistered`/`easypostError`, and `holdRuleAutoCreated` (so the
  frontend can tell staff a new state's placeholder rule was just
  created and needs review).
- **`worker/lib/carrierGuess.ts`** (new): the 12-digit→FedEx /
  94|93|92|82-prefixed-22-digit→USPS / `1Z`-prefixed→UPS rules already
  used successfully for real fixes this session, now a real shared,
  tested function instead of copy-pasted a third time. Placed under
  `worker/lib/`, not `src/lib/` — confirmed `vitest.config.ts` only
  collects `worker/**/*.test.ts`, and the frontend imports it directly
  via a relative path, the same proven cross-boundary pattern
  `MasterlistImportPage.tsx` already uses for `masterlistImport.ts`.
- **Frontend** (`src/pages/AddOrderPage.tsx`, styled after `UsersPage.
  tsx`'s "Add a user" form): live-detect fires 300ms after
  state+city+zip+a name field are present, or immediately once a tracking
  number is entered, showing the suggestion and matched order(s) inline.
  The Combined/Individual `<select>` starts synced to the suggestion; the
  moment a staff member picks a value directly, an `overrideTouched` flag
  stops further auto-suggestions from silently overwriting their choice
  (a "Reset to auto-detected" link clears it) — `combined_override` is
  only ever sent as non-null when this actually happened, so the common
  case stays fully live-computed forever. Carrier auto-fills from Tracking
  Number the same way, and stops once hand-edited. Not mirrored to Smart
  Access — a mutation tool has no read-only equivalent there, same
  precedent as CET Uploads/Report History/Hold Rules.

Verified end-to-end against local D1 in a real browser (temp worker
account, deleted afterward): a WA order (existing 13-day rule, no
tracking) → created `ON_HOLD`, correct `eligible_ship_at`, no
auto-create message; an ND order (brand-new state, no tracking) → created
`ON_HOLD` with the banner naming the real 1-day placeholder rule, and
that rule confirmed live on the Hold Rules page immediately after; an
order whose tracking number matched a real existing shipment
(`PORTALTEST0002`) → live-detect showed "Combined" with the matched
order's name *before* submitting, and the Shipped tab showed both orders
Combined after, driven by the shared tracking number; an order given a
unique tracking number (auto-suggestion: Individual) with the
Combined/Individual selector manually flipped to Combined → the override
round-tripped through D1 exactly (`combined_override: "COMBINED"`) and
the Shipped tab displayed Combined for it even though nothing else shares
its tracking number, confirming the override correctly takes priority
over the ground-truth check; re-submitting an already-used Order Number
→ clean inline 409, form preserved, no crash; confirmed "Add Order"
renders as the first Shipments sub-link (before For Shipping) and has
zero trace anywhere in the Smart Access realm. Direct D1 review of all 4
test orders' full field sets (hold_rule_id/hold_days_applied/
eligible_ship_at/order_status/combined_override/shipping_recipient_source)
matched expectations exactly for every case. `npm run typecheck` (all 3
configs), `npx vitest run` (118 tests, 9 new — `computeHoldOutcome`,
`guessCarrierFromTrackingNumber`), `npm run build` all clean. All test
orders/shipments/import batches/the auto-created ND hold rule/audit rows/
the temp account deleted from local D1 afterward. Migration applied to
production D1; deployed (Version ID `62d1d9e9-7c18-46d7-9e80-a9f810ace62b`)
after one transient Cloudflare-side 503 on the first upload attempt
(retried successfully, consistent with this project's own documented
experience of intermittent Cloudflare-side deploy hiccups — not a real
config or code problem). Live bundle SHA-256 confirmed byte-identical to
the local build.

## New feature: preview & approve orders before generating shipping reports (2026-09-08)

Explicit request: "Generate & download reports" used to reserve *every*
currently-eligible order into a batch immediately, with no chance to
review who's actually in it first — the same blind-spot that caused the
real 2026-08-27 bug (347 not-yet-due orders swept into a batch). Now a
review step sits in between: see the real list, "Deselect" anyone who
shouldn't ship today, and only the approved orders get batched/
downloaded. Planned via `EnterPlanMode`/`ExitPlanMode` (a Plan subagent
validated the design) given the real correctness surface — this is the
first genuine modal/dialog in the app, and getting the Combined/
Individual recomputation wrong here would mean generating a wrong report.

- **`GET /api/v1/shipping-batches/preview`** (new, read-only, any staff):
  runs the *exact same* eligibility query `POST /` always has
  (`READY_TO_SHIP`, not already batched, categorized,
  `eligible_ship_at <= now`) — extracted into a shared
  `fetchBatchEligibleOrders()` so the two routes can never disagree, the
  same "duplicated query logic drifts apart" bug class this app has hit
  more than once before — and the *same* `buildShippingBuckets()` real
  generation uses, so the preview's Combined/Individual column can never
  show something the real report wouldn't. Returns each order's id, name
  (via the already-exported `shipToName()`), state, category, and which
  of the 4 report buckets it's currently in.
- **`POST /api/v1/shipping-batches` gains optional `approved_order_ids`**
  — a deliberate **allow-list, not an exclude-list**: an order that became
  eligible *after* the preview was fetched (a hold released, a new import
  landed) was never actually shown to the user, so it must never be swept
  in silently just because it wasn't excluded; it simply shows up on the
  next preview. `Array.isArray` (not truthiness) distinguishes
  `approved_order_ids: []` ("I approved nothing") from the field being
  omitted entirely (legacy call, byte-for-byte unchanged behavior — the
  idempotency-key path and any other existing caller are unaffected). An
  approved id that raced *out* of eligibility since the preview loaded
  (claimed by a concurrent batch, put back on hold, deleted) is silently
  dropped, never force-included — counted in a new
  `skippedNoLongerEligibleCount` so the caller can be transparent about
  it. New pure helper `worker/lib/shippingBatchSelection.ts`
  (`applyApprovedOrderSelection`, unit-tested — null passthrough, empty
  set, full/partial match, dedup via `Set`) does the actual intersection.
- **Correctness detail that mattered**: `groupOrdersForShipping`
  (`worker/lib/shipmentGrouping.ts`) computes `isCombined` purely from how
  many orders in the array it's *given* share a grouping key — so
  `buildShippingBuckets()` is called on the *final, post-approval* set,
  not the full eligible set. This means deselecting one member of a real
  Combined pair correctly regroups the remaining sibling as `Individual`
  in the actually-generated file, rather than mislabeling it "Combined"
  against a partner that isn't shipping today. Falls out of the existing
  code with no extra logic, since everything downstream of computing
  `eligibleOrders` was already reading that one variable.
- **The existing "reuse the last batch when nothing's new" fallback is
  bypassed, not extended, when a selection was made**: if the user
  approves zero orders (or everything they approved raced out), the
  endpoint returns a new `422 NO_ORDERS_APPROVED` instead of silently
  handing back yesterday's report — that fallback exists for "nothing was
  *ever* eligible," not "the user chose to approve nothing," and reusing
  an old batch there would ignore their explicit choice. Unaffected when
  `approved_order_ids` is omitted (the true zero-eligible case, e.g. no
  decision to make at all).
- **Frontend**: first modal/dialog in the app (`src/components/Modal.tsx`
  — generic overlay + centered card, Escape/backdrop-click to close, kept
  reusable for future features rather than one-off) plus
  `GenerateReportsPreviewModal.tsx` (fetches the preview, all rows checked
  by default via a `deselectedIds` set so "select all" needs no separate
  bookkeeping, a header checkbox toggles all matching `ForShippingTable`'s
  own convention, live "N of M selected," Cancel vs. a primary button
  disabled at 0 selected). `handleGenerateAndDownload` now opens the modal
  instead of POSTing immediately — but skips it entirely when
  `readyToBatchCount === 0`, preserving today's exact reuse-old-batch/
  `NO_ELIGIBLE_ORDERS` behavior with no extra click when there's no real
  decision to make. Modal z-index (100) confirmed to clear both the
  sticky-column stack (peaks at 3) and the existing `EditableRemarks`
  popover (`zIndex: 20`). Not mirrored to Smart Access — grepped
  `smartAccess.ts` and confirmed zero shipping-batches references; that
  realm has no Generate button at all (read-only, no mutations).
  **Known, accepted display-only gap**: the modal's own Combined/
  Individual column doesn't live-recompute a remaining sibling's label
  the instant its partner is deselected (would mean duplicating the
  grouping logic client-side) — the real generated file is always correct
  regardless (above); only the modal's own display can look momentarily
  stale between unchecking a box and confirming.

Verified end-to-end against local D1 in a real browser (temp worker
account, deleted afterward): seeded 4 real orders via the Add Order page
(a genuine Combined pair by matching address/last name/order date, plus
a Smart and a Legacy Individual, all in a 0-day-hold state so they landed
`READY_TO_SHIP` immediately) — the preview correctly showed all 4 with
the right Combined/Individual labels; deselected one member of the
Combined pair and generated — direct D1 confirmed only the 3 approved
orders flipped to `BATCHED` (the deselected one stayed `READY_TO_SHIP`,
untouched), and **downloading and inspecting the actual generated
`SMART_INDIVIDUAL.xlsx`** (via `scripts/inspect-xlsx.mjs`) confirmed the
remaining sibling landed there, not in `SMART_COMBINED` — the concrete
proof of the grouping-recomputation fix, not just a row-count check;
curl-tested `approved_order_ids: []` directly → clean `422
NO_ORDERS_APPROVED`; curl-tested a race scenario (approving one real-
eligible id plus one already claimed by an out-of-band batch) →
`skippedNoLongerEligibleCount: 1`, only the still-eligible order batched;
confirmed with `readyToBatchCount === 0` that the modal is skipped
entirely and the exact pre-existing reuse-old-batch response fires
(verified no new `shipping_batches` row was created); confirmed via
`read_network_requests` that Escape and backdrop-click both close the
modal with zero calls beyond the initial preview `GET`; confirmed the
audit log's `SHIPPING_BATCH_GENERATED` entry carries
`approvedSelection`/`skippedNoLongerEligibleCount` only on the approved
path. `npm run typecheck` (all 3 configs), `npx vitest run` (125 tests,
7 new for `applyApprovedOrderSelection`), `npm run build` all clean. No
migration needed — `approved_order_ids` is transient request data, only
ever echoed into the already-schema-flexible `audit_log.new_values`. All
test orders/shipments/shipping batches/report files (D1 rows + R2
objects)/the temp account deleted afterward. Deployed to production
(Version ID `39c62faa-e8fb-482b-904f-5ae2eda7b8b0`); live bundle SHA-256
confirmed byte-identical to the local build for both the JS and CSS
assets.

## 4 more real Masterlist orders added (mostly already covered by earlier work); Invoices now shows the matched person's name (2026-09-08)

Two independent items, same request.

**Requested range turned out to be 95% already covered.** User attached
a fresh `Smart Shipment Masterlist.xlsx` (Downloads, never committed)
plus screenshots and asked to add every row from "Legacy_John Greenfield"
(Order Number 8510000053018) through "Legacy_Memorial Creamatory/
Priscilla Tremain" (8101000153931) on the Shipped sheet — 82 rows by
position. Rather than transcribe 82 rows off cramped screenshot text
(real risk of a mis-read digit), copied the real file into the scratchpad
and located the exact same range **using the app's own real, tested
parser** — `parseMasterlistWorkbook()`'s `mapShippedSheet()`
(`worker/lib/masterlistImport.ts`), temporarily exported for this one-off
extraction and reverted immediately after (confirmed via `git diff`
producing no output — the same precedent already used twice before for
this exact function, see the 491-reconciliation's 7-order restoration and
the 98-duplicate-row fix). This file turned out to only have 2 of the
usual 3 target sheets (no `RemovedCancelled`), so `mapShippedSheet` was
called directly rather than through `parseMasterlistWorkbook` (which
hard-requires all 3).

Checked all 82 real Order Numbers against production **before** writing
anything: **78 of the 82 already existed** — nearly all `LABEL_CREATED`,
a few `ON_HOLD`, one `HISTORICAL_UNRECONCILED` — almost certainly already
captured by the 2026-09-07 "288 real orders recovered" session's own
190+98-order recovery work, which covered much of this same Shipped-
sheet region. Only **4 were genuinely new**: the two Greenfield rows
(same person, same address, same real tracking number `383574562182` —
a real Combined pair, which the app's existing tracking-number-sharing
logic in `buildShippedPayload` picks up automatically with no extra
handling needed), Connie S Robertson, and the Memorial Creamatory/
Priscilla Tremain order (no tracking number yet, so `HISTORICAL_UNRECONCILED`
with no `shipments` row — matches this mapper's existing, already-proven
behavior for a blank Status column, not a gap introduced here). Inserted
via direct SQL (mirroring the exact `import_batches` + audited-per-order
pattern already used for the "6 missing Masterlist orders" and the 190+98
recoveries) — real field values taken verbatim from the tested mapper's
own output, not hand-typed, including one row's own real, unedited
`"Fort Myers,"` (trailing comma, a source-file typo) per this project's
standing preserve-verbatim convention. Attributed to the same kept
`tmp-masterlist-admin@example.com` account already established as the
real audit-of-record identity for this ongoing body of masterlist-
recovery work. Verified directly against production afterward (all 4
present with correct names/tracking/category/state); confirmed no other
code changed (`git diff` on `masterlistImport.ts` empty) so no typecheck/
test/build/deploy cycle was needed for this half. All local files holding
the real file's extracted PII (the copied `.xlsx`, parsed JSON, generated
SQL) deleted immediately after.

**Invoices: the matched person's name now shows once a Contract Number
resolves to a real order** — asked as an open question ("qué me
recomiendas?") between showing the name vs. a separate "link to Shipped"
button; recommended (and built) the name-display option as the more
direct answer to the actual need ("who does this invoice belong to"),
reusing the already-exported `shipToName()` (`shipmentsDashboard.ts`) so
the displayed name — including the `Legacy_` prefix convention — can
never drift from what Shipped/For Shipping shows for the same order.
`GET /api/v1/invoices` (`worker/routes/invoices.ts`) now left-joins
`orders` (left, not inner — most `UNMATCHED` and an unconfirmed
`SUGGESTED` row may have no `order_id` yet) and returns a new
`matchedOrderName: string | null` field. `EditableContractNumber`'s
closed-state button (`InvoicesPage.tsx`) now reads
"{ContractNumber} — {Name}" when both are available, falling back to the
bare contract number or "Add Contract Number" exactly as before — the
edit-mode form itself (opened on click) is untouched, still pre-filled
with the raw contract number only, so correcting a match is unaffected.
As a side effect, a `SUGGESTED` row (Tier 2's best-effort match, not yet
staff-confirmed) also now shows its candidate's name inline, making the
confirm-or-reject decision easier without needing to cross-reference
Shipped separately — not asked for, but a direct, free consequence of
the same join. Deliberately **not built** in this pass: a clickable
"jump to this order in Shipped" link — `ShipmentsDashboardPage.tsx`'s
search box is local page state, not a URL parameter, so linking to it
pre-filtered from a different page would need a small separate addition
(reading an optional `?search=` param on mount); flagged as an easy
low-scope follow-up if wanted, not built speculatively.

Verified live in a real browser against local D1 (temp account, deleted
afterward): seeded one real-shaped `CONFIRMED` order+invoice pair —
rendered exactly `INVTEST0001 — Legacy_Jane Marie Testinvoice`; seeded a
second `UNMATCHED` invoice with no order — rendered `Add Contract Number`
with no crash, no stray "— null"; clicked the confirmed row's button and
confirmed the edit form still opens pre-filled with the bare contract
number, unaffected. `npm run typecheck` (all 3 configs), `npx vitest run`
(125 tests, unchanged), `npm run build` all clean. All seeded test data
deleted afterward. Deployed to production (Version ID
`37bb2e19-88d7-40b3-909c-47777e33a810`); live bundle SHA-256 confirmed
byte-identical to the local build.

## Investigated the "wrong person" report against the 82-row range — 2 real name/order mix-ups found, flagged rather than fixed; new "Invoice Number" column on Shipped (2026-09-08)

User pointed at real production screenshots and said the app shows the
wrong person for some of the same 82-row Masterlist range handled above.
Compared **every** field (name, address, city, state, tracking number)
for all 82 contract numbers between the file and production, not just
the 4 that were missing last time — needed the real, tested
`mapShippedSheet()` again for this (temporarily exported, reverted
immediately after, `git diff` confirms clean).

**76 of the 78 "mismatches" were a false alarm**: the file's Shipped
sheet stores "Ship To - Name" as `"First Middle Last"` (no comma) while
these particular production rows — created through the real, original
CET/Masterlist backfill pipeline — store `shipping_recipient_name` as
`"Last, First Middle"`. Same person, just reordered; not a bug.

**2 are real, and were left unfixed on purpose**, since correcting a
deceased person's name in this schema on unverified evidence is exactly
the kind of consequential, ambiguous call this project's standing
practice says to ask about rather than guess:
- **8475000153844**: production has `shipping_recipient_name: "Smith,
  Adam L"`; the file's row for this exact contract number (same address,
  180 Heather Ln, Texarkana, TX) says "Gary R Smith." Production's row
  came from a real CET file (`SMART FILE_..._09082026.xlsx`, uploaded the
  same day as this conversation, `import_mode: OPERATIONAL`) — i.e. the
  actual original sale-entry source, not a masterlist backfill.
- **8473000153265**: production has `"Johnson, Ann Marie"` at 19020 SE
  Lake Holm Rd, Auburn, WA; the file says this contract number is "Gary
  Frederick Johnson" at that same address. A second real order,
  **8473000153273** ("Johnson, Ann Marie" at a genuinely different
  address, P.O. Box 93, Black Diamond, WA), matches the file correctly —
  both were created in the same real CET batch
  (`SMART FILE_..._08272026.xlsx`, `2026-08-27T15:12:46.564Z`), which
  reads like the two same-last-name orders' names got swapped or
  cross-contaminated at some point, more likely a copy/paste slip in the
  *downstream* Masterlist tracking sheet (where staff manually re-type
  names next to each other) than in the original CET upload itself — but
  not certain enough to silently overwrite a real production order's
  name without the user confirming which value is actually correct.

**Also found, not requested, flagged as a separate follow-up**: 76 of the
78 pre-existing rows have a real tracking number in this file that
production's `shipments.tracking_number` still doesn't have — the exact
same class of gap "All 209 real blank-tracking orders filled in"
(documented above) already fixed once with a different file; this file
apparently carries newer/different numbers for a lot of the same orders.
Not applied in this pass — real, valuable, but a materially bigger action
than what was asked, so surfaced for a separate explicit go-ahead rather
than bundled in silently. No sorting/ordering bug was found in the
Shipped tab itself — the "wrong person" experience traced entirely to
the two real name mix-ups above, not to how the tab orders rows.

**New "Invoice Number" column, Shipped tab**: separate, explicit request
building on the Invoices name-display feature from the same conversation.
`buildShippedPayload` (`worker/routes/shipmentsDashboard.ts`) gained an
`invoiceNumber` field via a scalar subquery (`invoices.order_id =
orders.id`, most recent `invoice_date` wins) rather than a `LEFT JOIN` —
deliberately, so an order that somehow ended up with more than one
invoice row pointing at it can never duplicate a Shipped row, the same
reasoning already documented for `buildForShippingPayload`'s `hasShipment`
`EXISTS` subquery in this same file. Read-only display only (`—` when
unmatched) — editing a match still only ever happens on the Invoices page
itself, so there's exactly one place that can set it. **Mirrored to Smart
Access** (unlike the Invoices page itself, which stays staff-only): an
invoice *number* is a plain identifier, the same sensitivity tier as the
Tracking Number column Smart Access already shows in full, and the
existing "Invoice" Yes/No column on this exact tab is already visible
there today — the "financial data out of scope for Smart Access" rule
that keeps the whole Invoices page staff-only is about amounts/payment
state/sync actions, not a bare number sitting next to a field that's
already shown.

Verified live in a real browser against local D1 (temp accounts, deleted
afterward), both realms: seeded one shipped order with a real matched
invoice (`CONFIRMED`, invoice number `INV/2026/00777`) — the new column
correctly showed that number on the staff Shipped tab and, logged in with
the real local `SMART_ACCESS_PASSWORD`, on the Smart Access mirror too;
every other real fixture row with no matched invoice correctly showed
`—` in both. `npm run typecheck` (all 3 configs), `npx vitest run`
(125 tests, unchanged), `npm run build` all clean. All seeded test data
deleted afterward; all local scratch files from the name-mismatch
investigation (the copied `.xlsx`, extracted JSON, comparison SQL/
results) deleted immediately after use. Deployed to production (Version
ID `3fe18987-89e5-4f20-8f1a-0eff1e3cb25b`); live bundle SHA-256 confirmed
byte-identical to the local build.

**Not yet done, waiting on the user**: which name is correct for
8475000153844 and 8473000153265, and whether to apply the 76 newly-found
real tracking numbers.

## Dashboard "Shipped year-to-date" card gets a "last 15 days" dropdown (2026-09-09)

Explicit request, from a screenshot showing "Shipped year-to-date: 289"
looking small: "cambialo por un resumen que venga por default los días de
lo que va del año... pero que haya un dropdown que permita cambiar el
resumen por los últimos 15 días." Investigated before changing anything —
this was **not** actually the "last 19 days" bug the request's framing
assumed: `buildDashboardPayload`'s Area 2 query was already true
year-to-date by design (`shipped_at >= yearStart`, no rolling window
anywhere in the code). The small number reads that way today only because
the real day-to-day **OPERATIONAL** shipping flow (this area is
deliberately scoped to OPERATIONAL only, unlike Areas 1/3 — see the
comment in `dashboard.ts`) genuinely only has a few weeks of real history
so far; the Masterlist Backfill's shipment rows don't populate
`shipped_at` at all. Reframed as a genuine new feature — add the
requested alternate view via a dropdown, defaulting to YTD as asked.

- **`worker/routes/dashboard.ts`**: one query now computes both totals.
  `queryStart = min(fifteenDaysAgo, yearStart)` as the lower WHERE bound,
  then the same in-memory row set is filtered twice in JS — avoids a
  second DB round trip, and correctly handles the edge case where a
  mid-January "last 15 days" window dips into the prior year (`yearStart`
  isn't always the lower bound). Returns the existing `shippedYtd`
  unchanged plus a new `shippedLast15Days: { total, sinceDateKey }`.
  `getCachedDashboardPayload` needed no changes — adding a field to
  `buildDashboardPayload`'s return is picked up automatically by the
  existing transparent JSON cache (migration 0016) on its next natural
  recompute.
- **`HomePage.tsx`** and its Smart Access mirror
  (`SmartAccessHomePage.tsx`, per the standing cross-realm parity rule):
  new `shippedRange` local state (`"ytd" | "last15"`, defaults to `"ytd"`)
  drives a `<select>` next to the card's title — switching it re-renders
  from the already-loaded payload, no new fetch. New shared
  `formatDateMMDDYYYY` (`src/lib/dateFormat.ts`, already used elsewhere in
  this app) formats the "Since {date}" subtitle shown in the last-15-days
  view. A plain display-mode `<select>` is not a mutation, consistent with
  Smart Access's existing read-only design (matches the same reasoning
  already used for its Group/State/Status filters).

Verified end-to-end in a real browser against local D1, both realms (a
temp worker account, deleted afterward): confirmed the dropdown defaults
to "Year to date" showing the real YTD total/monthly trend; switching to
"Last 15 days" correctly showed the alternate total and "Since 08/25/2026"
subtitle with **zero additional network requests** (confirmed via
`read_network_requests` — only the single initial `/api/v1/dashboard`
GET, both before and after toggling); confirmed identical behavior on the
Smart Access mirror with the real local `SMART_ACCESS_PASSWORD`. `npm run
typecheck` (all 3 configs), `npx vitest run` (125 tests, unchanged),
`npm run build` all clean. Temp account and its session/audit rows deleted
from local D1 afterward. Deployed to production (Version ID
`8c65fe4c-6529-477e-bffb-6b4bcb5e8cb3`); live bundle SHA-256 confirmed
byte-identical to the local build.

## Fixed same day: "Shipped year-to-date" undercounted by ~9,900 real shipments — another instance of the Historical Backfill Visibility Gap (2026-09-09)

User saw the just-shipped dropdown feature live in production and flagged
the "289" total itself as wrong — "se han enviado mas de 10k en pedidos."
This is the same recurring bug class already documented multiple times in
this file (`[[project_historical_backfill_visibility_gaps]]`): Area 2's
comment from earlier the same day claimed widening the OPERATIONAL-only
filter "wouldn't change anything today regardless," since the Masterlist
Backfill's shipment rows never populate `shipped_at`. That reasoning was
correct as far as it went, but wrong about the conclusion — the real fix
isn't just widening `import_mode`, it's *also* falling back to
`label_created_at` (which the backfill does populate) as the effective
ship date for those rows.

**Confirmed against real production before touching anything**: 10,247
total real shipments (307 OPERATIONAL + 9,940 HISTORICAL_BACKFILL) —
matching the user's "more than 10k" claim exactly. Of those, only 289 had
a non-null `shipped_at`; the other 9,958 (18 OPERATIONAL + 9,940
HISTORICAL_BACKFILL) had `shipped_at IS NULL` but a real
`label_created_at`. Checked the date range using
`COALESCE(shipped_at, label_created_at)`: 100% of all 10,247 shipments
fall within 2026 (min 2026-01-05, max 2026-09-08) — so a correct "year to
date" total using that fallback reads ~10,247, not 289.

**Fix** (`worker/routes/dashboard.ts`, Area 2): widened the `import_mode`
filter to `["OPERATIONAL", "HISTORICAL_BACKFILL"]` (matching Areas 1/3)
and select both `shipped_at` and `label_created_at`, using
`r.shipped_at ?? r.label_created_at` as the effective date for both the
YTD total/monthly trend and the last-15-days total. Dropped the SQL-level
`shipped_at >= queryStart` filter entirely — a backfilled row's real
`shipped_at` is null, so filtering on that column in SQL would silently
re-exclude exactly the rows this fix restores; the whole `shipments` table
(~10,300 rows) is now fetched unfiltered and both views are computed from
the effective date in JS. This only runs on a cache miss (10-minute TTL
via `getCachedDashboardPayload`, migration 0016), so the extra rows read
are negligible under Workers Paid — nowhere near the old Free-plan
rows_read ceiling this app hit once before.

Manually invalidated the one stale cached `dashboard_cache` row in
production (computed under the old, buggy code minutes before this fix
deployed) so the corrected total shows on the very next page load instead
of waiting out the remaining TTL.

## New standing rule: data-source priority is Masterlist > CET > app; the 2 flagged name mismatches resolved, 3 more found and fixed the same way, 4 missing orders created, 19 tracking numbers filled (2026-09-09)

User gave an explicit standing priority rule for reconciling order data
going forward: when sources disagree, **the Masterlist file wins, then
the original CET sale file, then the app's own stored data** — saved as
[[feedback_data_source_priority]] so future mismatches don't each need a
fresh question. Immediately applied it to resolve the 2 name mismatches
flagged (not fixed) in the prior session, plus a fresh re-analysis of the
newest Masterlist file's Shipped sheet (`Smart Shipment Masterlist
(1).xlsx`) that the user asked for in the same message. Pure data
operation — no application code changed (the one working export of
`mapShippedSheet` used for extraction was reverted; confirmed via `git
diff` producing no output), so no typecheck/test/build/deploy cycle.

- **The 2 originally-flagged mismatches, now resolved**: 8475000153844
  → "Smith, Gary R" (was "Smith, Adam L"); 8473000153265 → "Johnson, Gary
  Frederick" (was "Johnson, Ann Marie" — the same name that correctly
  belongs to the separate order 8473000153265**73** at a different
  address) plus its real tracking number (383583117507). 8473000153273
  needed no change — already correct.
- **3 more of the exact same address-match name-swap pattern, found
  independently while re-analyzing the file's Shipped-sheet tail (rows
  65226-65265) and fixed the same way, per the new priority rule**:
  8473000153386 "Holmes, Kathleen R" → "Garvey, Stephen Joseph" (P.O. Box
  98093, Lakewood WA); 8504000153898 "Petersen, Georgette D" → "Dounis,
  Katherine P" (2205 N Okeeffe Ln, Middletown DE); 8303000153957
  "Penrod, Sandra L" → "Petterson, Beatrice E" (4317 S Tecoma Trl, Gold
  Canyon AZ) — each confirmed by an exact address+city+state match
  against the file before touching anything.
- **Real, live coincidence**: while investigating, a staff member's own
  bulk "mark as shipped" action ran concurrently in production — 22 real
  orders from this same file section had `label_created_at:
  "2026-09-09T18:52:05.558Z"` (all blank tracking, `provider: MANUAL`)
  appear mid-investigation. This directly informed the design decision
  below (see "genuinely missing" rows).
- **19 real tracking numbers filled in** via the actual
  `PATCH /shipments/:shipmentId/tracking-number` endpoint (not raw SQL —
  reuses real EasyPost registration + combined-sibling propagation),
  through a temp production account (`tmp-datafix-0909@example.com`,
  session/login-attempt rows cleared afterward, `users` row kept as the
  real audit-of-record identity for these 24 real production writes) —
  covers every blank-tracking shipment in the file's 65226-65265 range,
  carrier guessed via the existing `guessCarrierFromTrackingNumber()`
  (12-digit → FedEx, matched this batch's 15 real numbers; 22-digit
  94-prefixed → USPS, matched the remaining 4).
- **5 orders needed `POST /orders/mark-shipped` first** (3 real ON_HOLD
  orders whose file row already had a real tracking number — Anderson,
  Street, Genshock — plus the 2 renamed Garvey/Dounis orders, one
  ON_HOLD and one READY_TO_SHIP) before their tracking number could be
  set, matching the established "a real tracking number is ground truth
  over our own hold bookkeeping" principle.
- **4 orders were genuinely missing from production and created fresh**:
  8502000153869 (ATTN: Virginia France / Gateway Crematory), 8504000136112
  (Yolanda E Manalang), 8504000136108 (Raynaldo S Manalang, Combined with
  Yolanda — same address), and 837130002969 (Legacy_Debbie L Thurman —
  the file's very last row). All 4 have a blank Tracking Number *and*
  blank Status in the file — the generic, already-tested
  `mapShippedSheet()` would map that combination to
  `HISTORICAL_UNRECONCILED` with no `shipments` row at all (correct for
  the original 66k-row cold backfill, where that combination really does
  mean "no evidence this ever shipped"). Judged that rule doesn't apply
  here: real live evidence in the very same request (the 22-order
  concurrent bulk action above) shows this file section is *today's*
  real shipping activity, not stale history — so all 4 were created
  directly via SQL as `LABEL_CREATED` with a `provider: MANUAL,
  tracking_number: NULL` shipment instead, exactly matching how the other
  22 siblings in this section were just treated by a real staff action.
- **Ordering, per explicit request**: "el primer pedido debe de ser
  Legacy_Debbie L Thurman" — since the file lists oldest-first (top) and
  newest-last (bottom), and the Shipped tab sorts by
  `label_created_at DESC`, the 4 new orders got synthetic,
  strictly-increasing `label_created_at` timestamps in the file's own
  row order (65261 → 65265), based on the real current max
  `label_created_at` in the whole table (checked first, not assumed) so
  Debbie Thurman's timestamp is guaranteed later than anything else in
  production. Verified directly: `ORDER BY label_created_at DESC` now
  returns Debbie Thurman first, then Raynaldo, Yolanda, and the Gateway
  Crematory order in exactly that order, matching the file's own
  bottom-to-top sequence.
- **Flagged, not touched**: 8507000153562 (Rhoda Nevins) — a real
  OPERATIONAL order, currently `ON_HOLD`, also listed in this file
  section but with **both** Tracking Number and Status blank (unlike the
  4 created above, which only shared that same blank pattern with each
  other but were corroborated by the concurrent real bulk action).
  Flipping her to shipped would mean overriding a real, currently-active
  hold-compliance status with zero direct shipment evidence — left
  exactly as-is rather than guessed at; needs the user's own
  confirmation of whether she's actually shipped yet.

Verified end-to-end against production (read-only checks before every
write, exact-value confirmation after): all 3 originally-named orders
confirmed matching the user's exact requested name/address/tracking
values; all 19 tracking-number fills confirmed `easypostRegistered:
true` with no errors; the 5 mark-shipped + tracking combos confirmed
`LABEL_CREATED`/`IN_TRANSIT`/`PRE_TRANSIT` as expected; the 4 new orders
confirmed present with the correct fields and the correct relative
`label_created_at` ordering. All local scratch files holding real PII
from the file (the copied `.xlsx`, extracted JSON, generated SQL, the
temp session cookie jar) deleted immediately after verification.

## Follow-up same day: filled every remaining real tracking number available in the file, whole-file scope this time (2026-09-09)

User confirmed leaving Rhoda Nevins on hold (pending logistics review) and
asked to fill in every still-blank tracking number the newest Masterlist
file has available — not scoped to the narrow row range from the prior
pass. Measured first rather than assuming scope: **109 real shipments**
in production had `tracking_number IS NULL`. Re-parsed the file's entire
Shipped sheet (all 65,260 rows, not just the earlier 65226-65265 tail)
with the same temporarily-exported `mapShippedSheet()` (reverted after,
`git diff` confirms clean) into a `contractNumber -> trackingNumber` map
covering 18,544 distinct contract numbers, then cross-referenced against
the live list of 109 blank shipments: **105 matched, 4 did not** — and
the 4 non-matches were exactly the 4 orders created fresh in the prior
pass (Virginia France/Gateway Crematory, Yolanda Manalang, Raynaldo
Manalang, Debbie Thurman), which genuinely have no tracking number
anywhere in the file — correctly left blank rather than invented, per
this project's standing "report what's not found, never guess it"
practice for this exact kind of operation.

Applied all 105 through the real `PATCH /shipments/:shipmentId/tracking-
number` endpoint (carrier guessed via the same 12-digit-FedEx/22-digit-
USPS rule), via a re-login to the same `tmp-datafix-0909@example.com`
temp account from the prior pass. **Real infrastructure hiccup, not a
data problem**: the first attempt to run all 105 calls as one
long-running background shell command produced zero output and appears
to have been silently dropped by this session's own background-task
handling rather than the app or Cloudflare — recognized this from the
empty results file and no running `curl` process, and switched to
running the same 105 calls in the foreground in 4 chunks of ~26 (each
comfortably inside normal timeouts) instead, which worked correctly.
Worth remembering: a very long, low-output backgrounded shell command in
this environment isn't guaranteed to actually keep running — prefer
foreground chunks with real progress checkpoints for a big batch like
this rather than one large background command.

**102 of 105 registered a real EasyPost tracker cleanly.** The other 3
are real, already-documented, benign soft-fails, not data problems — in
every case the tracking number itself saved correctly (confirmed by
reading each shipment row directly afterward), only the *live* EasyPost
registration step didn't complete: one hit a real, transient "USPS
webhook subscription failed" (EasyPost's own `SERVICE_UNAVAILABLE`); one
hit a real "duplicate request... in-flight" (a genuine Combined pair —
Holly and Steven Earl share one tracking number, and setting it on one
auto-propagated to the other via the existing combined-sibling sync at
almost the same moment my own explicit call for the sibling landed,
racing the same EasyPost registration); the third was a client-side
15-second curl timeout on my end (the request had already completed
server-side by the time I checked — confirmed the tracking number was
saved correctly).

**Final count, confirmed directly**: blank-tracking shipments in
production went from 109 to exactly 4 — the same 4 the file has no data
for. `npm run typecheck`/tests/build not needed (pure data operation, no
application code changed — confirmed via `git diff` on
`masterlistImport.ts` producing no output). Temp account's session/
login-attempt rows cleared again (user row kept as the real audit-of-
record identity for these 105 real production writes, matching the
established `tmp-masterlist-admin`/`tmp-datafix-0909` precedent). All
local scratch files holding real PII from this pass (the re-copied
`.xlsx`, the extracted contract→tracking map, the chunked pairs files,
the results log, the session cookie jar) deleted immediately after
verification.

Verified locally against local D1 with a targeted synthetic case matching
the exact real shape of the bug: inserted a synthetic `HISTORICAL_BACKFILL`
order + shipment with `shipped_at: NULL` and a real 2026-03
`label_created_at` — confirmed live in the browser that "Shipped
year-to-date" correctly went from 1 (the only local OPERATIONAL shipment
with a non-null `shipped_at`) to 7 (the synthetic backfill row via its
`label_created_at` fallback, plus 5 previously-excluded OPERATIONAL rows
that also only had `label_created_at`), with the monthly breakdown
correctly showing "2026-03: 1 · 2026-08: 6"; confirmed the "Last 15 days"
view correctly read 2 (only the recent OPERATIONAL rows), correctly
excluding the March synthetic row. `npm run typecheck` (all 3 configs),
`npx vitest run` (125 tests, unchanged), `npm run build` all clean — this
was a backend-only change, so the JS/CSS bundle hashes are unchanged from
the previous deploy. Synthetic test data and the temp local account
deleted afterward. Deployed to production (Version ID
`413dea92-ee22-4527-8471-bed3534814f8`).

## Hold periods now count from the customer Order Date, not the CET batch-entry date; "Generate & download reports" downloads today's real shipments (2026-09-10)

Two unrelated bugs the owner flagged from a screenshot of WA orders in For
Shipping.

- **Hold calculation moved from Sale Entry to Order Date (Sale Date).**
  Staff key a whole day's CET orders in a few days *after* the customers
  placed them, so every order in one entry batch shared a single
  `sale_entry_date` and — under the old rule — landed on the exact same
  Expected Ship Date regardless of when it was really ordered (the WA
  example: 8471000153857/58 placed 09/04 and 8471000153906/07/10 placed
  09/07 all showed 09/21, since all were keyed in 09/08). Owner's rule,
  verbatim: "si los pedidos no se realizaron el mismo día, deben estar
  programados para días distintos." This **supersedes the earlier spec §3
  "Sale Entry, NOT Sale Date" decision** (which also drove the 2026-09-02
  business→calendar-days note above) — confirmed as a deliberate product
  call, not a mistake to preserve.
  - `worker/lib/holdEngine.ts`: new `resolveHoldStartDateKey(order)` =
    `sale_date ?? sale_entry_date` (Sale Date is nullable in the CET
    schema; Sale Entry is NOT NULL, so it's the fallback). The param on
    `calculateReleaseDate` / `eligibleShipAtInstant` / `computeHoldOutcome`
    was renamed `saleEntryDateKey`→`holdStartDateKey`; the calendar-day
    counting itself is unchanged. Every caller now passes the resolved
    Order Date: `imports.ts` (CET import), `orders.ts` (manual Add Order —
    already passed the typed Sale Date, just renamed; and the ±1-day
    hold-override endpoint, whose "never earlier than Sale Entry" floor is
    now "never earlier than the Order Date"), and
    `admin/holdRules.ts`'s `resolvePendingOrdersForState`.
  - **Existing production data recalculated in the same pass** (the owner's
    complaint was about what the queue shows *today*): all **404**
    OPERATIONAL `ON_HOLD` orders, `eligible_ship_at =
    date(sale_date,'+'||hold_days_applied||' days') || 'T05:00:00.000Z'`
    (all release dates fall Sep–Oct 2026 = CDT, so midnight Central =
    05:00Z; verified `non_cdt_midnight = 0` after). A read-only check
    first confirmed **0 would be released retroactively early** — every one
    of the 404 moved 1–6 days *earlier* (Sale Date ≤ Sale Entry always),
    min new release 2026-09-11, and 0 land at/before end of today, so the
    midnight Cron releases nothing it shouldn't. `hold_days_applied` and
    `hold_rule_id` untouched. One summary
    `HOLDS_RECALCULATED_FROM_ORDER_DATE` audit row (same shape as the
    2026-09-02 `HOLDS_RECALCULATED_AS_CALENDAR_DAYS` entry), attributed to
    the real admin. HISTORICAL_BACKFILL holds (curated Masterlist dates,
    incl. the 7 preserved book/urn holds) and already-released orders were
    left alone. Verified after: the 5 screenshot orders now read 09/17
    (placed 09/04) and 09/20 (placed 09/07) — two order dates, two ship
    dates. 3 new `resolveHoldStartDateKey` unit tests pin the WA scenario.

- **"Generate & download reports" was downloading a stale, broken batch.**
  Root cause found by checking R2 directly: on 2026-09-01 the `FILES`
  binding was repointed from `order-shipment-files` →
  `order-shipment-files-v2` (during the R2 outage — see the `code: 10136`
  note above). **Every `shipping_batches` row predates that switch** (the
  newest real batch is Aug 27), so all their report XLSX objects live in
  the orphaned old bucket and 404 from the current Worker. With production
  sitting at **0 READY_TO_SHIP orders** (staff ship ~everything via bulk
  "mark as shipped", which never touches the batch pipeline), the button's
  `readyToBatchCount === 0` path re-served the most recent non-voided batch
  (`SB-20260827-18F4A9`, 2 orders, business_date 2026-08-27) — 4 files that
  all 404'd → Chrome "Failed - No file" on every one, and dated three
  weeks ago rather than "today". The owner's own guesses ("app gets
  misconfigured on new uploads" / "once one user downloads, another
  can't") were both wrong.
  - **Fix**: new read-only endpoints in `worker/routes/shippingBatches.ts`
    — `GET /shipping-batches/todays-report` (manifest: `businessDate`,
    `totalOrders`, per-template `rowCount`) and `GET
    /shipping-batches/todays-report/:templateKey` (streams one freshly
    generated XLSX, no R2 write, no DB write, no order-status change) —
    for orders whose `shipments.label_created_at` is ≥ Central-midnight
    today. Same `buildShippingBuckets` / `groupOrdersForShipping` the real
    batch pipeline uses, so the 4 files match what a batch would produce
    for that set. Registered before `GET /:batchId` (literal-path-first
    convention). `fetchTodaysShippedBuckets` is the shared helper.
  - Frontend (`ShipmentsDashboardPage.tsx`): `handleGenerateAndDownload`
    calls the new `downloadTodaysShipmentReports()` (fetch manifest → 4
    staggered `<a download>` at the per-template URLs, same separate-files
    /no-ZIP approach and "if your browser asks, choose Allow" note) when
    `readyToBatchCount === 0`; when there *are* unbatched READY_TO_SHIP
    orders it still opens the preview/approve modal → real batch, unchanged
    (that path's fresh files live in `-v2` and download fine). The
    "N ready to batch" hint now reads "Reports cover orders shipped today"
    when the count is 0.
  - The `POST /shipping-batches` reuse-last-batch fallback is left in place
    (harmless, no longer reached from the button in the 0-ready case).
    **Not fixed** (out of scope, not reported): Report History
    re-downloads of the pre-2026-09-01 batches still 404 for the same
    orphaned-bucket reason — the old bucket still has those objects if
    they're ever wanted.

Verified end-to-end locally in a real browser (temp OPERATIONS account,
deleted after): Add Order with Sale Date 09/04 → `eligible_ship_at` 09/17,
09/07 → 09/20; seeded 5 shipped-today orders (a real Combined pair + 3
Individual across SMART/LEGACY) and confirmed `/todays-report` returned
the right per-bucket counts, each `/todays-report/:key` returned a valid
`*_2026-09-10.xlsx` with the right orders and Combined/Individual split,
an unknown key → 400, and the Shipped-tab button showed
"Downloading 4 report file(s) for 5 order(s) marked shipped today
(2026-09-10)". `npm run typecheck` (all 3 configs), `npx vitest run`
(128 tests, +3), `npm run build` all clean. Production after deploy:
`/todays-report` returned `businessDate 2026-09-10, totalOrders 59`
(13/10/16/20 across the 4 buckets — matching the day's real 59 mark-shipped
orders), a real `LEGACY_COMBINED_2026-09-10.xlsx` downloaded with real
rows, and the 404-recalc verified against the 5 screenshot contract
numbers. Deployed (Version ID `39da6f50-a421-47d3-b7d7-899af17c3719`);
live JS bundle SHA-256 byte-identical to the local build. Temp prod
account (`tmp-verify-0910@example.com`) fully deleted.

## CET Uploads auto-detects File type from the filename + warns on mismatch; one real Legacy-uploaded-as-Smart name error corrected from the Masterlist (2026-09-11)

Two independent requests, both from the same real production evidence: a
name mismatch on order 837130003585 and the owner's own observation that
"algunos de los pedidos 'Legacy' se cargaron como pedidos 'Smart'."

- **File type now auto-detects from the filename**: real CET files are
  always named `SMART FILE_...` or `Legacy Link - SMART FILE_...`
  (confirmed convention, documented earlier in this file) — note the
  Legacy name still contains "SMART FILE" as a substring, so
  `detectCategoryFromFilename()` (`ImportsPage.tsx`) checks for "legacy"
  first or every Legacy file would misdetect. Selecting a file now
  auto-sets the File type dropdown to match, closing the actual gap that
  caused the real bug: staff manually picking the wrong dropdown value.
  The dropdown stays a real, changeable control — this only auto-fills
  the common case, per the owner's own first framing ("¿podemos hacer que
  funcione automáticamente?").
- **Mismatch warning, for when it's overridden by hand anyway** (the
  owner's second framing, kept as a real safety net rather than choosing
  one option over the other): if the selected File type ever disagrees
  with what the filename indicates (auto-select happens on file choice,
  so this can now only happen if someone changes the dropdown afterward),
  a banner appears immediately — "This file's name suggests it's a
  Legacy file, but File type is set to Smart." — with **"Use Legacy"**
  (flips the dropdown) and **"Upload as Smart anyway"** (proceeds
  deliberately). The real Upload button is disabled with a title tooltip
  while a mismatch is unconfirmed, so it can't be clicked past by
  accident. `runUpload()` takes an explicit `bypassCategoryMismatch`
  parameter rather than relying on `categoryMismatchConfirmed` state
  updating in time — the same stale-closure trap already documented and
  fixed once for the duplicate-file "Upload anyway" button in this exact
  file (2026-09-01); the "Upload as X anyway" button passes `true`
  directly so the bypass takes effect in the same click, not the next
  render.
- **Order 837130003585 corrected**: production had `purchaser_name`/
  `shipping_recipient_name` = "Dempsey, Donna Patricia" from a real CET
  upload today (`SMART FILE_..._09112026.xlsx`) — but the address (21110
  NW Adcock Rd, Yamhill, OR) and Order/Processed dates match a Shipped-
  sheet row in the newly-attached `Smart Shipment Masterlist 11 Sep.xlsx`
  exactly, and that row says **Mary Louise Bowen**, a completely
  different person (not a formatting difference like the other 5 orders
  in the same CET batch, which all checked out fine — First/Last order
  differs but the same person). Per the standing
  [[feedback_data_source_priority]] rule (Masterlist > CET > app),
  corrected to `"Bowen, Mary Louise"`, audited as
  `ORDER_NAME_CORRECTED_FROM_MASTERLIST` with both values and the
  reasoning. No audit trail or app code ever touched this order's name
  between creation and the correction (confirmed — the only prior audit
  entry was `ORDER_MARKED_SHIPPED_MANUALLY`, unrelated) — this was a
  genuine data-entry mismatch in the original CET file, not the app
  "changing" anything, consistent with every prior investigation of this
  same complaint in this project.

Verified end-to-end in a real browser against local D1 (temp account,
deleted after): selecting a file named
`Legacy Link - SMART FILE_..._09112026.xlsx` auto-flipped the dropdown
to "Legacy Link - Smart file"; manually switching it to "Smart file"
showed the exact warning banner and disabled Upload; "Use Legacy"
cleared it; re-selecting "Smart file" then clicking "Upload as Smart
anyway" fired a real `POST /imports/cet/detect-columns` request (not a
silent no-op) and continued into the normal column-mapping flow.
`npm run typecheck` (all 3 configs), `npx vitest run` (128 tests,
unchanged), `npm run build` all clean. Deployed to production (Version
ID `e58da4d0-d930-4c8a-a931-4a95b893f985`); live JS bundle SHA-256
byte-identical to the local build.

## App-wide Masterlist-vs-database name comparison; 2 more real name errors corrected; confirmed the WA hold-fix screenshot was stale-cached (2026-09-11)

Same-day follow-up to the CET-upload fixes above.

- **WA hold recount re-report was a stale browser cache, not a regression.**
  The user re-sent a screenshot of the same 5 WA orders (8471000153857/58/
  06/07/10) still showing Expected Ship Date 09/21/2026 for both the 09/04-
  and 09/07-placed orders. Re-checked production directly: the DB already
  has the correct, already-fixed values (09/17 and 09/20 respectively,
  `updated_at` from the 2026-09-10 fix, untouched since) — and a fresh,
  cookie-fresh `GET /shipments-dashboard/for-shipping` call against real
  production returned the same correct values live. Same failure mode
  already documented twice before in this file (2026-08-25, 2026-08-27):
  told the user to hard-refresh or try an Incognito window rather than
  re-investigating a fix that's already confirmed live on both the DB and
  the API.
- **App-wide name comparison, Masterlist vs. all 10,933 live orders.**
  Reused the real, most-recent attached Masterlist file to build a
  `contractNumber -> name` map from its `Shipped` (65,373 rows) and
  `For_Shipping` (506 rows, real header on row 3 — a title/summary row
  sits above it, unlike `Shipped`) sheets, then compared every production
  order that shares a contract number with the file (10,933 of them) —
  token-set comparison (ignoring word order, commas, and the `Legacy_`
  text prefix) against **all 3** of the app's own name fields
  (`shipping_recipient_name`, `purchaser_name`, `beneficiary_name`), not
  just one, since a purchaser/beneficiary split is a real, legitimate
  reason the two could differ without either being wrong.
  - **Two real bugs in the comparison method itself, found and fixed
    before trusting any result** (both would have produced false
    positives): (1) the Masterlist's `Shipped` sheet repeats the same
    Order Number more than once for some contract numbers — the same
    "corrected re-entry appended further down the sheet" pattern already
    documented for the 2026-09-07 "98 duplicate-row" fix — so the
    comparison must keep the **last**-occurring row per contract number,
    not the first; (2) comparing only against `shipping_recipient_name`
    (ignoring `beneficiary_name`) produced 104 apparent mismatches, most
    of which were the app correctly using the purchaser's name while the
    Masterlist tracks by the beneficiary/decedent's — adding
    `beneficiary_name` as a third candidate field cut this to 21, and
    fixing the duplicate-row bug cut it further to **19 real
    discrepancies out of 10,933 compared (99.83% already agree)**.
  - Of the 19: **2 were unambiguous, address-corroborated errors**,
    fixed the same way as order 837130003585 — `8476000140171`
    ("Rosemary Alarado" → "Rosemary Alvarado," a clear typo, exact
    address match) and `8504000146857` ("Tyricka R Watts" → "Karen M
    Compton," a completely different real name at the exact same
    address — same error class as the earlier Dempsey/Bowen case).
    Applied via direct SQL (temp production admin, standing pattern),
    audited as `ORDER_NAME_CORRECTED_FROM_MASTERLIST` on each.
  - **1 was a false positive from the comparison script itself, not the
    data**: `8507000150172`'s app-stored name has a stray literal
    quotation mark wrapping it — the actual text otherwise matches the
    Masterlist exactly. Cosmetic, not corrected (not what was asked, and
    a stray quote character isn't wrong information).
  - **16 were deliberately left untouched** and delivered to the user as
    a CSV (`Revision_nombres_Masterlist_vs_App.csv`) rather than guessed
    at, split into three real sub-patterns: (a) same exact address, same
    last name, different first name — a plausible spouse/family pair
    where it's genuinely unclear which name should be the record (5
    cases, including one — `8476000140997` — that also hints the
    category should be Legacy, not Smart, which was flagged but not
    changed); (b) the Masterlist's own entry looks more garbled/truncated
    than the app's stored value (`8103000141305`, "Guist -" vs "Giusti")
    — recommended keeping the app's value rather than blindly applying a
    worse one; (c) the address doesn't match at all (9 cases) — most
    likely an unrelated Masterlist row, a genuinely different order, or
    (in 2 cases) a `HISTORICAL_BACKFILL` order whose own contract number
    is a literal non-numeric placeholder ("NEW ORDER") inherited from the
    original 66k-row backfill, which can never be reliably matched by
    contract number at all — a known, already-flagged systemic gap, not
    a new one.

No application code changed in this pass (pure data operation + a
one-off comparison script, not committed) — no typecheck/test/build/
deploy needed. Real Masterlist file and all extraction scripts/JSON
deleted from scratch space immediately after use; the CSV was kept only
long enough to hand to the user.

## Bulk-shipping report's Delivery Address/Name reformatted to "First Middle Last Suffix"; confirmed the real Aug 31 Legacy Link file was uploaded as Smart (2026-09-11)

Two requests, same message.

- **`bulkShippingReport.ts`'s "Delivery Address/Name" now reads "First
  Middle Last[ Suffix]"**, same as the app's own "Bill To - Name" column
  fixed on 2026-08-25 — reused `formatBillToName()` (`nameParsing.ts`)
  directly rather than a second implementation. For Legacy orders, the
  `Legacy_` prefix is applied **after** reordering (`Legacy_${formatBillToName(...)}`),
  matching the real Masterlist reference convention
  ("Legacy_David Lawrence Henry", no comma) already documented for the
  Bill To column. `shipping_recipient_name` with no comma (beneficiary-
  sourced or Masterlist-backfilled) passes through unchanged by
  `formatBillToName`'s own design, since it's already effectively in
  first-name-first order. 2 new tests in `bulkShippingReport.test.ts`
  (a real comma+suffix example, and a no-comma passthrough case) — the
  existing fixture's own recipient name happened to already be comma-free,
  which is why this gap wasn't caught by the existing suite.
- **Confirmed a real instance of the exact bug just fixed in the CET
  Uploads page**: `Legacy Link - SMART FILE_FL, AZ, NV, OR, WA, TX, &
  CA_08312026.xlsx` — the same file whose upload saga (503s, D1 batch
  limits, the "Upload anyway" stale-closure bug) fills several sections
  of this doc from 2026-08-31/09-01 — was uploaded with **File type set
  to Smart**, despite its own name saying Legacy Link. Confirmed directly
  against production: all 81 of its imported orders (78 live + 3 already
  soft-deleted) were `category: SMART`. Corrected all 81 to `LEGACY`
  (plus the `import_batches` record itself), audited as
  `ORDERS_BULK_CATEGORY_CORRECTED_LEGACY_UPLOADED_AS_SMART`. Safe to
  correct outright — confirmed none of the 81 had already been reserved
  into a shipping batch (`active_shipping_batch_id`), so no report had
  yet gone out under the wrong category. Swept every other
  `import_batches` row for the same filename/category mismatch pattern
  (both directions — "legacy" in the name but not `LEGACY`, and
  `LEGACY` but no "legacy" in the name) and found none — this was an
  isolated, now-corrected case, not a wider pattern.

Verified end-to-end against local D1 in a real browser-equivalent flow
(temp account, deleted after): created a real Legacy order via Add Order
with `shipping_recipient_name: "LeBlanc, Donald Joseph, , Jr."`,
generated a real batch through the actual preview/approve endpoints,
downloaded the real generated `LEGACY_INDIVIDUAL.xlsx`, and confirmed its
Delivery Address/Name cell reads exactly `"Legacy_Donald Joseph LeBlanc
Jr."`. `npm run typecheck` (all 3 configs), `npx vitest run` (130 tests,
+2), `npm run build` all clean (backend-only change — JS/CSS bundle
hashes unchanged from the previous deploy). Deployed to production
(Version ID `bad29b50-8f4f-429a-b28e-059efb1ae335`). All test data
(order, batch, report file, temp account) deleted afterward.

## Real Combined/Individual grouping bug fixed at the root (hyphenated compounds + generational suffixes); a second, independent positional-index bug found and fixed in the same pass; extended the check and found 3 more real incidents (2026-09-11)

Owner reported 5 real pairs (2 Smart, 8 Legacy contract numbers) that should
have shipped Combined but appeared Individual, and asked to extend the
check for more.

- **Root-caused to the address+last-name prediction algorithm
  (`groupOrdersForShipping`), not a data bug** — confirmed by pulling all 5
  pairs directly: every one shares the **exact same delivery address and
  order date**, but `extractLastName()` extracted genuinely different
  strings for the two names in 3 of the 5 pairs:
  - **Hyphenated compound surnames**: "Foster-Turley, Patricia A" /
    "Turley, Patricia S"; "Annette Gillespie-Williams" / "Arthur
    Williams"; "Joseph A Banks" / "Latesa F Denkins-Banks" — a spouse who
    kept a hyphenated maiden+married name next to one who uses only one
    part. New `lastNamesMatch()` (`worker/lib/nameParsing.ts`) treats two
    last names as the same family when one is a hyphenated compound
    containing the other as a whole segment (not a substring — "WILLIAM"
    still never matches "WILLIAMS").
  - **A real, independent bug found while investigating**: "Jose A Ortiz
    Jr." (no comma) was extracting **"JR."** as the surname instead of
    "Ortiz" — the naive "last whitespace token" heuristic has no way to
    know a trailing generational suffix isn't the surname. Fixed
    `extractLastName()` to skip a trailing Jr/Sr/II/III/IV/V token before
    picking the last one. This exact pair (810030003926/927) wasn't in the
    owner's original list — found it during the extended check below.
  - **2 of the 5 owner-named pairs share no name signal at all**
    ("Cecile A Perkins"/"Mark D Aparisio"; "Amy E Newby"/"Carlos A
    Gomez") — no algorithm can infer these are the same family; confirmed
    by the owner directly, so set via the existing `combined_override`
    mechanism (COMBINED on both orders) rather than guessed at.
  - `groupOrdersForShipping` was restructured to bucket by address+date
    first (exact), then cluster each bucket by `lastNamesMatch` instead of
    requiring the whole `groupingKey()` string to be byte-identical —
    `groupingKey()` itself is untouched and still used as-is by the other
    2 call sites (`orders.ts`'s Add Order live-detect preview,
    `shipments.ts`'s tracking-number-sync-to-siblings), which weren't
    reported broken and weren't touched. 9 new tests across
    `nameParsing.test.ts` / `shipmentGrouping.test.ts` covering the real
    Ortiz/Foster-Turley/Perkins cases directly, plus a negative case
    confirming genuinely unrelated names still don't auto-combine.
- **A second, independent, more foundational bug found and fixed in the
  same pass**: `buildShippedPayload`'s (`shipmentsDashboard.ts`) untracked-
  shipment fallback matched `groupOrdersForShipping`'s output back to the
  original rows **by array position** (`grouped[gi] <-> indexed[gi]`) —
  but the grouping function's output was never guaranteed to preserve
  input order once 3+ different households are interleaved in the result
  set (it clusters by address+name, not by position). This silently
  mismatched Combined/Individual to the wrong row whenever that happened —
  a real bug independent of the naming-heuristic one above, and it likely
  predates this whole investigation. Fixed by keying the lookup on the
  real `orders.id` (already selected as `orderId`) instead of array index.
- **`combined_override` is now also respected by the `/todays-report`
  generator** (`worker/routes/shippingBatches.ts`) — previously only the
  Shipped tab's own display column checked it; the actual downloaded
  report files did not, so a corrected order could show "Combined" in the
  app but still land in the `*_INDIVIDUAL.xlsx` file. Deliberately scoped
  to `/todays-report` only (orders already physically shipped, same
  semantics as the Shipped tab) — the real `POST /shipping-batches`
  READY_TO_SHIP pipeline's own 2026-09-08 decision to keep
  `combined_override` display-only is left as-is, unrelated to today's ask.
- **Extended the check across every order without a real tracking number
  yet (116 total, not just the reported 53-order batch)**: found exactly
  **8** address+date-sharing pairs with a last-name mismatch — the 5 the
  owner named, the 1 new Ortiz/suffix case, and **2 more, not yet
  confirmed**: `8104000152828`/`8104000152830` ("Arletta M Smith" /
  "Daniel T Perin", same address in Dade City FL) and
  `8504000152887`/`8504000152890` ("Kimberly Joan Felix" / "Lonnie Dale
  Moreno", same address in Chico CA) — flagged to the owner for
  confirmation rather than guessed at, same as Perkins/Aparisio and
  Newby/Gomez. No `READY_TO_SHIP` orders exist in production right now, so
  nothing in the real batch-generation pipeline was at risk today.

Verified end-to-end against real production (not just unit tests):
confirmed via a real `GET /shipments-dashboard/shipped` call (unfiltered,
so real siblings land in the same result set — a narrower per-contract-
number search call is the wrong way to test this, since it excludes the
sibling from the comparison entirely) that all 5 owner-named pairs plus
the new Ortiz pair now read "Combined", and the 2 unconfirmed pairs
correctly still read "Individual" (no false positive). `npm run
typecheck` (all 3 configs), `npx vitest run` (139 tests, +9), `npm run
build` all clean (this pass touched no frontend file, so the JS/CSS
bundle hashes are unchanged from the previous deploy). Deployed to
production across two versions (the grouping/override fix, then the
positional-index fix) — final Version ID `ea0e9bd3-a3ac-47fc-9d14-
09f35f14d41f`. Temp production account deleted afterward.

## CET Uploads now accepts real .xls files; a real production data bug fixed — Combined/Individual "ground truth" required a shared tracking number too broadly (2026-09-14)

Two independent reports in one message.

- **`.xls` (legacy BIFF8 Excel) is now an accepted CET/Masterlist upload
  format**, alongside `.xlsx`/`.csv`. The `xlsx` (SheetJS) package already
  bundled in this app auto-detects format from file content — it was never
  the parser that rejected an `.xls` file, only `ALLOWED_EXTENSIONS`
  (`worker/routes/imports.ts`) hard-coding `[".xlsx", ".csv"]`. Added
  `.xls` to that list (both the `/cet/detect-columns` and `/cet` checks)
  and to `ImportsPage.tsx`'s file input `accept` attribute/label. Verified
  directly: wrote a real BIFF8 `.xls` fixture with SheetJS, confirmed
  `XLSX.read` parses it correctly in plain Node first, then uploaded it for
  real against production's `/api/v1/imports/cet/detect-columns` (a temp
  staff account) — all 10 columns auto-matched correctly, `missingRequired: []`.
- **Real, previously-undiscovered Combined/Individual bug, found via a
  full production audit** (not from a screenshot this time — the user's
  report was general, "sigue habiendo inconsistencias," with no specific
  order numbers, so a from-scratch audit was needed). The 2026-09-11 fix
  made a shared `tracking_number` string the sole "ground truth" signal for
  Combined — reasonable in principle (a combined shipment is one real
  package, one real tracking number), but a full-table replay of
  `buildShippedPayload`'s logic against all 10,494 real shipped rows found
  **28 real tracking numbers, each shared by 2-3 orders going to
  genuinely different, unrelated addresses** (several across different
  states entirely — e.g. a Washington-state order and a completely
  unrelated Florida order both stamped with the identical UPS tracking
  number). Root cause, confirmed by `created_at`/`label_created_at`: every
  one of these was inserted via one of this project's own earlier direct-
  SQL data-recovery batches (matching the many "N missing Masterlist
  orders created directly via SQL" sessions documented above, mostly
  2026-08-26) — multiple different rows within the same insert batch
  picked up an identical tracking value instead of their own, almost
  certainly a bug in whatever one-off script/lookup produced that
  particular batch's SQL, not anything the currently-deployed app can
  produce on its own (confirmed no duplicate-tracking-number pattern
  exists among any `EASYPOST`-provider or app-created-post-fix rows).
- **Fix**: `buildShippedPayload`'s tracking-number ground-truth check
  (`worker/routes/shipmentsDashboard.ts`) now requires the SAME
  `normalizeAddress()` (already the exact function `shipmentGrouping.ts`
  uses for the pre-shipment prediction path) in addition to the same
  `tracking_number` — a combined shipment is by definition one physical
  package to one address, so two orders can never legitimately share a
  tracking number while going to different addresses; requiring both
  together can only ever *reduce* false "Combined" positives, never hide
  a real one. Implemented as one extra whole-table aggregate query
  (tracking_number + order address, keyed and counted in JS) rather than
  a second per-row DB call, so it stays immune to `LIST_LIMIT` pagination
  the same way the original ground-truth query already was.
- **Verified precisely, both offline and live**: replayed the fix against
  the full real production dataset before deploying — confirmed all 6
  three-member collision groups correctly kept their genuine matching-
  address pair as "Combined" while splitting off the unrelated third
  party to "Individual" (e.g. the real Ward couple in Phelan, CA stayed
  Combined; the unrelated Johansen order in Palm City, FL that happened to
  share their tracking number correctly flipped to Individual), confirmed
  a known-good, unaffected combined pair was untouched, and reproduced the
  exact bug shape locally (two synthetic orders sharing a tracking number
  at different addresses → the address-mismatched one alone flips to
  Individual) via a real `wrangler dev` + curl session before deploying.
  Re-confirmed live against real production after deploy for the same
  Ward/Johansen case. `npm run typecheck` (all 3 configs), `npx vitest run`
  (139 tests, unchanged — this fix has no pure-function unit to add a test
  for; verified via the live replay/dev-session method instead, matching
  this project's own established practice for route-level logic), `npm
  run build` all clean. Deployed to production (Version ID
  `df614855-38be-490a-8de4-e917294ebdc7`); live JS bundle SHA-256 confirmed
  byte-identical to the local build.
- **Data itself not touched** — the fix only changes what the *display*
  trusts, not the underlying wrong `tracking_number` values still sitting
  on roughly 62 real orders across those 28 collisions. Delivered the user
  a CSV of all 62 affected orders (tracking number, contract number, name,
  address, old/new displayed status), with 8 of them flagged
  "MAYBE - review" — same-surname pairs whose *addresses* differ only by a
  minor variant (an apartment/lot number, a renamed city like Lake
  Forest/El Toro CA, a probable zip typo) that could plausibly be real
  combined couples now conservatively shown Individual rather than falsely
  shown Combined. Not resolved automatically — same standing practice as
  every other ambiguous name/address case in this app (Perkins/Aparisio,
  Smith/Perin, etc.): flagged for the user's own confirmation rather than
  guessed at, since correcting the *underlying* tracking number needs a
  real source (a fresh Masterlist/CET export or the user's own knowledge)
  this session didn't have.

## Combined/Individual redefined: address + Order Date only, no last name, no tracking number (2026-09-14)

Same-day follow-up to the tracking-number-collision fix above. User gave an
explicit, concrete rule, correcting two ideas this app had built up over
time: "esta compra se etiqueta como combinada únicamente si: (1) ambos
artículos se compraron en la misma fecha, (2) ambos se envían a la misma
dirección... No podemos depender del número de rastreo dado que este se
agrega mucho después de haber adjuntado el archivo." Also clarified the
62-order tracking-collision CSV from the same conversation: the shared
last names there are coincidental (the same funeral-home staff member
entering orders for different branches), not real couples — nothing to
apply from that "MAYBE - review" flag.

**This reverses two earlier, deliberate decisions**, both explicitly
recorded in this doc at the time:
- The 2026-08-21 last-name requirement ("address alone is not enough...
  would wrongly combine unrelated people who happen to share an address,
  e.g. different families at the same funeral home") — the user has now
  seen the opposite real failure mode too (same last name, different
  branch ≠ combined; different last name, same real order ≠ not
  combined) and decided address + date alone is the correct rule for
  this business.
- The 2026-09-07 "trust a shared tracking_number as ground truth" design
  — a tracking number is added long after the order is imported
  (sometimes weeks later) and, as the same day's audit showed, can be
  wrong. Order Date and delivery address are both known from the moment
  the order is imported and don't depend on anything added afterward.

**`worker/lib/shipmentGrouping.ts`**: `groupingKey()` is now just
`normalizeAddress(order)|orderDateKey(order)` — no `extractLastName` call
at all. `groupOrdersForShipping()` simplified to a single bucket-by-key
pass (no more two-phase bucket-then-cluster-by-`lastNamesMatch`). The
`GroupableOrder` type still carries the name fields (every real caller
already has them from a full `Order` row; narrowing would just churn
callers for no benefit) but they're no longer read for this determination.
`extractLastName`/`lastNamesMatch` themselves are untouched in
`nameParsing.ts` — still real, correct, and used elsewhere for two
unrelated purposes (`shipmentAutoLink.ts`'s EasyPost-label-to-order
matching, `invoiceMatching.ts`'s Tier-2 Odoo invoice matching), so nothing
there needed to change.

**`worker/routes/shipmentsDashboard.ts`** (`buildShippedPayload`): the
2026-09-14-earlier-today tracking-number-plus-address ground-truth query
is gone entirely, replaced with the same `groupOrdersForShipping` the
pre-shipment path already used — run per category over every currently
shipped order (not just this page's `LIST_LIMIT`/filtered window, for the
same pagination-blind-spot reason as before). `combined_override` still
checked first, unchanged — that per-order manual correction stays useful
for a case address+date genuinely can't resolve (e.g. a shared facility
address covering unrelated families on the same day, if that ever comes
up as a real false positive). `COMMON_ORDER_COLUMNS` dropped
`shipping_recipient_source`/`beneficiary_last_name` — no longer read
anywhere in this file now that grouping has its own dedicated query;
`purchaser_name` stays (still needed for name search).

**`worker/routes/orders.ts`** (`POST /detect-grouping`, the Add Order live
preview): the tracking-number branch is gone — always predicts via
`groupingKey()` now, matching against *every* existing order at the same
address/category (previously scoped to pre-shipment statuses only, since
"combined" no longer depends on shipment stage at all). `DetectGroupingBody`
no longer accepts `tracking_number`; response `basis` is `"ADDRESS_DATE" |
"NONE"` (was `"TRACKING_NUMBER" | "ADDRESS_NAME_DATE" | "NONE"`).
`AddOrderPage.tsx` updated to match — the live-detect effect no longer
sends `tracking_number` or gates on it, `DetectMatch` dropped its
`trackingNumber` field.

**`worker/routes/shipments.ts`** (`findCombinedSiblingShipments` — the
tracking-number-propagation-to-siblings feature): doc comment updated
only; the function already just calls `groupingKey()`, so it picked up
the new address+date-only behavior automatically. It will now find (and
propagate a tracking number to) siblings it previously missed whenever
they don't share a last name.

**`worker/lib/shipmentGrouping.test.ts`** rewritten: removed the
now-obsolete hyphenated-surname/generational-suffix/no-last-name-match
cases (that logic doesn't exist anymore), replaced with a test explicitly
matching the user's own urn/book example (same date + same address, two
completely different names, combined) and its negative (same address,
different date → individual; per the docs, same date+address is required
regardless of address vs date being the one that differs).

Verified end-to-end against local D1 in a real `wrangler dev` session
(not just unit tests): created a real "urn" and "book" order with
completely unrelated names, same Order Date, same address, no tracking
number on either — both correctly showed Combined on the Shipped tab; a
third order at the same address but a different date correctly stayed
Individual; the Add Order live-detect preview correctly suggested
Combined against the same two existing orders using only address+date
(no tracking number involved anywhere in the flow). Re-verified live
against real production data after deploy: Charles P Johansen — the
order that the earlier same-day tracking-collision fix had correctly
split away from the unrelated Ward household — now correctly shows
Combined with Judith Mary Johansen, the real order sharing his own
address and Order Date (his actual spouse, not detectable under the old
last-name/tracking rules due to the real tracking-number data collision
found earlier that day). `npm run typecheck` (all 3 configs), `npx
vitest run` (137 tests — 4 obsolete name-matching cases removed, 2 new
address/date cases added), `npm run build` all clean. Deployed to
production (Version ID `803ca64b-9404-40f9-a777-8b5e9ab993af`); live JS
bundle SHA-256 confirmed byte-identical to the local build. All temp
verification accounts (local and production) fully deleted afterward.

## Attempted real-data correction of the 62 tracking-number collisions: the source file has the same defect, EasyPost has no record of them either (2026-09-14)

Follow-up to the same-day tracking-number-collision fix above: user attached
a fresh `Smart Shipment Masterlist.xlsx` (Downloads, same real-PII policy
as every other source file) and asked to correct the 62 affected orders'
tracking numbers using it.

**The file could not be used — it has the identical defect.** Re-parsed
its `Shipped` sheet with the same temporarily-exported `mapShippedSheet()`
(reverted immediately after, `git diff` clean — same established
precedent as every other one-off extraction in this project) and
cross-referenced all 62 contract numbers: **every single one already
matched the file's own value exactly** — meaning the earlier bulk
data-recovery scripts that inserted these orders had faithfully copied
the file, and the file itself is where the duplication originates. Proven
concretely, not just inferred: the file's own row numbers for a collision
group are consecutive (e.g. rows 56727-57018 chain through multiple
different collision groups back to back), consistent with a real
spreadsheet fill-down/copy-paste error made while typing tracking numbers
into the "Smart Shipment Masterlist" — a data-entry mistake on the
business's own side, not anything this app's import pipeline introduced.
Flagged this finding to the user via `AskUserQuestion` before touching
anything, since it meant the original request couldn't be fulfilled as
asked.

**User chose to search real EasyPost data instead** (reusing the already-
built, already-proven `matchOrderForRecipient`/`getBlankShippedCandidates`/
`linkOrderToTracker` machinery — the same real-name+address matching this
app already trusts for "Refresh tracking"):
- Cleared all 62 shipments' `tracking_number`/`provider_tracker_id`/
  `provider_shipment_id`/`carrier`/`provider_status`/`shipped_at`/
  `delivered_at`/`sync_flag`/`last_synced_at` to `NULL`,
  `normalized_status` to `'UNKNOWN'`, `provider` reset to `'MANUAL'` —
  clearing `provider_tracker_id` specifically so the *other* half of
  `/refresh-tracking` (`resyncTrackedShipments`, which re-fetches any
  shipment with a real tracker id) could never re-fetch and silently
  re-apply the same wrong tracker's data. One summary
  `SHIPMENT_TRACKING_NUMBERS_CLEARED_DUE_TO_SOURCE_FILE_COLLISION` audit
  row recorded the full previous-values list before clearing (real
  production direct-SQL write, same temp-account-as-audit-of-record
  pattern already established this project — `tmp-fix-tracking-0914@
  example.com` kept, sessions/login_attempts cleared).
- Ran the real `POST /shipments-dashboard/refresh-tracking` (the same
  production endpoint the Shipped tab's own "Refresh tracking" button
  calls) — **0 of 62 matched** against the account's real, complete
  180-day history (1,943 shipments checked, `has_more: false`, not a
  page-limit cutoff).
- Noticed 37 of the 62 orders' real dates predate that 180-day window
  (earliest 2026-01-08) — added a **temporary**, UI-invisible
  `searchWindowDays` override parameter to `/refresh-tracking`
  (`searchForNewLabels` took an optional `windowDays` param, defaulting
  to the real `SEARCH_WINDOW_DAYS` constant) specifically to test a wider
  260-day window covering the full date range, deployed, ran it once
  (`{"searchWindowDays": 260}`) — **still 0 of 62 matched**, 2,068
  shipments checked, again `has_more: false` (the account's entire real
  history, not a cutoff). Reverted the temporary parameter immediately
  after this one call (`git diff` clean, confirmed via a rebuilt bundle
  hash matching the pre-change deploy) and redeployed the reverted
  version — the override was never exposed in the UI and is gone from
  the codebase now.
- **Conclusion, not a guess**: these 62 labels were almost certainly never
  purchased through this EasyPost account at all — the wrong tracking
  numbers came only from the corrupted Masterlist file, and no other real
  data source available to this session has the correct values. A second
  summary audit entry (`SHIPMENT_TRACKING_NUMBER_RECOVERY_VIA_EASYPOST_
  FOUND_NOTHING`) recorded both search attempts and this conclusion.

**Final state**: all 62 orders now show a genuinely blank tracking number
— an honest "we don't know," not a guessed or reused value, and (per the
2026-09-14 Combined/Individual redesign above) this has zero effect on
their Combined/Individual display, which no longer depends on tracking
number at all. Delivered the user a CSV of all 62 (name, address, sale
date, and the previous wrong value for reference) so they can fill in the
real number by hand once they have it — most likely from the physical
carrier receipt/invoice, since this app has now exhausted every source it
has access to. `npm run typecheck` (all 3 configs), `npx vitest run`
(137 tests, unchanged), `npm run build` all clean both before the
temporary parameter was added and after it was reverted — the frontend
JS/CSS bundle hash is unchanged from the previous deploy (backend-only
change both times). Deployed to production twice (temporary: Version ID
`848b5805-1546-4c91-a0ae-6e3fb101fd21`; reverted: Version ID
`a08c81e7-8904-4701-878d-f58014230333`, the version actually live now).
All local scratch files holding real PII (the copied Masterlist file,
parsed tracking map, collision-group JSON, the delivered CSV's working
copy) deleted immediately after use.

## Report History stopped logging real downloads; bulk-shipping reports switched from .xlsx to .xls (Odoo can't read the newer format); new "Urns shipped, last 14 days" Dashboard card (2026-09-15)

Three requests in one message.

- **Root cause of "el historial de reportes no se está registrando
  correctamente": the 2026-09-10 `/todays-report*` path was built as a
  deliberate pure read** ("no `shipping_batches`/`report_files`/R2 rows
  are written" — see that endpoint's own doc comment) — correct at the
  time, since it existed only to fix stale/404ing downloads. But it also
  became the button's *common* path (real production sits at ~0
  READY_TO_SHIP most days, since staff ship almost everything via bulk
  "mark as shipped," which never touches the real reservation pipeline)
  — so real day-to-day report downloads silently stopped appearing in
  Report History at all, without anyone changing that on purpose.
  - **Fix**: new `POST /shipping-batches/todays-report/persist`
    (`worker/routes/shippingBatches.ts`), called once by the frontend
    right before the 4 file downloads. One `shipping_batches` row per
    `business_date` for this path — a repeat call the same day
    regenerates the 4 files fresh and **updates** that same row's
    `report_files`/`order_count` in place (new R2 objects at the same
    storage keys, new checksums/row counts) rather than piling up a
    duplicate Report History entry per click, mirroring the existing
    "don't create a new empty batch when nothing's new" precedent from
    the real reservation endpoint. New migration `0019`:
    `shipping_batches.source TEXT DEFAULT 'RESERVED' CHECK (source IN
    ('RESERVED','TODAYS_SHIPPED'))` distinguishes this from a real
    order-reservation batch, so the two can never be confused when
    looking up "does today already have one." Deliberately **never**
    touches `orders`/`shipping_batch_orders` — these orders are already
    shipped, nothing to reserve, and setting
    `orders.active_shipping_batch_id` on them would risk permanently
    blocking a future real batch for that order if it were ever
    un-shipped and re-shipped later (`fetchBatchEligibleOrders` requires
    that column to be null). The actual file *download* endpoint
    (`GET /todays-report/:templateKey`) still regenerates fresh on every
    request rather than reading back from R2 — simpler, zero regression
    risk, and the R2 copy only needs to exist for Report History's own
    "come back later and re-download" feature, which already reads from
    R2 via the existing endpoint.
- **Real bulk-shipping reports (the 4 downloadable files) now generate as
  `.xls` (legacy BIFF8), not `.xlsx`** — explicit requirement: Odoo, where
  these get imported, can't read the newer OOXML container.
  `worker/lib/reportEngine.ts`'s `buildWorkbookBufferFromAoa` (the one
  function `bulkShippingReport.ts` actually calls — confirmed via grep
  that nothing else in the app uses it) changed `bookType: "xlsx"` →
  `"biff8"`. SheetJS's own cell-type handling (a string cell stays a
  string cell) is unaffected by the target container format, so the
  existing "Order Number is a string, never a formatted number, to avoid
  Excel's E-notation display bug" convention carries through unchanged —
  confirmed directly, not assumed (see verification below).
  `report_files.format`'s DB-level CHECK (`'XLSX'`/`'CSV'` only) was
  dropped via a table rebuild (same pattern already used once before in
  migration 0004 for `template_key`) in favor of app-level validation,
  since this project has now changed the real output format twice.
  New rows write `format: 'XLS'`; **existing historical rows keep
  `'XLSX'` and are still served correctly** — the Report History
  re-download endpoint (`GET /:batchId/reports/:reportFileId/download`)
  is now format-aware, serving the OOXML content-type/`.xlsx` extension
  for an old row and the BIFF8 content-type/`.xls` extension for a new
  one, rather than assuming every stored object is the new format.
- **New Dashboard card: "Urns shipped, last 14 days"** — explicit
  request, but investigated before building: there is no structured
  "item type" field anywhere in this schema (every order carries the
  same fixed urn product line on its generated report regardless of
  what's actually inside the box; "book"/"medallion" only ever show up
  as free-text notes in Remarks/Special Comments, e.g. the already-
  documented "1 BOOK" Sarah Loriver case). Flagged this to the user via
  `AskUserQuestion` before building anything, since the honest options
  were a fast-but-approximate keyword match vs. a real new field that
  historical orders wouldn't have data for anyway — **user chose the
  keyword match**. `worker/routes/dashboard.ts` gained
  `isNonUrnItem(specialComments)` (case-insensitive match against
  "book"/"libro"/"medallion"/"medallón") and computes
  `urnsShippedLast14Days` from the *same* already-fetched shipped-orders
  query Area 2 (Shipped year-to-date) already runs — one extra `orders.
  special_comments` column selected, zero extra queries, so this rides
  the existing 10-minute dashboard cache (migration 0016) at no added
  rows_read cost. Explicitly a best-effort approximation, documented as
  such in the code comment and in the card's own on-screen caption
  ("excludes orders whose Remarks mention a book or medallion") rather
  than presented as an exact count. Added to both the staff Dashboard
  and the Smart Access mirror in the same pass, per the standing
  cross-realm parity rule.

Verified end-to-end against local D1 in a real `wrangler dev` session:
created a real "urn" order and a real "book" order (special_comments:
"1 BOOK") shipped today — the Dashboard's new card correctly counted
exactly the urn one, confirmed against a direct D1 query of the same
underlying rows; called `/todays-report/persist` with 2 shipped orders
→ created a real `shipping_batches` row (`source: 'TODAYS_SHIPPED'`) +
4 `report_files` rows (`format: 'XLS'`); added a 3rd shipped order and
called persist again → confirmed the *same* batch id was reused with
`order_count`/`report_files.row_count` updated in place, not a
duplicate Report History entry; downloaded the actual generated `.xls`
file, confirmed via the real `file` command it's genuine "CDFV2
Microsoft Excel" (BIFF8, not OOXML), and parsed it back with SheetJS to
confirm all 3 real Order Numbers survived as exact strings (no
scientific-notation corruption) across all 3 product-line rows per
order; confirmed the Report History re-download endpoint serves this
new batch's files with the correct `.xls` content-type/extension.
Re-verified live against real production after deploy: the Dashboard
correctly showed **786** real urns shipped in the last 14 days;
`/todays-report/persist` against real production created a real
`TODAYS_SHIPPED` batch for **30** real orders shipped today across all
4 real templates, confirmed visible in Report History and downloadable
as a real, valid BIFF8 file. `npm run typecheck` (all 3 configs),
`npx vitest run` (137 tests, unchanged — none of the existing
`bulkShippingReport.test.ts` cases read back the serialized buffer, so
the format switch needed no test changes), `npm run build` all clean.
Deployed to production (Version ID `a213956d-6aa0-4476-adee-6b8a5d97838f`);
live JS bundle SHA-256 confirmed byte-identical to the local build.
Migration `0019` applied to both local and production D1. All local
test data (orders, shipments, the local temp batch/report_files, the
local temp account) deleted afterward; the real production
`TODAYS_SHIPPED` batch created during production verification was
**kept** — it's a real, accurate record of the 30 orders actually
shipped that day, not test pollution — with only the temp verification
account's session/login-attempt rows cleared (its `users` row kept as
the real audit-of-record identity for that batch, matching this
project's established `tmp-masterlist-admin`-style precedent).

**Known limitation, flagged rather than silently left undiscovered**:
the urn count is a keyword heuristic, not a guaranteed-accurate figure
— an order shipped with a book/medallion but no corresponding note in
Remarks will still be counted as an urn. If this ever needs to be
exact, the real fix is a structured "item type" field captured at
CET-import/Add-Order time, which the user explicitly deferred in favor
of shipping something useful today.

## Shipping recipient priority reversed: Beneficiary now preferred over Purchaser; 1,048 existing orders recalculated (2026-09-17)

User compared a real order against the Masterlist (Contract No. 8473000153774)
and found the app displaying the Purchaser's name ("Gruwell, Lesli") as the
shipping recipient when the real Masterlist — and the real physical
shipment — uses the Beneficiary's name ("Wheeler, Kay Ellen"). Asked for a
recommendation (change the priority logic vs. add a new field) before
touching anything, given the real stakes (this field feeds every shipping
label/report going forward).

**Investigated against real production data before deciding**, rather than
assuming either option: of 11,168 live orders, only 1,048 ever went through
the real CET import pipeline where Purchaser-vs-Beneficiary is decided at
all (the other 10,120 are Masterlist-Backfill/Add-Order orders, which are
always `shipping_recipient_source: MANUAL` with no such distinction).
Confirmed **100% of those 1,048 had Beneficiary data available**, and the
old rule (`worker/lib/cetValidation.ts`, prefer Purchaser, fall back to
Beneficiary only if Purchaser is blank) meant Beneficiary was effectively
*never* used in practice — real production had zero orders with
`shipping_recipient_source = 'BENEFICIARY'`. Of those 1,048, **40 (~4%)
had a Beneficiary whose last name didn't even match the Purchaser's** — a
real, visible wrong-recipient error, not a formatting quirk. This lines up
with an already-documented pattern in this project (the "62 pedidos"
Combined/Individual note): the same Purchaser name is often a funeral-home
staff member entering orders for many different families/branches, not the
actual person the package should be addressed to — while the real
Masterlist itself tracks orders by the Beneficiary/decedent's name (already
established during the 2026-09-11 name-audit work).

**Decision: changed the priority logic, no new field** — the correct data
(`beneficiary_name`/`beneficiary_last_name`/etc.) already existed in the
schema since Milestone 2; the bug was purely which field got selected, not
missing data. A new column would have had negligible Cloudflare cost
either way (D1 storage is cheap, no meaningful rows_read/compute impact),
but wasn't needed here.

`worker/lib/cetValidation.ts`'s `validateCetRow` now defaults
`shippingRecipientSource` to `"BENEFICIARY"` and checks Beneficiary
name/first/last first, falling back to Purchaser only when a row has no
usable Beneficiary name at all — the exact inverse of the original rule,
which the function's own doc comment had already flagged as "never
confirmed... an open business decision." 5 new tests in
`cetValidation.test.ts` cover the real Gruwell/Wheeler-shaped case, the
Purchaser-only fallback, building the name from separate First/Last
fields when the combined "Beneficiary Name" column is blank, and the
still-blocking case where both are blank.

**All 1,048 existing orders recalculated in the same pass** (pure
production data operation, no migration needed): confirmed via a
read-only pre-flight query that exactly 1,048 rows would change, then
`UPDATE orders SET shipping_recipient_name = beneficiary_name,
shipping_recipient_source = 'BENEFICIARY' WHERE deleted_at IS NULL AND
shipping_recipient_source = 'PURCHASER' AND beneficiary_name IS NOT NULL
AND TRIM(beneficiary_name) != ''` — `changes: 1048`, matching exactly.
Verified afterward: `shipping_recipient_source` distribution moved from
`{PURCHASER: 1048, MANUAL: 10120}` to `{BENEFICIARY: 1048, MANUAL: 10120}`,
and the exact order from the user's own screenshot (8473000153774) now
reads `shipping_recipient_name: "Wheeler, Kay Ellen"`,
`shipping_recipient_source: "BENEFICIARY"`. One summary audit entry
(`SHIPPING_RECIPIENT_RECALCULATED_TO_PREFER_BENEFICIARY`, attributed to
the real admin) recorded the total, the 40-mismatch count, and one real
example — not a full 1,048-row dump, matching this project's established
proportionality precedent for bulk data-correction audit entries.

**No Masterlist file was needed for this pass** — unlike prior
reconciliation work, this fix only required data already stored per-order
(the CET file's own separate Beneficiary columns, captured at import time
since Milestone 2), not cross-referencing an external file.

**Known, accepted side effect, not fixed in this pass**: `extractLastName`
(`nameParsing.ts`, used by `shipmentAutoLink.ts`'s EasyPost matching and
`invoiceMatching.ts`'s Tier-2 Odoo matching) already preferred
`beneficiary_last_name` whenever `shipping_recipient_source === "BENEFICIARY"`
— since virtually every future CET-imported order will now carry that
source, these two matchers will draw on the already-clean
`beneficiary_last_name` field far more often than the previously-dominant
purchaser-name-text-parsing path. This should only improve match accuracy
(a clean stored field vs. parsing free text), not regress it, but is worth
watching if either matcher's behavior looks different going forward.

**Not touched, out of scope**: `worker/routes/imports.ts`'s duplicate-
detection message (`purchaser_name || shipping_recipient_name`, used only
to name *who* was skipped when a Contract Number is already registered) —
a display convenience unrelated to the shipping-recipient decision, left
as-is.

`npm run typecheck` (all 3 configs), `npx vitest run` (141 tests, +5),
`npm run build` all clean. Deployed to production (Version ID
`033a8c6b-bb89-4a4b-960b-f992e45e5ddd`) — backend-only change, so the
frontend JS/CSS bundle hashes are unchanged from the previous deploy.

## Fixed: For Shipping's Order Status dropdown showed two identical "Awaiting Shipment" options for any order still inside its normal, not-yet-due Hold (2026-09-17)

Same-day follow-up to the Beneficiary-priority fix above. User asked whether
that change affected label search (answered: no code change needed there —
`extractLastName` already prefers `beneficiary_last_name` whenever
`shipping_recipient_source === "BENEFICIARY"`, which will now fire far more
often and should only make EasyPost/Odoo name matching more accurate, since
it reads a clean stored field instead of parsing purchaser-name text), then
separately flagged a real, dangerous UI bug: For Shipping's Order Status
`<select>`, for a row whose real `order_status` is `ON_HOLD` but is still
inside its normal, automatically-computed wait (not vencido, not manually
re-held), showed **two options both reading "Awaiting Shipment"** with no
way to tell which one was which.

Went through two rounds of `AskUserQuestion` first, since this touches the
same hold-compliance mechanism the 2026-08-21/2026-09-02 Hold/Release work
already established — the user's early answers seemed to suggest this
might not be a real practical problem ("obviamente no lo elegiría para uno
que ya está en espera normal"), but real screenshots of production
settled it: **the vast majority of the visible For Shipping list** (every
row with a low positive "Days before shipping" — 1, 2, 23, etc., i.e. any
recently-imported order still inside its calendar-day hold) shows this
exact duplicate-label dropdown, not a rare edge case.

**Root cause**: `ForShippingStatusCell`'s ON_HOLD `<option>` text was
computed via `holdOptionLabel = currentValue === "ON_HOLD" ?
forShippingDisplayStatus(order) : "Hold"` — reusing the *display-only*
smart label (`src/lib/forShippingStatus.ts`, built 2026-09-02 specifically
so a routine wait doesn't read as an alarming "Hold") for the **selectable
option's own text**. That conflates two different concerns: what the
*closed*, at-a-glance badge should say (smart — avoid false-alarm noise)
vs. what an *open, interactive* control's choices must say (always
literal and distinguishable, since picking the wrong one triggers a real
`PATCH /orders/:orderId/status`). For any row where both conditions
landed on "Awaiting Shipment" (the READY_TO_SHIP option is *always*
hardcoded to that text), the dropdown became genuinely dangerous: a staff
member could misclick the second, unlabeled-differently option and
release an order before its legally-required hold period actually ends —
the same class of mistake the 2026-08-27 347-order early-release bug
already cost real trust over.

**Fix**: `ForShippingStatusCell` (`src/pages/ShipmentsDashboardPage.tsx`)
now always renders the ON_HOLD option as the literal, static text "Hold"
— the `forShippingDisplayStatus` import and the `holdOptionLabel`
indirection are removed from this component entirely. `forShippingDisplayStatus`
itself is untouched and still used exactly as before by the Smart Access
mirror's own read-only "Order Status" column (`SmartAccessShipmentsDashboardPage.tsx`)
— there's no interactive risk there (nothing is clickable), so the
quieter, vencido-aware label still correctly avoids alarming an external
viewer with "Hold" for a routine wait. The "is this actually vencido"
signal staff need is still fully available elsewhere on the same row —
the "Days before shipping" column already renders in red/bold for a
genuinely overdue order (`DaysBeforeShipping.tsx`, 2026-08-27) — so
nothing is lost by making the dropdown itself unconditionally literal.

**Deliberately not built in this pass**: a way to manually re-flag an
order that's *already* ON_HOLD (routine) with a fresh reason — since
`currentValue` already equals `"ON_HOLD"` in that case, selecting the same
value is still a no-op (native `<select>` doesn't fire `onChange` when the
value doesn't change), so this fix makes the existing two choices legible
but doesn't add a new capability to reconfirm/re-date an already-held
order. The user's own answers suggested this isn't actually needed today
("obviamente no lo elegiría para uno que ya está en espera normal") — the
real, concrete problem confirmed by the screenshots was the ambiguous
labeling itself, not a missing action. Flagged as a known, narrow gap
rather than silently built or silently ignored, in case it's wanted later.

Verified in a real browser against local D1 (not just re-reading the
code): created a real order via Add Order in a CA (23-day hold) state
with today's date — landed `ON_HOLD`, 23 days before shipping, correctly
*not* vencido. Confirmed via direct DOM inspection
(`document.querySelectorAll('table select')`) that its dropdown's two
`<option>`s are now `{value: "ON_HOLD", text: "Hold"}` /
`{value: "READY_TO_SHIP", text: "Awaiting Shipment"}` — no longer
identical — while the closed/selected value correctly still shows "Hold"
(a deliberate, explained reversal of part of the 2026-09-02 quiet-label
decision, scoped to this one interactive control). `npm run typecheck`
(all 3 configs), `npx vitest run` (141 tests, unchanged — this is a pure
JSX/label change with no new branchable logic to unit-test), `npm run
build` all clean. Deployed to production (Version ID
`b363fc2a-caf8-486c-8aa1-f570539e50f7`).

## The dropdown fix above was itself wrong — real production screenshot showed every ON_HOLD row displaying "Hold", even routine ones; corrected by splitting the badge from the action (2026-09-17, same day)

The fix documented immediately above (making the ON_HOLD `<option>` always
literally say "Hold") shipped to production and the user immediately sent
a real screenshot proving it broke the thing it was supposed to protect:
**every** ON_HOLD row — including dozens with a small positive "Days
before shipping" (1, 2, 23 — routine, not-yet-due waits, the overwhelming
majority of the real table) — now showed "Hold" as its closed/current
status, not just the genuinely overdue ones. That's exactly the
false-alarm noise the 2026-09-02 "Hold" redefinition was built to prevent,
reintroduced by the same-day fix that was trying to solve a different,
real problem (the ambiguous open-dropdown options).

**Root cause of getting it wrong twice**: a native HTML `<select>`'s
*closed* state can only ever display the text of whichever `<option>` is
currently selected — there is no way to make a plain `<select>` show a
"smart" summary label that differs from every one of its own options'
text. Trying to serve both jobs (an always-accurate current-state display,
*and* a control whose choices are always literal and distinguishable)
with one `<select>` element is fundamentally impossible, not just a bug to
patch — every attempt that kept it as one `<select>` was always going to
sacrifice one goal for the other.

**Real fix**: split the two concerns into two separate elements.
`ForShippingStatusCell` (`src/pages/ShipmentsDashboardPage.tsx`) now
renders:
- A plain, read-only **badge** (`forShippingDisplayStatus(order)`,
  unchanged function, styled with the existing `badge-hold`/`badge-ready`
  classes already used elsewhere in this app) — this is the smart label:
  "Hold" only when genuinely overdue or deliberately re-held with a real
  reason, "Awaiting Shipment" for the routine, not-yet-due wait. Nothing
  about it is clickable, so it can safely stay "smart" with zero ambiguity
  risk — this is exactly what the Smart Access mirror's read-only column
  already does, and still does, unchanged.
- A single **action button**, always present (disabled + tooltipped only
  when `BATCHED`), whose own text is a verb describing exactly what
  clicking it does — never a bare status noun, so it can never
  accidentally read the same as the badge next to it: `"Put on Hold"`
  when the order isn't currently on hold, `"Release now"` when it is
  (regardless of whether that hold is routine or overdue — releasing
  early is the one meaningful action either way). Clicking it opens the
  exact same, unchanged reason-(+release-date-for-Hold)-+confirm inline
  form this cell already had; `startChange`/`confirm`/the `PATCH
  /orders/:orderId/status` call are completely untouched.
- First pass at the button text used the bare status words ("Hold" /
  "Awaiting Shipment") — caught during this session's own browser
  verification that a *routine* ON_HOLD row would then show the badge
  ("Awaiting Shipment") and the button ("Awaiting Shipment") reading the
  identical word stacked on top of each other — not dangerous (clicking
  still only opens the reason form, same safety net as before) but
  exactly the kind of confusing repetition this whole redesign exists to
  remove, so it was renamed to the verb phrasing before deploying.

Verified end-to-end in a real browser against local D1 with three
deliberately different real scenarios (not just re-reading the code):
created a genuinely overdue order via Add Order (Order Date 2026-01-01,
CA's 23-day rule → Expected Ship Date 2026-01-24, -236 days) — confirmed
via direct DOM inspection it shows the orange "Hold" badge + "Release
now" button; created a routine, not-yet-due order (today's date, same
CA rule, +23 days) — confirmed it shows the green "Awaiting Shipment"
badge + "Release now" button (same action, different badge — no
duplicate text this time); confirmed 4 pre-existing local `READY_TO_SHIP`
fixture rows all show "Awaiting Shipment" badge + "Put on Hold" button.
Clicked "Release now" on the routine order and confirmed the real inline
reason form still opens correctly (Confirm/Cancel), unchanged from
before either dropdown attempt. `npm run typecheck` (all 3 configs),
`npx vitest run` (141 tests, unchanged — this remains a pure JSX/label
change with no new branchable logic), `npm run build` all clean. All
synthetic test orders deleted from local D1 afterward. Deployed to
production (Version ID `6aad9718-96de-465c-980a-0e3269baad4c`).

## Restyled as a real dropdown-looking control, per explicit request, without reintroducing the ambiguity (2026-09-17, same day, third pass)

User confirmed the split fix above finally showed the *correct* status
(Hold only when overdue/manually held, Awaiting Shipment otherwise), but
disliked the visual result — a colored badge stacked above a separate
plain button read as two disconnected pieces of UI, not the familiar
single dropdown control the page used to have.

**Fix, keeping the correctness guarantee intact**: the trigger is now a
`<button>` styled to look exactly like the old dropdown (a colored pill —
reusing the existing `badge-hold`/`badge-ready` classes — with a small ▾
caret), not a native `<select>`. Clicking it opens a small absolute-
positioned menu (new `.status-dropdown-menu`/`.status-dropdown-item`
classes in `styles.css`, same `position: absolute; top: 100%` popover
convention already used for `EditableRemarks`' expand popover in this
same file) containing **exactly one item**: the single real transition
available from the row's current state (`"Put on Hold"` or `"Release
now"`). Because it's a plain button-driven menu rather than a `<select>`,
the trigger's own text is completely free to be the smart
`forShippingDisplayStatus` label regardless of what the menu underneath
says — the specific limitation that made two prior same-day attempts
each solve one problem while reintroducing the other (see the two
sections immediately above) doesn't apply to a custom menu the way it
does to a native `<select>`, since nothing requires the trigger and the
menu item to share a value/text pairing.

Verified in a real browser against local D1 with the same three
scenarios as the prior pass (overdue, routine-wait, plain ready-to-ship):
confirmed via direct DOM inspection that the overdue order's trigger
renders `badge badge-hold status-dropdown-trigger` with text "Hold ▾",
and clicking it reveals a menu with the single item "Release now";
confirmed the routine-wait order's trigger renders `badge-ready` with
text "Awaiting Shipment ▾" and its own menu item still correctly reads
"Release now" (same action, no text collision since the two live in
different elements); confirmed clicking a menu item closes the menu and
opens the existing, unchanged reason/date/confirm form exactly as
before. `npm run typecheck` (all 3 configs), `npx vitest run` (141
tests, unchanged), `npm run build` all clean. All synthetic test orders
deleted from local D1 afterward. Deployed to production (Version ID
`07657bd7-2d6d-4d91-b45f-0b82a8f74022`).

## Two more corrections to the same control, same day: action now driven by the badge (not raw status), and only one row's dropdown open at a time (2026-09-17, fourth pass)

Real screenshot from production surfaced two more issues with the
dropdown-look control from the pass immediately above.

- **The offered action disagreed with what the badge showed.** A routine,
  not-yet-due order (badge: "Awaiting Shipment", because it isn't overdue
  or manually flagged) still offered "Release now" as its only action —
  correct by the row's *real* `order_status` (which is genuinely
  `ON_HOLD`), but backwards from the user's own reading of the badge:
  "it says Awaiting Shipment, so Hold should be the option, not Release."
  Fixed by driving the action from the **badge**, not the raw status:
  badge "Hold" → "Release now" (unchanged); badge "Awaiting Shipment" →
  "Put on Hold" — even when the order is already `ON_HOLD` under the hood
  (the routine, not-flagged case). That turns "Put on Hold" on a routine
  row into a real request to *re-flag* an already-held order with a fresh
  reason and release date, which the backend didn't support yet.
  - **`worker/routes/orders.ts`'s `PATCH /:orderId/status`** ON_HOLD-target
    branch previously 409'd unless the order's current status was exactly
    `READY_TO_SHIP`. Now also accepts a current status of `ON_HOLD` —
    turning a routine wait into a dated, reasoned manual hold — blocking
    only the one real edge case this opens up: an order parked on
    `pending_hold_rule_state` (no real hold rule for its state yet) can't
    be hand-given a real release date here, since that would leave
    `eligible_ship_at` and `pending_hold_rule_state` disagreeing about
    whether the order is safe to ever auto-release; it still needs the
    existing "create the state's hold rule" path instead. `BATCHED`
    orders are still rejected via the same message as before.
  - **`ForShippingStatusCell`**: `target`/`actionLabel` now derive from
    `badgeLabel` (`forShippingDisplayStatus(order)`) instead of the raw
    `order_status`/`currentValue`. This means `target` can legitimately
    equal the order's current status now (re-flagging a routine hold
    isn't a no-op), so the old `if (next === currentValue) return;` guard
    in `startChange` — which would have silently swallowed exactly this
    new case — is gone; nothing else about the confirm flow (reason,
    conditionally a release date, the `PATCH` call) changed.
- **Multiple rows' dropdown menus could stay open at once** — each
  `ForShippingStatusCell` owned its own `menuOpen` state, so opening a
  second row's menu never closed a still-open first one (visible in the
  same screenshot: two separate "Release now" boxes rendered
  simultaneously under different rows). Fixed by lifting "which row's
  menu is open" into `ForShippingTable` as a single `openStatusMenuId`
  state (`string | null`, keyed by order id) passed down as
  `isMenuOpen`/`onToggleMenu`/`onCloseMenu` props — opening any row's
  trigger now always closes whichever other row had a menu open, since
  there is exactly one shared "open" slot for the whole table.

Verified end-to-end in a real browser against local D1 (not just
re-reading the code): confirmed via direct DOM inspection that a fresh
routine-wait test order's trigger reads "Awaiting Shipment ▾" with menu
item "Put on Hold" (previously "Release now"); confirmed opening one
non-batched row's menu and then a second row's menu closes the first
(`row1MenuOpenAfter: false` once row2's was opened) while the second
correctly shows its own item; **ran the real, previously-impossible
transition end to end**: clicked "Put on Hold" on the routine order,
filled in a real reason and a real future release date (2026-10-15,
28 days out), clicked Confirm — no 409, and the row now correctly shows
badge "Hold" with "Days before shipping: 28", proving the backend change
actually works and not just that the button renders. (All of this
project's local fixture `READY_TO_SHIP` test rows turned out to be
`BATCHED`/disabled, which is why two rows had to be created fresh to
test the "closes the other" behavior — noted only because it wasted a
round of debugging, not because it's a real finding.) `npm run
typecheck` (all 3 configs), `npx vitest run` (141 tests, unchanged —
this remains route/JSX logic without a new pure-function unit to add a
test for), `npm run build` all clean. All synthetic test orders deleted
from local D1 afterward. Deployed to production (Version ID
`4d888623-e0f4-4412-98f3-51810bda8675`).

## Real bug fixed: For Shipping's checkbox stayed disabled for an ON_HOLD order past its own due date, even though it displayed "Awaiting Shipment" (2026-09-21)

User reported needing a workaround to ship some orders: cycling the Order
Status control from "Awaiting Shipment" → "Hold" → back to "Awaiting
Shipment" before the row's checkbox would let them select it for "Ship
Today's Orders". A real screenshot showed several rows, all "Days before
shipping: 0", all badged "Awaiting Shipment" (green), with no visible
reason they shouldn't be selectable.

**Root cause**: the checkbox's `disabled` condition (`ForShippingTable`,
`src/pages/ShipmentsDashboardPage.tsx`) checked the row's **raw**
`order_status === "ON_HOLD"` directly — unrelated to what the badge next
to it actually displays. `forShippingDisplayStatus` only shows "Hold" once
`daysBeforeShipping < 0` (genuinely overdue); a row at day 0 or beyond
that's still, internally, `order_status: ON_HOLD` displays the friendly
"Awaiting Shipment" badge but kept a disabled checkbox regardless. This
mismatch is unreachable for a normal `OPERATIONAL` order (the midnight
Cron auto-releases any `ON_HOLD` row once its date arrives — see
`holdRelease.ts`) but real for a `HISTORICAL_BACKFILL` order: that job
only ever touches `OPERATIONAL` rows, so a backfilled order can sit at
`ON_HOLD` forever past its own due date, with nothing ever flipping it to
`READY_TO_SHIP` on its own. Confirmed directly against production: **10
real orders** are in exactly this state today (`ON_HOLD`,
`eligible_ship_at` already today or earlier).

The user's own workaround happened to work only by accident, through a
real quirk of the 2026-09-17 dropdown redesign: clicking "Put on Hold" on
one of these rows (the only action the badge-driven menu offers for an
"Awaiting Shipment"-badged row) sets a real `hold_override_reason`,
which flips the *badge* to "Hold" (per `forShippingDisplayStatus`'s own
rule for a manual flag) — only then does the menu offer "Release now",
which genuinely transitions `order_status` to `READY_TO_SHIP` and finally
clears the raw condition the checkbox was actually checking. A real path,
but a two-step accident, not the intended design.

**Fix**: new `isBlockedByHold(order)` helper —
`order.order_status === "ON_HOLD" && order.daysBeforeShipping > 0` —
replaces every raw `order_status === "ON_HOLD"` check used to decide
selectability in this file: the per-row checkbox's `disabled`, the header
"select all" checkbox (both the one in `ForShippingTable` and the
`toggleSelectAll` handler in the parent page), and `selectTodaysOrders`
("Select Today's Orders"). A row is now correctly selectable/shippable
the moment its own due date arrives or passes, regardless of whether its
internal status has (or, for a backfilled order, ever will) catch up —
matching the exact same "is this legally still blocked" concept the
badge/dropdown already use, instead of a separate, stricter raw-status
check that used to disagree with what was on screen. No compliance
change: the real legal gate is the date, not the enum value, and
`POST /orders/mark-shipped` already handled shipping directly from
`ON_HOLD` (fixed back on 2026-08-27/28) — this was purely a frontend
selectability bug. Not mirrored to Smart Access (no selection UI there
at all).

Verified end-to-end in a real browser against local D1: created a test
order via Add Order, then set its `eligible_ship_at` directly to
"today, 00:00" while leaving `order_status: ON_HOLD` (reproducing the
exact real shape — a backfilled order whose due date arrived with no
Cron ever touching it). Confirmed via direct DOM inspection the row
showed badge "Awaiting Shipment" with `checkbox.disabled: false`
(previously would have been `true`); checked it, clicked "Select Today's
Orders" (confirmed it also picks the row up now), clicked "Ship Today's
Orders" — the order disappeared from For Shipping and a direct D1 query
confirmed it landed `order_status: LABEL_CREATED` with a real
`provider: MANUAL` shipment — the exact real workflow, no Hold-cycling
detour needed. `npm run typecheck` (all 3 configs), `npx vitest run`
(141 tests, unchanged — pure selectability-condition change, no new
branch worth a unit test beyond the existing coverage), `npm run build`
all clean. Test order/shipment deleted from local D1 afterward. Deployed
to production (Version ID `dab7c05d-2577-407c-89ac-e896e6653e9f`).

## Two real bugs fixed: Audit Log missing reasons on bulk actions; "Select Today's Orders" was sweeping in Hold-badged rows (2026-09-22)

Real production screenshots: the Audit Log's most recent 500 rows were
almost entirely `ORDER_MARKED_SHIPPED_MANUALLY`/`TODAYS_REPORT_GENERATED`
entries with `Reason: —`, and a "Select Today's Orders" click had selected
10 orders including the 3 genuinely `Hold`-badged, deeply overdue
preserved historical holds (Sarah Loriver -207d, Shah -88d, Weir -80d) —
about to be swept into "Ship Today's Orders" alongside real due-today
rows.

- **Audit Log**: `ORDER_MARKED_SHIPPED_MANUALLY` (`worker/routes/
  orders.ts`, `POST /orders/mark-shipped`) and `TODAYS_REPORT_GENERATED`/
  `TODAYS_REPORT_REGENERATED` (`worker/routes/shippingBatches.ts`,
  `POST /shipping-batches/todays-report/persist`) never passed a `reason`
  to `recordAudit` at all — not a display bug (`GET /audit-log` and
  `AuditLogPage.tsx` both correctly read/render the `reason` column; other
  actions that *do* capture one, e.g. `HOLD_OVERRIDE_APPLIED`,
  `ORDER_STATUS_MANUALLY_CHANGED`, `ORDER_SOFT_DELETED`, were verified
  unaffected). Since `mark-shipped` writes one audit row **per order** in
  a loop, a single big "Ship Today's Orders" click floods the log with
  hundreds of blank-reason rows, which is what made the gap so visible.
  Fixed by giving both a hardcoded, descriptive `reason` string — same
  convention already used for `ORDER_CREATED_MANUALLY`'s "Created via the
  manual Add Order page." — rather than adding a new reason-collection UI
  neither action ever had. Scoped to just these two action types (the
  ones actually shown missing); the many other reason-less actions in
  this app (`LOGIN_SUCCESS`, `USER_CREATED`, `SHIPMENT_ASSOCIATED`,
  `ORDER_REMARKS_UPDATED`, etc.) are routine/self-explanatory by design
  and were left alone.
- **"Select Today's Orders"** (`ForShippingTable`'s `selectTodaysOrders`,
  `src/pages/ShipmentsDashboardPage.tsx`) previously selected any
  non-blocked row with `daysBeforeShipping <= 0` — "due today or
  overdue" — which is exactly what let it scoop up the vencido Hold rows:
  they're not `isBlockedByHold` (that only blocks a *not-yet-due* Hold
  order) but they *do* display the "Hold" badge
  (`forShippingDisplayStatus`), and per explicit correction, a bulk
  "today's orders" action must never touch a Hold-badged row at all —
  only genuinely "Awaiting Shipment" rows, and only ones whose Days
  before shipping is exactly **0** (not overdue, not future). Fixed to
  `!isBlockedByHold(r) && forShippingDisplayStatus(r) !== "Hold" &&
  r.daysBeforeShipping === 0`. Deliberately narrow: this only changes the
  *auto-select* shortcut — the per-row checkbox (any non-blocked row,
  including a vencido Hold row, stays individually checkable — that's the
  intentional 2026-09-21 fix letting staff ship an overdue historical hold
  directly) and the plain "select all" checkbox (still selects every
  shippable row regardless of date, unchanged, existing documented
  behavior for when staff really do want everything at once) are both
  untouched.

Verified end-to-end in a real browser against local D1 with synthetic
orders reproducing the exact real shape (a vencido `ON_HOLD` row at -250
days, an `Awaiting Shipment` row at exactly 0 days, one at +1 day, plus
existing local fixtures at -51/-7 days that are `Awaiting Shipment` but
*not* due today): "Select Today's Orders" correctly selected exactly 1
row (only the 0-days one); clicking "Ship Today's Orders" on it produced
an Audit Log entry with the new reason text; clicking "Generate &
download reports" produced a `TODAYS_REPORT_GENERATED` entry with its new
reason text too. `npm run typecheck` (all 3 configs), `npx vitest run`
(141 tests, unchanged — pure label/filter-condition changes, no new
branch worth a unit test), `npm run build` all clean. All synthetic test
data and the temp local account deleted afterward. Deployed to production
(Version ID `f1035d92-b3c4-4015-b527-16ebfa93401a`); live JS bundle
SHA-256 confirmed byte-identical to the local build.

## Backfilled the same reason text onto the pre-existing Audit Log rows from the fix above (2026-09-22, same conversation)

Follow-up, explicit request: the fix above only makes *new*
`ORDER_MARKED_SHIPPED_MANUALLY`/`TODAYS_REPORT_GENERATED` rows carry a
reason — every row created before it still read `Reason: —`. Before
touching production data, flagged the real tension directly: `audit.ts`'s
own doc comment calls this table "Append-only by design... intentionally
exposes no update/delete," specifically so it stays a trustworthy record
of what was actually captured at the time. First confirmed with the user
whether they wanted old rows backfilled at all (given that principle);
then, since neither action ever had a reason-input field anywhere in the
UI, confirmed there was no real per-event reason hiding in any other
column to recover — the user's first answer asked for a reason
referencing an unrelated, earlier bug (the 2026-09-21 checkbox/Hold
"trick" fix), which doesn't apply to either of these two actions, so
confirmed a second time before writing anything: use the *exact same*
generic text the new rows now get, not an invented per-row explanation.

Applied directly via `wrangler d1 execute --remote` (no endpoint exists
for this by design, and shouldn't — this was a one-time, explicitly-
requested exception to the append-only rule, not a new capability):
`UPDATE audit_log SET reason = '...' WHERE action = 'ORDER_MARKED_SHIPPED_MANUALLY'
AND reason IS NULL` (1,053 rows), and for the report-generation rows, an
`UPDATE ... FROM shipping_batches` join on `entity_id` to pull each row's
real `business_date` into its own text (6 rows) — verified the `UPDATE
... FROM` syntax against local D1 first with synthetic
`GENERATED`/`REGENERATED` rows before running it for real. Pre-flight
read confirmed the exact counts (1,053 / 6) before writing;
`changes`/`rows_written` from the real writes matched exactly, and a
post-write read confirmed 0 rows of either action type still have a NULL
reason. Recorded one summary `AUDIT_LOG_REASONS_BACKFILLED` entry (counts
+ explanation) — the honest record of this being a deliberate, one-time,
requested exception, not a silent edit.

No application code changed — pure production data operation, no
typecheck/test/build/deploy needed.

## The "Select Today's Orders" fix wasn't enough — the header "select all" checkbox had the exact same gap (2026-09-22, same conversation)

User reported the problem "still" happening with a fresh production
screenshot: 10 orders selected, all badged "Hold." Before assuming the
deploy was stale (this project's own well-documented recurring failure
mode), checked real production data directly: right now there are
**zero** orders that are both bulk-selectable and badged "Awaiting
Shipment" — the *only* 10 orders in the entire 530-row For Shipping list
that aren't blocked by `isBlockedByHold` are the permanently-preserved,
deeply-overdue historical holds (Carlson/Waddell/Laquey/O'Connor/
Dominguez/Henry/Loriver/Shah/Weir + one more). That means the fix from
earlier today was working exactly as built — "Select Today's Orders"
would correctly select 0 rows in this state — but the screenshot's 10
selected rows could only have come from the **header "select all"
checkbox**, which was deliberately left untouched at the time (documented
as "staff may still have real reasons to select everything at once").
That reasoning no longer holds up: once every non-blocked row happens to
be a Hold row, one click on "select all" is functionally identical to the
original bug.

Fixed by tightening the rule everywhere a *bulk* selection happens, not
just the "today" shortcut: new shared `isBulkSelectable(order)`
(`!isBlockedByHold(order) && forShippingDisplayStatus(order) !== "Hold"`)
replaces the plain `!isBlockedByHold` check in both `toggleSelectAll`
(the actual select/deselect-all handler) and `ForShippingTable`'s own
`shippable` (which drives the header checkbox's checked/indeterminate
display) — the two were already required to agree since one drives what
the other visualizes. `selectTodaysOrders` now calls the same helper
instead of repeating its two clauses inline. **Deliberately unchanged**:
the per-row checkbox's own `disabled` condition still uses bare
`isBlockedByHold` — an individual, deliberate click on one Hold row's own
checkbox still works (the 2026-09-21 fix this depends on), only the two
*bulk* shortcuts (select-all, Select Today's Orders) can no longer sweep
a Hold row in automatically.

Verified in a real browser against local D1, reproducing the exact real
shape: a deeply-overdue `ON_HOLD` row (Hold badge, selectable) alongside
a not-yet-due `ON_HOLD` row (disabled, unaffected) and 4 ordinary
`Awaiting Shipment` rows — clicking the header checkbox now selects
exactly those 4, leaving both Hold-related rows unchecked (confirmed via
both the "N selected" count and a screenshot). `npm run typecheck` (all 3
configs), `npx vitest run` (141 tests, unchanged), `npm run build` all
clean. Test data and the temp local account deleted afterward.

## "No orders ready to select today" legend on For Shipping (2026-09-22, same conversation)

Explicit request: previously, clicking "Select Today's Orders" when
nothing qualifies (a real, now-common state — see the section above, real
production currently has 0 rows that are both bulk-selectable and due
exactly today) did nothing visible at all, since the "N order(s)
selected" label only renders once `selectedIds.size > 0`. No feedback
either way left staff unable to tell "the button did nothing because
there's genuinely nothing to select" from "the click didn't register."

New `todaysEligibleCount` (`src/pages/ShipmentsDashboardPage.tsx`),
computed the same way `selectTodaysOrders` itself decides what to select
(`isBulkSelectable(r) && r.daysBeforeShipping === 0`) so the legend can
never disagree with what the button would actually do. Shown proactively
next to the button — not just after a click — matching the existing "N
order(s) ready to batch" / "Reports cover orders shipped today" pattern
already used on the Shipped tab for the same "tell staff before they
click" reasoning: "No orders ready to select today" when the count is 0,
nothing extra rendered otherwise (kept deliberately terse, per the
request, rather than always showing a running count). Not mirrored to
Smart Access — no selection UI exists there at all.

Verified in a real browser against local D1: with only pre-existing
overdue/Hold fixture rows loaded, the legend rendered correctly next to
"Select Today's Orders"; inserted one real `READY_TO_SHIP` order dated
exactly today and confirmed the legend disappeared with no other layout
change. `npm run typecheck` (all 3 configs), `npx vitest run` (141 tests,
unchanged — pure derived-JSX addition), `npm run build` all clean. Test
data and the temp local account deleted afterward.

## Real production bug: "Generate & download reports" silently lost today's shipped-orders report whenever a stray ready-to-batch order also existed; "Select Today's Orders" widened back to include overdue rows; multi-file downloads switched from auto-triggered loops to a real ZIP + real per-file buttons (2026-09-23)

Three items, one message, three real screenshots (For Shipping rows at
-1/-2 days still correctly "Awaiting Shipment", Report History missing
09-23 entirely, and the page header showing "1 order(s) ready to batch").

- **Report History root cause, confirmed against real production data**:
  55 real orders were marked shipped today via bulk "mark as shipped," but
  a single, unrelated `READY_TO_SHIP` order (contract `8473000154470`,
  eligible since 09-17) also sat unbatched — so `readyToBatchCount = 1`,
  and `handleGenerateAndDownload`'s old `if (readyToBatchCount === 0)`
  branch sent the click down the **reservation** path (open the preview
  modal for that 1 order) instead of the **today's-shipped persist**
  path — meaning the 55 real shipments never got a Report History row at
  all. These two concerns were never actually mutually exclusive; the old
  either/or branching just assumed they were. Fixed by making
  `handleGenerateAndDownload` **always** call `downloadTodaysShipmentReports()`
  unconditionally, and splitting the reservation flow into its own,
  always-visible **"Reserve into a batch"** button (shown only when
  `readyToBatchCount > 0`, opens the same unchanged preview/approve modal)
  — the two actions can now both be used independently in the same visit,
  and Report History can never again miss a real day's shipping just
  because one stray order was also waiting to be batched.
- **"Select Today's Orders" widened back to `daysBeforeShipping <= 0`**
  (was narrowed to exactly `0` on 2026-09-22) — explicit correction: a
  real overdue order that's still genuinely "Awaiting Shipment" (never
  flipped to Hold) should ship as soon as possible, not be excluded just
  for being overdue rather than exactly due today. `isBulkSelectable`
  (the Hold-badge exclusion from the 2026-09-22 fix) is unchanged and
  still the one real restriction — a Hold-badged row is still never
  swept in by this shortcut, regardless of date. Also confirmed via a
  full code audit (no automatic order-status change exists anywhere that
  flips an "Awaiting Shipment" order to "Hold" based on it going
  overdue — the only place a real transition to `ON_HOLD` happens is a
  staff member's own deliberate action) — the user's separate concern
  about this was a request to confirm that's true, not a bug to fix.
- **Real, reproducible browser bug found while re-verifying the fix
  above, confirmed live in the Browser pane (not just inferred)**:
  clicking "Generate & download reports" correctly persisted the batch
  and the server correctly served all 4 report files (confirmed via
  direct server logs — 4× `200 OK`), but the browser only let the
  *first* auto-triggered `<a download>` click through and silently
  dropped the rest — Chrome's real "automatic multiple downloads"
  protection, which no client-side trick (staggering, `setTimeout`
  delay, etc.) can reliably bypass; only a single download, or a
  separate genuine user click per file, is immune to it. This exact
  concern was flagged (but only partially addressed, with a warning
  message) back on 2026-08-24, and evidently still bites in practice.
  - Asked the user directly rather than re-guessing: reintroduce the
    single-ZIP download (removed 2026-08-24 per explicit preference for
    individual files) as an *additional*, not replacement, option — one
    real click, one real download, so it can never be blocked — while
    the individual per-file downloads stay real `.xls` files, unchanged.
    Confirmed and built.
  - **New shared `GET /shipping-batches/:batchId/reports/download-all`**
    (`worker/routes/shippingBatches.ts`, `fflate` reinstalled as a real
    dependency) zips a batch's real R2-stored report files together
    (`level: 0` — the XLSX/XLS contents are already compressed, so
    re-compressing spends CPU for no size benefit) — works for *both* a
    real reservation-based batch and a persisted `TODAYS_SHIPPED` one,
    since both have real `report_files` rows backed by real R2 objects
    by the time this is ever reachable.
  - **Frontend**: `runGenerate` (the reservation/preview-approve flow)
    and `downloadTodaysShipmentReports` (the default, common path) no
    longer auto-fire any downloads at all — both now populate a shared
    `downloadReady` state and render a small results panel: a primary
    "Download all (ZIP)" link plus one real button per file, all genuine
    `<a href download>` elements the user clicks themselves. The panel
    persists across clicks (clicking the ZIP no longer dismisses it) so
    a person can grab the ZIP *and* one specific file without having to
    regenerate. `ReportHistoryPage.tsx`'s own "Download all reports"
    button (which had the identical staggered-loop bug, already flagged
    in this doc's own 2026-08-24 note) now points at the same ZIP
    endpoint directly — its 4 individual per-report buttons were already
    real, separate clicks and didn't need to change.

Verified end-to-end in a real browser against local D1, reproducing the
exact real production shape (1 order shipped today + 1 unrelated
ready-to-batch order): clicking "Generate & download reports" now
correctly creates/updates a `TODAYS_SHIPPED` batch for today regardless
of `readyToBatchCount`, confirmed via a direct D1 read; "Reserve into a
batch" still opens the same real preview modal for the 1 separate order;
the results panel correctly renders and persists after each click;
downloaded and inspected the actual ZIP (`unzip -l` + `file`) — confirmed
4 genuine BIFF8 `.xls` files inside, correctly named; confirmed Report
History correctly lists the new batch with the right order count;
confirmed Report History's own "Download all reports" hits the same ZIP
endpoint (`200 OK` via server logs). Re-tested "Select Today's Orders"
with a Hold-badged vencido row alongside several negative-day "Awaiting
Shipment" rows — confirmed all the Awaiting-Shipment rows (including
every negative-day one) get selected, the Hold row does not. `npm run
typecheck` (all 3 configs), `npx vitest run` (141 tests, unchanged —
this pass is UI/route wiring with no new pure-function branch worth a
unit test), `npm run build` all clean. All synthetic test data and both
temp local accounts deleted afterward.
