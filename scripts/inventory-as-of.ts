// Print the forecasting numbers for a past day.
//
// The forecasting tab is built from live sources on every load, so before
// inventory_snapshots started filling there is nothing stored to look up. For
// a day that predates the snapshots this falls back to rewinding
// inventory_logs, which can answer for Current Completed only: Gallatin comes
// from ShipHero and the order columns from Shopify, and neither was recorded.
//
// Run it against whichever database you mean. Production's connection string
// is in the Render dashboard under the beast-inventory-db service:
//
//   DATABASE_URL="postgres://…" npx tsx scripts/inventory-as-of.ts 2026-11-01
//
// Add --csv to get something you can paste into a spreadsheet, and --all to
// include SKUs that were sitting at zero.

import {
  isYmd,
  loadHistory,
  mtToday,
} from "../app/utils/inventory-history.server";
import prisma from "../app/db.server";

async function main() {
  const args = process.argv.slice(2);
  const day = (args.find((a) => !a.startsWith("--")) || "").trim();
  const csv = args.includes("--csv");
  const all = args.includes("--all");

  if (!isYmd(day)) {
    console.error("Usage: npx tsx scripts/inventory-as-of.ts <YYYY-MM-DD> [--csv] [--all]");
    process.exit(1);
  }
  if (day >= mtToday()) {
    console.error(`${day} is not in the past. Open the forecasting tab for today's numbers.`);
    process.exit(1);
  }

  const history = await loadHistory(day);
  const rows = all
    ? history.rows
    : history.rows.filter(
        (r) =>
          r.currentCompleted > 0 ||
          (r.currentInGallatin ?? 0) > 0 ||
          (r.unfulfilledQty ?? 0) > 0 ||
          (r.programmedQty ?? 0) > 0
      );

  const cell = (v: number | null) => (v === null ? "" : String(v));

  if (csv) {
    console.log("sku,name,currentCompleted,currentInGallatin,unfulfilled,programmed");
    for (const r of rows) {
      const name = r.name.includes(",") ? `"${r.name.replace(/"/g, '""')}"` : r.name;
      console.log(
        [r.sku, name, r.currentCompleted, cell(r.currentInGallatin), cell(r.unfulfilledQty), cell(r.programmedQty)].join(",")
      );
    }
    await prisma.$disconnect();
    return;
  }

  console.log(`\nForecasting as of ${day}`);
  console.log(
    history.source === "snapshot"
      ? `Source: recorded that day${history.capturedAt ? ` (first captured ${history.capturedAt})` : ""}`
      : "Source: rebuilt by rewinding the inventory ledger"
  );
  for (const note of history.notes) console.log(`  - ${note}`);

  const w = (s: string, n: number) => s.padEnd(n).slice(0, n);
  const r = (s: string, n: number) => s.padStart(n);
  console.log(
    `\n${w("SKU", 26)} ${w("Product", 36)} ${r("Completed", 10)} ${r("Gallatin", 10)} ${r("Unfulf", 8)} ${r("Prog", 8)}`
  );
  console.log("-".repeat(102));
  for (const row of rows) {
    console.log(
      `${w(row.sku, 26)} ${w(row.name, 36)} ${r(String(row.currentCompleted), 10)} ${r(
        cell(row.currentInGallatin) || "-",
        10
      )} ${r(cell(row.unfulfilledQty) || "-", 8)} ${r(cell(row.programmedQty) || "-", 8)}`
    );
  }

  const total = rows.reduce((sum, row) => sum + row.currentCompleted, 0);
  console.log("-".repeat(102));
  console.log(
    `${w("", 26)} ${w(`${rows.length} SKU${rows.length === 1 ? "" : "s"}`, 36)} ${r(String(total), 10)}`
  );
  if (!all) console.log("\n(SKUs at zero are hidden; pass --all to include them.)");

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
