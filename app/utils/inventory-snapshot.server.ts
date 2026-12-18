// Daily full-inventory valuation snapshots: capture on-hand quantities per SKU,
// valued at that day's unit cost (latest PO cost, else preferred-vendor cost),
// so any captured date can be exported later. Past dates can't be reconstructed
// (manual count edits aren't logged), so this only builds history going forward.
//
// Separate from the forecasting InventorySnapshot table — this one is the full
// on-hand valuation for export.

import prisma from "../db.server";

const MT = "America/Denver";

export function mtDate(d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: MT, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

export interface SnapshotRow {
  sku: string;
  name: string;
  type: string;
  category: string | null;
  raw: number;
  assembled: number;
  completed: number;
  other: number;
  totalQty: number;
  unitCost: number | null;
  costSource: "po" | "vendor" | "none";
  value: number;
}

// Unit cost per skuId: latest PO unit cost wins; else preferred-vendor cost.
async function unitCostBySku(): Promise<Map<string, { cost: number; source: "po" | "vendor" }>> {
  const out = new Map<string, { cost: number; source: "po" | "vendor" }>();

  // Fallback first: preferred manufacturer cost.
  const vendors = await prisma.skuManufacturer.findMany({
    where: { isPreferred: true, cost: { not: null } },
    select: { skuId: true, cost: true },
  });
  for (const v of vendors) if (v.cost != null) out.set(v.skuId, { cost: v.cost, source: "vendor" });

  // Latest PO unit cost overrides the fallback (first seen per SKU = most recent).
  const items = await prisma.pOItem.findMany({
    where: { unitCost: { not: null }, skuId: { not: null } },
    select: { skuId: true, unitCost: true, purchaseOrder: { select: { submittedAt: true } } },
    orderBy: { purchaseOrder: { submittedAt: "desc" } },
  });
  const seen = new Set<string>();
  for (const it of items) {
    if (it.unitCost == null || it.skuId == null || seen.has(it.skuId)) continue;
    seen.add(it.skuId);
    out.set(it.skuId, { cost: it.unitCost, source: "po" });
  }
  return out;
}

// Capture (or re-capture) today's snapshot. Upserts by Mountain-time date.
export async function captureSnapshot(): Promise<{ date: string; rows: number; totalValue: number }> {
  const date = mtDate();
  const skus = await prisma.sku.findMany({
    where: { isActive: true },
    select: {
      id: true, sku: true, name: true, type: true, category: true,
      inventoryItems: { select: { state: true, quantity: true } },
    },
    orderBy: { sku: "asc" },
  });
  const costs = await unitCostBySku();

  let totalValue = 0;
  const rows: SnapshotRow[] = skus.map((s) => {
    let raw = 0, assembled = 0, completed = 0, other = 0;
    for (const i of s.inventoryItems) {
      if (i.state === "RAW" || i.state === "RECEIVED") raw += i.quantity;
      else if (i.state === "ASSEMBLED") assembled += i.quantity;
      else if (i.state === "COMPLETED") completed += i.quantity;
      else other += i.quantity;
    }
    const totalQty = raw + assembled + completed + other;
    const c = costs.get(s.id);
    const unitCost = c?.cost ?? null;
    const value = unitCost != null ? unitCost * totalQty : 0;
    totalValue += value;
    return {
      sku: s.sku, name: s.name, type: s.type, category: s.category,
      raw, assembled, completed, other, totalQty,
      unitCost, costSource: c?.source ?? "none", value,
    };
  });

  await prisma.inventoryValuationSnapshot.upsert({
    where: { date },
    create: { date, data: rows as unknown as object, totalValue, capturedAt: new Date() },
    update: { data: rows as unknown as object, totalValue, capturedAt: new Date() },
  });
  return { date, rows: rows.length, totalValue };
}

// Capture today's snapshot only if one doesn't exist yet. Cheap on the common
// path (one indexed lookup) and never throws, so it's safe to call from a loader.
export async function captureSnapshotIfStale(): Promise<void> {
  try {
    const date = mtDate();
    const existing = await prisma.inventoryValuationSnapshot.findUnique({ where: { date }, select: { id: true } });
    if (!existing) await captureSnapshot();
  } catch (err) {
    console.error("[inventory-valuation-snapshot] capture failed:", err instanceof Error ? err.message : err);
  }
}
