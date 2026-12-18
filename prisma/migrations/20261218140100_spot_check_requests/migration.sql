-- Spot check requests: someone names SKUs to be counted, and whoever is set to
-- watch for them is notified.
--
-- Idempotent throughout, matching the convention in this folder.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SpotCheckRequestStatus') THEN
    CREATE TYPE "SpotCheckRequestStatus" AS ENUM ('OPEN', 'DONE', 'CANCELLED');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "spot_check_requests" (
  "id"            TEXT NOT NULL,
  "note"          TEXT,
  "status"        "SpotCheckRequestStatus" NOT NULL DEFAULT 'OPEN',
  "requestedById" TEXT NOT NULL,
  "closedById"    TEXT,
  "closedAt"      TIMESTAMP(3),
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "spot_check_requests_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "spot_check_request_items" (
  "id"          TEXT NOT NULL,
  "requestId"   TEXT NOT NULL,
  "skuId"       TEXT NOT NULL,
  "countedAt"   TIMESTAMP(3),
  "countedById" TEXT,
  "previousQty" INTEGER,
  "countedQty"  INTEGER,
  CONSTRAINT "spot_check_request_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "spot_check_requests_status_createdAt_idx"
  ON "spot_check_requests"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "spot_check_request_items_requestId_idx"
  ON "spot_check_request_items"("requestId");
-- One row per SKU per request, so asking twice in one request is impossible
-- and marking a SKU counted can never hit two rows.
CREATE UNIQUE INDEX IF NOT EXISTS "spot_check_request_items_requestId_skuId_key"
  ON "spot_check_request_items"("requestId", "skuId");

-- Who gets told about a spot check request.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notifyOnSpotCheck" BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'spot_check_requests_requestedById_fkey') THEN
    ALTER TABLE "spot_check_requests" ADD CONSTRAINT "spot_check_requests_requestedById_fkey"
      FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'spot_check_requests_closedById_fkey') THEN
    ALTER TABLE "spot_check_requests" ADD CONSTRAINT "spot_check_requests_closedById_fkey"
      FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'spot_check_request_items_requestId_fkey') THEN
    ALTER TABLE "spot_check_request_items" ADD CONSTRAINT "spot_check_request_items_requestId_fkey"
      FOREIGN KEY ("requestId") REFERENCES "spot_check_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'spot_check_request_items_skuId_fkey') THEN
    ALTER TABLE "spot_check_request_items" ADD CONSTRAINT "spot_check_request_items_skuId_fkey"
      FOREIGN KEY ("skuId") REFERENCES "skus"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'spot_check_request_items_countedById_fkey') THEN
    ALTER TABLE "spot_check_request_items" ADD CONSTRAINT "spot_check_request_items_countedById_fkey"
      FOREIGN KEY ("countedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
