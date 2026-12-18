// Shared raw-material supply + forecast-need calculations, used by BOTH the
// Inventory > Raw Materials view and the Forecasting > Raw Materials tab so the
// two screens show the SAME numbers.
//
//   - getPoSupplyBySkuId(): per-SKU On Order / Ready to Ship / In Production,
//     aggregated across every OPEN purchase order, with the PO breakdown behind
//     each number.
//   - computeForecastRawNeeds(): per-raw "2027 Needs" — the raw material the
//     saved forecast requires, net of finished-goods stock, exploded through
//     BOMs with the SAME shared-pool explosion the Forecasting tab uses.
//
// explodeBomShared is defined here and imported by forecasting.tsx so the core
// explosion math has a single source of truth.

import prisma from "../db.server";
import { getOnHandForSkus } from "./shiphero.server";

// A PO is "open" (its unreceived quantity still counts as on-order) in these
// statuses. RECEIVED/APPROVED are closed; CANCELLED never counted.
export const OPEN_PO_STATUSES = ["SUBMITTED", "IN_ROUTE", "PARTIAL"] as const;

export type PoSupplyLine = {
  poId: string;
  poNumber: string;
  status: string;
  open: number; // ordered - received
  readyToShip: number;
  inProduction: number;
  productionNotes: string | null;
};

export type PoSupply = {
  onOrder: number;
  readyToShip: number;
  inProduction: number;
  lines: PoSupplyLine[];
};

// Per-SKU supply from every open PO. onOrder = Σ(ordered − received);
// readyToShip = Σ(ready, capped at open); inProduction = onOrder − readyToShip.
export async function getPoSupplyBySkuId(): Promise<Map<string, PoSupply>> {
  const items = await prisma.pOItem.findMany({
    // Custom lines (skuId null) are things like tooling or freight. They are
    // bought, but they never arrive as stock, so they must not appear as
    // supply against any SKU.
    where: { skuId: { not: null }, purchaseOrder: { status: { in: [...OPEN_PO_STATUSES] } } },
    include: { purchaseOrder: { select: { id: true, poNumber: true, status: true } } },
  });

  const map = new Map<string, PoSupply>();
  for (const it of items) {
    const skuId = it.skuId;
    if (!skuId) continue; // narrowed by the query above; keeps TS honest
    const open = Math.max(0, it.quantityOrdered - it.quantityReceived);
    if (open <= 0) continue;
    const ready = Math.max(0, Math.min(it.quantityReadyToShip, open));
    const inProd = open - ready;
    const cur = map.get(skuId) ?? { onOrder: 0, readyToShip: 0, inProduction: 0, lines: [] };
    cur.onOrder += open;
    cur.readyToShip += ready;
    cur.inProduction += inProd;
    cur.lines.push({
      poId: it.purchaseOrder.id,
      poNumber: it.purchaseOrder.poNumber,
      status: it.purchaseOrder.status,
      open,
      readyToShip: ready,
      inProduction: inProd,
      productionNotes: it.notes ?? null,
    });
    map.set(skuId, cur);
  }
  return map;
}

// ── Forecast raw-material needs ────────────────────────────────────────────

export type ExplosionSku = {
  id: string;
  sku: string;
  name: string;
  type: string;
  material: string | null;
  bomComponents: { componentSkuId: string; quantity: number }[];
};

// Explode a completed SKU's BOM down to sub-assemblies + raws, allocating from a
// SHARED availability `pool`. The pool is drawn down as each product consumes it,
// so a component shared by several products isn't counted more than once. The
// stored `available` on each entry is the amount ALLOCATED to that product; a
// raw nested under an assembly is only built for the assembly's SHORTFALL (what
// assembly stock couldn't cover), which is why `needed` for nested raws depends
// on the pool. This is the single source of truth for the explosion — imported
// by forecasting.tsx too.
export function explodeBomShared(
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
      if (shortfall > 0) {
        explodeBomShared(comp.id, shortfall, rawMaterials, assemblies, skuInfo, pool, new Set(visited));
      }
    }
  }
}

const normSku = (s: string) => s.trim().toUpperCase();

export type RawNeed = {
  skuId: string;
  sku: string;
  name: string;
  needed: number; // 2027 Needs: raw required by the saved forecast, net of finished stock
  rawOnHand: number; // on-hand in the RAW state (what the inventory RAW column shows)
  forSkus: string[]; // finished products driving the need
};

// Per-raw "2027 Needs" from the saved forecast, net of finished-goods stock.
// Mirrors the Forecasting tab's forecast-basis calculation exactly (same inputs,
// same shared-pool explosion via explodeBomShared), so Inventory and Forecasting
// agree. Live Gallatin (ShipHero) is used when available, falling back to the
// stored forecast snapshot — same as the Forecasting tab — and never throws.
export async function computeForecastRawNeeds(): Promise<Map<string, RawNeed>> {
  const completedSkus = await prisma.sku.findMany({
    where: { isActive: true, type: "COMPLETED" },
    include: {
      inventoryItems: { where: { quantity: { gt: 0 }, state: "COMPLETED" } },
      bomComponents: true,
    },
    orderBy: { sku: "asc" },
  });

  const forecasts = await prisma.forecast.findMany();
  const forecastMap = new Map(forecasts.map((f) => [f.skuId, f]));

  // Live on-hand in Gallatin (ShipHero Apex) for completed SKUs; bounded + safe.
  const gallatinByNormSku = new Map<string, number>();
  try {
    const skuStrings = completedSkus.map((s) => s.sku);
    const onHand = await Promise.race([
      getOnHandForSkus(skuStrings),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000)),
    ]);
    if (onHand) {
      for (const [s, q] of onHand) {
        const k = normSku(s);
        gallatinByNormSku.set(k, (gallatinByNormSku.get(k) ?? 0) + q);
      }
    }
  } catch (err) {
    console.error("[raw-materials] ShipHero on-hand failed, using stored Gallatin:", err);
  }

  // Load every active SKU's BOM + on-hand once, build the shared availability pool.
  const explosionRows = await prisma.sku.findMany({
    where: { isActive: true },
    select: {
      id: true,
      sku: true,
      name: true,
      type: true,
      material: true,
      bomComponents: { select: { componentSkuId: true, quantity: true } },
      inventoryItems: { where: { quantity: { not: 0 } }, select: { quantity: true, state: true } },
    },
  });
  const skuInfo = new Map<string, ExplosionSku>();
  const initialAvailable = new Map<string, number>();
  const rawOnHandBySkuId = new Map<string, number>();
  for (const s of explosionRows) {
    skuInfo.set(s.id, { id: s.id, sku: s.sku, name: s.name, type: s.type, material: s.material, bomComponents: s.bomComponents });
    initialAvailable.set(s.id, s.inventoryItems.reduce((sum, i) => sum + i.quantity, 0));
    rawOnHandBySkuId.set(
      s.id,
      s.inventoryItems.filter((i) => i.state === "RAW").reduce((sum, i) => sum + i.quantity, 0),
    );
  }
  const pool = new Map(initialAvailable);

  // Aggregate per-raw needs across all completed SKUs (one shared pool).
  const rawReportMap = new Map<string, RawNeed>();
  for (const sku of completedSkus) {
    const forecast = forecastMap.get(sku.id);
    const forecastedQty = forecast?.quantity || 0;
    const liveGallatin = gallatinByNormSku.get(normSku(sku.sku));
    const currentInGallatin = Math.max(0, liveGallatin ?? forecast?.currentInGallatin ?? 0);
    const currentCompleted = sku.inventoryItems.reduce((sum, i) => sum + i.quantity, 0);

    const needToBuild = Math.max(0, forecastedQty - (currentCompleted + currentInGallatin));
    if (needToBuild <= 0) continue;

    const rawMaterialsMap = new Map<string, { skuId: string; sku: string; name: string; needed: number; available: number }>();
    const assembliesMap = new Map<string, { skuId: string; sku: string; name: string; type: string; material: string | null; qtyPerUnit: number; totalNeeded: number; available: number }>();
    explodeBomShared(sku.id, needToBuild, rawMaterialsMap, assembliesMap, skuInfo, pool);

    for (const raw of rawMaterialsMap.values()) {
      if (raw.needed <= 0) continue;
      const e = rawReportMap.get(raw.skuId);
      if (e) {
        e.needed += raw.needed;
        if (!e.forSkus.includes(sku.sku)) e.forSkus.push(sku.sku);
      } else {
        rawReportMap.set(raw.skuId, {
          skuId: raw.skuId,
          sku: raw.sku,
          name: raw.name,
          needed: raw.needed,
          rawOnHand: rawOnHandBySkuId.get(raw.skuId) ?? 0,
          forSkus: [sku.sku],
        });
      }
    }
  }

  return rawReportMap;
}
