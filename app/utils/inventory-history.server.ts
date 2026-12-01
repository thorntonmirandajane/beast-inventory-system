// History for the forecasting tab.
//
// The tab itself is assembled from live sources on every load: Current
// Completed from inventory_items, Current in Gallatin from ShipHero,
// Unfulfilled and Programmed from the two Shopify stores. None of those keep a
// dated copy, so a past date can only come from one of two places:
//
//   1. inventory_snapshots, written once a day from the numbers the tab has
//      already fetched. Exact, but only from the day the table started filling.
//   2. A rewind of inventory_logs. Covers Current Completed only, and only as
//      far back as the ledger is trustworthy — see RECONSTRUCTION_CAVEAT.
//
// loadHistory() prefers the snapshot and falls back to the rewind.

import prisma from "../db.server";

// Manual grid edits on the Inventory page did not write an inventory_logs row
// until 2026-12-01, so a rewind across any earlier edit silently drifts by the
// size of that edit. Everything else (receiving, production, transfers,
// disposals, fulfillment deductions) has always been logged.
export const RECONSTRUCTION_CAVEAT =
  "Rebuilt by rewinding the inventory ledger. Manual edits made on the Inventory page before 2026-12-01 were not recorded in that ledger, so counts from before then can drift.";

// ============================================================
// Mountain-time calendar days
// ============================================================

const MT_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Denver",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export const mtDay = (d: Date): string => MT_DAY.format(d);
export const mtToday = (): string => mtDay(new Date());

/** Noon UTC on a YMD is the same Mountain calendar day at any offset. */
export const ymdToDate = (ymd: string): Date => new Date(`${ymd}T12:00:00Z`);

export const isYmd = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s);

/**
 * The UTC instant at which a Mountain calendar day ends. Mountain offsets are
 * whole hours, so the boundary always lands exactly on an hour and probing
 * hourly finds it precisely rather than approximately.
 */
export function endOfMtDayUtc(ymd: string): Date {
  const start = new Date(`${ymd}T00:00:00Z`);
  for (let h = 0; h <= 48; h++) {
    const probe = new Date(start.getTime() + h * 3600_000);
    if (MT_DAY.format(probe) > ymd) return probe;
  }
  // Unreachable for any real offset; fail loudly rather than return a wrong day.
  throw new Error(`Could not find the Mountain-time end of ${ymd}`);
}

// ============================================================
// Capture
// ============================================================

export interface SnapshotRow {
  skuId: string;
  currentCompleted: number;
  currentInGallatin: number | null;
  unfulfilledQty: number | null;
  programmedQty: number | null;
}

export interface CaptureResult {
  day: string;
  written: number;
  filledGaps: number;
  skipped: boolean;
}

/**
 * Record today's numbers in one statement.
 *
 * Safe to call on every page view. The newest reading wins on all four
 * columns, so a day's row ends up holding the last state the tab was in that
 * day. The three integration-fed columns are COALESCEd the newest-first way
 * round, which means an outage writing null can never wipe out a number
 * already recorded, and a null left by an earlier outage still gets filled.
 */
export async function captureDailySnapshot(
  rows: SnapshotRow[],
  day: string = mtToday()
): Promise<CaptureResult> {
  if (rows.length === 0) return { day, written: 0, filledGaps: 0, skipped: true };

  const dayDate = new Date(`${day}T00:00:00Z`);

  const existing = await prisma.inventorySnapshot.findMany({
    where: { day: dayDate },
    select: {
      skuId: true,
      currentInGallatin: true,
      unfulfilledQty: true,
      programmedQty: true,
    },
  });
  const byId = new Map(existing.map((e) => [e.skuId, e]));

  let filledGaps = 0;
  for (const row of rows) {
    const prior = byId.get(row.skuId);
    if (!prior) continue;
    if (
      (prior.currentInGallatin === null && row.currentInGallatin !== null) ||
      (prior.unfulfilledQty === null && row.unfulfilledQty !== null) ||
      (prior.programmedQty === null && row.programmedQty !== null)
    ) {
      filledGaps++;
    }
  }

  const values: unknown[] = [];
  const groups = rows.map((row, i) => {
    const b = i * 7;
    values.push(
      crypto.randomUUID(),
      // Pass the day as a plain YMD string, not a Date. A Date arrives as a
      // timestamptz and `::date` would then resolve it in the session timezone,
      // quietly filing the row under the previous day.
      day,
      row.skuId,
      row.currentCompleted,
      row.currentInGallatin,
      row.unfulfilledQty,
      row.programmedQty
    );
    return `($${b + 1}, $${b + 2}::date, $${b + 3}, $${b + 4}::int, $${b + 5}::int, $${b + 6}::int, $${b + 7}::int, NOW(), NOW())`;
  });

  await prisma.$executeRawUnsafe(
    `INSERT INTO "inventory_snapshots"
       ("id", "day", "skuId", "currentCompleted", "currentInGallatin", "unfulfilledQty", "programmedQty", "capturedAt", "updatedAt")
     VALUES ${groups.join(", ")}
     ON CONFLICT ("day", "skuId") DO UPDATE SET
       "currentCompleted"  = EXCLUDED."currentCompleted",
       "currentInGallatin" = COALESCE(EXCLUDED."currentInGallatin", "inventory_snapshots"."currentInGallatin"),
       "unfulfilledQty"    = COALESCE(EXCLUDED."unfulfilledQty",    "inventory_snapshots"."unfulfilledQty"),
       "programmedQty"     = COALESCE(EXCLUDED."programmedQty",     "inventory_snapshots"."programmedQty"),
       "updatedAt"         = NOW()`,
    ...values
  );

  return { day, written: rows.length, filledGaps, skipped: false };
}

// Writing on every page view would add a write to every view for no gain, but
// capturing only once a day would freeze the row at whatever the first view of
// the morning happened to see. Re-capturing on a timer keeps the stored figure
// tracking through the day, so it ends up close to where the day finished.
const RECAPTURE_AFTER_MS = 2 * 60 * 60 * 1000;

let lastCapture: { day: string; at: number; complete: boolean } | null = null;

/**
 * Capture if the day has turned over, if the last capture has gone stale, or if
 * the last one was missing an integration that this view does have. Never
 * throws: a failed capture must not take the forecasting page down with it.
 */
export async function captureDailySnapshotIfDue(
  rows: SnapshotRow[],
  complete: boolean
): Promise<CaptureResult | null> {
  const day = mtToday();
  const now = Date.now();
  const fresh =
    lastCapture !== null &&
    lastCapture.day === day &&
    now - lastCapture.at < RECAPTURE_AFTER_MS &&
    (lastCapture.complete || !complete);
  if (fresh) return null;

  try {
    const result = await captureDailySnapshot(rows, day);
    lastCapture = { day, at: now, complete };
    return result;
  } catch (err) {
    console.error("[inventory-history] snapshot capture failed:", err);
    return null;
  }
}

// ============================================================
// Reconstruction
// ============================================================

export interface RewindReport {
  /** COMPLETED-state quantity per SKU id as of the end of the requested day. */
  completedBySkuId: Map<string, number>;
  movementsApplied: number;
  /** Adjustments whose size could not be read back, so they were skipped. */
  unexplained: { skuId: string; createdAt: Date; notes: string | null }[];
}

/**
 * Walk inventory_logs backwards from the live totals to the end of `ymd`.
 *
 * Log quantities are always positive; direction comes from fromState/toState.
 * The one exception is an ADJUSTED row written by the opening-count importer,
 * which records the new absolute count rather than a delta and carries the
 * previous value in its note.
 */
export async function rewindCompletedTo(ymd: string): Promise<RewindReport> {
  const cutoff = endOfMtDayUtc(ymd);

  const totals = await prisma.inventoryItem.groupBy({
    by: ["skuId"],
    where: { state: "COMPLETED" },
    _sum: { quantity: true },
  });
  const completedBySkuId = new Map<string, number>(
    totals.map((t) => [t.skuId, t._sum.quantity ?? 0])
  );

  const logs = await prisma.inventoryLog.findMany({
    where: {
      createdAt: { gt: cutoff },
      OR: [{ fromState: "COMPLETED" }, { toState: "COMPLETED" }],
    },
    select: {
      skuId: true,
      action: true,
      quantity: true,
      fromState: true,
      toState: true,
      notes: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });

  const unexplained: RewindReport["unexplained"] = [];
  let movementsApplied = 0;

  for (const log of logs) {
    let delta = 0;

    if (log.action === "ADJUSTED") {
      // "…: set COMPLETED to 120 (was 95)" — the delta is 120 − 95.
      const was = /\(was (-?\d+)\)/.exec(log.notes ?? "");
      if (!was) {
        unexplained.push({
          skuId: log.skuId,
          createdAt: log.createdAt,
          notes: log.notes,
        });
        continue;
      }
      const size = log.quantity - Number(was[1]);
      delta = log.toState === "COMPLETED" ? size : -size;
    } else {
      if (log.toState === "COMPLETED") delta += log.quantity;
      if (log.fromState === "COMPLETED") delta -= log.quantity;
    }

    if (delta === 0) continue;
    completedBySkuId.set(log.skuId, (completedBySkuId.get(log.skuId) ?? 0) - delta);
    movementsApplied++;
  }

  return { completedBySkuId, movementsApplied, unexplained };
}

// ============================================================
// Reading a past day
// ============================================================

export interface HistoryRow {
  skuId: string;
  sku: string;
  name: string;
  currentCompleted: number;
  currentInGallatin: number | null;
  unfulfilledQty: number | null;
  programmedQty: number | null;
}

export interface HistoryResult {
  day: string;
  source: "snapshot" | "reconstructed";
  rows: HistoryRow[];
  capturedAt: string | null;
  notes: string[];
}

/**
 * The forecasting numbers for a past day: the recorded snapshot if there is
 * one, otherwise a rewind of the ledger for Current Completed with the three
 * integration-fed columns left blank, because nothing stored them.
 */
export async function loadHistory(ymd: string): Promise<HistoryResult> {
  const skus = await prisma.sku.findMany({
    where: { isActive: true, type: "COMPLETED" },
    select: { id: true, sku: true, name: true },
    orderBy: { sku: "asc" },
  });

  const snaps = await prisma.inventorySnapshot.findMany({
    where: { day: new Date(`${ymd}T00:00:00Z`) },
  });

  if (snaps.length > 0) {
    const byId = new Map(snaps.map((s) => [s.skuId, s]));
    const rows: HistoryRow[] = skus.map((s) => {
      const snap = byId.get(s.id);
      return {
        skuId: s.id,
        sku: s.sku,
        name: s.name,
        currentCompleted: snap?.currentCompleted ?? 0,
        currentInGallatin: snap?.currentInGallatin ?? null,
        unfulfilledQty: snap?.unfulfilledQty ?? null,
        programmedQty: snap?.programmedQty ?? null,
      };
    });
    // The row is rewritten through the day, so what matters is the last write.
    const capturedAt = snaps
      .map((s) => s.updatedAt)
      .sort((a, b) => b.getTime() - a.getTime())[0];
    const missing = skus.filter((s) => !byId.has(s.id)).length;
    const notes: string[] = [];
    if (missing > 0) {
      notes.push(
        `${missing} SKU${missing === 1 ? " was" : "s were"} not recorded that day, shown as 0.`
      );
    }
    return {
      day: ymd,
      source: "snapshot",
      rows,
      capturedAt: capturedAt ? capturedAt.toISOString() : null,
      notes,
    };
  }

  const rewind = await rewindCompletedTo(ymd);
  const rows: HistoryRow[] = skus.map((s) => ({
    skuId: s.id,
    sku: s.sku,
    name: s.name,
    // The tab only ever displays positive COMPLETED rows, so clamp to match it.
    currentCompleted: Math.max(0, rewind.completedBySkuId.get(s.id) ?? 0),
    currentInGallatin: null,
    unfulfilledQty: null,
    programmedQty: null,
  }));

  // The tab sums only COMPLETED rows above zero, while the rewind works on the
  // signed total, because that is what the ledger's deltas apply to. Where a
  // SKU is carrying a negative row the two bases differ, so say so rather than
  // let the difference look like an error.
  const negativeRows = await prisma.inventoryItem.count({
    where: { state: "COMPLETED", quantity: { lt: 0 } },
  });

  const notes = [
    RECONSTRUCTION_CAVEAT,
    "Gallatin, Unfulfilled and Programmed are blank: those come from ShipHero and Shopify, and neither was recorded that day.",
    `${rewind.movementsApplied} ledger movement${rewind.movementsApplied === 1 ? "" : "s"} rewound.`,
  ];
  if (negativeRows > 0) {
    notes.push(
      `${negativeRows} completed inventory row${
        negativeRows === 1 ? " is" : "s are"
      } currently below zero. The tab hides those, so for the SKUs involved it reads higher than this rebuild.`
    );
  }
  if (rewind.unexplained.length > 0) {
    const n = rewind.unexplained.length;
    notes.push(
      n === 1
        ? "1 adjustment could not be sized and was skipped."
        : `${n} adjustments could not be sized and were skipped.`
    );
  }

  return { day: ymd, source: "reconstructed", rows, capturedAt: null, notes };
}
