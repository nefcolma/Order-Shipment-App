import type { Kysely } from "kysely";
import type { Database } from "../db/types";
import { upsertJobRun } from "../lib/jobRuns";
import { getAllUnlinkedCandidates } from "../lib/shipmentAutoLink";
import { scanLabelSlice, fillBlankPartnersChunk, SEARCH_SLICE_COUNT } from "../lib/labelSearch";

const JOB_NAME = "easypost_label_search";
// A full pass looks through the last 45 days of EasyPost labels for orders that
// are still missing a tracking number. The webhook does this in real time once
// it is registered; this is the safety net for a missed/failed delivery.
const PASS_EVERY_MS = 24 * 60 * 60 * 1000;
// One 15-minute Cron tick does at most this much, then saves where it stopped.
const TICK_TIME_BUDGET_MS = 150_000;
const TICK_LINK_BUDGET = 150;
const CURSOR_PREFIX = "CURSOR:";

interface Cursor {
  /** Phase 1 (Combined-pair partners) is finished once this is true. */
  partnersDone?: boolean;
  partnerAfterId?: string;
  slice: number;
  beforeId?: string;
  checked: number;
  linked: number;
  startedAt: string;
}

function readCursor(detail: string | null): Cursor | null {
  if (!detail?.startsWith(CURSOR_PREFIX)) return null;
  try {
    return JSON.parse(detail.slice(CURSOR_PREFIX.length)) as Cursor;
  } catch {
    return null;
  }
}

/**
 * Scheduled, automatic version of the "Refresh tracking" label search
 * (2026-10-16, requested by the owner: "programar consultas automáticas").
 * Runs once a day; each Cron tick advances the pass by a bounded amount and
 * stores its position in the job's own job_runs.last_detail (a `CURSOR:{json}`
 * marker while a pass is in progress, a human summary once it completes) so no
 * extra table is needed and a tick that dies half-way just resumes next time.
 * Shipment statuses are NOT handled here — those are refreshed by the webhook
 * and by easypost_reconciliation.
 */
export async function runEasyPostLabelSearchJob(db: Kysely<Database>, apiKey: string | undefined): Promise<void> {
  if (!apiKey) return;
  const row = await db.selectFrom("job_runs").selectAll().where("job_name", "=", JOB_NAME).executeTakeFirst();
  const resumed = readCursor(row?.last_detail ?? null);

  if (!resumed) {
    const lastDone = row?.last_success_at ? new Date(row.last_success_at).getTime() : 0;
    if (Date.now() - lastDone < PASS_EVERY_MS) return; // not due yet
  }

  const cursor: Cursor = resumed ?? { slice: 0, checked: 0, linked: 0, startedAt: new Date().toISOString() };
  const candidates = await getAllUnlinkedCandidates(db);
  const started = Date.now();
  let linksThisTick = 0;

  try {
    // Phase 1: pair partners of orders that already have a tracking number.
    while (!cursor.partnersDone && Date.now() - started < TICK_TIME_BUDGET_MS && linksThisTick < TICK_LINK_BUDGET) {
      const r = await fillBlankPartnersChunk({ db, apiKey, userId: null, afterId: cursor.partnerAfterId });
      cursor.linked += r.filled;
      linksThisTick += r.filled;
      if (r.nextAfterId) cursor.partnerAfterId = r.nextAfterId;
      else cursor.partnersDone = true;
    }

    while (cursor.partnersDone && cursor.slice < SEARCH_SLICE_COUNT) {
      const elapsed = Date.now() - started;
      if (elapsed >= TICK_TIME_BUDGET_MS || linksThisTick >= TICK_LINK_BUDGET) break;

      const r = await scanLabelSlice({
        db,
        apiKey,
        candidates,
        userId: null,
        sourceLabel: "the scheduled label search",
        slice: cursor.slice,
        beforeId: cursor.beforeId,
        timeBudgetMs: Math.min(40_000, TICK_TIME_BUDGET_MS - elapsed),
        linkBudget: TICK_LINK_BUDGET - linksThisTick,
      });
      if (r.listError) throw new Error(r.listError);

      cursor.checked += r.checked;
      const linked = r.newCount + r.updatedCount;
      cursor.linked += linked;
      linksThisTick += linked;
      // Orders linked in this tick must not be offered to later slices.
      if (linked > 0) {
        const stillBlank = await getAllUnlinkedCandidates(db);
        candidates.length = 0;
        candidates.push(...stillBlank);
      }
      if (r.nextBeforeId) cursor.beforeId = r.nextBeforeId;
      else {
        cursor.slice += 1;
        cursor.beforeId = undefined;
      }
    }

    if (cursor.partnersDone && cursor.slice >= SEARCH_SLICE_COUNT) {
      await upsertJobRun(db, JOB_NAME, {
        status: "SUCCESS",
        detail: `Checked ${cursor.checked} EasyPost label(s) from the last 45 days — ${cursor.linked} order(s) linked to a tracking number.`,
      });
    } else {
      await saveCursor(db, row !== undefined, cursor, "SUCCESS", null);
    }
  } catch (err) {
    // Keep the cursor so the next tick resumes; record the failure visibly.
    await saveCursor(db, row !== undefined, cursor, "ERROR", err instanceof Error ? err.message : String(err)).catch(() => {});
    throw err;
  }
}

// Saves the in-progress position WITHOUT touching last_success_at (that only
// advances when a whole pass completes — upsertJobRun does it).
async function saveCursor(db: Kysely<Database>, rowExists: boolean, cursor: Cursor, status: "SUCCESS" | "ERROR", error: string | null): Promise<void> {
  const values = {
    last_run_at: new Date().toISOString(),
    last_status: status,
    last_error: error,
    last_detail: `${CURSOR_PREFIX}${JSON.stringify(cursor)}`,
  };
  if (rowExists) await db.updateTable("job_runs").set(values).where("job_name", "=", JOB_NAME).execute();
  else await db.insertInto("job_runs").values({ job_name: JOB_NAME, last_success_at: null, ...values }).execute();
}
