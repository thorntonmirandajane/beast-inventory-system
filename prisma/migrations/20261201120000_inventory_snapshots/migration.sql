-- Daily history for the forecasting tab. The tab reads live sources only, so
-- before this table there was no way to answer "what did this look like on the
-- 1st" except by rewinding inventory_logs, which misses manual grid edits.
--
-- The integration-fed columns stay nullable: null means no number was obtained
-- that day (ShipHero down, Shopify timed out), which is not the same as zero.
CREATE TABLE IF NOT EXISTS "inventory_snapshots" (
  "id" TEXT PRIMARY KEY,
  "day" DATE NOT NULL,
  "skuId" TEXT NOT NULL,
  "currentCompleted" INTEGER NOT NULL,
  "currentInGallatin" INTEGER,
  "unfulfilledQty" INTEGER,
  "programmedQty" INTEGER,
  "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "inventory_snapshots_day_skuId_key"
  ON "inventory_snapshots"("day", "skuId");
CREATE INDEX IF NOT EXISTS "inventory_snapshots_day_idx"
  ON "inventory_snapshots"("day");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_snapshots_skuId_fkey') THEN
    ALTER TABLE "inventory_snapshots" ADD CONSTRAINT "inventory_snapshots_skuId_fkey"
      FOREIGN KEY ("skuId") REFERENCES "skus"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
