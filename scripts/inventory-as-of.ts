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
//
// --compare is the honesty check. On a day that was recorded, it runs the
// rewind as well and prints both figures side by side. The gap between them is
// a direct measurement of how far the rewind drifts, which is the only way to
// know what a rebuilt day from before the snapshots is actually worth.

import {
  isYmd,
  loadHistory,
  mtToday,
  rewindCompletedTo,
} from "../app/utils/inventory-history.server";
import prisma from "../app/db.server";

async function main() {
  const args = process.argv.slice(2);
  const day = (args.find((a) => !a.startsWith("--")) || "").trim();
  const csv = args.includes("--csv");
  const all = args.includes("--all");
  const compare = args.includes("--compare");

  if (!isYmd(day)) {
    console.error(
      "Usage: npx tsx scripts/inventory-as-of.ts <YYYY-MM-DD> [--csv] [--all] [--compare]"
    );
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
      ? `Source: recorded that day${history.capturedAt ? ` (last written ${history.capturedAt})` : ""}`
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

  if (compare) {
    if (history.source !== "snapshot") {
      console.log(
        "\n--compare needs a day that was recorded. This one was already rebuilt, so there is nothing to measure it against."
      );
    } else {
      const rewind = await rewindCompletedTo(day);
      const diffs = rows
        .map((row) => ({
          sku: row.sku,
          recorded: row.currentCompleted,
          rebuilt: Math.max(0, rewind.completedBySkuId.get(row.skuId) ?? 0),
        }))
        .map((d) => ({ ...d, gap: d.rebuilt - d.recorded }));

      const wrong = diffs.filter((d) => d.gap !== 0);
      console.log(`\nRewind check against the recorded figures for ${day}`);
      console.log(
        `${wrong.length} of ${diffs.length} SKUs differ. Total recorded ${diffs.reduce(
          (n, d) => n + d.recorded,
          0
        )}, total rebuilt ${diffs.reduce((n, d) => n + d.rebuilt, 0)}.`
      );
      if (wrong.length > 0) {
        console.log(`\n${w("SKU", 26)} ${r("Recorded", 10)} ${r("Rebuilt", 10)} ${r("Gap", 8)}`);
        console.log("-".repeat(58));
        for (const d of wrong.sort((x, y) => Math.abs(y.gap) - Math.abs(x.gap))) {
          console.log(
            `${w(d.sku, 26)} ${r(String(d.recorded), 10)} ${r(String(d.rebuilt), 10)} ${r(
              d.gap > 0 ? `+${d.gap}` : String(d.gap),
              8
            )}`
          );
        }
      }
    }
  }

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
