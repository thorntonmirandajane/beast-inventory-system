-- PO review workflow: a PO is written, approved, then sent to the vendor.
--
-- Idempotent throughout, matching the convention in this folder.

-- Review sign-off, kept separate from approvedBy/approvedAt, which record the
-- different sign-off that puts received goods into inventory.
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "reviewApprovedById" TEXT;
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "reviewApprovedAt"   TIMESTAMP(3);
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "sentToVendorById"   TEXT;
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "sentToVendorAt"     TIMESTAMP(3);

-- Who gets told when a PO needs approving. Approving is open to any admin.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "notifyOnPOReview" BOOLEAN NOT NULL DEFAULT false;

-- Who a notification is FOR. Null keeps the old behaviour: the shared admin
-- feed, which is what every existing clock-in notification is.
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "recipientId" TEXT;
CREATE INDEX IF NOT EXISTS "notifications_recipientId_isRead_idx" ON "notifications"("recipientId", "isRead");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_orders_reviewApprovedById_fkey') THEN
    ALTER TABLE "purchase_orders"
      ADD CONSTRAINT "purchase_orders_reviewApprovedById_fkey"
      FOREIGN KEY ("reviewApprovedById") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_orders_sentToVendorById_fkey') THEN
    ALTER TABLE "purchase_orders"
      ADD CONSTRAINT "purchase_orders_sentToVendorById_fkey"
      FOREIGN KEY ("sentToVendorById") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- New POs start in review. Existing rows are NOT touched: every PO already in
-- the system was placed under the old flow, so a SUBMITTED one has been sent
-- and must stay sent. Backfilling them into IN_REVIEW would pull live orders
-- out of the forecasting and backorder supply figures.
ALTER TABLE "purchase_orders" ALTER COLUMN "status" SET DEFAULT 'IN_REVIEW';

-- Historical POs have no review trail, so mark the ones that are demonstrably
-- past that point as sent at the time they were created. Without this, an old
-- PO would render a "Sent to vendor" date of "—" forever.
UPDATE "purchase_orders"
   SET "sentToVendorAt" = "submittedAt"
 WHERE "sentToVendorAt" IS NULL
   AND "status" IN ('SUBMITTED', 'IN_ROUTE', 'PARTIAL', 'RECEIVED', 'APPROVED');
