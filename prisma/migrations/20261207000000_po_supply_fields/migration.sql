-- Purchase-order supply tracking: supplier "ready to ship" per line + optional invoice file on the PO.
ALTER TABLE "po_items" ADD COLUMN "quantityReadyToShip" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "purchase_orders" ADD COLUMN "invoiceFileUrl" TEXT;
