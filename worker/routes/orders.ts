import { sql } from "kysely";
import { Hono } from "hono";
import { getDb } from "../db/client";
import { compileAuditInsert, recordAudit } from "../lib/audit";
import {
  calculateReleaseDate,
  nextBusinessDay,
  previousBusinessDay,
  computeHoldOutcome,
  pickEffectiveHoldRule,
  resolveHoldStartDateKey,
  DEFAULT_AUTO_HOLD_BUSINESS_DAYS,
} from "../lib/holdEngine";
import { zonedMidnightToUtc, currentCentralDateKey, dateKeyInZone, CENTRAL_TZ } from "../lib/centralTime";
import { daysShippedEarly } from "../lib/earlyShipping";
import { createTracker, EasyPostError } from "../lib/easypost";
import { normalizeEasyPostStatus } from "../lib/shipmentStatus";
import { applyTrackerSnapshot, propagateStatusToOrder } from "../lib/shipmentSync";
import { groupingKey, groupOrdersForShipping, type GroupableOrder } from "../lib/shipmentGrouping";
import { guessCarrierFromTrackingNumber } from "../lib/carrierGuess";
import { ensureActiveHoldRuleForState } from "./admin/holdRules";
import { shipToName } from "./shipmentsDashboard";
import { applyTrackingNumberToShipment } from "./shipments";
import { addressesDiffer, incomingMatchesExisting, parseIncoming } from "../lib/nameConflicts";
import { validateAddressEdit, US_STATE_CODES } from "../lib/addressEdit";
import { validateRecipientNameEdit } from "../lib/recipientNameEdit";
import { findActiveInvoiceForOrder, describeInvoice } from "../lib/billingGuards";
import { requireAuth, requireRole, type AppEnv } from "../middleware/auth";
import { runAtomicBatch } from "../db/batch";
import type { OrderStatus, OrderCategory, NewOrder } from "../db/types";

export const ordersRoutes = new Hono<AppEnv>();
ordersRoutes.use("*", requireAuth);

const ORDER_STATUSES: OrderStatus[] = [
  "ON_HOLD",
  "READY_TO_SHIP",
  "BATCHED",
  "LABEL_CREATED",
  "IN_TRANSIT",
  "DELIVERED",
  "HISTORICAL_UNRECONCILED",
  "DELIVERY_EXCEPTION",
  "ADDRESS_CHANGE_REQUIRED",
  "RETURN_TO_SENDER",
  "CANCELED",
];

// Soft-deleted orders (a reversible "delete" — see /:orderId/soft-delete
// below) are hidden from every normal read, including this one — listed
// before /:orderId so a literal "deleted" segment can't be mistaken for
// an order id regardless of router-matching order.
// 'CANCELLED'-kind soft-deletes deliberately excluded here — per explicit
// user instruction they surface in Shipments' existing Removed/Cancelled
// tab instead (see buildRemovedCancelledPage), not mixed into this
// page. `is not distinct from` isn't available in Kysely's SQLite dialect,
// so pre-migration-0012 rows (soft_delete_kind still NULL) are matched
// explicitly alongside 'DELETED' rather than relying on a NULL default.
ordersRoutes.get("/deleted", async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db
    .selectFrom("orders")
    .leftJoin("users", "users.id", "orders.deleted_by")
    .selectAll("orders")
    .select(["users.email as deletedByEmail"])
    .where("orders.deleted_at", "is not", null)
    .where((eb) => eb.or([eb("orders.soft_delete_kind", "=", "DELETED"), eb("orders.soft_delete_kind", "is", null)]))
    .orderBy("orders.deleted_at", "desc")
    .limit(500)
    .execute();
  return c.json(rows);
});

ordersRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const q = c.req.query();

  let query = db.selectFrom("orders").selectAll().where("deleted_at", "is", null);

  if (q.contract_number) query = query.where("contract_number", "=", q.contract_number.trim());
  if (q.state) query = query.where("state", "=", q.state.trim().toUpperCase());
  if (q.order_status && ORDER_STATUSES.includes(q.order_status as OrderStatus)) {
    query = query.where("order_status", "=", q.order_status as OrderStatus);
  }
  if (q.import_mode === "OPERATIONAL" || q.import_mode === "HISTORICAL_BACKFILL") {
    query = query.where("import_mode", "=", q.import_mode);
  }
  if (q.name) {
    const pattern = `%${q.name.trim()}%`;
    query = query.where((eb) =>
      eb.or([
        eb("purchaser_name", "like", pattern),
        eb("shipping_recipient_name", "like", pattern),
        eb("beneficiary_name", "like", pattern),
      ]),
    );
  }
  if (q.sale_entry_from) query = query.where("sale_entry_date", ">=", q.sale_entry_from);
  if (q.sale_entry_to) query = query.where("sale_entry_date", "<=", q.sale_entry_to);

  const limit = Math.min(Number(q.limit) || 50, 200);
  const offset = Math.max(Number(q.offset) || 0, 0);

  const [rows, totalRow] = await Promise.all([
    query.orderBy("created_at", "desc").limit(limit).offset(offset).execute(),
    query.clearSelect().select(({ fn }) => [fn.countAll<number>().as("count")]).executeTakeFirst(),
  ]);

  return c.json({ orders: rows, total: totalRow?.count ?? 0, limit, offset });
});

interface DetectGroupingBody {
  category: OrderCategory;
  purchaser_name?: string;
  shipping_recipient_name: string;
  primary_street_address?: string;
  city: string;
  state: string;
  zip: string;
  sale_date: string;
}

/**
 * Live preview for the manual "Add Order" page: as staff type a new
 * order's details, this predicts Combined/Individual the same way the app
 * would once the order actually exists — never writes anything (fires on
 * every debounced keystroke, including abandoned form state).
 *
 * 2026-09-14: uses the one, single, app-wide definition of "combined" —
 * groupingKey() (same Order Date + same delivery address,
 * worker/lib/shipmentGrouping.ts) — the same rule buildShippedPayload
 * (worker/routes/shipmentsDashboard.ts) now uses for its own display.
 * Previously had a separate tracking-number-based path when staff typed a
 * tracking number in at creation time; dropped per explicit user
 * correction — a tracking number isn't a reliable signal for this (see the
 * 2026-09-14 note on groupingKey's own doc comment), and having two
 * different rules here and on the Shipped tab is exactly the kind of
 * duplicated-logic-drifts-apart risk this app has been burned by before.
 * Matches against every existing order at the same address/date/category —
 * not just pre-shipment ones — since the rule no longer depends on
 * shipment status at all.
 *
 * 2026-09-30 / 2026-10-05: also respects MAX_COMBINED_GROUP_SIZE (now 2 —
 * combined shipments are pairs) — sharing an address+date is no longer
 * enough on its own once 2+ real orders already share it (see
 * shipmentGrouping.ts, whose groupOrdersForShipping decides pair
 * membership deterministically by state/name regardless of the order this
 * draft is appended in below) — so "matches" now reports specifically the
 * order this draft would physically pack with, not every order that merely
 * shares its address+date (which, once the existing orders already form a
 * complete pair, can be zero even though same-key orders exist).
 *
 * Deliberately does not consult any existing order's `combined_override`
 * — that column only corrects one order's own Shipped-tab display after
 * the fact; it says nothing about whether a brand-new order should
 * predict as combined with it.
 */
ordersRoutes.post("/detect-grouping", async (c) => {
  const db = getDb(c.env.DB);
  const body = (await c.req.json().catch(() => null)) as DetectGroupingBody | null;
  if (!body) return c.json({ error: "INVALID_INPUT" }, 400);

  const state = (body.state ?? "").trim().toUpperCase();
  const city = (body.city ?? "").trim();
  const zip = (body.zip ?? "").trim();
  if (!state || !city || !zip || !body.category) {
    return c.json({ suggested: "INDIVIDUAL", basis: "NONE", matches: [] });
  }

  const draft: GroupableOrder = {
    shipping_recipient_source: "MANUAL",
    beneficiary_last_name: null,
    purchaser_name: body.purchaser_name?.trim() || null,
    shipping_recipient_name: body.shipping_recipient_name?.trim() || "",
    primary_street_address: body.primary_street_address?.trim() || null,
    city,
    state,
    zip,
    sale_date: body.sale_date || null,
    sale_entry_date: body.sale_date || "",
  };
  const draftKey = groupingKey(draft);

  const candidates = await db
    .selectFrom("orders")
    .select([
      "id",
      "contract_number",
      "shipping_recipient_name",
      "category",
      "shipping_recipient_source",
      "beneficiary_last_name",
      "purchaser_name",
      "primary_street_address",
      "city",
      "state",
      "zip",
      "sale_date",
      "sale_entry_date",
    ])
    .where("category", "=", body.category)
    .where("deleted_at", "is", null)
    .where("city", "=", city)
    .where("state", "=", state)
    .where("zip", "=", zip)
    .execute();

  const sameKeyExisting = candidates.filter((o) => groupingKey(o) === draftKey);
  const grouped = groupOrdersForShipping([...sameKeyExisting, draft]);
  const draftEntry = grouped.find((g) => g.order === draft)!;
  const chunkMates = grouped.filter((g) => g.groupKey === draftEntry.groupKey && g.order !== draft).map((g) => g.order as (typeof sameKeyExisting)[number]);

  return c.json({
    suggested: draftEntry.isCombined ? "COMBINED" : "INDIVIDUAL",
    basis: draftEntry.isCombined ? "ADDRESS_DATE" : "NONE",
    matches: chunkMates.map((o) => ({ orderId: o.id, contractNumber: o.contract_number, name: shipToName(o) })),
  });
});

/**
 * Creates a single, brand-new real order — the manual "Add Order" page's
 * only backend call. For a genuinely missing real order (the exact gap
 * this app's own reconciliation work kept running into: real orders that
 * exist in the business but never came through a CET/Masterlist import).
 *
 * Any authenticated staff (no ADMIN gate) — matches this app's consistent
 * precedent for order-mutation endpoints (Hold/Release, mark-shipped,
 * soft-delete, remarks all follow this; only the permanent hard-delete and
 * the ±1-day hold override stay ADMIN-only).
 *
 * Real hold data is always computed via the same shared logic the CET
 * import uses (ensureActiveHoldRuleForState + computeHoldOutcome,
 * worker/lib/holdEngine.ts / worker/routes/admin/holdRules.ts) — even
 * when a tracking number is supplied, so the order has real, meaningful
 * hold history — but order_status is then force-set to LABEL_CREATED
 * (queue_entered_at cleared), the same "a real shipment overrides our own
 * hold bookkeeping" rule POST /mark-shipped already applies.
 *
 * Every order needs a real source_import_batch_id (NOT NULL FK) — one
 * fresh import_batches row is created per submission, named so it's
 * self-explanatory in the CET Uploads "Recent imports" list rather than
 * hidden there.
 */
ordersRoutes.post("/", async (c) => {
  const db = getDb(c.env.DB);
  const user = c.get("user");
  const body = await c.req.json().catch(() => null);

  const contractNumber = typeof body?.contract_number === "string" ? body.contract_number.trim() : "";
  const category = body?.category === "SMART" || body?.category === "LEGACY" ? (body.category as OrderCategory) : null;
  const shippingRecipientName = typeof body?.shipping_recipient_name === "string" ? body.shipping_recipient_name.trim() : "";
  const saleDate = typeof body?.sale_date === "string" ? body.sale_date.trim() : "";
  const primaryStreetAddress = typeof body?.primary_street_address === "string" ? body.primary_street_address.trim() : "";
  const city = typeof body?.city === "string" ? body.city.trim() : "";
  const state = typeof body?.state === "string" ? body.state.trim().toUpperCase() : "";
  const zip = typeof body?.zip === "string" ? body.zip.trim() : "";
  const purchaserName = typeof body?.purchaser_name === "string" ? body.purchaser_name.trim() : "";
  const primaryPhoneRaw = typeof body?.primary_phone_raw === "string" ? body.primary_phone_raw.trim() : "";
  const specialComments = typeof body?.special_comments === "string" ? body.special_comments.trim() : "";
  const trackingNumber = typeof body?.tracking_number === "string" ? body.tracking_number.trim() : "";
  const carrier = typeof body?.carrier === "string" ? body.carrier.trim() : "";
  const combinedOverride = body?.combined_override === "COMBINED" || body?.combined_override === "INDIVIDUAL" ? body.combined_override : null;

  if (
    !contractNumber ||
    !category ||
    !shippingRecipientName ||
    !/^\d{4}-\d{2}-\d{2}$/.test(saleDate) ||
    !primaryStreetAddress ||
    !city ||
    !/^[A-Z]{2}$/.test(state) ||
    !zip
  ) {
    return c.json(
      {
        error: "INVALID_INPUT",
        message: "Order Number, Category, Ship To - Name, Order Date, Street Address, City, State (2-letter), and ZIP are required.",
      },
      400,
    );
  }

  const existing = await db.selectFrom("orders").select(["id", "deleted_at"]).where("contract_number", "=", contractNumber).executeTakeFirst();
  if (existing) {
    return c.json(
      {
        error: "DUPLICATE_CONTRACT_NUMBER",
        message: existing.deleted_at
          ? `Order Number ${contractNumber} already exists but was deleted — restore it from Deleted Orders instead of creating a new one.`
          : `Order Number ${contractNumber} already exists.`,
      },
      409,
    );
  }

  const nowIso = new Date().toISOString();
  const todayKey = currentCentralDateKey();
  const correlationId = c.get("correlationId");

  const { rule, autoCreated } = await ensureActiveHoldRuleForState(db, state, todayKey, user.id, correlationId, {
    action: "HOLD_RULE_AUTO_CREATED_FROM_MANUAL_ORDER",
    reason: `State "${state}" had no hold rule configured when Order ${contractNumber} was added manually — auto-created at ${DEFAULT_AUTO_HOLD_BUSINESS_DAYS} nominal business day(s) as a placeholder so the order isn't blocked. Review and set this state's real hold period on the Hold Rules page.`,
  });

  const outcome = computeHoldOutcome({
    importMode: "OPERATIONAL",
    hasActiveRule: true,
    rule,
    state,
    // Manual Add Order has no separate "Sale Entry" concept — the one date
    // the user types is the Order Date, and the hold counts forward from it
    // (2026-09-10, see resolveHoldStartDateKey).
    holdStartDateKey: saleDate,
    nowIso,
  });

  const hasTracking = Boolean(trackingNumber);
  const orderStatus = hasTracking ? "LABEL_CREATED" : outcome.orderStatus;
  const queueEnteredAt = hasTracking ? null : outcome.queueEnteredAt;

  const orderId = crypto.randomUUID();
  const importBatchId = crypto.randomUUID();
  const shipmentId = hasTracking ? crypto.randomUUID() : null;

  const rawSourceRow = JSON.stringify({
    contract_number: contractNumber,
    category,
    purchaser_name: purchaserName || null,
    shipping_recipient_name: shippingRecipientName,
    sale_date: saleDate,
    primary_street_address: primaryStreetAddress,
    city,
    state,
    zip,
    primary_phone_raw: primaryPhoneRaw || null,
    special_comments: specialComments || null,
    tracking_number: trackingNumber || null,
    carrier: carrier || null,
  });

  const newOrder: NewOrder = {
    id: orderId,
    contract_number: contractNumber,
    sale_date: saleDate,
    sale_entry_date: saleDate,
    purchaser_name: purchaserName || null,
    primary_street_address: primaryStreetAddress,
    secondary_address: null,
    city,
    state_raw: state,
    state,
    zip: zip || null,
    primary_phone_raw: primaryPhoneRaw || null,
    primary_phone_normalized: primaryPhoneRaw ? primaryPhoneRaw.replace(/\D/g, "") : null,
    email_raw: null,
    email_normalized: null,
    beneficiary_name: null,
    beneficiary_last_name: null,
    beneficiary_first_name: null,
    beneficiary_middle_name: null,
    beneficiary_prefix: null,
    sales_type_cd: null,
    sales_status_cd: null,
    sales_need_type_cd: null,
    special_comments: specialComments || null,
    shipping_recipient_name: shippingRecipientName,
    shipping_recipient_source: "MANUAL",
    hold_rule_id: rule.id,
    hold_days_applied: outcome.holdDays,
    eligible_ship_at: outcome.eligibleShipAt,
    queue_entered_at: queueEnteredAt,
    order_status: orderStatus,
    import_mode: "OPERATIONAL",
    category,
    source_import_batch_id: importBatchId,
    source_row_number: 1,
    raw_source_row: rawSourceRow,
    combined_override: combinedOverride,
  };

  const queries = [
    db
      .insertInto("import_batches")
      .values({
        id: importBatchId,
        import_mode: "OPERATIONAL",
        category,
        original_filename: `Manual entry — Order ${contractNumber}`,
        file_hash: `MANUAL_ENTRY:${crypto.randomUUID()}`,
        storage_location: "manual-entry/no-file",
        uploaded_by: user.id,
        status: "IMPORTED",
        total_rows: 1,
        imported_rows: 1,
        duplicate_rows: 0,
        error_rows: 0,
        immediate_queue_rows: orderStatus === "READY_TO_SHIP" ? 1 : 0,
        held_rows: orderStatus === "ON_HOLD" ? 1 : 0,
        completed_at: nowIso,
      })
      .compile(),
    db.insertInto("orders").values(newOrder).compile(),
  ];

  if (hasTracking && shipmentId) {
    queries.push(
      db
        .insertInto("shipments")
        .values({
          id: shipmentId,
          order_id: orderId,
          provider: "MANUAL",
          tracking_number: null,
          normalized_status: "UNKNOWN",
          label_created_at: nowIso,
        })
        .compile(),
    );
  }

  await runAtomicBatch(c.env.DB, queries);

  let easypostRegistered = false;
  let easypostError: string | null = null;
  if (hasTracking && shipmentId) {
    const guessedCarrier = carrier || guessCarrierFromTrackingNumber(trackingNumber) || "";
    const result = await applyTrackingNumberToShipment(
      db,
      c.env.EASYPOST_API_KEY,
      shipmentId,
      trackingNumber,
      guessedCarrier,
      user.id,
      correlationId,
      "SHIPMENT_ASSOCIATED_MANUAL_ORDER_CREATION",
      `Tracking number entered while manually adding Order ${contractNumber}.`,
    );
    easypostRegistered = result.easypostRegistered;
    easypostError = result.easypostError;
  }

  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_CREATED_MANUALLY",
    entityType: "ORDER",
    entityId: orderId,
    newValues: newOrder,
    reason: "Created via the manual Add Order page.",
    correlationId,
  });

  const createdOrder = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow();
  const createdShipment = shipmentId ? await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirst() : null;

  return c.json(
    {
      order: createdOrder,
      shipment: createdShipment,
      easypostRegistered,
      easypostError,
      holdRuleAutoCreated: autoCreated ? { state, nominalBusinessDays: rule.nominal_business_days } : null,
    },
    201,
  );
});

ordersRoutes.get("/:orderId", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const [auditTrail, shipments, batches] = await Promise.all([
    db
      .selectFrom("audit_log")
      .selectAll()
      .where("entity_type", "=", "ORDER")
      .where("entity_id", "=", orderId)
      .orderBy("timestamp", "asc")
      .execute(),
    db.selectFrom("shipments").selectAll().where("order_id", "=", orderId).execute(),
    db
      .selectFrom("shipping_batch_orders")
      .innerJoin("shipping_batches", "shipping_batches.id", "shipping_batch_orders.shipping_batch_id")
      .select(["shipping_batches.id", "shipping_batches.batch_number", "shipping_batches.business_date", "shipping_batches.status"])
      .where("shipping_batch_orders.order_id", "=", orderId)
      .execute(),
  ]);

  return c.json({ ...order, auditTrail, shipments, batches });
});

ordersRoutes.post("/:orderId/hold-override", requireRole("ADMIN"), async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);
  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  if (order.order_status !== "ON_HOLD") {
    return c.json(
      { error: "INVALID_STATE", message: "Only an order currently ON_HOLD can have its release date overridden." },
      409,
    );
  }

  const body = await c.req.json().catch(() => null);
  const revisedDate = typeof body?.revised_date === "string" ? body.revised_date : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

  if (!/^\d{4}-\d{2}-\d{2}$/.test(revisedDate) || !reason) {
    return c.json({ error: "INVALID_INPUT", message: "revised_date (YYYY-MM-DD) and reason are required." }, 400);
  }

  // Both the nominal release date and the floor below count from the Order
  // Date (Sale Date), matching the hold engine's own start-of-count as of
  // 2026-09-10 — see resolveHoldStartDateKey.
  const holdStartDateKey = resolveHoldStartDateKey(order);
  const nominalDate = calculateReleaseDate(holdStartDateKey, order.hold_days_applied);

  // Never negative (spec §3): the revised date can't be earlier than the
  // Order Date — which for a zero-day-hold state (nominal === order date)
  // means no earlier than the nominal date itself.
  if (revisedDate < holdStartDateKey) {
    return c.json(
      { error: "INVALID_OVERRIDE", message: "The revised date cannot be earlier than the Order Date." },
      422,
    );
  }

  const allowedDates = new Set([previousBusinessDay(nominalDate), nominalDate, nextBusinessDay(nominalDate)]);
  if (!allowedDates.has(revisedDate)) {
    return c.json(
      {
        error: "INVALID_OVERRIDE",
        message: "The revised date must be within 1 business day of the calculated release date.",
      },
      422,
    );
  }

  const user = c.get("user");
  const previousEligibleShipAt = order.eligible_ship_at;
  const newEligibleShipAt = zonedMidnightToUtc(revisedDate, CENTRAL_TZ).toISOString();
  const dayDelta = revisedDate === nominalDate ? 0 : revisedDate > nominalDate ? 1 : -1;
  const nowIso = new Date().toISOString();

  await db
    .updateTable("orders")
    .set({
      eligible_ship_at: newEligibleShipAt,
      ...shipDateChangeFields(previousEligibleShipAt, newEligibleShipAt, nowIso),
      hold_override_days: dayDelta,
      hold_override_reason: reason,
      hold_override_by: user.id,
      hold_override_at: nowIso,
      updated_at: nowIso,
    })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "HOLD_OVERRIDE_APPLIED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: { eligible_ship_at: previousEligibleShipAt },
    newValues: { eligible_ship_at: newEligibleShipAt, dayDelta, revisedDate },
    reason,
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow();
  return c.json(updated);
});

/**
 * The "Date changed" marker (migration 0028): every manual change of the Expected Ship Date stamps when it happened —
 * but only when the date really moves, so re-saving the same date leaves no tag. ship_date_previous keeps the ORIGINAL
 * date (the one before the first manual change; COALESCE never overwrites it), which is what staff compare against.
 */
function shipDateChangeFields(previous: string, next: string, nowIso: string) {
  if (previous === next) return {};
  return { ship_date_changed_at: nowIso, ship_date_previous: sql<string>`coalesce(ship_date_previous, ${previous})` };
}

// Manual status toggle for the For Shipping tab's status dropdown
// (Hold ⇄ Awaiting Shipment) — open to any authenticated staff, not
// ADMIN-gated like hold-override above (confirmed with the user: For
// Shipping is an everyday operations page). Deliberately a separate,
// more permissive path from hold-override: that endpoint only nudges the
// calculated release date by ±1 business day, whereas this one is a full
// manual override in either direction, always reasoned and audited.
// hold_override_days is cleared (not carried over) since it specifically
// means "day delta from the nominal date," which no longer applies once a
// full manual override has been made.
ordersRoutes.patch("/:orderId/status", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);
  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const targetStatus = body?.status;
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if ((targetStatus !== "ON_HOLD" && targetStatus !== "READY_TO_SHIP") || !reason) {
    return c.json({ error: "INVALID_INPUT", message: "status ('ON_HOLD' or 'READY_TO_SHIP') and reason are required." }, 400);
  }

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const previousValues = { order_status: order.order_status, eligible_ship_at: order.eligible_ship_at };

  if (targetStatus === "READY_TO_SHIP") {
    if (order.order_status !== "ON_HOLD") {
      return c.json({ error: "INVALID_STATE", message: "Only an order currently on Hold can be released this way." }, 409);
    }
    if (order.pending_hold_rule_state) {
      return c.json(
        {
          error: "PENDING_HOLD_RULE",
          message: `This order can't be released — state "${order.pending_hold_rule_state}" doesn't have a hold rule configured yet. Set one on the Hold Rules page first.`,
        },
        409,
      );
    }
    await db
      .updateTable("orders")
      .set({
        order_status: "READY_TO_SHIP",
        eligible_ship_at: nowIso,
        ...shipDateChangeFields(order.eligible_ship_at, nowIso, nowIso),
        hold_override_days: null,
        hold_override_reason: reason,
        hold_override_by: user.id,
        hold_override_at: nowIso,
        updated_at: nowIso,
      })
      .where("id", "=", orderId)
      .execute();
  } else {
    // 2026-09-17: also allow this from ON_HOLD, not just READY_TO_SHIP —
    // lets staff turn a routine, not-yet-due wait (which displays as
    // "Awaiting Shipment" per forShippingDisplayStatus, so the For
    // Shipping dropdown's "Put on Hold" action must actually work on it)
    // into a real, dated, reason-carrying manual hold. Previously this
    // 409'd for any order that wasn't exactly READY_TO_SHIP.
    if (order.order_status !== "READY_TO_SHIP" && order.order_status !== "ON_HOLD") {
      return c.json(
        {
          error: "INVALID_STATE",
          message:
            order.order_status === "BATCHED"
              ? "This order is already reserved in a shipping batch — void the batch first to change its status."
              : "Only an order currently Awaiting Shipment or already on Hold can be put on Hold.",
        },
        409,
      );
    }
    // A parked order (no real hold rule for its state yet) has no real
    // release date to move — resolving that has its own path (creating
    // the state's hold rule, which auto-releases everything parked on
    // it). Let staff hand-editing this one order's date create a
    // real-looking `eligible_ship_at` while `pending_hold_rule_state`
    // stays set would leave those two fields disagreeing about whether
    // this order is safe to ever auto-release.
    if (order.order_status === "ON_HOLD" && order.pending_hold_rule_state) {
      return c.json(
        {
          error: "PENDING_HOLD_RULE",
          message: `This order is parked waiting on a hold rule for state "${order.pending_hold_rule_state}" — set one on the Hold Rules page first.`,
        },
        409,
      );
    }
    const releaseDate = typeof body?.release_date === "string" ? body.release_date : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) {
      return c.json({ error: "INVALID_INPUT", message: "release_date (YYYY-MM-DD) is required when re-applying Hold." }, 400);
    }
    if (releaseDate < currentCentralDateKey()) {
      return c.json({ error: "INVALID_INPUT", message: "release_date can't be in the past." }, 422);
    }
    await db
      .updateTable("orders")
      .set({
        order_status: "ON_HOLD",
        eligible_ship_at: zonedMidnightToUtc(releaseDate, CENTRAL_TZ).toISOString(),
        ...shipDateChangeFields(order.eligible_ship_at, zonedMidnightToUtc(releaseDate, CENTRAL_TZ).toISOString(), nowIso),
        hold_override_days: null,
        hold_override_reason: reason,
        hold_override_by: user.id,
        hold_override_at: nowIso,
        updated_at: nowIso,
      })
      .where("id", "=", orderId)
      .execute();
  }

  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_STATUS_MANUALLY_CHANGED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues,
    newValues: { status: targetStatus },
    reason,
    correlationId: c.get("correlationId"),
  });

  const updatedOrder = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow();
  return c.json(updatedOrder);
});

ordersRoutes.post("/:orderId/shipments", async (c) => {
  if (!c.env.EASYPOST_API_KEY) {
    return c.json(
      { error: "EASYPOST_NOT_CONFIGURED", message: "EasyPost isn't configured on this deployment yet." },
      503,
    );
  }

  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const trackingNumber = typeof body?.tracking_number === "string" ? body.tracking_number.trim() : "";
  const carrier = typeof body?.carrier === "string" ? body.carrier.trim() : "";

  if (!trackingNumber) {
    return c.json({ error: "INVALID_INPUT", message: "tracking_number is required." }, 400);
  }

  const user = c.get("user");
  const nowIso = new Date().toISOString();

  let tracker;
  try {
    tracker = await createTracker(c.env.EASYPOST_API_KEY, trackingNumber, carrier || undefined);
  } catch (err) {
    const message = err instanceof EasyPostError ? JSON.stringify(err.body) : "Could not reach EasyPost.";
    return c.json({ error: "EASYPOST_REQUEST_FAILED", message }, 502);
  }

  const shipmentId = crypto.randomUUID();
  await db
    .insertInto("shipments")
    .values({
      id: shipmentId,
      order_id: orderId,
      shipping_batch_id: order.active_shipping_batch_id,
      provider: "EASYPOST",
      provider_tracker_id: tracker.id,
      carrier: tracker.carrier,
      tracking_number: tracker.tracking_code,
      normalized_status: normalizeEasyPostStatus(tracker.status),
      provider_status: tracker.status,
      label_created_at: nowIso,
      last_synced_at: nowIso,
    })
    .execute();

  // LABEL_CREATED first, then let the tracker's real status move the order forward (2026-12-01: this used to run
  // after the snapshot and reset already-delivered orders back to LABEL_CREATED).
  if (order.order_status === "BATCHED" || order.order_status === "READY_TO_SHIP") {
    await db
      .updateTable("orders")
      .set({ order_status: "LABEL_CREATED", updated_at: nowIso })
      .where("id", "=", orderId)
      .execute();
  }

  const shipment = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  await applyTrackerSnapshot(db, shipment, tracker);
  await propagateStatusToOrder(db, orderId, normalizeEasyPostStatus(tracker.status), nowIso);

  await recordAudit(db, {
    userId: user.id,
    action: "SHIPMENT_ASSOCIATED",
    entityType: "ORDER",
    entityId: orderId,
    newValues: { shipmentId, trackingNumber, carrier: tracker.carrier },
    correlationId: c.get("correlationId"),
  });

  const updated = await db.selectFrom("shipments").selectAll().where("id", "=", shipmentId).executeTakeFirstOrThrow();
  return c.json(updated, 201);
});

/**
 * Deletes a single order, permanently. Blocked (409) if it already has a
 * real shipment/label — same "before a label is created" line the customer
 * portal's own cancel-shipment rule uses (CLAUDE.md); once a label exists
 * the order has real-world fulfillment history that shouldn't be erasable.
 */
ordersRoutes.delete("/:orderId", requireRole("ADMIN"), async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason) return c.json({ error: "INVALID_INPUT", message: "reason is required." }, 400);

  // The shipment-presence guard exists to stop an accidental hard delete of
  // a *live* order's only shipment record. It's skipped when the order is
  // already soft-deleted (deleted_at set) — that staging step is itself the
  // deliberate review this guard exists to force, so requiring it *again*
  // here would make "permanently delete" from the Deleted Orders page
  // (where every listed row already has a real shipment/label, by design —
  // see DeleteOrderButton's "more permissive than hard delete" note) always
  // fail with no way to actually complete the action it's the button for.
  const existingShipment = await db.selectFrom("shipments").selectAll().where("order_id", "=", orderId).executeTakeFirst();
  if (!order.deleted_at && existingShipment) {
    return c.json(
      {
        error: "ORDER_ALREADY_SHIPPED",
        message: "Cannot delete: this order already has a shipping label/tracking record.",
      },
      409,
    );
  }

  // An order whose shipment is on an active billing invoice can't be removed
  // from under it (FK + it would corrupt the invoice) — void/discard first.
  const billedOn = await findActiveInvoiceForOrder(db, orderId);
  if (billedOn) {
    return c.json(
      { error: "ORDER_BILLED", message: `Cannot delete: this order is on ${describeInvoice(billedOn)}. Void or discard that invoice first.` },
      409,
    );
  }

  const affectedBatches = await db
    .selectFrom("shipping_batch_orders")
    .select("shipping_batch_id")
    .where("order_id", "=", orderId)
    .execute();

  // Real bug found live in production: shipment_events (the per-webhook
  // tracking history for a shipment) also has a hard FK to shipments(id)
  // with no ON DELETE CASCADE — missed in the first pass over this cascade
  // because that pass only searched for tables referencing orders(id), not
  // ones referencing shipments(id) a level down. A real shipment with any
  // tracking history at all (confirmed against production: 3 of the first
  // 7 rows this button was tried on had 10 events each) failed this exact
  // FK check the moment shipments.deleteFrom ran, one row before the fix.
  const eventCount = existingShipment
    ? (await db.selectFrom("shipment_events").select(({ fn }) => fn.countAll<number>().as("count")).where("shipment_id", "=", existingShipment.id).executeTakeFirstOrThrow()).count
    : 0;

  const deleteQueries = [
    db.deleteFrom("shipping_batch_orders").where("order_id", "=", orderId).compile(),
    db.updateTable("import_issues").set({ existing_order_id: null }).where("existing_order_id", "=", orderId).compile(),
    // Only reached when order.deleted_at was set (the guard above already
    // rejects a real shipment on a still-live order) — neither FK has an
    // ON DELETE CASCADE, so both have to go before the order below, and
    // shipment_events before shipments specifically (it's the one
    // referencing shipments, not the other way around).
    ...(existingShipment
      ? [
          // Events of EVERY shipment of the order, not just the first: an order
          // can carry a re-send (a second shipments row — 2026-10-15), and
          // leaving its events behind would trip the FK on the delete below.
          db
            .deleteFrom("shipment_events")
            .where("shipment_id", "in", db.selectFrom("shipments").select("id").where("order_id", "=", orderId))
            .compile(),
          db.deleteFrom("shipments").where("order_id", "=", orderId).compile(),
        ]
      : []),
    db.deleteFrom("orders").where("id", "=", orderId).compile(),
  ];

  try {
    await runAtomicBatch(c.env.DB, deleteQueries);
  } catch (err) {
    return c.json(
      { error: "DELETE_FAILED", message: err instanceof Error ? err.message : "Could not delete this order." },
      500,
    );
  }

  for (const { shipping_batch_id } of affectedBatches) {
    const { count } = await db
      .selectFrom("shipping_batch_orders")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .where("shipping_batch_id", "=", shipping_batch_id)
      .executeTakeFirstOrThrow();
    await db.updateTable("shipping_batches").set({ order_count: count }).where("id", "=", shipping_batch_id).execute();
  }

  const user = c.get("user");
  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_DELETED",
    entityType: "ORDER",
    entityId: orderId,
    // Includes the shipment row (when one existed) — this is the only
    // remaining record of it once this batch commits, same "audit_log is
    // the only surviving record" reasoning already used elsewhere for a
    // permanent delete.
    // A count, not the full events (a well-tracked shipment can have many,
    // each with its own raw_payload JSON — dumping all of them into one
    // audit_log column isn't practical, same reasoning already used
    // elsewhere in this app for a large bulk action's audit entry).
    previousValues: existingShipment ? { order, shipment: existingShipment, shipmentEventCount: eventCount } : order,
    reason,
    correlationId: c.get("correlationId"),
  });

  return c.json({ deleted: true });
});

/**
 * Reversible "soft delete" — the everyday-use alternative to the hard
 * DELETE above. Open to any authenticated staff (not ADMIN-only) since
 * being undoable removes the reason the hard delete is restricted, the
 * same reasoning already used for PATCH /:orderId/status re-applying
 * Hold/Release. Deliberately more permissive than the hard delete: no
 * shipment-presence block, since nothing is actually destroyed and a
 * mistake can always be undone from the Deleted Orders page. Still blocks
 * BATCHED, matching PATCH /:orderId/status's own precedent — an order
 * reserved in an active shipping batch needs the batch voided first, not
 * a status/visibility change out from under that reservation.
 */
ordersRoutes.post("/:orderId/soft-delete", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);
  if (order.deleted_at) return c.json({ error: "ALREADY_DELETED", message: "This order is already deleted." }, 409);
  if (order.order_status === "BATCHED") {
    return c.json(
      { error: "INVALID_STATE", message: "This order is already reserved in a shipping batch — void the batch first." },
      409,
    );
  }

  const body = await c.req.json().catch(() => null);
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!reason) return c.json({ error: "INVALID_INPUT", message: "reason is required." }, 400);
  const kind = body?.kind === "CANCELLED" ? "CANCELLED" : "DELETED";

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  await db
    .updateTable("orders")
    .set({ deleted_at: nowIso, deleted_by: user.id, deleted_reason: reason, soft_delete_kind: kind, updated_at: nowIso })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: kind === "CANCELLED" ? "ORDER_SOFT_CANCELLED" : "ORDER_SOFT_DELETED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: { deleted_at: null },
    newValues: { deleted_at: nowIso, deleted_reason: reason, soft_delete_kind: kind },
    reason,
    correlationId: c.get("correlationId"),
  });

  return c.json({ deleted: true });
});

ordersRoutes.post("/:orderId/restore", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);
  if (!order.deleted_at) return c.json({ error: "NOT_DELETED", message: "This order isn't deleted." }, 409);

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  await db
    .updateTable("orders")
    .set({ deleted_at: null, deleted_by: null, deleted_reason: null, soft_delete_kind: null, updated_at: nowIso })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_RESTORED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: { deleted_at: order.deleted_at, deleted_reason: order.deleted_reason, soft_delete_kind: order.soft_delete_kind },
    newValues: { deleted_at: null },
    correlationId: c.get("correlationId"),
  });

  return c.json({ restored: true });
});

/**
 * Resolves one open name conflict on an order (2026-10-14): a later CET file
 * carried the same Order Number under a different name, and the import kept
 * that row as a DUPLICATE_NAME_CONFLICT issue instead of discarding it.
 *
 *   KEEP_CURRENT — leave the order untouched; the conflict is closed so it
 *                  stops being highlighted (re-uploading the same file won't
 *                  raise it again either).
 *   USE_NEW      — the order takes the uploaded row's names and delivery
 *                  address. Deliberately NOT state / dates / hold / status /
 *                  shipment: those drive the legally-required hold period
 *                  and the shipping workflow, and a different spelling of a
 *                  name is not a reason to touch them.
 *
 * Any authenticated staff (same tier as remarks / Hold-Release), audited
 * with the full before/after. Blocked while the order is reserved in a
 * shipping batch — the batch's report was already generated from the old
 * data, so void it first (same rule as soft-delete and Hold).
 */
ordersRoutes.post("/:orderId/name-conflicts/:issueId/resolve", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  const issueId = c.req.param("issueId");
  if (!orderId || !issueId) return c.json({ error: "INVALID_INPUT" }, 400);

  const body = await c.req.json().catch(() => null);
  const action = body?.action;
  if (action !== "KEEP_CURRENT" && action !== "USE_NEW") {
    return c.json({ error: "INVALID_INPUT", message: "action must be KEEP_CURRENT or USE_NEW." }, 400);
  }

  const issue = await db
    .selectFrom("import_issues")
    .selectAll()
    .where("id", "=", issueId)
    .where("issue_code", "=", "DUPLICATE_NAME_CONFLICT")
    .where("existing_order_id", "=", orderId)
    .executeTakeFirst();
  if (!issue) return c.json({ error: "NOT_FOUND", message: "That name conflict doesn't exist." }, 404);
  if (issue.resolved_at) {
    return c.json({ error: "ALREADY_RESOLVED", message: "This name conflict was already resolved." }, 409);
  }

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const correlationId = c.get("correlationId");

  if (action === "KEEP_CURRENT") {
    await db
      .updateTable("import_issues")
      .set({ resolved_at: nowIso, resolved_by: user.id, resolution_notes: "Kept the name already on file." })
      .where("id", "=", issueId)
      .execute();
    await recordAudit(db, {
      userId: user.id,
      action: "ORDER_NAME_CONFLICT_KEPT_CURRENT",
      entityType: "ORDER",
      entityId: orderId,
      newValues: { issueId, keptName: order.shipping_recipient_name, rejectedName: parseIncoming(issue.incoming_value)?.shippingRecipientName ?? null },
      reason: "Kept the name already on file over the one in a later upload.",
      correlationId,
    });
    return c.json({ resolved: true, action });
  }

  const incoming = parseIncoming(issue.incoming_value);
  if (!incoming) {
    return c.json({ error: "INVALID_STATE", message: "The uploaded row's data is missing, so it can't be applied." }, 409);
  }
  if (order.order_status === "BATCHED") {
    return c.json(
      { error: "INVALID_STATE", message: "This order is already reserved in a shipping batch — void the batch first." },
      409,
    );
  }

  const orEmpty = (v: string) => (v.trim() ? v.trim() : null);

  // Apply only what actually differs: the same person at a new address keeps
  // the name already on file (the upload may just spell it in another format),
  // and the same address with a corrected name keeps the address.
  const nameDiffers = !incomingMatchesExisting(incoming.shippingRecipientName, order);
  const addressDiffers = addressesDiffer(order, incoming);

  // A different STATE is not swapped here: the state drives the hold period
  // (and which rule applies), so changing it silently could release an order
  // early or hold it needlessly. Handle it by hand, or keep the current one.
  if (addressDiffers && incoming.state && incoming.state !== order.state) {
    return c.json(
      {
        error: "STATE_DIFFERS",
        message: `The uploaded row is for a different state (${incoming.state}, on file ${order.state}). The state sets the hold period, so it can't be swapped here — choose "Keep current", then change the state with the address pencil (it recalculates the hold).`,
      },
      409,
    );
  }

  const nameChanges = nameDiffers
    ? {
        purchaser_name: orEmpty(incoming.purchaserName),
        shipping_recipient_name: incoming.shippingRecipientName,
        shipping_recipient_source: incoming.shippingRecipientSource,
        beneficiary_name: orEmpty(incoming.beneficiaryName),
        beneficiary_last_name: orEmpty(incoming.beneficiaryLastName),
        beneficiary_first_name: orEmpty(incoming.beneficiaryFirstName),
        beneficiary_middle_name: orEmpty(incoming.beneficiaryMiddleName),
        beneficiary_prefix: orEmpty(incoming.beneficiaryPrefix),
      }
    : {};
  const addressChanges = addressDiffers
    ? {
        primary_street_address: orEmpty(incoming.primaryStreetAddress),
        secondary_address: orEmpty(incoming.secondaryAddress),
        city: orEmpty(incoming.city),
        // An empty uploaded ZIP never erases one already on file.
        ...(orEmpty(incoming.zip) ? { zip: orEmpty(incoming.zip) } : {}),
      }
    : {};
  const changes = { ...nameChanges, ...addressChanges };
  const recipientNameChanged =
    nameDiffers && (incoming.shippingRecipientName ?? "").trim() !== (order.shipping_recipient_name ?? "").trim();
  const previous = Object.fromEntries(
    Object.keys(changes).map((k) => [k, (order as unknown as Record<string, unknown>)[k]]),
  );
  const appliedLabel = [nameDiffers ? "name" : null, addressDiffers ? "delivery address" : null].filter(Boolean).join(" and ");

  await runAtomicBatch(c.env.DB, [
    ...(Object.keys(changes).length > 0
      ? [
          db
            .updateTable("orders")
            // Applying an uploaded delivery address counts as an edited address (row highlight, migration 0025), and
            // an uploaded name that changes the shipping recipient counts as an edited name (migration 0026 — Logistics
            // must check the label). Kept out of `changes` so the audit values still list only the order's own fields.
            .set({
              ...changes,
              updated_at: nowIso,
              ...(addressDiffers ? { address_edited_at: nowIso } : {}),
              ...(recipientNameChanged ? { recipient_name_edited_at: nowIso } : {}),
            })
            .where("id", "=", orderId)
            .compile(),
        ]
      : []),
    db
      .updateTable("import_issues")
      .set({
        resolved_at: nowIso,
        resolved_by: user.id,
        resolution_notes: appliedLabel
          ? `Replaced the ${appliedLabel} on file with the uploaded ${appliedLabel}.`
          : "The order already matched the uploaded row; nothing to change.",
      })
      .where("id", "=", issueId)
      .compile(),
  ]);

  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_NAME_CONFLICT_USED_NEW",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: previous,
    newValues: { issueId, ...changes },
    reason: appliedLabel
      ? `Used the uploaded ${appliedLabel} over the one on file (order was "${order.shipping_recipient_name}", upload said "${incoming.shippingRecipientName}").`
      : "Chose the uploaded row, but the order already matched it.",
    correlationId,
  });

  return c.json({ resolved: true, action, applied: { name: nameDiffers, address: addressDiffers } });
});

/**
 * Bulk "mark as shipped" for orders whose label was purchased through some
 * channel other than this app's own POST /:orderId/shipments — e.g. a real
 * bulk EasyPost label purchase using the reports this app generates, which
 * never calls back to this app's webhook because it wasn't created via our
 * own association flow (see the EasyPost investigation notes in CLAUDE.md).
 * Creates a shipment row with no tracking number yet (added later via
 * PATCH /api/v1/shipments/:id/tracking-number) rather than blocking on one.
 */
ordersRoutes.post("/mark-shipped", async (c) => {
  const db = getDb(c.env.DB);
  const body = await c.req.json().catch(() => null);
  const orderIds = Array.isArray(body?.orderIds) ? body.orderIds.filter((id: unknown) => typeof id === "string") : [];
  if (orderIds.length === 0) return c.json({ error: "INVALID_INPUT", message: "orderIds is required." }, 400);

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const todayKey = currentCentralDateKey();
  const skippedOrderIds: string[] = [];
  let markedCount = 0;

  for (const orderId of orderIds) {
    const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
    if (!order) {
      skippedOrderIds.push(orderId);
      continue;
    }

    const existingShipment = await db.selectFrom("shipments").select("id").where("order_id", "=", orderId).executeTakeFirst();
    if (existingShipment) {
      skippedOrderIds.push(orderId);
      continue;
    }

    const shipmentId = crypto.randomUUID();
    await db
      .insertInto("shipments")
      .values({
        id: shipmentId,
        order_id: orderId,
        shipping_batch_id: order.active_shipping_batch_id,
        provider: "MANUAL",
        tracking_number: null,
        carrier: null,
        normalized_status: "UNKNOWN",
        label_created_at: nowIso,
      })
      .execute();

    // Also covers ON_HOLD (not just BATCHED/READY_TO_SHIP) — the normal
    // For Shipping checkbox flow can never reach here with an ON_HOLD
    // order (its row checkbox is disabled specifically for that status),
    // but a direct call to this endpoint is a real path for recording an
    // order that's genuinely already shipped despite this app's own hold
    // bookkeeping not having caught up — same "a real shipment record is
    // ground truth over our own status" principle already applied to the
    // EasyPost auto-link path (2026-08-27: used for 2 real WA orders that
    // were still ON_HOLD here but already physically shipped).
    if (order.order_status === "BATCHED" || order.order_status === "READY_TO_SHIP" || order.order_status === "ON_HOLD") {
      await db.updateTable("orders").set({ order_status: "LABEL_CREATED", updated_at: nowIso }).where("id", "=", orderId).execute();
    }

    // Logistics can ship the next day's orders early on a light day (Shipments →
    // For Shipping → "Add Tomorrow's Orders"). The hold date itself is not
    // changed, so the audit row is what keeps an early shipment visible.
    const earlyDays = daysShippedEarly(order.eligible_ship_at, todayKey);
    await recordAudit(db, {
      userId: user.id,
      action: "ORDER_MARKED_SHIPPED_MANUALLY",
      entityType: "ORDER",
      entityId: orderId,
      newValues: earlyDays > 0 ? { shipmentId, shippedEarlyDays: earlyDays, expectedShipDate: dateKeyInZone(new Date(order.eligible_ship_at)) } : { shipmentId },
      // 2026-09-22: this action had no reason recorded at all, leaving the
      // Audit Log with hundreds of blank "Reason: —" rows for every bulk
      // "Ship Today's Orders" click — same hardcoded-descriptive-reason
      // convention already used for ORDER_CREATED_MANUALLY above.
      reason:
        "Marked as shipped via the Shipments page (For Shipping → Ship Today's Orders / Mark as Shipped)." +
        (earlyDays > 0 ? ` Shipped ${earlyDays} day(s) before its Expected Ship Date.` : ""),
      correlationId: c.get("correlationId"),
    });

    markedCount += 1;
  }

  return c.json({ markedCount, skippedOrderIds });
});

/** Free-text notes column ("Remarks" in the Shipments Dashboard) — stored on the order, editable by any staff user. */
ordersRoutes.patch("/:orderId/remarks", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const remarks = typeof body?.special_comments === "string" ? body.special_comments.trim() : "";

  await db
    .updateTable("orders")
    .set({ special_comments: remarks || null, updated_at: new Date().toISOString() })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "ORDER_REMARKS_UPDATED",
    entityType: "ORDER",
    entityId: orderId,
    newValues: { special_comments: remarks || null },
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, special_comments: remarks || null });
});

/**
 * Whether a change of STATE recalculates this order's hold (2026-11-25). Returns null when it does — the order is
 * OPERATIONAL, has no shipment, is ON_HOLD or READY_TO_SHIP and has no manual hold date — or the reason its dates are
 * kept. Shared by the save (PATCH /:orderId/address) and its preview (GET /:orderId/state-change-preview), so the
 * notice in the dialog can never promise something the save doesn't do.
 */
async function stateChangeKeepsDatesReason(
  db: ReturnType<typeof getDb>,
  order: { id: string; order_status: OrderStatus; import_mode: string; hold_override_reason: string | null },
): Promise<string | null> {
  const shipmentCount = Number(
    (await db.selectFrom("shipments").select(({ fn }) => fn.countAll<number>().as("n")).where("order_id", "=", order.id).executeTakeFirstOrThrow()).n,
  );
  const unshipped = shipmentCount === 0 && (order.order_status === "ON_HOLD" || order.order_status === "READY_TO_SHIP");
  const manual = order.hold_override_reason !== null;
  if (order.import_mode === "OPERATIONAL" && unshipped && !manual) return null;
  return !unshipped
    ? "The order already shipped (or isn't waiting to ship), so its dates are not changed."
    : manual
      ? "This order has a manual hold date, so it is kept — change the Expected Ship Date by hand if needed."
      : "Historical orders keep their dates.";
}

/**
 * Read-only preview for the address dialog (2026-11-25, explicit request: tell the user, the moment they pick a new
 * state, that the order's ship date would change because of it). Computes exactly what the save would — same rule
 * lookup, same calculation from the Order Date — but writes nothing: a state with no hold rule is previewed with the
 * placeholder the save would create, without creating it.
 */
ordersRoutes.get("/:orderId/state-change-preview", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);
  const state = (c.req.query("state") ?? "").trim().toUpperCase();
  if (!(US_STATE_CODES as readonly string[]).includes(state)) {
    return c.json({ error: "INVALID_INPUT", message: "state must be a US state code (two letters, like NV)." }, 400);
  }
  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND", message: "That order doesn't exist." }, 404);

  const current = { currentState: order.state, currentEligibleShipAt: order.eligible_ship_at };
  if (state === order.state) return c.json({ ...current, willRecalculate: false, note: null });
  const keepReason = await stateChangeKeepsDatesReason(db, order);
  if (keepReason !== null) return c.json({ ...current, willRecalculate: false, note: keepReason });

  const rows = await db.selectFrom("hold_rules").selectAll().where("state", "=", state).execute();
  const existing = pickEffectiveHoldRule(rows, state, currentCentralDateKey());
  const holdStartDateKey = resolveHoldStartDateKey(order);
  const outcome = computeHoldOutcome({
    importMode: "OPERATIONAL",
    hasActiveRule: true,
    rule: existing ?? { id: "preview", nominal_business_days: DEFAULT_AUTO_HOLD_BUSINESS_DAYS },
    state,
    holdStartDateKey,
    nowIso: new Date().toISOString(),
  });
  return c.json({
    ...current,
    willRecalculate: true,
    note: null,
    holdStartDateKey,
    holdDays: outcome.holdDays,
    newEligibleShipAt: outcome.eligibleShipAt,
    newStatus: outcome.orderStatus,
    placeholderRule: !existing,
  });
});

/**
 * Edit the delivery address of an order already loaded into the app (2026-10-30): Address 1 (the street, with the
 * apartment/unit inside it), City and ZIP. Any authenticated staff — same tier as remarks / Expected Ship Date /
 * Hold-Release — but a REASON is required and the change is written to the Audit Log, with the address before and
 * after, in the SAME atomic batch as the update itself, so a changed address can never exist without its record.
 *
 * The STATE is not editable here: it sets the hold period, so changing it silently could release an order early
 * or hold it needlessly (see worker/lib/addressEdit.ts). Nothing about the hold, status or shipment is touched.
 *
 * Refused while the order is reserved in a shipping batch (that batch's report was already generated from the old
 * address — void it first, same rule as Hold, soft-delete and the name-conflict review) and while the order is
 * deleted/cancelled (restore it first). An order that already shipped CAN be edited — it corrects our record
 * (the package itself is not redirected), which the page says in the dialog.
 */
ordersRoutes.patch("/:orderId/address", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND", message: "That order doesn't exist." }, 404);
  if (order.deleted_at) {
    return c.json({ error: "INVALID_STATE", message: "This order was deleted or cancelled — restore it first to edit its address." }, 409);
  }
  if (order.order_status === "BATCHED") {
    return c.json(
      { error: "INVALID_STATE", message: "This order is already reserved in a shipping batch — void the batch first (its report was generated from the old address)." },
      409,
    );
  }

  const body = await c.req.json().catch(() => null);
  const checked = validateAddressEdit(body ?? {}, order);
  if (!checked.ok) return c.json({ error: "INVALID_INPUT", message: checked.message }, 400);

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const before = {
    primary_street_address: order.primary_street_address,
    city: order.city,
    state: order.state,
    zip: order.zip,
    primary_phone_raw: order.primary_phone_raw,
  };

  // A new STATE means a different hold period (2026-11-25). For an order that hasn't shipped and whose dates come
  // from the automatic rule, the hold is recalculated from its Order Date with the new state's rule — the same
  // calculation a CET import makes. An order with a manual hold/override keeps the date a person chose, and a
  // shipped or historical order has nothing to recalculate; the response says which case applied.
  const holdUpdate: Partial<Pick<NewOrder, "hold_rule_id" | "hold_days_applied" | "eligible_ship_at" | "order_status" | "queue_entered_at" | "pending_hold_rule_state">> = {};
  let hold: { recalculated: boolean; note: string; eligibleShipAt: string; orderStatus: OrderStatus; holdDays: number } | null = null;
  if (checked.changedFields.includes("state")) {
    const newState = checked.next.state as string;
    const keepReason = await stateChangeKeepsDatesReason(db, order);
    if (keepReason === null) {
      const { rule, autoCreated } = await ensureActiveHoldRuleForState(db, newState, currentCentralDateKey(), user.id, c.get("correlationId"), {
        action: "HOLD_RULE_AUTO_CREATED_FROM_STATE_EDIT",
        reason: `State "${newState}" had no hold rule when Order ${order.contract_number}'s state was changed to it — auto-created at ${DEFAULT_AUTO_HOLD_BUSINESS_DAYS} nominal day(s) as a placeholder. Review and set this state's real hold period on the Hold Rules page.`,
      });
      const outcome = computeHoldOutcome({
        importMode: "OPERATIONAL",
        hasActiveRule: true,
        rule,
        state: newState,
        holdStartDateKey: resolveHoldStartDateKey(order),
        nowIso,
      });
      holdUpdate.hold_rule_id = rule.id;
      holdUpdate.hold_days_applied = outcome.holdDays;
      holdUpdate.eligible_ship_at = outcome.eligibleShipAt;
      holdUpdate.order_status = outcome.orderStatus;
      holdUpdate.pending_hold_rule_state = null;
      if (outcome.orderStatus === "READY_TO_SHIP") holdUpdate.queue_entered_at = order.queue_entered_at ?? nowIso;
      hold = {
        recalculated: true,
        note: `Hold recalculated with ${newState}'s rule (${outcome.holdDays} day(s) from the Order Date)${autoCreated ? ` — ${newState} had no hold rule, so a ${DEFAULT_AUTO_HOLD_BUSINESS_DAYS}-day placeholder was created; review it on Hold Rules` : ""}.`,
        eligibleShipAt: outcome.eligibleShipAt,
        orderStatus: outcome.orderStatus,
        holdDays: outcome.holdDays,
      };
    } else {
      hold = {
        recalculated: false,
        note: keepReason,
        eligibleShipAt: order.eligible_ship_at,
        orderStatus: order.order_status,
        holdDays: order.hold_days_applied,
      };
    }
  }

  // The state column is NOT NULL, so it is only ever set to a real code (validateAddressEdit guarantees one).
  const { state: changedState, ...addressChanges } = checked.changes;
  await runAtomicBatch(c.env.DB, [
    // address_edited_at is what makes the Shipments tables highlight the row (migration 0025).
    db
      .updateTable("orders")
      .set({ ...addressChanges, ...(changedState ? { state: changedState } : {}), ...holdUpdate,
        ...(holdUpdate.eligible_ship_at ? shipDateChangeFields(order.eligible_ship_at, holdUpdate.eligible_ship_at, nowIso) : {}),
        updated_at: nowIso,
        address_edited_at: nowIso,
      })
      .where("id", "=", orderId)
      .compile(),
    compileAuditInsert(db, {
      userId: user.id,
      action: "ORDER_ADDRESS_EDITED",
      entityType: "ORDER",
      entityId: orderId,
      // The reason is exactly what the staff member typed; the order number and the before/after details sit in
      // the values so the Audit Log can show what changed without anyone having to look the order up.
      previousValues: {
        orderNumber: order.contract_number,
        ...before,
        ...(hold?.recalculated ? { eligible_ship_at: order.eligible_ship_at, hold_days_applied: order.hold_days_applied, order_status: order.order_status } : {}),
      },
      newValues: {
        orderNumber: order.contract_number,
        ...checked.next,
        ...(hold?.recalculated ? { eligible_ship_at: hold.eligibleShipAt, hold_days_applied: hold.holdDays, order_status: hold.orderStatus } : {}),
        changedFields: checked.changedFields,
      },
      reason: checked.reason,
      correlationId: c.get("correlationId"),
    }),
  ]);

  return c.json({
    ok: true,
    changedFields: checked.changedFields,
    hold,
    order: { id: orderId, ...checked.next, updated_at: nowIso },
  });
});

/**
 * Edit the shipping recipient name of an order already loaded into the app (2026-11-09) — a customer can ask
 * Logistics to address the package to someone else. Same rules as the address edit above: any authenticated staff,
 * a REASON is required, and the change and its Audit Log entry (name before and after) go in one atomic batch.
 *
 * Only `shipping_recipient_name` changes (the "Ship To - Name" and the reports' Delivery Address/Name); purchaser and
 * beneficiary stay as the CET file had them. Refused while the order is reserved in a shipping batch (its report was
 * generated with the old name — void it first) and while deleted/cancelled. A shipped order CAN be edited: it corrects
 * our record, and the "Check label name" tag tells Logistics that the label bought earlier still has the old name.
 */
ordersRoutes.patch("/:orderId/recipient-name", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND", message: "That order doesn't exist." }, 404);
  if (order.deleted_at) {
    return c.json({ error: "INVALID_STATE", message: "This order was deleted or cancelled — restore it first to edit its name." }, 409);
  }
  if (order.order_status === "BATCHED") {
    return c.json(
      { error: "INVALID_STATE", message: "This order is already reserved in a shipping batch — void the batch first (its report was generated with the old name)." },
      409,
    );
  }

  const body = await c.req.json().catch(() => null);
  const checked = validateRecipientNameEdit(body ?? {}, order.shipping_recipient_name);
  if (!checked.ok) return c.json({ error: "INVALID_INPUT", message: checked.message }, 400);

  const user = c.get("user");
  const nowIso = new Date().toISOString();

  await runAtomicBatch(c.env.DB, [
    // recipient_name_edited_at highlights the row and shows the "Check label name" tag (migration 0026).
    db
      .updateTable("orders")
      .set({ shipping_recipient_name: checked.name, updated_at: nowIso, recipient_name_edited_at: nowIso })
      .where("id", "=", orderId)
      .compile(),
    compileAuditInsert(db, {
      userId: user.id,
      action: "ORDER_RECIPIENT_NAME_EDITED",
      entityType: "ORDER",
      entityId: orderId,
      previousValues: { orderNumber: order.contract_number, shipping_recipient_name: order.shipping_recipient_name },
      newValues: { orderNumber: order.contract_number, shipping_recipient_name: checked.name },
      reason: checked.reason,
      correlationId: c.get("correlationId"),
    }),
  ]);

  return c.json({
    ok: true,
    order: {
      id: orderId,
      shipping_recipient_name: checked.name,
      shipToName: shipToName({ shipping_recipient_name: checked.name, category: order.category }),
      updated_at: nowIso,
    },
  });
});

/**
 * Free-form manual edit of Expected Ship Date (eligible_ship_at) — any
 * authenticated staff, same "simple set-and-audit" pattern as remarks
 * above. Distinct from the two existing, more constrained ways this field
 * already changes: the ADMIN-only ±1-day hold-override, and PATCH
 * /:orderId/status's Hold/Release transitions (which also flip
 * order_status). This one only ever touches the date, regardless of
 * current status — for the common case of just re-scheduling something
 * without changing anything else about it.
 *
 * The past-date rule mirrors PATCH /:orderId/status's own Hold-target
 * check, but only when the order is *currently* ON_HOLD: the midnight
 * release Cron job auto-releases any OPERATIONAL order whose
 * eligible_ship_at is already in the past, so allowing a past date here
 * on a still-legally-held order would let it slip out from under the
 * hold period this app exists to enforce, on the Cron's very next tick.
 * For any other status this field has no such side effect — it's just a
 * display/sort value — so no restriction applies.
 */
ordersRoutes.patch("/:orderId/eligible-ship-date", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const date = typeof body?.date === "string" ? body.date : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: "INVALID_INPUT", message: "date (YYYY-MM-DD) is required." }, 400);
  }
  if (!reason) return c.json({ error: "INVALID_INPUT", message: "reason is required." }, 400);
  if (order.order_status === "ON_HOLD" && date < currentCentralDateKey()) {
    return c.json({ error: "INVALID_INPUT", message: "This order is still on Hold — the new date can't be in the past." }, 422);
  }

  const user = c.get("user");
  const nowIso = new Date().toISOString();
  const newEligibleShipAt = zonedMidnightToUtc(date, CENTRAL_TZ).toISOString();
  await db
    .updateTable("orders")
    .set({
      eligible_ship_at: newEligibleShipAt,
      ...shipDateChangeFields(order.eligible_ship_at, newEligibleShipAt, nowIso),
      updated_at: nowIso,
    })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: user.id,
    action: "ORDER_EXPECTED_SHIP_DATE_EDITED",
    entityType: "ORDER",
    entityId: orderId,
    previousValues: { eligible_ship_at: order.eligible_ship_at },
    newValues: { eligible_ship_at: newEligibleShipAt },
    reason,
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, eligible_ship_at: newEligibleShipAt });
});

// Manual Yes/No invoice-sent marker for the Shipped tab's Invoice column
// (replaces the honest "—" placeholder shown while there's no real
// billing/invoice system — Milestone 7 isn't built). Same pattern as
// remarks above: any authenticated staff, simple set-and-audit.
ordersRoutes.patch("/:orderId/invoice", async (c) => {
  const db = getDb(c.env.DB);
  const orderId = c.req.param("orderId");
  if (!orderId) return c.json({ error: "INVALID_INPUT" }, 400);

  const order = await db.selectFrom("orders").select("id").where("id", "=", orderId).executeTakeFirst();
  if (!order) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const invoiceSent = body?.invoice_sent;
  if (invoiceSent !== "YES" && invoiceSent !== "NO" && invoiceSent !== null) {
    return c.json({ error: "INVALID_INPUT", message: "invoice_sent must be 'YES', 'NO', or null." }, 400);
  }

  await db
    .updateTable("orders")
    .set({ invoice_sent: invoiceSent, updated_at: new Date().toISOString() })
    .where("id", "=", orderId)
    .execute();

  await recordAudit(db, {
    userId: c.get("user").id,
    action: "ORDER_INVOICE_STATUS_UPDATED",
    entityType: "ORDER",
    entityId: orderId,
    newValues: { invoice_sent: invoiceSent },
    correlationId: c.get("correlationId"),
  });

  return c.json({ ok: true, invoice_sent: invoiceSent });
});
