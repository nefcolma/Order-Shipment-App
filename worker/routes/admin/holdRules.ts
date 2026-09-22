import { Hono } from "hono";
import { getDb } from "../../db/client";
import { recordAudit } from "../../lib/audit";
import { currentCentralDateKey } from "../../lib/centralTime";
import {
  eligibleShipAtInstant,
  pickEffectiveHoldRule,
  resolveHoldStartDateKey,
  DEFAULT_AUTO_HOLD_BUSINESS_DAYS,
  type HoldRuleLike,
} from "../../lib/holdEngine";
import { requireAuth, requireRole, type AppEnv } from "../../middleware/auth";

export const holdRulesRoutes = new Hono<AppEnv>();

// Viewing hold periods is open to any authenticated staff (2026-08-27,
// explicit user request + AskUserQuestion confirmation: read-only for
// non-Admin, same precedent as Smart Access) — only creating/editing a
// rule stays ADMIN-only, gated per-route below rather than via the
// blanket `.use("*", ...)` this router used before.
holdRulesRoutes.use("*", requireAuth);

holdRulesRoutes.get("/", async (c) => {
  const db = getDb(c.env.DB);
  const rules = await db.selectFrom("hold_rules").selectAll().orderBy("state").execute();
  return c.json(rules);
});

/**
 * States currently blocking one or more real orders because the CET
 * import let them through without a hold rule (2026-08-28) — surfaced
 * here so any staff member, not just whoever did the upload, can find
 * and resolve them later from the Hold Rules page. Same visibility as
 * `GET /` (any authenticated staff can see this list; only ADMIN can
 * actually set a rule via `POST /`).
 */
holdRulesRoutes.get("/pending-states", async (c) => {
  const db = getDb(c.env.DB);
  const rows = await db
    .selectFrom("orders")
    .select(["pending_hold_rule_state as state", ({ fn }) => fn.countAll<number>().as("orderCount")])
    .where("pending_hold_rule_state", "is not", null)
    .groupBy("pending_hold_rule_state")
    .orderBy("pending_hold_rule_state")
    .execute();
  return c.json(rows.map((r) => ({ state: r.state as string, orderCount: Number(r.orderCount) })));
});

holdRulesRoutes.post("/", requireRole("ADMIN"), async (c) => {
  const body = await c.req.json().catch(() => null);
  const state = typeof body?.state === "string" ? body.state.trim().toUpperCase() : "";
  const nominalDays = Number(body?.nominal_business_days);
  const allowedVariance = body?.allowed_variance_days !== undefined ? Number(body.allowed_variance_days) : 1;
  // Must default to a bare YYYY-MM-DD date key, never a full ISO
  // timestamp: pickEffectiveHoldRule (worker/lib/holdEngine.ts) compares
  // effective_from as a *string* against a date key, so
  // "2026-09-01T19:30:00.000Z" <= "2026-09-01" is false — a rule created
  // with a timestamp wouldn't actually apply to an import until the next
  // day, silently re-marking its own state as "pending" in the meantime.
  // (Real pre-existing bug, found 2026-09-01 while building the CET
  // import's auto-create path below; the seeded rules were always plain
  // date keys, which is why it never surfaced.)
  const effectiveFrom = typeof body?.effective_from === "string" ? body.effective_from : currentCentralDateKey();

  if (!/^[A-Z]{2}$/.test(state) || !Number.isFinite(nominalDays) || nominalDays < 0) {
    return c.json(
      { error: "INVALID_INPUT", message: "state (2-letter code) and nominal_business_days (>= 0) are required." },
      400,
    );
  }

  const db = getDb(c.env.DB);
  const user = c.get("user");
  const id = crypto.randomUUID();
  const rule = {
    id,
    state,
    nominal_business_days: nominalDays,
    allowed_variance_days: allowedVariance,
    effective_from: effectiveFrom,
    effective_to: null,
    active: 1 as const,
    created_by: user.id,
    updated_by: user.id,
  };

  await db.insertInto("hold_rules").values(rule).execute();
  await recordAudit(db, {
    userId: user.id,
    action: "HOLD_RULE_CREATED",
    entityType: "HOLD_RULE",
    entityId: id,
    newValues: rule,
    correlationId: c.get("correlationId"),
  });

  // A new *active* rule for this state may resolve real orders that were
  // imported and held with no rule to compute a real hold period from yet
  // (2026-08-28 — see pending_hold_rule_state in worker/db/types.ts).
  // Scoped tightly to exactly that marker so this can never touch an
  // order that's ON_HOLD for any other, unrelated reason.
  const resolvedCount = rule.active === 1 ? await resolvePendingOrdersForState(db, rule, user.id, c.get("correlationId")) : 0;

  return c.json({ ...rule, resolvedPendingOrderCount: resolvedCount }, 201);
});

/**
 * Exported so the CET import can reuse it when it auto-creates a rule for
 * an unknown state (2026-09-01) — otherwise orders parked as "pending"
 * before that feature existed would stay stuck on the Hold Rules page
 * while a real rule for their state now exists.
 */
export async function resolvePendingOrdersForState(
  db: ReturnType<typeof getDb>,
  rule: { id: string; state: string; nominal_business_days: number },
  userId: string,
  correlationId: string,
): Promise<number> {
  const pending = await db
    .selectFrom("orders")
    .selectAll()
    .where("pending_hold_rule_state", "=", rule.state)
    .execute();
  if (pending.length === 0) return 0;

  const nowIso = new Date().toISOString();
  const resolvedContractNumbers: string[] = [];

  for (const order of pending) {
    // Counts from the Order Date (Sale Date), falling back to Sale Entry
    // when null — same start-of-count the hold engine uses everywhere as of
    // 2026-09-10 (resolveHoldStartDateKey).
    const eligibleShipAt = eligibleShipAtInstant(resolveHoldStartDateKey(order), rule.nominal_business_days).toISOString();
    const newStatus = rule.nominal_business_days <= 0 ? "READY_TO_SHIP" : "ON_HOLD";
    await db
      .updateTable("orders")
      .set({
        hold_rule_id: rule.id,
        hold_days_applied: rule.nominal_business_days,
        eligible_ship_at: eligibleShipAt,
        pending_hold_rule_state: null,
        order_status: newStatus,
        queue_entered_at: newStatus === "READY_TO_SHIP" ? nowIso : null,
        updated_at: nowIso,
      })
      .where("id", "=", order.id)
      .where("pending_hold_rule_state", "=", rule.state) // guard against a concurrent resolve/edit
      .execute();
    resolvedContractNumbers.push(order.contract_number);
  }

  await recordAudit(db, {
    userId,
    action: "ORDERS_RELEASED_FROM_PENDING_HOLD_RULE",
    entityType: "HOLD_RULE",
    entityId: rule.id,
    newValues: {
      state: rule.state,
      nominalBusinessDays: rule.nominal_business_days,
      resolvedOrderCount: resolvedContractNumbers.length,
      contractNumbers: resolvedContractNumbers,
    },
    reason: `Hold rule created for "${rule.state}" — released ${resolvedContractNumbers.length} order(s) that were imported and held with no rule to compute a real hold period from.`,
    correlationId,
  });

  return resolvedContractNumbers.length;
}

/**
 * Finds the currently-effective hold rule for a state, or auto-creates
 * one at DEFAULT_AUTO_HOLD_BUSINESS_DAYS if none exists yet — the same
 * "don't block on an admin" behavior the CET import has used since
 * 2026-09-01, now shared with the manual "Add Order" endpoint
 * (worker/routes/orders.ts) rather than reimplemented a second time.
 * Always does its own fresh, authoritative lookup (never trusts a
 * caller-supplied "no active rule" flag) so it's safely callable from any
 * context, including one with no other hold-rule data already loaded.
 *
 * `auditContext` lets each caller keep its own exact, pre-existing audit
 * action/reason text on auto-create — imports.ts's real production audit
 * trail is untouched by this refactor. Only fires the audit entry and
 * resolvePendingOrdersForState (real orders parked on this state before
 * a rule existed) when a rule is actually newly created; finding an
 * existing active rule is silent, matching the original inline behavior.
 */
export async function ensureActiveHoldRuleForState(
  db: ReturnType<typeof getDb>,
  state: string,
  todayDateKey: string,
  userId: string,
  correlationId: string,
  auditContext: { action: string; reason: string },
): Promise<{ rule: HoldRuleLike; autoCreated: boolean }> {
  const rows = await db.selectFrom("hold_rules").selectAll().where("state", "=", state).execute();
  const existing = pickEffectiveHoldRule(rows, state, todayDateKey);
  if (existing) return { rule: existing, autoCreated: false };

  const rule = {
    id: crypto.randomUUID(),
    state,
    nominal_business_days: DEFAULT_AUTO_HOLD_BUSINESS_DAYS,
    allowed_variance_days: 1,
    // A bare date key, never a full ISO timestamp — pickEffectiveHoldRule
    // compares this as a string against a date key (see the POST / route
    // above for the real bug this avoided).
    effective_from: todayDateKey,
    effective_to: null,
    active: 1 as const,
    created_by: userId,
    updated_by: userId,
  };
  await db.insertInto("hold_rules").values(rule).execute();
  await recordAudit(db, {
    userId,
    action: auditContext.action,
    entityType: "HOLD_RULE",
    entityId: rule.id,
    newValues: rule,
    reason: auditContext.reason,
    correlationId,
  });
  await resolvePendingOrdersForState(db, rule, userId, correlationId);

  return { rule, autoCreated: true };
}

holdRulesRoutes.patch("/:ruleId", requireRole("ADMIN"), async (c) => {
  const ruleId = c.req.param("ruleId");
  // Adding inline route middleware above widens Hono's param type to
  // `string | undefined` (same quirk already worked around the same way
  // in worker/routes/orders.ts's ADMIN-gated delete route) — guard
  // explicitly rather than passing a possibly-undefined id to Kysely.
  if (!ruleId) return c.json({ error: "INVALID_INPUT" }, 400);
  const db = getDb(c.env.DB);
  const existing = await db.selectFrom("hold_rules").selectAll().where("id", "=", ruleId).executeTakeFirst();
  if (!existing) return c.json({ error: "NOT_FOUND" }, 404);

  const body = await c.req.json().catch(() => null);
  const user = c.get("user");
  const patch: Record<string, unknown> = { updated_by: user.id, updated_at: new Date().toISOString() };

  if (body?.nominal_business_days !== undefined) {
    const days = Number(body.nominal_business_days);
    if (!Number.isFinite(days) || days < 0) {
      return c.json({ error: "INVALID_INPUT", message: "nominal_business_days must be >= 0." }, 400);
    }
    patch.nominal_business_days = days;
  }
  if (body?.allowed_variance_days !== undefined) patch.allowed_variance_days = Number(body.allowed_variance_days);
  if (body?.active !== undefined) patch.active = body.active ? 1 : 0;
  if (body?.effective_to !== undefined) patch.effective_to = body.effective_to;

  await db.updateTable("hold_rules").set(patch).where("id", "=", ruleId).execute();
  const updated = await db.selectFrom("hold_rules").selectAll().where("id", "=", ruleId).executeTakeFirstOrThrow();

  await recordAudit(db, {
    userId: user.id,
    action: "HOLD_RULE_UPDATED",
    entityType: "HOLD_RULE",
    entityId: ruleId,
    previousValues: existing,
    newValues: updated,
    correlationId: c.get("correlationId"),
  });

  return c.json(updated);
});
