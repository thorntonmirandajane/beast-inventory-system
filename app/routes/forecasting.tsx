import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { useLoaderData, useActionData, Form, Link, useNavigation, useFetcher, useSearchParams, Await, useAsyncError } from "react-router";
import React, { useState, Suspense } from "react";
import { requireUser, createAuditLog } from "../utils/auth.server";
import { Layout } from "../components/Layout";
import {
  captureDailySnapshotIfDue,
  isYmd,
  loadHistory,
  mtToday,
} from "../utils/inventory-history.server";
import type { HistoryResult } from "../utils/inventory-history.server";
import prisma from "../db.server";
import {
  getUnfulfilledLineItems,
  aggregateUnfulfilledBySku,
  isShopifySyncing,
  type UnfulfilledLineItem,
} from "../utils/shopify.server";
import { getOnHandForSkus, isShipheroSyncing } from "../utils/shiphero.server";
import {
  fetchProgrammedOrders,
  type ProgrammedOrdersResponse,
} from "../utils/queued-orders-client.server";
import { resolveProcessConfig } from "../utils/process";

// In-memory SKU info for the BOM explosion (loaded once).
type ExplosionSku = {
  id: string;
  sku: string;
  name: string;
  type: string;
  material: string | null;
  bomComponents: { componentSkuId: string; quantity: number }[];
};

// Explode a completed SKU's BOM down to sub-assemblies + raws, allocating from a
// SHARED availability `pool`. The pool is drawn down as each product consumes it,
// so a component shared by several products isn't counted more than once — the
// stored `available` on each map entry is the amount ALLOCATED to that product
// (not the full stock), which makes shortfalls add up correctly across products.
function explodeBomShared(
  skuId: string,
  quantity: number,
  rawMaterials: Map<string, { skuId: string; sku: string; name: string; needed: number; available: number }>,
  assemblies: Map<string, { skuId: string; sku: string; name: string; type: string; material: string | null; qtyPerUnit: number; totalNeeded: number; available: number }>,
  skuInfo: Map<string, ExplosionSku>,
  pool: Map<string, number>,
  visited: Set<string> = new Set()
): void {
  if (visited.has(skuId)) return;
  visited.add(skuId);

  const sku = skuInfo.get(skuId);
  if (!sku) return;

  for (const bomComp of sku.bomComponents) {
    const comp = skuInfo.get(bomComp.componentSkuId);
    if (!comp) continue;

    const qtyNeeded = bomComp.quantity * quantity;
    const availNow = Math.max(0, pool.get(comp.id) ?? 0);
    const allocated = Math.min(qtyNeeded, availNow);
    pool.set(comp.id, availNow - allocated); // draw down the shared pool
    const shortfall = qtyNeeded - allocated;

    if (comp.type === "RAW") {
      const existing = rawMaterials.get(comp.id);
      if (existing) {
        existing.needed += qtyNeeded;
        existing.available += allocated;
      } else {
        rawMaterials.set(comp.id, { skuId: comp.id, sku: comp.sku, name: comp.name, needed: qtyNeeded, available: allocated });
      }
    } else if (comp.type === "ASSEMBLY") {
      const existing = assemblies.get(comp.id);
      if (existing) {
        existing.totalNeeded += qtyNeeded;
        existing.available += allocated;
      } else {
        assemblies.set(comp.id, {
          skuId: comp.id,
          sku: comp.sku,
          name: comp.name,
          type: comp.type,
          material: comp.material,
          qtyPerUnit: bomComp.quantity,
          totalNeeded: qtyNeeded,
          available: allocated,
        });
      }
      // Build the shortfall (what stock couldn't cover) from its own components.
      if (shortfall > 0) {
        explodeBomShared(comp.id, shortfall, rawMaterials, assemblies, skuInfo, pool, new Set(visited));
      }
    }
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireUser(request);

  const url = new URL(request.url);
  const startDate = url.searchParams.get("startDate");
  const endDate = url.searchParams.get("endDate");
  const tab = url.searchParams.get("tab") || "forecast";
  // Demand basis: "live" = unfulfilled + programmed Shopify orders (default);
  // "forecast" = the saved Forecasted Demand (what-if planning) drives Need-to-Build
  // and therefore the raw-material shortage.
  const basis = url.searchParams.get("basis") === "forecast" ? "forecast" : "live";

  // Default to next 7 days if not specified
  const laborStart = startDate ? new Date(startDate) : new Date();
  const laborEnd = endDate ? new Date(endDate) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  // DEFER the heavy work (external integrations + BOM explosion) as a streamed
  // promise. The loader returns immediately, so navigating to a tab paints the
  // page shell + "Syncing" pill instantly instead of freezing for minutes while
  // Shopify/ShipHero are queried. The data streams in when ready; with the
  // clients' stale-while-revalidate caches, a warm cache resolves near-instantly.
  // "As of" a past day. None of the three integrations can answer for a past
  // date, so this path skips them entirely and reads the recorded snapshot, or
  // rebuilds Current Completed from the ledger when the day predates snapshots.
  const today = mtToday();
  const asOfParam = url.searchParams.get("asOf") || "";
  const asOf = isYmd(asOfParam) && asOfParam < today ? asOfParam : null;
  if (asOf) {
    return { user, today, live: null, history: await loadHistory(asOf) };
  }

  const live = buildForecastData({ tab, basis, laborStart, laborEnd }).catch((err) => {
    console.error("[forecasting] buildForecastData failed:", err);
    throw err;
  });
  return { user, today, live, history: null };
};

async function buildForecastData({
  tab,
  basis,
  laborStart,
  laborEnd,
}: {
  tab: string;
  basis: string;
  laborStart: Date;
  laborEnd: Date;
}) {
  // Beast's own SKUs (bounded set, ~116). We fetch live on-hand for just these
  // from ShipHero rather than scanning the whole Apex warehouse (5,000+ SKUs),
  // which would exhaust ShipHero's credit budget and throttle to zeros.
  const allCompletedAndRawSkus = await prisma.sku.findMany({
    where: { isActive: true, type: { in: ["RAW", "ASSEMBLY", "COMPLETED"] } },
    select: { id: true, sku: true, name: true, type: true },
    orderBy: { sku: "asc" },
  });

  // All three external integrations feed the tabs (unfulfilled + programmed for
  // Need-to-Build, ShipHero for Current in Gallatin). Fetch them CONCURRENTLY —
  // they're independent, and running them in parallel instead of one-after-another
  // is the biggest lever on this page's load time. The clients cache with
  // stale-while-revalidate, so repeat loads paint instantly from cache and
  // refresh in the background (see the `syncing` flag below).
  const needsExternalData =
    tab === "forecast" || tab === "unfulfilled" || tab === "programmed" || tab === "materials";

  // Run a fetch, capturing its result or a stringified error, so the three
  // integrations can settle independently inside a single Promise.all. A hard
  // total cap (below the server's stream timeout) guarantees this deferred data
  // always resolves in time — if a store is genuinely slow, we degrade to an
  // error for that integration instead of letting the whole streamed response
  // time out. The underlying fetch keeps running and warms the cache for the
  // next load.
  const INTEGRATION_TIMEOUT_MS = 22000;
  const settle = async <T,>(
    p: Promise<T>,
    label: string
  ): Promise<{ value: T | null; error: string | null }> => {
    try {
      const value = await Promise.race([
        p,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`timed out after ${INTEGRATION_TIMEOUT_MS / 1000}s`)),
            INTEGRATION_TIMEOUT_MS
          )
        ),
      ]);
      return { value, error: null };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[forecasting] ${label} failed:`, error);
      return { value: null, error };
    }
  };

  const skipped = <T,>() =>
    Promise.resolve<{ value: T | null; error: string | null }>({ value: null, error: null });

  const [gallatinR, unfulfilledR, programmedR] = await Promise.all([
    // Live on-hand from ShipHero (Apex) → Current in Gallatin.
    settle(getOnHandForSkus(allCompletedAndRawSkus.map((s) => s.sku)), "ShipHero on-hand"),
    // Unfulfilled line items from BOTH Shopify stores (Archery + Beast).
    needsExternalData
      ? settle(getUnfulfilledLineItems(), "Unfulfilled")
      : skipped<UnfulfilledLineItem[]>(),
    needsExternalData
      ? settle(
          fetchProgrammedOrders({
            from: laborStart.toISOString().split("T")[0],
            to: laborEnd.toISOString().split("T")[0],
          }),
          "Programmed orders"
        )
      : skipped<ProgrammedOrdersResponse>(),
  ]);

  const gallatinInventory = gallatinR.value;
  const shopifyError = gallatinR.error;
  const unfulfilledItems = unfulfilledR.value;
  const unfulfilledError = unfulfilledR.error;
  const programmedOrders = programmedR.value;
  const programmedError = programmedR.error;

  // True when a client is refreshing stale data in the background — drives the
  // "Syncing with Shopify" pill so the page can render instantly from cache.
  const syncing = isShopifySyncing() || isShipheroSyncing();

  // Per-SKU rollup maps used by the Forecast tab columns. Shopify variant SKUs
  // and our DB SKUs can differ in case (e.g. "COC-TI-3PACK-100g-2.0in" vs
  // "COC-TI-3PACK-100G-2.0IN"), so an exact-string join silently misses and the
  // Forecast tab shows 0 even though the Unfulfilled tab shows the real number.
  // Key everything by a normalized (trim + upper-case) SKU and accumulate.
  const normSku = (s: string) => s.trim().toUpperCase();

  const unfulfilledQtyBySku = new Map<string, number>();
  if (unfulfilledItems) {
    for (const it of unfulfilledItems) {
      const k = normSku(it.sku);
      unfulfilledQtyBySku.set(k, (unfulfilledQtyBySku.get(k) ?? 0) + it.quantity);
    }
  }
  const programmedQtyBySku = new Map<string, number>();
  if (programmedOrders) {
    for (const row of programmedOrders.bySku) {
      const k = normSku(row.sku);
      programmedQtyBySku.set(k, (programmedQtyBySku.get(k) ?? 0) + row.quantity);
    }
  }
  // Same normalization for live on-hand inventory (ShipHero SKU-keyed).
  const gallatinQtyByNormSku = new Map<string, number>();
  if (gallatinInventory) {
    for (const [s, q] of gallatinInventory) {
      const k = normSku(s);
      gallatinQtyByNormSku.set(k, (gallatinQtyByNormSku.get(k) ?? 0) + q);
    }
  }

  // Get all COMPLETED SKUs with their forecasts and current inventory
  const completedSkus = await prisma.sku.findMany({
    where: {
      isActive: true,
      type: "COMPLETED",
    },
    include: {
      inventoryItems: {
        where: {
          quantity: { gt: 0 },
          state: "COMPLETED",
        },
      },
      bomComponents: {
        include: {
          componentSku: {
            select: {
              id: true,
              sku: true,
              name: true,
              type: true,
              material: true,
            },
          },
        },
      },
    },
    orderBy: { sku: "asc" },
  });

  // Get all forecasts
  const forecasts = await prisma.forecast.findMany();
  const forecastMap = new Map(forecasts.map(f => [f.skuId, f]));

  // Get all saved forecast templates
  const templates = await prisma.forecastTemplate.findMany({
    include: {
      createdBy: {
        select: { firstName: true, lastName: true },
      },
      items: true,
    },
    orderBy: { createdAt: "desc" },
  });

  // Get all process configs for labor calculation
  const processConfigs = await prisma.processConfig.findMany({
    where: { isActive: true },
  });
  const processMap = new Map(processConfigs.map(p => [p.processName, p]));

  // Calculate forecast data for each SKU using recursive BOM explosion
  const forecastData: Array<{
    skuId: string;
    sku: string;
    name: string;
    currentCompleted: number;
    currentInGallatin: number;
    forecastedQty: number;
    unfulfilledQty: number;
    programmedQty: number;
    needToBuild: number;
    assemblySkusNeeded: Array<{ skuId: string; sku: string; name: string; type: string; qtyPerUnit: number; totalNeeded: number; available: number }>;
    rawMaterialsNeeded: Array<{ skuId: string; sku: string; name: string; needed: number; available: number }>;
    processTotals: Record<string, { units: number; seconds: number }>;
    hasForecast: boolean;
    hasSufficientRawMaterials: boolean;
    buildTimeHours: number;
  }> = [];

  // Load every SKU's BOM + on-hand once, and build ONE shared availability pool.
  // Every completed SKU's explosion draws from this pool, so components shared by
  // multiple products aren't counted twice.
  const explosionRows = await prisma.sku.findMany({
    where: { isActive: true },
    select: {
      id: true,
      sku: true,
      name: true,
      type: true,
      material: true,
      bomComponents: { select: { componentSkuId: true, quantity: true } },
      inventoryItems: { where: { quantity: { not: 0 } }, select: { quantity: true } },
    },
  });
  const skuInfo = new Map<string, ExplosionSku>();
  const initialAvailable = new Map<string, number>();
  for (const s of explosionRows) {
    skuInfo.set(s.id, { id: s.id, sku: s.sku, name: s.name, type: s.type, material: s.material, bomComponents: s.bomComponents });
    initialAvailable.set(s.id, s.inventoryItems.reduce((sum, i) => sum + i.quantity, 0));
  }
  const pool = new Map(initialAvailable); // decremented as products are exploded

  for (const sku of completedSkus) {
    const forecast = forecastMap.get(sku.id);
    // Prefer the live ShipHero on-hand number when available; fall back to the
    // stored manual value so the page still calculates if ShipHero is down.
    const skuKey = normSku(sku.sku);
    const liveGallatin = gallatinQtyByNormSku.get(skuKey);
    // Floor at 0 — never show negative on-hand inventory.
    const currentInGallatin = Math.max(0, liveGallatin ?? forecast?.currentInGallatin ?? 0);
    const forecastedQty = forecast?.quantity || 0;
    const unfulfilledQty = unfulfilledQtyBySku.get(skuKey) ?? 0;
    const programmedQty = programmedQtyBySku.get(skuKey) ?? 0;

    // Calculate current completed inventory
    const currentCompleted = sku.inventoryItems.reduce((sum, item) => sum + item.quantity, 0);

    // Need to Build = Demand − (Current Completed + Current in Gallatin).
    // Demand basis: live Shopify orders (unfulfilled + programmed) by default, or
    // the saved Forecasted Demand when the user is in what-if mode.
    const totalDemand = basis === "forecast" ? forecastedQty : unfulfilledQty + programmedQty;
    const needToBuild = Math.max(0, totalDemand - (currentCompleted + currentInGallatin));

    // Use recursive BOM explosion to find ALL raw materials at any depth
    const rawMaterialsMap = new Map<string, { skuId: string; sku: string; name: string; needed: number; available: number }>();
    const assembliesMap = new Map<string, { skuId: string; sku: string; name: string; type: string; material: string | null; qtyPerUnit: number; totalNeeded: number; available: number }>();

    // Always explode so clicking "+" shows the bill of materials even when the
    // SKU is sufficient (needToBuild = 0). With qty 0 this lists the immediate
    // components and their per-unit quantities (availability/totals are only
    // rendered when needToBuild > 0).
    explodeBomShared(sku.id, needToBuild, rawMaterialsMap, assembliesMap, skuInfo, pool);

    // Process labor for EVERY stage that must be built — not just the final
    // pack: the pack process for `needToBuild`, plus each sub-assembly's
    // process for its shortfall (e.g. stud-testing short broadheads, blading
    // short ferrules, tipping short tipped-ferrules). A SKU's process is stored
    // in its `material` field.
    const processTotals: Record<string, { units: number; seconds: number }> = {};
    if (needToBuild > 0) {
      const addLabor = (material: string | null, units: number) => {
        if (units <= 0) return;
        // Resolve the SKU's `material` to its process the SAME way the Process
        // Times page and worker submit-task do, so labor counts every stage.
        const cfg = resolveProcessConfig(material, processConfigs);
        if (!cfg) return;
        const key = cfg.displayName;
        if (!processTotals[key]) processTotals[key] = { units: 0, seconds: 0 };
        processTotals[key].units += units;
        processTotals[key].seconds += units * (cfg.secondsPerUnit || 0);
      };
      // Final pack/assembly stage for the whole quantity being built.
      addLabor(sku.material, needToBuild);
      // Each sub-assembly that is short must itself be built (its shortfall).
      for (const asm of assembliesMap.values()) {
        addLabor(asm.material, Math.max(0, asm.totalNeeded - asm.available));
      }
    }

    // Check if all raw materials are sufficient
    const rawMaterialsList = Array.from(rawMaterialsMap.values());
    const hasSufficientRawMaterials = rawMaterialsList.length > 0 && rawMaterialsList.every(raw => raw.available >= raw.needed);

    // Calculate total build time in hours
    const totalBuildSeconds = Object.values(processTotals).reduce((sum, p) => sum + p.seconds, 0);
    const buildTimeHours = totalBuildSeconds / 3600;

    forecastData.push({
      skuId: sku.id,
      sku: sku.sku,
      name: sku.name,
      currentCompleted,
      currentInGallatin,
      forecastedQty,
      unfulfilledQty,
      programmedQty,
      needToBuild,
      assemblySkusNeeded: Array.from(assembliesMap.values()),
      rawMaterialsNeeded: rawMaterialsList,
      processTotals,
      hasForecast: !!forecast,
      hasSufficientRawMaterials,
      buildTimeHours,
    });
  }

  // Write today's numbers down before handing them to the page. This tab is
  // the only place the four figures are ever assembled, so if it does not
  // record them nothing does, and a past date can then only be estimated.
  // A column is stored as null rather than 0 when its integration did not
  // answer, so an outage is never mistaken later for a genuine zero.
  const gallatinOk = !shopifyError && gallatinInventory !== null;
  const unfulfilledOk = !unfulfilledError && unfulfilledItems !== null;
  const programmedOk = !programmedError && programmedOrders !== null;
  await captureDailySnapshotIfDue(
    forecastData.map((row) => ({
      skuId: row.skuId,
      currentCompleted: row.currentCompleted,
      currentInGallatin: gallatinOk
        ? Math.max(0, gallatinQtyByNormSku.get(normSku(row.sku)) ?? 0)
        : null,
      unfulfilledQty: unfulfilledOk ? row.unfulfilledQty : null,
      programmedQty: programmedOk ? row.programmedQty : null,
    })),
    gallatinOk && unfulfilledOk && programmedOk
  );

  // Calculate total labor requirements
  const totalProcessRequirements: Record<string, { units: number; seconds: number; hours: number }> = {};
  for (const item of forecastData) {
    for (const [process, totals] of Object.entries(item.processTotals)) {
      if (!totalProcessRequirements[process]) {
        totalProcessRequirements[process] = { units: 0, seconds: 0, hours: 0 };
      }
      totalProcessRequirements[process].units += totals.units;
      totalProcessRequirements[process].seconds += totals.seconds;
      totalProcessRequirements[process].hours = totalProcessRequirements[process].seconds / 3600;
    }
  }

  // Calculate available labor hours for the date range
  const daysDiff = Math.ceil((laborEnd.getTime() - laborStart.getTime()) / (1000 * 60 * 60 * 24));
  const workers = await prisma.user.findMany({
    where: { role: "WORKER", isActive: true },
    include: {
      schedules: {
        where: { isActive: true, scheduleType: "RECURRING" },
      },
    },
  });

  const availableLaborHours = workers.reduce((total, worker) => {
    const weeklyHours = worker.schedules.reduce((sum, schedule) => {
      const start = parseTime(schedule.startTime);
      const end = parseTime(schedule.endTime);
      return sum + (end - start);
    }, 0);
    return total + (weeklyHours / 7 * daysDiff);
  }, 0);

  // Full raw-materials requirement report: every raw needed across all completed
  // SKUs. needed = Σ per-SKU need; available = the single shared on-hand (NOT
  // per-product); short = max(0, needed − available). Using the shared pool's
  // starting stock here is what stops the double-count.
  const rawReportMap = new Map<
    string,
    { skuId: string; sku: string; name: string; needed: number; available: number; forSkus: string[]; breakdown: { sku: string; needed: number; allocated: number }[] }
  >();
  for (const item of forecastData) {
    for (const raw of item.rawMaterialsNeeded) {
      if (raw.needed <= 0) continue;
      const e = rawReportMap.get(raw.skuId);
      const line = { sku: item.sku, needed: raw.needed, allocated: raw.available };
      if (e) {
        e.needed += raw.needed;
        if (!e.forSkus.includes(item.sku)) e.forSkus.push(item.sku);
        e.breakdown.push(line);
      } else {
        rawReportMap.set(raw.skuId, {
          skuId: raw.skuId,
          sku: raw.sku,
          name: raw.name,
          needed: raw.needed,
          available: initialAvailable.get(raw.skuId) ?? 0,
          forSkus: [item.sku],
          breakdown: [line],
        });
      }
    }
  }
  const rawMaterialsReport = Array.from(rawReportMap.values())
    .map((r) => ({ ...r, short: Math.max(0, r.needed - r.available), breakdown: r.breakdown.sort((a, b) => b.needed - a.needed) }))
    .sort((a, b) => b.short - a.short || b.needed - a.needed);

  // Shortages-only view (same aggregated data, short > 0).
  const allRawMaterialShortages = rawMaterialsReport
    .filter((r) => r.short > 0)
    .map((r) => ({ skuId: r.skuId, sku: r.sku, name: r.name, needed: r.needed, available: r.available, shortfall: r.short, forSkus: r.forSkus }));

  const totalLaborHoursNeeded = Object.values(totalProcessRequirements).reduce((sum, p) => sum + p.hours, 0);

  // Build a list of Gallatin inventory rows (SKU + live qty) from beast's own
  // catalog (fetched above) — a quick on-hand reference on the Forecast tab.
  const gallatinRows = gallatinInventory
    ? allCompletedAndRawSkus
        .map((s) => {
          // Normalized lookup (Shopify SKU casing differs from ours) and floor
          // at 0 so oversold items never display as negative inventory.
          const v = gallatinQtyByNormSku.get(normSku(s.sku));
          return {
            sku: s.sku,
            name: s.name,
            type: s.type,
            available: v == null ? null : Math.max(0, v),
          };
        })
        .filter((r) => r.available !== null) as { sku: string; name: string; type: string; available: number }[]
    : [];

  // Aggregate unfulfilled line items by SKU for the Unfulfilled tab
  const unfulfilledBySku = unfulfilledItems
    ? Array.from(aggregateUnfulfilledBySku(unfulfilledItems).entries())
        .map(([sku, agg]) => ({ sku, ...agg }))
        .sort((a, b) => b.quantity - a.quantity)
    : [];

  return {
    tab,
    basis,
    forecastData,
    totalProcessRequirements,
    allRawMaterialShortages,
    rawMaterialsReport,
    laborStart: laborStart.toISOString().split('T')[0],
    laborEnd: laborEnd.toISOString().split('T')[0],
    availableLaborHours,
    totalLaborHoursNeeded,
    daysDiff,
    templates,
    // Integration data
    gallatinRows,
    shopifyError,
    unfulfilledItems,
    unfulfilledBySku,
    unfulfilledError,
    programmedOrders,
    programmedError,
    syncing,
  };
}

function parseTime(timeStr: string): number {
  const [hours, minutes] = timeStr.split(":").map(Number);
  return hours + minutes / 60;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const user = await requireUser(request);

  if (user.role !== "ADMIN") {
    return { error: "Only admins can update forecasts" };
  }

  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  try {
  if (intent === "bulk-update-forecasts") {
    // Get all COMPLETED SKUs
    const completedSkus = await prisma.sku.findMany({
      where: { isActive: true, type: "COMPLETED" },
      select: { id: true },
    });

    let updatedCount = 0;

    for (const sku of completedSkus) {
      const forecastedQtyStr = formData.get(`forecastedQty_${sku.id}`) as string | null;
      if (forecastedQtyStr == null) continue; // field not on the form for this SKU

      const quantity = parseInt(forecastedQtyStr, 10);
      if (isNaN(quantity) || quantity < 0) continue;

      // Gallatin is optional — a missing/blank live figure must never block saving
      // the forecast (the old code skipped the whole row when it was absent).
      const gStr = formData.get(`currentInGallatin_${sku.id}`) as string | null;
      const gParsed = gStr != null ? parseInt(gStr, 10) : NaN;
      const currentInGallatin = !isNaN(gParsed) && gParsed >= 0 ? gParsed : 0;

      await prisma.forecast.upsert({
        where: { skuId: sku.id },
        create: { skuId: sku.id, quantity, currentInGallatin },
        update: { quantity, currentInGallatin },
      });
      updatedCount++;
    }

    await createAuditLog(user.id, "BULK_UPDATE_FORECASTS", "Forecast", "", {
      updatedCount,
    });

    return { success: true, message: `Updated ${updatedCount} forecast(s) successfully` };
  }

  if (intent === "update-forecast") {
    const skuId = formData.get("skuId") as string;
    const quantity = parseInt(formData.get("quantity") as string, 10);
    const currentInGallatin = parseInt(formData.get("currentInGallatin") as string, 10);

    if (isNaN(quantity) || quantity < 0) {
      return { error: "Invalid forecasted quantity" };
    }

    if (isNaN(currentInGallatin) || currentInGallatin < 0) {
      return { error: "Invalid current inventory quantity" };
    }

    // Upsert forecast
    await prisma.forecast.upsert({
      where: { skuId },
      create: { skuId, quantity, currentInGallatin },
      update: { quantity, currentInGallatin },
    });

    await createAuditLog(user.id, "UPDATE_FORECAST", "Forecast", skuId, { quantity, currentInGallatin });

    return { success: true, message: "Forecast updated" };
  }

  if (intent === "save-template") {
    const title = formData.get("title") as string;
    const description = formData.get("description") as string;

    if (!title || title.trim().length === 0) {
      return { error: "Template title is required" };
    }

    // Get all current forecasts
    const forecasts = await prisma.forecast.findMany();

    if (forecasts.length === 0) {
      return {
        error:
          "No forecasts to save yet. Enter Forecasted Demand in the table and click \"Save Changes\" first, then save the template.",
      };
    }

    // Create template with items
    const template = await prisma.forecastTemplate.create({
      data: {
        title: title.trim(),
        description: description?.trim() || null,
        createdById: user.id,
        items: {
          create: forecasts.map(f => ({
            skuId: f.skuId,
            quantity: f.quantity,
            currentInGallatin: f.currentInGallatin,
          })),
        },
      },
    });

    await createAuditLog(user.id, "CREATE_FORECAST_TEMPLATE", "ForecastTemplate", template.id, {
      title,
      itemCount: forecasts.length,
    });

    return { success: true, message: `Template "${title}" saved successfully with ${forecasts.length} items` };
  }

  if (intent === "load-template") {
    const templateId = formData.get("templateId") as string;

    const template = await prisma.forecastTemplate.findUnique({
      where: { id: templateId },
      include: { items: true },
    });

    if (!template) {
      return { error: "Template not found" };
    }

    // Update all forecasts from template
    for (const item of template.items) {
      await prisma.forecast.upsert({
        where: { skuId: item.skuId },
        create: {
          skuId: item.skuId,
          quantity: item.quantity,
          currentInGallatin: item.currentInGallatin,
        },
        update: {
          quantity: item.quantity,
          currentInGallatin: item.currentInGallatin,
        },
      });
    }

    await createAuditLog(user.id, "LOAD_FORECAST_TEMPLATE", "ForecastTemplate", templateId, {
      title: template.title,
      itemCount: template.items.length,
    });

    return { success: true, message: `Template "${template.title}" loaded successfully` };
  }

  if (intent === "delete-template") {
    const templateId = formData.get("templateId") as string;

    const template = await prisma.forecastTemplate.findUnique({
      where: { id: templateId },
    });

    if (!template) {
      return { error: "Template not found" };
    }

    await prisma.forecastTemplate.delete({
      where: { id: templateId },
    });

    await createAuditLog(user.id, "DELETE_FORECAST_TEMPLATE", "ForecastTemplate", templateId, {
      title: template.title,
    });

    return { success: true, message: `Template "${template.title}" deleted successfully` };
  }

  if (intent === "clear-forecasts") {
    const { count } = await prisma.forecast.deleteMany();
    await createAuditLog(user.id, "CLEAR_FORECASTS", "Forecast", "", { cleared: count });
    return { success: true, message: `Cleared ${count} forecasted quantit${count === 1 ? "y" : "ies"}.` };
  }

  return { error: "Invalid action" };
  } catch (err) {
    // Surface the real error instead of the generic "Something went wrong"
    // boundary, and log the full detail server-side so we can fix the cause.
    console.error(`[forecasting action] intent="${intent}" failed:`, err);
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `Save failed: ${msg}` };
  }
};

function ForecastRow({
  item,
  expandedSku,
  setExpandedSku,
}: {
  item: {
    skuId: string;
    sku: string;
    name: string;
    currentCompleted: number;
    currentInGallatin: number;
    forecastedQty: number;
    unfulfilledQty: number;
    programmedQty: number;
    needToBuild: number;
    assemblySkusNeeded: Array<{
      skuId: string;
      sku: string;
      name: string;
      type: string;
      qtyPerUnit: number;
      totalNeeded: number;
      available: number;
    }>;
    rawMaterialsNeeded: Array<{
      skuId: string;
      sku: string;
      name: string;
      needed: number;
      available: number;
    }>;
    processTotals: Record<string, { units: number; seconds: number }>;
    hasForecast: boolean;
    hasSufficientRawMaterials: boolean;
    buildTimeHours: number;
  };
  expandedSku: string | null;
  setExpandedSku: (skuId: string | null) => void;
}) {
  const fetcher = useFetcher();
  const isSubmitting = fetcher.state === "submitting";

  return (
    <React.Fragment>
      <tr>
        <td className="text-center w-12">
          <button
            type="button"
            onClick={() => setExpandedSku(expandedSku === item.skuId ? null : item.skuId)}
            className="btn btn-sm btn-ghost text-lg font-bold"
            disabled={isSubmitting}
          >
            {expandedSku === item.skuId ? "−" : "+"}
          </button>
        </td>
        <td className="font-mono text-sm">{item.sku}</td>
        <td>{item.name}</td>
        <td className="text-right">
          <span className="font-semibold text-gray-900">{item.currentCompleted}</span>
        </td>
        <td className="text-right">
          <input
            type="hidden"
            name={`currentInGallatin_${item.skuId}`}
            value={item.currentInGallatin}
          />
          <div className="flex items-center justify-end gap-1.5">
            <span className="font-semibold text-gray-900">{item.currentInGallatin}</span>
            <span
              className="text-xs text-blue-500"
              title="Live on-hand from ShipHero (Apex warehouse)"
            >
              ●
            </span>
          </div>
        </td>
        <td className="text-right">
          <div className="flex items-center justify-end gap-1.5">
            <span className={item.unfulfilledQty > 0 ? "font-semibold text-orange-600" : "text-gray-400"}>
              {item.unfulfilledQty}
            </span>
            <span className="text-xs text-blue-500" title="Live from Shopify open orders">●</span>
          </div>
        </td>
        <td className="text-right">
          <div className="flex items-center justify-end gap-1.5">
            <span className={item.programmedQty > 0 ? "font-semibold text-blue-600" : "text-gray-400"}>
              {item.programmedQty}
            </span>
            <span className="text-xs text-blue-500" title="Queued orders scheduled in the selected date range">●</span>
          </div>
        </td>
        <td className="text-right">
          <input
            type="number"
            name={`forecastedQty_${item.skuId}`}
            className="form-input w-24 text-sm text-right"
            min="0"
            defaultValue={item.forecastedQty}
            placeholder="0"
          />
        </td>
        <td className="text-right">
          {item.needToBuild > 0 ? (
            <span className="font-bold text-orange-600">{item.needToBuild}</span>
          ) : (
            <span className="text-gray-400">—</span>
          )}
        </td>
        <td>
          {item.needToBuild === 0 ? (
            <span className="badge bg-green-100 text-green-700">✓ Sufficient</span>
          ) : (
            <span className="badge bg-orange-100 text-orange-700">⚠ Build {item.needToBuild}</span>
          )}
        </td>
        <td className="text-center">
          {item.needToBuild > 0 ? (
            item.hasSufficientRawMaterials ? (
              <span className="text-green-600 text-xl">✓</span>
            ) : (
              <span className="text-red-600 text-xl">✗</span>
            )
          ) : (
            <span className="text-gray-400">—</span>
          )}
        </td>
        <td className="text-right">
          {item.needToBuild > 0 && item.buildTimeHours > 0 ? (
            <span className="font-semibold text-gray-900">{item.buildTimeHours.toFixed(1)}h</span>
          ) : (
            <span className="text-gray-400">—</span>
          )}
        </td>
      </tr>
      {expandedSku === item.skuId && (
        <tr>
          <td colSpan={10} className="bg-gray-50 p-4">
            <div className="space-y-6">
              <h4 className="font-semibold text-lg text-gray-900 mb-4">
                Bill of Materials for {item.name}
              </h4>

              {/* Assembled SKUs */}
              {item.assemblySkusNeeded.length > 0 && (
                <div>
                  <h4 className="font-semibold mb-3 text-gray-900">Assembled Components</h4>
                  <p className="text-sm text-gray-600 mb-3">
                    Assembled SKUs required for this product
                    {item.needToBuild > 0 && ` (to build ${item.needToBuild} units)`}
                  </p>
                  <div className="overflow-x-auto">
                    <table className="data-table-sm">
                      <thead>
                        <tr>
                          <th>Assembly SKU</th>
                          <th>Name</th>
                          <th className="text-right">Per Unit</th>
                          {item.needToBuild > 0 && (
                            <>
                              <th className="text-right">Total Needed</th>
                              <th className="text-right">Available</th>
                              <th className="text-right">Shortfall</th>
                            </>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {item.assemblySkusNeeded.map((assembly) => {
                          const shortfall = Math.max(0, assembly.totalNeeded - assembly.available);
                          return (
                            <tr key={assembly.skuId}>
                              <td className="font-mono text-sm">{assembly.sku}</td>
                              <td>{assembly.name}</td>
                              <td className="text-right text-gray-600">{assembly.qtyPerUnit}</td>
                              {item.needToBuild > 0 && (
                                <>
                                  <td className="text-right font-semibold">{assembly.totalNeeded}</td>
                                  <td className="text-right text-green-600">{assembly.available}</td>
                                  <td className="text-right">
                                    {shortfall > 0 ? (
                                      <span className="font-bold text-orange-600">{shortfall}</span>
                                    ) : (
                                      <span className="text-green-600">✓</span>
                                    )}
                                  </td>
                                </>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-xs text-gray-500 mt-2">
                    Note: Raw materials below are only calculated for assemblies that need to be built (shortfall)
                  </p>
                </div>
              )}

              {/* Raw Materials */}
              {item.rawMaterialsNeeded.length > 0 && (
                <div>
                  <h4 className="font-semibold mb-3 text-gray-900">Raw Materials</h4>
                  <p className="text-sm text-gray-600 mb-3">
                    Raw materials consumed in production
                    {item.needToBuild > 0 && ` (to build ${item.needToBuild} units)`}
                  </p>
                  <div className="overflow-x-auto">
                    <table className="data-table-sm">
                      <thead>
                        <tr>
                          <th>Raw Material SKU</th>
                          <th>Name</th>
                          {item.needToBuild > 0 && (
                            <>
                              <th className="text-right">Needed</th>
                              <th className="text-right">Available</th>
                            </>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {item.rawMaterialsNeeded.map((raw) => {
                          return (
                            <tr key={raw.skuId}>
                              <td className="font-mono text-sm">{raw.sku}</td>
                              <td>{raw.name}</td>
                              {item.needToBuild > 0 && (
                                <>
                                  <td className="text-right font-semibold">{raw.needed}</td>
                                  <td className="text-right">{raw.available}</td>
                                </>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {item.assemblySkusNeeded.length === 0 && item.rawMaterialsNeeded.length === 0 && (
                <p className="text-sm text-gray-500">
                  No bill of materials is configured for this SKU.
                </p>
              )}

              {/* Process Time Breakdown - Only show if needToBuild > 0 */}
              {item.needToBuild > 0 && Object.keys(item.processTotals).length > 0 && (
                <div>
                  <h4 className="font-semibold mb-3 text-gray-900">Process Time Required</h4>
                  <div className="overflow-x-auto">
                    <table className="data-table-sm">
                      <thead>
                        <tr>
                          <th>Process</th>
                          <th className="text-right">Units</th>
                          <th className="text-right">Hours</th>
                        </tr>
                      </thead>
                      <tbody>
                        {Object.entries(item.processTotals).map(([process, totals]) => (
                          <tr key={process}>
                            <td>{process}</td>
                            <td className="text-right">{totals.units}</td>
                            <td className="text-right">{(totals.seconds / 3600).toFixed(1)}h</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </React.Fragment>
  );
}

type ForecastLiveData = Awaited<ReturnType<typeof buildForecastData>>;
type ForecastUser = Awaited<ReturnType<typeof requireUser>>;

// Streaming shell: paints the chrome (Layout + header + "Syncing" pill) instantly
// on every navigation, then streams in the heavy data. Keeps tab clicks snappy
// instead of blocking the whole page while Shopify/ShipHero are queried.
export default function Forecasting() {
  const { user, live, history, today } = useLoaderData<typeof loader>();
  if (history) {
    return <HistoryView user={user} history={history as HistoryResult} today={today} />;
  }
  return (
    <Suspense fallback={<ForecastLoading user={user} />}>
      <Await resolve={live} errorElement={<ForecastLoadError user={user} />}>
        {(data) => <ForecastView user={user} data={data as ForecastLiveData} today={today} />}
      </Await>
    </Suspense>
  );
}

/**
 * Date control for reading a past day. Submits as a plain GET so the chosen
 * date lives in the URL and can be bookmarked or shared.
 */
function AsOfPicker({ asOf, today }: { asOf: string; today: string }) {
  return (
    <div className="card mb-4">
      <div className="card-body">
        <Form method="get" className="flex items-end gap-3 flex-wrap">
          <div className="form-group mb-0">
            <label className="form-label">As of</label>
            <input
              type="date"
              name="asOf"
              max={today}
              defaultValue={asOf}
              className="form-input"
            />
          </div>
          <button type="submit" className="btn btn-secondary">
            View that day
          </button>
          {asOf && (
            <Link to="/forecasting" className="btn btn-secondary">
              Back to today
            </Link>
          )}
          <span className="text-xs text-gray-500 ml-2">
            Shows where each number stood on the day you pick.
          </span>
        </Form>
      </div>
    </div>
  );
}

/** A figure that was never recorded reads as a dash, never as zero. */
function HistoryCell({ value }: { value: number | null }) {
  if (value === null) {
    return <span className="text-gray-300" title="Not recorded that day">&mdash;</span>;
  }
  return <>{value.toLocaleString()}</>;
}

function HistoryView({
  user,
  history,
  today,
}: {
  user: ForecastUser;
  history: HistoryResult;
  today: string;
}) {
  const captured = history.capturedAt ? new Date(history.capturedAt) : null;
  const withStock = history.rows.filter(
    (r) =>
      r.currentCompleted > 0 ||
      (r.currentInGallatin ?? 0) > 0 ||
      (r.unfulfilledQty ?? 0) > 0 ||
      (r.programmedQty ?? 0) > 0
  );

  return (
    <Layout user={user}>
      <div className="page-header">
        <h1 className="page-title">Forecasting &amp; Capacity</h1>
        <p className="page-subtitle">
          Looking back at {history.day}
        </p>
      </div>

      <AsOfPicker asOf={history.day} today={today} />

      <div
        className={`alert ${history.source === "snapshot" ? "alert-info" : "alert-warning"} mb-4 text-sm`}
      >
        <strong>
          {history.source === "snapshot" ? "Recorded that day" : "Rebuilt from the ledger"}
        </strong>
        {history.source === "reconstructed" && (
          <span> · an estimate, not a record</span>
        )}
        {captured && ` · as the tab last stood that day, ${captured.toLocaleString()}`}
        {history.notes.length > 0 && (
          <ul className="mt-2 list-disc list-inside space-y-1">
            {history.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <div className="card-header flex items-center justify-between gap-3 flex-wrap">
          <h2 className="card-title">Completed SKUs on {history.day}</h2>
          <span className="text-xs text-gray-500">
            {withStock.length} of {history.rows.length} SKUs had a number
          </span>
        </div>
        <div className="card-body overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr>
                <th>SKU</th>
                <th>Product name</th>
                <th className="text-right">Current completed</th>
                <th className="text-right">Current in Gallatin</th>
                <th className="text-right">Unfulfilled</th>
                <th className="text-right">Programmed</th>
              </tr>
            </thead>
            <tbody>
              {history.rows.map((row) => (
                <tr key={row.skuId}>
                  <td className="font-mono text-sm">{row.sku}</td>
                  <td>{row.name}</td>
                  <td className="text-right">{row.currentCompleted.toLocaleString()}</td>
                  <td className="text-right">
                    <HistoryCell value={row.currentInGallatin} />
                  </td>
                  <td className="text-right">
                    <HistoryCell value={row.unfulfilledQty} />
                  </td>
                  <td className="text-right">
                    <HistoryCell value={row.programmedQty} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <p className="text-xs text-gray-500 mt-4">
        Need to build, raw materials and build time are left out on purpose.
        They are derived from today's bills of materials and process times, and
        applying those to an old count would read as history while actually
        being a calculation about now.
      </p>
    </Layout>
  );
}

function ForecastLoading({ user }: { user: ForecastUser }) {
  return (
    <Layout user={user}>
      <div className="page-header flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="page-title">Forecasting & Capacity</h1>
          <p className="page-subtitle">Plan production based on forecasted demand</p>
        </div>
        <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-50 text-blue-700 text-sm font-medium">
          <span className="inline-block w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
          Syncing with Shopify…
        </span>
      </div>
      <div className="card">
        <div className="card-body text-gray-500 text-sm">
          Loading live orders and inventory…
        </div>
      </div>
    </Layout>
  );
}

function ForecastLoadError({ user }: { user: ForecastUser }) {
  const err = useAsyncError();
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
  return (
    <Layout user={user}>
      <div className="page-header">
        <h1 className="page-title">Forecasting & Capacity</h1>
      </div>
      <div className="alert alert-error">
        <strong>Couldn't load forecasting data.</strong> Refresh to try again.
        <pre className="mt-2 text-xs whitespace-pre-wrap break-all opacity-80">{message}</pre>
      </div>
    </Layout>
  );
}

function ForecastView({
  user,
  data,
  today,
}: {
  user: ForecastUser;
  data: ForecastLiveData;
  today: string;
}) {
  const {
    tab,
    basis,
    forecastData,
    totalProcessRequirements,
    allRawMaterialShortages,
    rawMaterialsReport,
    laborStart,
    laborEnd,
    availableLaborHours,
    totalLaborHoursNeeded,
    daysDiff,
    templates,
    gallatinRows,
    shopifyError,
    unfulfilledItems,
    unfulfilledBySku,
    unfulfilledError,
    programmedOrders,
    programmedError,
  } = data;
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const [searchParams] = useSearchParams();

  const [expandedSku, setExpandedSku] = useState<string | null>(null);

  const laborCapacitySufficient = availableLaborHours >= totalLaborHoursNeeded;

  const buildTabUrl = (nextTab: string) => {
    const next = new URLSearchParams(searchParams);
    next.set("tab", nextTab);
    return `/forecasting?${next.toString()}`;
  };

  const buildBasisUrl = (nextBasis: string) => {
    const next = new URLSearchParams(searchParams);
    next.set("basis", nextBasis);
    return `/forecasting?${next.toString()}`;
  };

  const isSyncing = navigation.state === "loading";

  return (
    <Layout user={user}>
      <div className="page-header flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="page-title">Forecasting & Capacity</h1>
          <p className="page-subtitle">Plan production based on forecasted demand</p>
        </div>
        {isSyncing && (
          <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-50 text-blue-700 text-sm font-medium">
            <span className="inline-block w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
            Syncing with Shopify…
          </span>
        )}
      </div>

      {actionData?.error && (
        <div className="alert alert-error">{actionData.error}</div>
      )}
      {actionData?.success && (
        <div className="alert alert-success">{actionData.message}</div>
      )}

      <AsOfPicker asOf="" today={today} />

      {/* Date range — drives both labor calc and programmed orders */}
      <div className="card mb-4">
        <div className="card-body">
          <Form method="get" className="flex items-end gap-3 flex-wrap">
            <input type="hidden" name="tab" value={tab} />
            <input type="hidden" name="basis" value={basis} />
            <div className="form-group mb-0">
              <label className="form-label">From</label>
              <input
                type="date"
                name="startDate"
                className="form-input"
                defaultValue={laborStart}
              />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">To</label>
              <input
                type="date"
                name="endDate"
                className="form-input"
                defaultValue={laborEnd}
              />
            </div>
            <button type="submit" className="btn btn-secondary">Apply</button>
            <span className="text-xs text-gray-500 ml-2">
              {daysDiff} day{daysDiff !== 1 ? "s" : ""} · range filters Programmed Orders and labor capacity
            </span>
          </Form>
        </div>
      </div>

      {/* Demand basis: live Shopify orders vs saved forecast (what-if) */}
      <div className="card mb-4">
        <div className="card-body flex items-center gap-3 flex-wrap">
          <span className="text-sm font-medium text-gray-700">Demand basis:</span>
          <Link
            to={buildBasisUrl("live")}
            className={`btn btn-sm ${basis === "live" ? "btn-primary" : "btn-secondary"}`}
          >
            Live orders
          </Link>
          <Link
            to={buildBasisUrl("forecast")}
            className={`btn btn-sm ${basis === "forecast" ? "btn-primary" : "btn-secondary"}`}
          >
            Saved forecast (what-if)
          </Link>
          <span className="text-xs text-gray-500">
            {basis === "forecast"
              ? "Need-to-Build and Raw Materials use your saved Forecasted Demand — not live orders."
              : "Need-to-Build and Raw Materials use live unfulfilled + programmed Shopify orders. Forecasted Demand you enter is saved, but it won’t drive Need-to-Build until you switch to “Saved forecast (what-if).”"}
          </span>
        </div>
      </div>

      {basis === "forecast" && (
        <div className="alert alert-warning mb-4 text-sm">
          <strong>What-if mode.</strong> Numbers below are driven by the saved <em>Forecasted Demand</em>
          {" "}column, not live orders. Edit the quantities, click <strong>Save Changes</strong> to persist,
          then the Raw Materials tab reflects them. Use <strong>Clear Forecast</strong> to reset.
        </div>
      )}

      {/* Tabs */}
      <div className="tabs mb-4">
        <Link to={buildTabUrl("forecast")} className={`tab ${tab === "forecast" ? "active" : ""}`}>
          Forecast
        </Link>
        <Link to={buildTabUrl("unfulfilled")} className={`tab ${tab === "unfulfilled" ? "active" : ""}`}>
          Unfulfilled
          {unfulfilledBySku.length > 0 && (
            <span className="ml-2 px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 text-xs">
              {unfulfilledBySku.length}
            </span>
          )}
        </Link>
        <Link to={buildTabUrl("programmed")} className={`tab ${tab === "programmed" ? "active" : ""}`}>
          Programmed Orders
          {programmedOrders && programmedOrders.count > 0 && (
            <span className="ml-2 px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 text-xs">
              {programmedOrders.count}
            </span>
          )}
        </Link>
        <Link to={buildTabUrl("materials")} className={`tab ${tab === "materials" ? "active" : ""}`}>
          Raw Materials
          {rawMaterialsReport.filter((r) => r.short > 0).length > 0 && (
            <span className="ml-2 px-2 py-0.5 rounded-full bg-red-100 text-red-700 text-xs">
              {rawMaterialsReport.filter((r) => r.short > 0).length} short
            </span>
          )}
        </Link>
      </div>

      {shopifyError && tab === "forecast" && (
        <div className="alert alert-warning text-sm">
          ShipHero unavailable — Current in Gallatin numbers may be stale. ({shopifyError})
        </div>
      )}

      {tab === "unfulfilled" && (
        <UnfulfilledTab
          items={unfulfilledItems}
          bySku={unfulfilledBySku}
          error={unfulfilledError}
        />
      )}

      {tab === "programmed" && (
        <ProgrammedOrdersTab
          data={programmedOrders}
          error={programmedError}
          from={laborStart}
          to={laborEnd}
        />
      )}

      {tab === "materials" && (
        <RawMaterialsTab rows={rawMaterialsReport} from={laborStart} to={laborEnd} />
      )}

      {tab === "forecast" && (
      <>

      {/* Forecast Input Table */}
      <div className="card mb-6">
        <div className="card-header">
          <h2 className="card-title">Production Forecast</h2>
          <p className="text-sm text-gray-500">Enter forecasted demand for each completed SKU</p>
        </div>
        <div className="card-body">
          <Form method="post">
            <input type="hidden" name="intent" value="bulk-update-forecasts" />
            <div className="overflow-x-auto">
              <table className="data-table">
              <thead>
                <tr>
                  <th className="w-12"></th>
                  <th>SKU</th>
                  <th>Product Name</th>
                  <th className="text-right">Current Completed</th>
                  <th className="text-right">Current in Gallatin</th>
                  <th className="text-right" title="Open Shopify orders, unfulfilled qty">Unfulfilled</th>
                  <th className="text-right" title="Queued orders scheduled in the selected date range">Programmed</th>
                  <th className="text-right">Forecasted Demand</th>
                  <th className="text-right">Need to Build</th>
                  <th>Status</th>
                  <th className="text-center">Raw Materials</th>
                  <th className="text-right">Build Time</th>
                </tr>
              </thead>
              <tbody>
                {forecastData.map((item) => {
                  return <ForecastRow key={item.skuId} item={item} expandedSku={expandedSku} setExpandedSku={setExpandedSku} />;
                })}
              </tbody>
            </table>
            </div>
          <div className="mt-4 pt-4 border-t flex justify-end">
            <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
              {isSubmitting ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </Form>
        </div>
      </div>

      {/* Save Current Forecast as Template */}
      {user.role === "ADMIN" && (
        <div className="card mt-6">
          <div className="card-header">
            <h2 className="card-title">Save Forecast as Template</h2>
            <p className="text-sm text-gray-500">Save current forecast values to reuse later</p>
          </div>
          <div className="card-body">
            <Form method="post">
              <input type="hidden" name="intent" value="save-template" />
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="form-group mb-0">
                  <label className="form-label">Template Title *</label>
                  <input
                    type="text"
                    name="title"
                    className="form-input"
                    placeholder="e.g., December 2025 Forecast"
                    required
                  />
                </div>
                <div className="form-group mb-0 md:col-span-2">
                  <label className="form-label">Description (Optional)</label>
                  <input
                    type="text"
                    name="description"
                    className="form-input"
                    placeholder="e.g., Holiday season projections"
                  />
                </div>
              </div>
              <div className="mt-4">
                <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
                  {isSubmitting ? "Saving..." : "Save Template"}
                </button>
              </div>
            </Form>
            <Form
              method="post"
              className="mt-4 pt-4 border-t"
              onSubmit={(e) => {
                if (!confirm("Clear all saved forecasted quantities? This resets the what-if forecast.")) {
                  e.preventDefault();
                }
              }}
            >
              <input type="hidden" name="intent" value="clear-forecasts" />
              <button type="submit" className="btn btn-secondary text-red-600" disabled={isSubmitting}>
                Clear Forecast
              </button>
              <span className="text-xs text-gray-500 ml-3">
                Deletes the saved Forecasted Demand values (the what-if). Live-order mode is unaffected.
              </span>
            </Form>
          </div>
        </div>
      )}

      {/* Saved Templates */}
      {user.role === "ADMIN" && templates.length > 0 && (
        <div className="card mt-6">
          <div className="card-header">
            <h2 className="card-title">Saved Templates</h2>
            <p className="text-sm text-gray-500">Load previously saved forecast templates</p>
          </div>
          <div className="card-body">
            <div className="space-y-3">
              {templates.map((template) => (
                <div key={template.id} className="p-4 border rounded-lg bg-gray-50">
                  <div className="flex justify-between items-start mb-2">
                    <div className="flex-1">
                      <h3 className="font-semibold text-lg">{template.title}</h3>
                      {template.description && (
                        <p className="text-sm text-gray-600 mt-1">{template.description}</p>
                      )}
                      <div className="flex items-center gap-4 mt-2 text-xs text-gray-500">
                        <span>
                          Created by: {template.createdBy.firstName} {template.createdBy.lastName}
                        </span>
                        <span>•</span>
                        <span>
                          {new Date(template.createdAt).toLocaleDateString("en-US", {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })}
                        </span>
                        <span>•</span>
                        <span>{template.items.length} SKUs</span>
                      </div>
                    </div>
                    <div className="flex gap-2 ml-4">
                      <Form method="post" className="inline">
                        <input type="hidden" name="intent" value="load-template" />
                        <input type="hidden" name="templateId" value={template.id} />
                        <button
                          type="submit"
                          className="btn btn-sm btn-primary"
                          disabled={isSubmitting}
                        >
                          Load
                        </button>
                      </Form>
                      <Form
                        method="post"
                        onSubmit={(e) => {
                          if (!confirm(`Are you sure you want to delete template "${template.title}"?`)) {
                            e.preventDefault();
                          }
                        }}
                        className="inline"
                      >
                        <input type="hidden" name="intent" value="delete-template" />
                        <input type="hidden" name="templateId" value={template.id} />
                        <button
                          type="submit"
                          className="btn btn-sm bg-red-600 text-white hover:bg-red-700"
                          disabled={isSubmitting}
                        >
                          Delete
                        </button>
                      </Form>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mt-6">
        {/* Labor Capacity Analysis */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Labor Capacity</h2>
          </div>
          <div className="card-body">
            <Form method="get" className="mb-4 grid grid-cols-2 gap-3">
              <div className="form-group">
                <label className="form-label text-sm">Start Date</label>
                <input
                  type="date"
                  name="startDate"
                  className="form-input text-sm"
                  defaultValue={laborStart}
                />
              </div>
              <div className="form-group">
                <label className="form-label text-sm">End Date</label>
                <input
                  type="date"
                  name="endDate"
                  className="form-input text-sm"
                  defaultValue={laborEnd}
                />
              </div>
              <div className="col-span-2">
                <button type="submit" className="btn btn-sm btn-secondary w-full">
                  Update Date Range
                </button>
              </div>
            </Form>

            <div className="space-y-4">
              <div className="flex justify-between items-center p-3 bg-gray-50 rounded">
                <span className="text-sm text-gray-600">Period</span>
                <span className="font-semibold">{daysDiff} days</span>
              </div>
              <div className="flex justify-between items-center p-3 bg-gray-50 rounded">
                <span className="text-sm text-gray-600">Hours Needed</span>
                <span className="font-semibold text-orange-600">{totalLaborHoursNeeded.toFixed(1)}h</span>
              </div>
              <div className="flex justify-between items-center p-3 bg-gray-50 rounded">
                <span className="text-sm text-gray-600">Hours Available</span>
                <span className="font-semibold text-blue-600">{availableLaborHours.toFixed(1)}h</span>
              </div>
              <div className={`flex justify-between items-center p-3 rounded ${
                laborCapacitySufficient ? "bg-green-50" : "bg-red-50"
              }`}>
                <span className="text-sm font-semibold">Status</span>
                <span className={`font-bold ${
                  laborCapacitySufficient ? "text-green-700" : "text-red-700"
                }`}>
                  {laborCapacitySufficient ? "✓ Sufficient Capacity" : "⚠ Over Capacity"}
                </span>
              </div>
            </div>

            {Object.keys(totalProcessRequirements).length > 0 && (
              <div className="mt-4">
                <h4 className="font-semibold mb-2 text-sm">By Process</h4>
                <div className="overflow-x-auto">
                  <table className="data-table-sm">
                    <thead>
                      <tr>
                        <th>Process</th>
                        <th className="text-right">Units</th>
                        <th className="text-right">Hours</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(totalProcessRequirements).map(([process, totals]) => (
                        <tr key={process}>
                          <td>{process}</td>
                          <td className="text-right">{totals.units}</td>
                          <td className="text-right">{totals.hours.toFixed(1)}h</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Raw Material Shortages */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Raw Material Shortages</h2>
          </div>
          <div className="card-body">
            {allRawMaterialShortages.length === 0 ? (
              <div className="text-center py-8">
                <div className="text-green-600 text-4xl mb-2">✓</div>
                <p className="text-gray-600">All raw materials sufficient</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Raw Material SKU</th>
                      <th>Name</th>
                      <th className="text-right">Available</th>
                      <th className="text-right">Shortfall</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allRawMaterialShortages.map((shortage) => (
                      <tr key={shortage.skuId}>
                        <td className="font-mono text-sm">{shortage.sku}</td>
                        <td className="text-sm">
                          {shortage.name}
                          <div className="text-xs text-gray-500 mt-1">
                            Used in: {shortage.forSkus.join(", ")}
                          </div>
                        </td>
                        <td className="text-right">{shortage.available}</td>
                        <td className="text-right">
                          <span className="font-bold text-red-600">-{shortage.shortfall}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      </>
      )}
    </Layout>
  );
}

// ============================================================
// Raw Materials tab — full purchasing report for the date range
// ============================================================
function RawMaterialsTab({
  rows,
  from,
  to,
}: {
  rows: { skuId: string; sku: string; name: string; needed: number; available: number; short: number; forSkus: string[]; breakdown: { sku: string; needed: number; allocated: number }[] }[];
  from: string;
  to: string;
}) {
  const shortRows = rows.filter((r) => r.short > 0);
  const [expanded, setExpanded] = useState<string | null>(null);

  if (rows.length === 0) {
    return (
      <div className="card">
        <div className="card-body text-center py-10 text-gray-500">
          No raw materials needed for {from} → {to}. (Need-to-build is zero across all SKUs in
          this range, or Shopify demand is unavailable.)
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-header flex items-center justify-between">
        <h2 className="card-title">Raw Materials Needed · {from} → {to}</h2>
        <span className="text-sm text-gray-500">
          {rows.length} material{rows.length !== 1 ? "s" : ""} ·{" "}
          <span className={shortRows.length > 0 ? "text-red-600 font-semibold" : ""}>
            {shortRows.length} short
          </span>
        </span>
      </div>
      <div className="card-body overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr>
              <th className="w-8"></th>
              <th>Raw Material SKU</th>
              <th>Name</th>
              <th className="text-right">Needed</th>
              <th className="text-right">On Hand</th>
              <th className="text-right">Short</th>
              <th>For</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = expanded === r.skuId;
              const totalAllocated = r.breakdown.reduce((s, b) => s + b.allocated, 0);
              return (
                <React.Fragment key={r.skuId}>
                  <tr className={`${r.short > 0 ? "bg-red-50" : ""} cursor-pointer`} onClick={() => setExpanded(isOpen ? null : r.skuId)}>
                    <td className="text-center text-gray-400">{isOpen ? "▾" : "▸"}</td>
                    <td className="font-mono text-sm">{r.sku}</td>
                    <td className="text-sm">{r.name}</td>
                    <td className="text-right">{r.needed.toLocaleString()}</td>
                    <td className="text-right">{r.available.toLocaleString()}</td>
                    <td className="text-right">
                      {r.short > 0 ? (
                        <span className="font-bold text-red-600">-{r.short.toLocaleString()}</span>
                      ) : (
                        <span className="text-green-600">0</span>
                      )}
                    </td>
                    <td className="text-xs text-gray-500">{r.forSkus.join(", ")}</td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td colSpan={7} className="bg-gray-50 p-4">
                        <div className="text-sm font-medium mb-2">Demand for {r.sku} by product</div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-left border-b text-gray-500">
                                <th className="py-1 pr-4">Product</th>
                                <th className="py-1 pr-4 text-right">Needs</th>
                                <th className="py-1 pr-4 text-right">Got from stock</th>
                                <th className="py-1 pr-4 text-right">Short</th>
                              </tr>
                            </thead>
                            <tbody>
                              {r.breakdown.map((b, i) => (
                                <tr key={i} className="border-b last:border-0">
                                  <td className="py-1 pr-4 font-mono">{b.sku}</td>
                                  <td className="py-1 pr-4 text-right">{b.needed.toLocaleString()}</td>
                                  <td className="py-1 pr-4 text-right text-green-700">{b.allocated.toLocaleString()}</td>
                                  <td className="py-1 pr-4 text-right">
                                    {b.needed - b.allocated > 0 ? <span className="text-red-600">-{(b.needed - b.allocated).toLocaleString()}</span> : "0"}
                                  </td>
                                </tr>
                              ))}
                              <tr className="font-semibold border-t-2">
                                <td className="py-1 pr-4">Total</td>
                                <td className="py-1 pr-4 text-right">{r.needed.toLocaleString()}</td>
                                <td className="py-1 pr-4 text-right text-green-700">{totalAllocated.toLocaleString()}</td>
                                <td className="py-1 pr-4 text-right">{r.short > 0 ? <span className="text-red-600">-{r.short.toLocaleString()}</span> : "0"}</td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                        <p className="text-xs text-gray-500 mt-2">
                          "Got from stock" is each product's allocated share of the {r.available.toLocaleString()} on hand.
                          The total ({totalAllocated.toLocaleString()}) never exceeds on hand — that's the shared-pool fix.
                        </p>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
        <p className="text-xs text-gray-400 mt-3">
          Click a row to see which products drive that material and how the on-hand stock was allocated.
          Needed explodes the full BOM to raw, netting sub-assembly stock at each level. Open POs are not yet subtracted.
        </p>
      </div>
    </div>
  );
}


// ============================================================
// Unfulfilled tab — Shopify orders with remaining unfulfilled qty
// ============================================================

function UnfulfilledTab({
  items,
  bySku,
  error,
}: {
  items: UnfulfilledLineItem[] | null;
  bySku: {
    sku: string;
    quantity: number;
    beastQuantity: number;
    archeryQuantity: number;
    orderCount: number;
  }[];
  error: string | null;
}) {
  const [expandedSku, setExpandedSku] = useState<string | null>(null);

  if (error) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="alert alert-error">
            Couldn't load unfulfilled line items from Shopify: {error}
          </div>
        </div>
      </div>
    );
  }
  if (!items) {
    return (
      <div className="card">
        <div className="card-body text-gray-500 text-sm">Loading…</div>
      </div>
    );
  }
  if (bySku.length === 0) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="empty-state">
            <h3 className="empty-state-title">No unfulfilled line items</h3>
            <p className="empty-state-description">
              Every open Shopify order is fulfilled. Nice.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Unfulfilled Line Items</h2>
        <p className="text-sm text-gray-500">
          Live from Shopify (Beast + Archery) · {items.length} line item{items.length !== 1 ? "s" : ""} across {bySku.length} SKU{bySku.length !== 1 ? "s" : ""}
        </p>
      </div>
      <div className="overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr>
              <th></th>
              <th>SKU</th>
              <th className="text-right">Beast Unfulfilled</th>
              <th className="text-right">Archery Unfulfilled</th>
              <th className="text-right">Total Unfulfilled</th>
              <th className="text-right">Order Count</th>
            </tr>
          </thead>
          <tbody>
            {bySku.map((row) => {
              const isOpen = expandedSku === row.sku;
              const skuItems = items.filter((i) => i.sku === row.sku);
              return (
                <React.Fragment key={row.sku}>
                  <tr
                    className="cursor-pointer hover:bg-gray-50"
                    onClick={() => setExpandedSku(isOpen ? null : row.sku)}
                  >
                    <td className="w-12 text-center">
                      <span className="text-lg font-bold">{isOpen ? "−" : "+"}</span>
                    </td>
                    <td className="font-mono text-sm">{row.sku.toUpperCase()}</td>
                    <td className="text-right">
                      {row.beastQuantity > 0 ? row.beastQuantity : <span className="text-gray-300">—</span>}
                    </td>
                    <td className="text-right">
                      {row.archeryQuantity > 0 ? row.archeryQuantity : <span className="text-gray-300">—</span>}
                    </td>
                    <td className="text-right font-semibold text-orange-600">
                      {row.quantity}
                    </td>
                    <td className="text-right">{row.orderCount}</td>
                  </tr>
                  {isOpen && (
                    <tr>
                      <td colSpan={6} className="bg-gray-50 p-0">
                        <div className="p-4">
                          <div className="overflow-x-auto">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="text-left text-gray-600">
                                  <th className="pb-2">Store</th>
                                  <th className="pb-2">Order</th>
                                  <th className="pb-2">Title</th>
                                  <th className="pb-2">Created</th>
                                  <th className="pb-2 text-right">Qty unfulfilled</th>
                                </tr>
                              </thead>
                              <tbody>
                                {skuItems.map((li, idx) => (
                                  <tr key={`${li.source}-${li.orderId}-${idx}`} className="border-t border-gray-200">
                                    <td className="py-2">
                                      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${li.source === "beast" ? "bg-purple-100 text-purple-700" : "bg-emerald-100 text-emerald-700"}`}>
                                        {li.source === "beast" ? "Beast" : "Archery"}
                                      </span>
                                    </td>
                                    <td className="py-2 font-mono">{li.orderName}</td>
                                    <td className="py-2">{li.title}</td>
                                    <td className="py-2">
                                      {new Date(li.orderCreatedAt).toLocaleDateString()}
                                    </td>
                                    <td className="py-2 text-right">{li.quantity}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ============================================================
// Programmed Orders tab — queued-orders within date range
// ============================================================

function ProgrammedOrdersTab({
  data,
  error,
  from,
  to,
}: {
  data: ProgrammedOrdersResponse | null;
  error: string | null;
  from: string;
  to: string;
}) {
  const [expandedSku, setExpandedSku] = useState<string | null>(null);

  if (error) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="alert alert-error">
            Couldn't load programmed orders: {error}
          </div>
        </div>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="card">
        <div className="card-body text-gray-500 text-sm">Loading…</div>
      </div>
    );
  }
  if (data.count === 0) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="empty-state">
            <h3 className="empty-state-title">No programmed orders</h3>
            <p className="empty-state-description">
              No queued orders scheduled between {from} and {to}.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="card mb-4">
        <div className="card-header">
          <h2 className="card-title">Programmed Orders ({from} → {to})</h2>
          <p className="text-sm text-gray-500">
            {data.count} order{data.count !== 1 ? "s" : ""} · {data.totalUnits} unit{data.totalUnits !== 1 ? "s" : ""} · ${data.totalAmount.toFixed(2)}
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="data-table">
            <thead>
              <tr>
                <th></th>
                <th>SKU</th>
                <th className="text-right">Programmed Qty</th>
                <th className="text-right">Orders</th>
              </tr>
            </thead>
            <tbody>
              {data.bySku.map((row) => {
                const isOpen = expandedSku === row.sku;
                const ordersWithSku = data.orders.filter((o) =>
                  o.lineItems.some((li) => (li.sku || "(no SKU)") === row.sku)
                );
                return (
                  <React.Fragment key={row.sku}>
                    <tr
                      className="cursor-pointer hover:bg-gray-50"
                      onClick={() => setExpandedSku(isOpen ? null : row.sku)}
                    >
                      <td className="w-12 text-center">
                        <span className="text-lg font-bold">{isOpen ? "−" : "+"}</span>
                      </td>
                      <td className="font-mono text-sm">{row.sku.toUpperCase()}</td>
                      <td className="text-right font-semibold text-blue-600">
                        {row.quantity}
                      </td>
                      <td className="text-right">{row.orderCount}</td>
                    </tr>
                    {isOpen && (
                      <tr>
                        <td colSpan={4} className="bg-gray-50 p-0">
                          <div className="p-4">
                            <div className="overflow-x-auto">
                              <table className="w-full text-sm">
                                <thead>
                                  <tr className="text-left text-gray-600">
                                    <th className="pb-2">Customer</th>
                                    <th className="pb-2">PO #</th>
                                    <th className="pb-2">Scheduled</th>
                                    <th className="pb-2 text-right">Qty</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {ordersWithSku.map((o) => {
                                    const qty = o.lineItems
                                      .filter((li) => (li.sku || "(no SKU)") === row.sku)
                                      .reduce((s, li) => s + li.quantity, 0);
                                    return (
                                      <tr key={o.id} className="border-t border-gray-200">
                                        <td className="py-2">
                                          {o.customerName}
                                          {o.companyName && (
                                            <span className="text-xs text-gray-500 ml-1">
                                              ({o.companyName})
                                            </span>
                                          )}
                                          {o.holdAutoConvert && (
                                            <span className="ml-1 badge bg-yellow-100 text-yellow-800 text-xs">
                                              Hold
                                            </span>
                                          )}
                                        </td>
                                        <td className="py-2 font-mono text-xs">
                                          {o.poNumber || "—"}
                                        </td>
                                        <td className="py-2">
                                          {new Date(o.scheduledDate).toLocaleDateString()}
                                        </td>
                                        <td className="py-2 text-right">{qty}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
