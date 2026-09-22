-- Per-order manual override for the Shipped tab's Combined/Individual
-- column. NULL (the default, and the only value every existing
-- order-creation path — CET import, Masterlist backfill — ever produces)
-- means "keep computing this live" (buildShippedPayload's existing
-- tracking-number-sharing / address+name+day prediction, unchanged). Set
-- only by the new manual Add Order page, at creation time. Deliberately
-- scoped to DISPLAY only on the Shipped tab — NOT threaded into
-- shippingBatches.ts's real report-generation grouping, which pairs a
-- specific order with specific siblings and can't be represented by a
-- single order's own flag.
ALTER TABLE orders ADD COLUMN combined_override TEXT
  CHECK (combined_override IN ('COMBINED','INDIVIDUAL'));
