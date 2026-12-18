-- Zip codes for the two seeded facilities.
--
-- The Shopify location cards these addresses came from carry no zip, so
-- 20261218120000_po_addresses seeded them blank rather than guessing. These
-- are the real ones.
--
-- Only fills a zip that is still blank, and only on a row that still matches
-- the seeded address: if someone has since corrected either facility by hand,
-- this leaves their version alone. Idempotent — a re-run matches nothing.

UPDATE "locations"
   SET "postalCode" = '64640', "updatedAt" = NOW()
 WHERE "name" = 'Gallatin'
   AND "city" = 'Gallatin'
   AND ("postalCode" IS NULL OR btrim("postalCode") = '');

UPDATE "locations"
   SET "postalCode" = '84790', "updatedAt" = NOW()
 WHERE "name" = 'Utah'
   AND "city" = 'St. George'
   AND ("postalCode" IS NULL OR btrim("postalCode") = '');
