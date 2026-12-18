-- Custom PO lines: something being bought that is not in the SKU catalogue
-- (tooling, freight, a die, a one-off part). Name and cost typed by hand.
--
-- Idempotent throughout, matching the convention in this folder.

ALTER TABLE "po_items" ADD COLUMN IF NOT EXISTS "customName" TEXT;

-- Widening only: every existing row has a skuId, and nothing is rewritten.
ALTER TABLE "po_items" ALTER COLUMN "skuId" DROP NOT NULL;

-- A line is either a catalogue SKU or a named custom item, never neither and
-- never both. Enforced in the database as well as the routes, because a line
-- with no name at all would render as a blank row on a printed PO sent to a
-- supplier.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'po_items_sku_or_custom') THEN
    ALTER TABLE "po_items" ADD CONSTRAINT "po_items_sku_or_custom" CHECK (
      ("skuId" IS NOT NULL AND "customName" IS NULL)
      OR ("skuId" IS NULL AND "customName" IS NOT NULL AND btrim("customName") <> '')
    );
  END IF;
END $$;
