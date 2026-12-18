-- Purchase order addresses: our ship-to facility, and the vendor's own address.
--
-- Written by hand and idempotent throughout, matching the convention in this
-- folder: a deploy may re-run it, and a column added by `db push` on a dev
-- database must not make `migrate deploy` fail.

-- Our own facilities.
CREATE TABLE IF NOT EXISTS "locations" (
  "id"           TEXT NOT NULL,
  "name"         TEXT NOT NULL,
  "contactName"  TEXT,
  "addressLine1" TEXT,
  "addressLine2" TEXT,
  "city"         TEXT,
  "state"        TEXT,
  "postalCode"   TEXT,
  "country"      TEXT,
  "phone"        TEXT,
  "email"        TEXT,
  "isDefault"    BOOLEAN NOT NULL DEFAULT false,
  "isActive"     BOOLEAN NOT NULL DEFAULT true,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "locations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "locations_name_key" ON "locations"("name");

-- Vendor address + contact, on the manufacturer record.
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "contactName"  TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "addressLine1" TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "addressLine2" TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "city"         TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "state"        TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "postalCode"   TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "country"      TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "phone"        TEXT;
ALTER TABLE "manufacturers" ADD COLUMN IF NOT EXISTS "email"        TEXT;

-- The two new columns on a purchase order.
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "shipToLocationId" TEXT;
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "vendorId"         TEXT;

CREATE INDEX IF NOT EXISTS "purchase_orders_shipToLocationId_idx" ON "purchase_orders"("shipToLocationId");
CREATE INDEX IF NOT EXISTS "purchase_orders_vendorId_idx"         ON "purchase_orders"("vendorId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_orders_shipToLocationId_fkey'
  ) THEN
    ALTER TABLE "purchase_orders"
      ADD CONSTRAINT "purchase_orders_shipToLocationId_fkey"
      FOREIGN KEY ("shipToLocationId") REFERENCES "locations"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'purchase_orders_vendorId_fkey'
  ) THEN
    ALTER TABLE "purchase_orders"
      ADD CONSTRAINT "purchase_orders_vendorId_fkey"
      FOREIGN KEY ("vendorId") REFERENCES "manufacturers"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Seed the two facilities we actually ship to. ON CONFLICT DO NOTHING so a
-- re-run never overwrites an address that has since been corrected in the app.
-- The zip codes were not in the Shopify location cards these came from, so they
-- start blank here; 20261218160000_location_zips fills them in. A fresh
-- database therefore ends up with the zips too, by way of that migration.
INSERT INTO "locations" ("id", "name", "addressLine1", "city", "state", "postalCode", "country", "isDefault", "isActive", "createdAt", "updatedAt")
VALUES
  ('loc_gallatin', 'Gallatin', '895 Industrial Pkwy', 'Gallatin', 'Missouri', '', 'United States', true,  true, NOW(), NOW()),
  ('loc_utah',     'Utah',     '133 E 2580 S',        'St. George', 'Utah',   '', 'United States', false, true, NOW(), NOW())
ON CONFLICT ("name") DO NOTHING;
