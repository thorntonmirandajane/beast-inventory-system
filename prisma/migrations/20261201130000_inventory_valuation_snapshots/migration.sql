-- Daily point-in-time full-inventory valuation snapshots (quantities + cost).
CREATE TABLE IF NOT EXISTS "inventory_valuation_snapshots" (
  "id" TEXT PRIMARY KEY,
  "date" TEXT NOT NULL,
  "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "totalValue" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "data" JSONB NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "inventory_valuation_snapshots_date_key" ON "inventory_valuation_snapshots"("date");
