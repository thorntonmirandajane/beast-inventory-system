import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import {
  useLoaderData,
  useActionData,
  Form,
  Link,
  useNavigation,
} from "react-router";
import { useEffect, useMemo, useState } from "react";
import { requireRole, createAuditLog } from "../utils/auth.server";
import { Layout } from "../components/Layout";
import prisma from "../db.server";
import { carrierTrackingUrl } from "../utils/carriers";
import { addressOneLine } from "../utils/address";
import { poStatusColor, poStatusLabel, isPreSend } from "../utils/po-status";
import { poItemCode, poItemName, poItemLabel } from "../utils/po-item";
import { approvePOReview, markPOSentToVendor, notifyPONeedsApproval } from "../utils/po-workflow.server";
import type { POActionResult } from "../utils/po-workflow.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireRole(request, ["ADMIN"]);

  const url = new URL(request.url);
  const status = url.searchParams.get("status") || "all";
  const isMaster = status === "master";

  const whereClause: any = {};
  if (!isMaster && status !== "all") {
    whereClause.status = status.toUpperCase();
  }

  const purchaseOrders = await prisma.purchaseOrder.findMany({
    where: whereClause,
    include: {
      items: {
        include: { sku: true, manufacturer: true },
      },
      parentPO: { select: { id: true, poNumber: true } },
      children: {
        include: {
          items: { include: { sku: true } },
        },
        orderBy: { submittedAt: "asc" },
      },
      createdBy: true,
      approvedBy: true,
      shipToLocation: true,
      vendor: true,
    },
    orderBy: { submittedAt: "desc" },
    take: isMaster ? 500 : 100,
  });

  const rawSkus = await prisma.sku.findMany({
    where: { isActive: true, type: "RAW" },
    include: {
      manufacturers: {
        include: { manufacturer: true },
        orderBy: { isPreferred: "desc" },
      },
    },
    orderBy: { sku: "asc" },
  });

  // Our own facilities (ship-to) and the vendors a PO can be addressed to.
  // Inactive rows are hidden from the picker but still render on an old PO,
  // which is why the PO query above includes the relations outright.
  const locations = await prisma.location.findMany({
    where: { isActive: true },
    orderBy: [{ isDefault: "desc" }, { name: "asc" }],
  });
  const vendors = await prisma.manufacturer.findMany({
    where: { isActive: true },
    orderBy: { name: "asc" },
  });

  const counts = {
    all: await prisma.purchaseOrder.count(),
    inReview: await prisma.purchaseOrder.count({ where: { status: "IN_REVIEW" } }),
    readyToSend: await prisma.purchaseOrder.count({ where: { status: "READY_TO_SEND" } }),
    submitted: await prisma.purchaseOrder.count({ where: { status: "SUBMITTED" } }),
    inRoute: await prisma.purchaseOrder.count({ where: { status: "IN_ROUTE" } }),
    partial: await prisma.purchaseOrder.count({ where: { status: "PARTIAL" } }),
    received: await prisma.purchaseOrder.count({ where: { status: "RECEIVED" } }),
    approved: await prisma.purchaseOrder.count({ where: { status: "APPROVED" } }),
  };

  // Optional pre-fill (from a Forecasting/Inventory "Start PO" shortage link).
  const prefillSku = url.searchParams.get("prefillSku");
  const prefillQty = parseInt(url.searchParams.get("prefillQty") || "", 10);
  const prefill =
    prefillSku && rawSkus.some((s) => s.id === prefillSku)
      ? { skuId: prefillSku, qty: !isNaN(prefillQty) && prefillQty > 0 ? prefillQty : 1 }
      : null;

  return { user, purchaseOrders, rawSkus, locations, vendors, counts, currentStatus: status, prefill };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const user = await requireRole(request, ["ADMIN"]);
  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  if (intent === "approve-review") {
    return approvePOReview(formData.get("poId") as string, user);
  }

  if (intent === "mark-sent") {
    return markPOSentToVendor(formData.get("poId") as string, user);
  }

  if (intent === "save-location" || intent === "save-vendor") {
    const isLocation = intent === "save-location";
    const recordId = ((formData.get("recordId") as string) || "").trim();
    const name = ((formData.get("name") as string) || "").trim();
    if (!name) return { error: "A name is required." };

    const fields = {
      contactName: ((formData.get("contactName") as string) || "").trim() || null,
      addressLine1: ((formData.get("addressLine1") as string) || "").trim() || null,
      addressLine2: ((formData.get("addressLine2") as string) || "").trim() || null,
      city: ((formData.get("city") as string) || "").trim() || null,
      state: ((formData.get("state") as string) || "").trim() || null,
      postalCode: ((formData.get("postalCode") as string) || "").trim() || null,
      country: ((formData.get("country") as string) || "").trim() || null,
      phone: ((formData.get("phone") as string) || "").trim() || null,
      email: ((formData.get("email") as string) || "").trim() || null,
    };

    const table = isLocation ? prisma.location : prisma.manufacturer;
    const clash = await (table as any).findFirst({
      where: { name, ...(recordId ? { NOT: { id: recordId } } : {}) },
      select: { id: true },
    });
    if (clash) {
      return {
        error: `There is already ${isLocation ? "an address" : "a vendor"} named "${name}".`,
      };
    }

    let saved: { id: string; name: string };
    if (recordId) {
      saved = await (table as any).update({ where: { id: recordId }, data: { name, ...fields } });
      // Keep the denormalised vendorName on existing POs in step with a rename.
      // It is what the list, the PDF and the read-only brain feeds display, so
      // leaving it stale would show two different names for one vendor.
      if (!isLocation) {
        await prisma.purchaseOrder.updateMany({ where: { vendorId: recordId }, data: { vendorName: name } });
      }
    } else {
      saved = await (table as any).create({ data: { name, ...fields } });
    }

    await createAuditLog(
      user.id,
      recordId ? (isLocation ? "UPDATE_LOCATION" : "UPDATE_VENDOR") : (isLocation ? "CREATE_LOCATION" : "CREATE_VENDOR"),
      isLocation ? "Location" : "Manufacturer",
      saved.id,
      { name },
    );

    const result: POActionResult = {
      success: true,
      message: `${name} ${recordId ? "updated" : "added"}.`,
      savedId: saved.id,
      savedKind: isLocation ? "location" : "vendor",
    };
    return result;
  }

  if (intent === "create") {
    const estimatedArrival = formData.get("estimatedArrival") as string;
    const notes = formData.get("notes") as string;
    const shipToLocationId = ((formData.get("shipToLocationId") as string) || "").trim() || null;
    const vendorId = ((formData.get("vendorId") as string) || "").trim() || null;

    const itemsJson = formData.get("itemsJson") as string;
    const items: {
      // Null on a custom line, which carries `customName` instead.
      skuId: string | null;
      customName?: string | null;
      quantity: number;
      manufacturerId?: string | null;
      unitCost?: number | null;
      readyToShip?: number | null;
      received?: number | null;
      productionNotes?: string | null;
    }[] = itemsJson ? JSON.parse(itemsJson) : [];

    if (items.length === 0) {
      return { error: "At least one item is required" };
    }
    for (const it of items) {
      if (!it.skuId && !(it.customName || "").trim()) {
        return { error: "A custom line needs a name." };
      }
      const received = Math.max(0, Math.floor(it.received || 0));
      const ready = Math.max(0, Math.floor(it.readyToShip || 0));
      if (received > it.quantity) {
        return { error: `Received (${received}) can't be more than ordered (${it.quantity}).` };
      }
      if (ready > it.quantity - received) {
        return { error: `Ready to ship (${ready}) can't exceed the open quantity (${it.quantity - received}).` };
      }
    }

    // Use the entered PO number if given; otherwise auto-generate the next one
    // after the highest existing PO-##### (count+1 collided after any deletion).
    const providedPo = ((formData.get("poNumber") as string) || "").trim();
    let poNumber: string;
    if (providedPo) {
      const clash = await prisma.purchaseOrder.findUnique({ where: { poNumber: providedPo } });
      if (clash) return { error: `PO number "${providedPo}" already exists — use a different one or leave it blank.` };
      poNumber = providedPo;
    } else {
      const existing = await prisma.purchaseOrder.findMany({
        where: { poNumber: { startsWith: "PO-" } },
        select: { poNumber: true },
      });
      let maxNum = 0;
      for (const p of existing) {
        const m = /^PO-(\d+)$/.exec(p.poNumber);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
      }
      poNumber = `PO-${String(maxNum + 1).padStart(5, "0")}`;
    }

    // vendorName is the string every existing row, list view and brain feed
    // reads. Keep it as the chosen vendor's name, and fall back to the old
    // placeholder rather than an empty header when no vendor is picked.
    const vendor = vendorId
      ? await prisma.manufacturer.findUnique({ where: { id: vendorId }, select: { id: true, name: true } })
      : null;

    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber,
        vendorName: vendor?.name || "SUPPLIER",
        vendorId: vendor?.id ?? null,
        shipToLocationId,
        estimatedArrival: estimatedArrival ? new Date(`${estimatedArrival}T12:00:00`) : null,
        notes: notes || null,
        createdById: user.id,
        items: {
          create: items.map((item) => {
            const received = Math.max(0, Math.floor(item.received || 0));
            const ready = Math.min(
              Math.max(0, Math.floor(item.readyToShip || 0)),
              item.quantity - received,
            );
            return {
              skuId: item.skuId || null,
              customName: item.skuId ? null : (item.customName || "").trim(),
              quantityOrdered: item.quantity,
              quantityReceived: received,
              quantityReadyToShip: ready,
              manufacturerId: item.manufacturerId || null,
              unitCost: item.unitCost && item.unitCost > 0 ? item.unitCost : null,
              notes: (item.productionNotes || "").trim() || null,
            };
          }),
        },
      },
    });

    await createAuditLog(user.id, "CREATE_PO", "PurchaseOrder", po.id, {
      poNumber,
      itemCount: items.length,
    });

    // Every PO starts in review, whoever wrote it, so the approval trail is
    // complete. `status` is left to the column default (IN_REVIEW).
    const notified = await notifyPONeedsApproval(
      { id: po.id, poNumber, vendorName: po.vendorName },
      user,
    );

    return {
      success: true,
      message:
        `${poNumber} created with ${items.length} item(s) and sent for approval` +
        (notified > 0 ? "." : " — nobody is set to be notified, so tell an approver yourself."),
    };
  }

  if (intent === "edit") {
    const poId = formData.get("poId") as string;
    const estimatedArrival = (formData.get("estimatedArrival") as string) || "";
    const notes = (formData.get("notes") as string) || "";
    const shipToLocationId = ((formData.get("shipToLocationId") as string) || "").trim() || null;
    const vendorId = ((formData.get("vendorId") as string) || "").trim() || null;
    const itemsJson = formData.get("itemsJson") as string;
    const items: { poItemId?: string; skuId: string | null; customName?: string | null; quantity: number; manufacturerId?: string | null; unitCost?: number | null; readyToShip?: number | null; productionNotes?: string | null }[] = itemsJson ? JSON.parse(itemsJson) : [];
    if (items.length === 0) return { error: "At least one item is required" };
    for (const it of items) {
      if (!it.skuId && !(it.customName || "").trim()) {
        return { error: "A custom line needs a name." };
      }
    }

    const po = await prisma.purchaseOrder.findUnique({ where: { id: poId }, include: { items: { include: { sku: true } } } });
    if (!po) return { error: "PO not found" };
    if (["RECEIVED", "APPROVED", "CANCELLED"].includes(po.status)) {
      return { error: `A ${po.status.toLowerCase()} PO can't be edited.` };
    }

    const existingById = new Map(po.items.map((i) => [i.id, i]));
    const keptIds = new Set(items.filter((i) => i.poItemId).map((i) => i.poItemId as string));
    // Can't remove a line that already has receipts.
    for (const it of po.items) {
      if (!keptIds.has(it.id) && it.quantityReceived > 0) {
        return { error: `Can't remove ${poItemLabel(it)} — ${it.quantityReceived} already received. Zero out other lines instead.` };
      }
    }
    // Ordered qty can't drop below what's already received.
    for (const it of items) {
      if (!it.quantity || it.quantity < 1) return { error: "Every line needs a quantity of at least 1." };
      const ex = it.poItemId ? existingById.get(it.poItemId) : null;
      if (ex && it.quantity < ex.quantityReceived) {
        return { error: `${poItemLabel(ex)}: ordered (${it.quantity}) can't be below received (${ex.quantityReceived}).` };
      }
    }

    const vendor = vendorId
      ? await prisma.manufacturer.findUnique({ where: { id: vendorId }, select: { id: true, name: true } })
      : null;

    // Changing the contents of an approved PO voids the approval: an approval
    // that does not bind to what was approved is worth nothing. It goes back
    // into review and the approvers are told why.
    const wasApproved = po.status === "READY_TO_SEND";

    await prisma.$transaction(async (tx) => {
      await tx.purchaseOrder.update({
        where: { id: poId },
        data: {
          estimatedArrival: estimatedArrival ? new Date(`${estimatedArrival}T12:00:00`) : null,
          notes: notes || null,
          shipToLocationId,
          vendorId: vendor?.id ?? null,
          // Clearing the vendor returns the header to the old placeholder
          // rather than blanking it, so a printed PO always names someone.
          vendorName: vendor?.name || "SUPPLIER",
          ...(wasApproved
            ? { status: "IN_REVIEW" as const, reviewApprovedById: null, reviewApprovedAt: null }
            : {}),
        },
      });
      const removeIds = po.items.filter((i) => !keptIds.has(i.id)).map((i) => i.id);
      if (removeIds.length) await tx.pOItem.deleteMany({ where: { id: { in: removeIds } } });
      for (const it of items) {
        const ex = it.poItemId ? existingById.get(it.poItemId) : null;
        const received = ex?.quantityReceived ?? 0;
        const ready = Math.min(
          Math.max(0, Math.floor(it.readyToShip || 0)),
          it.quantity - received,
        );
        const data = {
          quantityOrdered: it.quantity,
          quantityReadyToShip: ready,
          unitCost: it.unitCost && it.unitCost > 0 ? it.unitCost : null,
          manufacturerId: it.manufacturerId || null,
          notes: (it.productionNotes || "").trim() || null,
          // Renaming a custom line is allowed; a SKU line's name is the SKU's.
          customName: it.skuId ? null : (it.customName || "").trim(),
        };
        if (it.poItemId) await tx.pOItem.update({ where: { id: it.poItemId }, data });
        else
          await tx.pOItem.create({
            data: { purchaseOrderId: poId, skuId: it.skuId || null, ...data },
          });
      }
    }, { timeout: 60000, maxWait: 10000 });

    await createAuditLog(user.id, "EDIT_PO", "PurchaseOrder", poId, { poNumber: po.poNumber, itemCount: items.length });

    if (wasApproved) {
      await notifyPONeedsApproval(
        { id: poId, poNumber: po.poNumber, vendorName: vendor?.name || po.vendorName },
        user,
        { reason: "edited" },
      );
      return {
        success: true,
        message: `${po.poNumber} updated. It was already approved, so it has gone back into review.`,
      };
    }
    return { success: true, message: `${po.poNumber} updated.` };
  }

  if (intent === "delete") {
    const poId = formData.get("poId") as string;

    const po = await prisma.purchaseOrder.findUnique({
      where: { id: poId },
      include: { children: true },
    });
    if (!po) return { error: "PO not found" };

    if (po.status === "APPROVED") {
      return { error: "Cannot delete an approved PO — inventory has been recorded" };
    }
    if (po.children.length > 0) {
      return {
        error: "Cannot delete a PO with child POs — delete the children first",
      };
    }

    // If this is a child, give its qty back to the parent's matching line items
    if (po.parentPOId) {
      const childItems = await prisma.pOItem.findMany({ where: { purchaseOrderId: poId } });
      for (const ci of childItems) {
        const parentItem = await prisma.pOItem.findFirst({
          where: { purchaseOrderId: po.parentPOId, skuId: ci.skuId },
        });
        if (parentItem) {
          await prisma.pOItem.update({
            where: { id: parentItem.id },
            data: { quantityOrdered: { increment: ci.quantityOrdered } },
          });
        } else {
          // Recreate the parent line if it had been zeroed out and removed
          await prisma.pOItem.create({
            data: {
              purchaseOrderId: po.parentPOId,
              skuId: ci.skuId,
              quantityOrdered: ci.quantityOrdered,
              manufacturerId: ci.manufacturerId,
              unitCost: ci.unitCost,
            },
          });
        }
      }
    }

    await prisma.pOItem.deleteMany({ where: { purchaseOrderId: poId } });
    await prisma.purchaseOrder.delete({ where: { id: poId } });

    await createAuditLog(user.id, "DELETE_PO", "PurchaseOrder", poId, {
      poNumber: po.poNumber,
      status: po.status,
    });

    return { success: true, message: `${po.poNumber} deleted` };
  }

  if (intent === "edit-item") {
    const poId = formData.get("poId") as string;
    const itemId = formData.get("itemId") as string;
    const newQuantity = parseInt(formData.get("quantity") as string, 10);

    if (isNaN(newQuantity) || newQuantity < 0) return { error: "Invalid quantity" };

    const po = await prisma.purchaseOrder.findUnique({ where: { id: poId } });
    if (!po) return { error: "PO not found" };
    if (!isPreSend(po.status) && po.status !== "SUBMITTED") {
      return { error: "A PO can only be changed before it has been sent to the vendor." };
    }

    await prisma.pOItem.update({
      where: { id: itemId },
      data: { quantityOrdered: newQuantity },
    });

    await createAuditLog(user.id, "EDIT_PO_ITEM", "PurchaseOrderItem", itemId, {
      poNumber: po.poNumber,
      newQuantity,
    });

    return { success: true, message: `Item quantity updated to ${newQuantity}` };
  }

  if (intent === "delete-item") {
    const poId = formData.get("poId") as string;
    const itemId = formData.get("itemId") as string;

    const po = await prisma.purchaseOrder.findUnique({
      where: { id: poId },
      include: { items: true },
    });
    if (!po) return { error: "PO not found" };
    if (!isPreSend(po.status) && po.status !== "SUBMITTED") {
      return { error: "A PO can only be changed before it has been sent to the vendor." };
    }
    if (po.items.length <= 1) {
      return { error: "Cannot delete the only item — delete the entire PO instead" };
    }

    await prisma.pOItem.delete({ where: { id: itemId } });

    await createAuditLog(user.id, "DELETE_PO_ITEM", "PurchaseOrderItem", itemId, {
      poNumber: po.poNumber,
    });

    return { success: true, message: `Item removed from ${po.poNumber}` };
  }

  return { error: "Invalid action" };
};

type PO = Awaited<ReturnType<typeof loader>>["purchaseOrders"][number];

export default function PurchaseOrders() {
  const { user, purchaseOrders, rawSkus, locations, vendors, counts, currentStatus, prefill } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const isMaster = currentStatus === "master";

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [expandedPO, setExpandedPO] = useState<string | null>(null);

  // Addresses on the PO being written: where it ships to (one of ours) and who
  // it is addressed to. A new PO starts at the default facility, since nearly
  // every PO goes to the same place and picking it every time is friction.
  const defaultLocationId = locations.find((l) => l.isDefault)?.id || locations[0]?.id || "";
  const [shipToLocationId, setShipToLocationId] = useState(defaultLocationId);
  const [vendorId, setVendorId] = useState("");
  // Which address is open for editing in the panel above the form, if any.
  // An empty id means "adding a new one".
  const [addressPanel, setAddressPanel] = useState<{ kind: "location" | "vendor"; id: string } | null>(null);

  const selectedLocation = locations.find((l) => l.id === shipToLocationId) || null;
  const selectedVendor = vendors.find((v) => v.id === vendorId) || null;
  const panelRecord = addressPanel
    ? (addressPanel.kind === "location"
        ? locations.find((l) => l.id === addressPanel.id)
        : vendors.find((v) => v.id === addressPanel.id)) || null
    : null;

  // After the panel saves, select what was just saved and close the panel.
  useEffect(() => {
    const saved = (actionData as any)?.savedId as string | undefined;
    if (!saved) return;
    if ((actionData as any).savedKind === "location") setShipToLocationId(saved);
    else setVendorId(saved);
    setAddressPanel(null);
  }, [actionData]);
  const [editingPO, setEditingPO] = useState<{ id: string; poNumber: string; estimatedArrival: string; notes: string } | null>(null);
  const [selectedItems, setSelectedItems] = useState<{
    // For a catalogue line this is the real SKU id. For a custom line it is a
    // synthetic local key ("custom-..."), so every helper below can keep
    // addressing a row by one field. It is mapped back to null on submit.
    skuId: string;
    isCustom?: boolean;
    customName?: string;
    sku: string;
    name: string;
    quantity: number;
    manufacturerId?: string | null;
    unitCost?: number | null;
    poItemId?: string;
    received?: number;
    readyToShip?: number;
    productionNotes?: string;
  }[]>([]);
  const patchItem = (skuId: string, patch: Partial<(typeof selectedItems)[number]>) => {
    setSelectedItems((items) => items.map((it) => (it.skuId === skuId ? { ...it, ...patch } : it)));
  };

  // Pre-fill the create form from a "Start PO" shortage link (SKU + suggested qty).
  const [prefillApplied, setPrefillApplied] = useState(false);
  useEffect(() => {
    if (!prefill || prefillApplied) return;
    const sku = rawSkus.find((s) => s.id === prefill.skuId);
    if (!sku) return;
    const preferred = sku.manufacturers.find((m) => m.isPreferred) || sku.manufacturers[0];
    setSelectedItems((items) =>
      items.some((i) => i.skuId === sku.id)
        ? items
        : [
            ...items,
            {
              skuId: sku.id,
              sku: sku.sku,
              name: sku.name,
              quantity: prefill.qty,
              manufacturerId: preferred?.manufacturerId || null,
              unitCost: preferred?.cost ?? null,
              readyToShip: 0,
              received: 0,
              productionNotes: "",
            },
          ],
    );
    setShowCreateForm(true);
    setPrefillApplied(true);
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }, [prefill, prefillApplied, rawSkus]);
  const [searchTerm, setSearchTerm] = useState("");
  // Local YYYY-MM-DD for a stored Date (so the ETA input shows the right day).
  const toDateInput = (d: any) => {
    if (!d) return "";
    const dt = new Date(d);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  };
  const startEdit = (po: any) => {
    setEditingPO({ id: po.id, poNumber: po.poNumber, estimatedArrival: toDateInput(po.estimatedArrival), notes: po.notes || "" });
    setShipToLocationId(po.shipToLocationId || "");
    setVendorId(po.vendorId || "");
    setAddressPanel(null);
    setSelectedItems(po.items.map((it: any) => ({
      skuId: it.skuId ?? `custom-${it.id}`,
      isCustom: !it.skuId,
      customName: it.customName ?? "",
      sku: it.sku?.sku ?? "CUSTOM",
      name: it.sku?.name ?? it.customName ?? "",
      quantity: it.quantityOrdered, manufacturerId: it.manufacturerId, unitCost: it.unitCost,
      poItemId: it.id, received: it.quantityReceived,
      readyToShip: it.quantityReadyToShip ?? 0, productionNotes: it.notes || "",
    })));
    setSearchTerm("");
    setShowCreateForm(true);
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const tabs = [
    { id: "all", label: "All", count: counts.all },
    { id: "in_review", label: "In Review", count: counts.inReview },
    { id: "ready_to_send", label: "Approved", count: counts.readyToSend },
    { id: "submitted", label: "Submitted", count: counts.submitted },
    { id: "in_route", label: "In Route", count: counts.inRoute },
    { id: "received", label: "Received", count: counts.received },
    { id: "approved", label: "Approved", count: counts.approved },
    { id: "master", label: "Master", count: counts.all },
  ];

  const availableSkus = rawSkus.filter((s) => {
    if (selectedItems.some((si) => si.skuId === s.id)) return false;
    if (searchTerm) {
      const search = searchTerm.toLowerCase();
      return s.sku.toLowerCase().includes(search) || s.name.toLowerCase().includes(search);
    }
    return true;
  });

  const addItem = (sku: typeof rawSkus[0]) => {
    const preferredManuf = sku.manufacturers.find((m) => m.isPreferred);
    const defaultManuf = preferredManuf || sku.manufacturers[0];
    const defaultManufId = defaultManuf?.manufacturerId || null;
    const defaultCost = defaultManuf?.cost ?? null;

    setSelectedItems([...selectedItems, {
      skuId: sku.id,
      sku: sku.sku,
      name: sku.name,
      quantity: 1,
      manufacturerId: defaultManufId,
      unitCost: defaultCost,
    }]);
    // First line sets the PO's vendor, since that is almost always who it goes
    // to. Still a plain select afterwards, so a mixed PO can be re-pointed.
    if (!vendorId && defaultManufId) setVendorId(defaultManufId);
    setSearchTerm("");
  };

  /**
   * A line for something that is not in the SKU catalogue — tooling, freight,
   * a die, a one-off part. It is costed and received like any other line, but
   * it never becomes inventory, so it stays out of every stock figure.
   */
  const addCustomItem = () => {
    const key = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setSelectedItems((cur) => [
      ...cur,
      {
        skuId: key,
        isCustom: true,
        customName: "",
        sku: "CUSTOM",
        name: "",
        quantity: 1,
        manufacturerId: null,
        unitCost: null,
        readyToShip: 0,
        received: 0,
        productionNotes: "",
      },
    ]);
  };

  const updateQuantity = (skuId: string, quantity: number) => {
    setSelectedItems(selectedItems.map((item) => item.skuId === skuId ? { ...item, quantity: Math.max(item.received || 1, isNaN(quantity) ? 0 : quantity) } : item));
  };

  const updateManufacturer = (skuId: string, manufacturerId: string | null) => {
    const sku = rawSkus.find((s) => s.id === skuId);
    const matching = sku?.manufacturers.find((m) => m.manufacturerId === manufacturerId);
    setSelectedItems(selectedItems.map((item) =>
      item.skuId === skuId
        ? { ...item, manufacturerId, unitCost: matching?.cost ?? item.unitCost }
        : item
    ));
  };

  const updateUnitCost = (skuId: string, unitCost: number | null) => {
    setSelectedItems(selectedItems.map((item) =>
      item.skuId === skuId ? { ...item, unitCost } : item
    ));
  };

  const removeItem = (skuId: string) => {
    setSelectedItems(selectedItems.filter((item) => item.skuId !== skuId));
  };

  const resetForm = () => {
    setSelectedItems([]);
    setSearchTerm("");
    setEditingPO(null);
    setShipToLocationId(defaultLocationId);
    setVendorId("");
    setAddressPanel(null);
  };

  const getStatusColor = poStatusColor;

  return (
    <Layout user={user}>
      <div className="page-header flex justify-between items-start">
        <div>
          <h1 className="page-title">Purchase Orders</h1>
          <p className="page-subtitle">Manage incoming raw materials</p>
        </div>
        <button
          onClick={() => {
            setShowCreateForm(!showCreateForm);
            if (showCreateForm) resetForm();
          }}
          className="btn btn-primary"
        >
          {showCreateForm ? "Close" : "+ New PO"}
        </button>
      </div>

      {actionData?.error && (
        <div className="alert alert-error">{actionData.error}</div>
      )}
      {actionData?.success && (
        <div className="alert alert-success">{actionData.message}</div>
      )}

      {addressPanel && (
        <AddressPanel
          kind={addressPanel.kind}
          record={panelRecord}
          isSubmitting={isSubmitting}
          onClose={() => setAddressPanel(null)}
        />
      )}

      {/* Create PO Form */}
      {showCreateForm && (
        <div className="card mb-6">
          <div className="card-header">
            <h2 className="card-title">{editingPO ? `Edit ${editingPO.poNumber}` : "Create Purchase Order"}</h2>
          </div>
          <div className="card-body">
            <Form method="post" onSubmit={() => resetForm()} key={editingPO?.id || "create"}>
              <input type="hidden" name="intent" value={editingPO ? "edit" : "create"} />
              {editingPO && <input type="hidden" name="poId" value={editingPO.id} />}
              <input
                type="hidden"
                name="itemsJson"
                value={JSON.stringify(selectedItems.map((i) => ({
                  poItemId: i.poItemId,
                  // A custom line sends no SKU; the server stores its name.
                  skuId: i.isCustom ? null : i.skuId,
                  customName: i.isCustom ? (i.customName || "").trim() : null,
                  quantity: i.quantity,
                  manufacturerId: i.manufacturerId,
                  unitCost: i.unitCost,
                  readyToShip: i.readyToShip ?? 0,
                  received: i.received ?? 0,
                  productionNotes: i.productionNotes ?? "",
                })))}
              />

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div className="form-group mb-0">
                  <div className="flex items-center justify-between mb-1">
                    <label className="form-label mb-0">Ship to (our address)</label>
                    <div className="flex gap-3 text-xs">
                      {selectedLocation && (
                        <button
                          type="button"
                          className="text-blue-600 hover:underline"
                          onClick={() => setAddressPanel({ kind: "location", id: selectedLocation.id })}
                        >
                          Edit
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-blue-600 hover:underline"
                        onClick={() => setAddressPanel({ kind: "location", id: "" })}
                      >
                        + Add new
                      </button>
                    </div>
                  </div>
                  <select
                    name="shipToLocationId"
                    value={shipToLocationId}
                    onChange={(e) => setShipToLocationId(e.target.value)}
                    className="form-select w-full"
                  >
                    <option value="">— Select —</option>
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                        {l.isDefault ? " (Default)" : ""}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-gray-500 mt-1 min-h-[1rem]">
                    {selectedLocation
                      ? addressOneLine(selectedLocation) || "No address filled in yet — use Edit."
                      : ""}
                  </p>
                </div>
                <div className="form-group mb-0">
                  <div className="flex items-center justify-between mb-1">
                    <label className="form-label mb-0">Vendor</label>
                    <div className="flex gap-3 text-xs">
                      {selectedVendor && (
                        <button
                          type="button"
                          className="text-blue-600 hover:underline"
                          onClick={() => setAddressPanel({ kind: "vendor", id: selectedVendor.id })}
                        >
                          Edit address
                        </button>
                      )}
                      <button
                        type="button"
                        className="text-blue-600 hover:underline"
                        onClick={() => setAddressPanel({ kind: "vendor", id: "" })}
                      >
                        + Add new
                      </button>
                    </div>
                  </div>
                  <select
                    name="vendorId"
                    value={vendorId}
                    onChange={(e) => setVendorId(e.target.value)}
                    className="form-select w-full"
                  >
                    <option value="">— Select —</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-gray-500 mt-1 min-h-[1rem]">
                    {selectedVendor
                      ? addressOneLine(selectedVendor) || "No address filled in yet — use Edit address."
                      : ""}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
                <div className="form-group mb-0">
                  <label className="form-label">PO Number</label>
                  <input
                    type="text"
                    name="poNumber"
                    className="form-input"
                    placeholder="Auto-generated if blank"
                    defaultValue={editingPO?.poNumber || ""}
                    readOnly={!!editingPO}
                  />
                </div>
                <div className="form-group mb-0">
                  <label className="form-label">Estimated Arrival</label>
                  <input type="date" name="estimatedArrival" className="form-input" defaultValue={editingPO?.estimatedArrival || ""} />
                </div>
                <div className="form-group mb-0">
                  <label className="form-label">Notes</label>
                  <input type="text" name="notes" className="form-input" placeholder="Optional notes" defaultValue={editingPO?.notes || ""} />
                </div>
              </div>

              {selectedItems.length > 0 && (
                <div className="mb-6">
                  <label className="form-label">Selected Items ({selectedItems.length})</label>
                  <div className="space-y-2">
                    {selectedItems.map((item) => {
                      const skuData = rawSkus.find((s) => s.id === item.skuId);
                      const manufacturers = skuData?.manufacturers || [];
                      const lineTotal = (item.unitCost || 0) * item.quantity;

                      return (
                        <div
                          key={item.skuId}
                          className={`flex items-center justify-between p-3 border rounded gap-3 flex-wrap ${
                            item.isCustom ? "bg-gray-50 border-gray-300" : "bg-blue-50 border-blue-200"
                          }`}
                        >
                          <div className="flex-1 min-w-0">
                            {item.isCustom ? (
                              <div className="flex items-center gap-2">
                                <span className="badge bg-gray-200 text-gray-700">Custom</span>
                                <input
                                  type="text"
                                  value={item.customName ?? ""}
                                  onChange={(e) => patchItem(item.skuId, { customName: e.target.value })}
                                  placeholder="What is it? e.g. Tooling — ferrule die"
                                  className="form-input text-sm flex-1 min-w-[200px]"
                                />
                              </div>
                            ) : (
                              <>
                                <span className="font-mono font-semibold">{item.sku.toUpperCase()}</span>
                                <span className="mx-2 text-gray-400">—</span>
                                <span className="text-gray-600">{item.name}</span>
                              </>
                            )}
                          </div>
                          <div className="flex items-center gap-3 flex-wrap">
                            {manufacturers.length > 0 && (
                              <div className="flex items-center gap-2">
                                <span className="text-sm text-gray-500">From:</span>
                                <select
                                  value={item.manufacturerId || ""}
                                  onChange={(e) => updateManufacturer(item.skuId, e.target.value || null)}
                                  className="form-select text-sm"
                                >
                                  <option value="">— Select —</option>
                                  {manufacturers.map((m) => (
                                    <option key={m.id} value={m.manufacturerId}>
                                      {m.manufacturer.name}
                                      {m.isPreferred ? " (Preferred)" : ""}
                                      {m.cost ? ` - $${m.cost.toFixed(2)}` : ""}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            )}
                            <div className="flex items-center gap-2">
                              <span className="text-sm text-gray-500">Qty:</span>
                              <input
                                type="number"
                                value={item.quantity}
                                onChange={(e) => updateQuantity(item.skuId, parseInt(e.target.value, 10))}
                                className="form-input w-20 text-center"
                                min={item.received || 1}
                              />
                              {!!item.received && item.received > 0 && (
                                <span className="text-xs text-gray-500 whitespace-nowrap">({item.received} recvd)</span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-sm text-gray-500">$/unit:</span>
                              <input
                                type="number"
                                value={item.unitCost ?? ""}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  updateUnitCost(item.skuId, v === "" ? null : parseFloat(v));
                                }}
                                className="form-input w-24 text-right"
                                min="0"
                                step="0.01"
                                placeholder="0.00"
                              />
                            </div>
                            <div className="text-sm text-gray-700 min-w-[80px] text-right">
                              <span className="text-gray-500">Total:</span>{" "}
                              <span className="font-semibold">${lineTotal.toFixed(2)}</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => removeItem(item.skuId)}
                              disabled={!!item.received && item.received > 0}
                              title={!!item.received && item.received > 0 ? "Can't remove — already received" : "Remove"}
                              className="p-1 text-red-500 hover:text-red-700 hover:bg-red-50 rounded disabled:opacity-30 disabled:cursor-not-allowed"
                            >
                              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                              </svg>
                            </button>
                          </div>
                          <div className="w-full flex items-end gap-4 flex-wrap pt-2 mt-1 border-t border-blue-200">
                            {!editingPO && (
                              <div className="flex flex-col">
                                <span className="text-xs text-gray-500">Received so far</span>
                                <input
                                  type="number"
                                  value={item.received ?? 0}
                                  min={0}
                                  max={item.quantity}
                                  onChange={(e) => {
                                    const v = Math.max(0, Math.min(item.quantity, parseInt(e.target.value, 10) || 0));
                                    const ready = Math.min(item.readyToShip ?? 0, item.quantity - v);
                                    patchItem(item.skuId, { received: v, readyToShip: ready });
                                  }}
                                  className="form-input w-24 text-right text-sm"
                                />
                              </div>
                            )}
                            {editingPO && !!item.received && item.received > 0 && (
                              <div className="flex flex-col">
                                <span className="text-xs text-gray-500">Received</span>
                                <span className="text-sm font-medium h-9 flex items-center">{item.received}</span>
                              </div>
                            )}
                            <div className={`flex flex-col ${item.isCustom ? "hidden" : ""}`}>
                              <span className="text-xs text-gray-500">Ready to ship</span>
                              <input
                                type="number"
                                value={item.readyToShip ?? 0}
                                min={0}
                                max={item.quantity - (item.received ?? 0)}
                                onChange={(e) => {
                                  const cap = item.quantity - (item.received ?? 0);
                                  const v = Math.max(0, Math.min(cap, parseInt(e.target.value, 10) || 0));
                                  patchItem(item.skuId, { readyToShip: v });
                                }}
                                className="form-input w-24 text-right text-sm"
                              />
                            </div>
                            <div className={`flex flex-col ${item.isCustom ? "hidden" : ""}`}>
                              <span className="text-xs text-gray-500">In production</span>
                              <span className="text-sm font-medium h-9 flex items-center">
                                {Math.max(0, item.quantity - (item.received ?? 0) - (item.readyToShip ?? 0))}
                              </span>
                            </div>
                            <div className="flex flex-col flex-1 min-w-[180px]">
                              <span className="text-xs text-gray-500">Production notes</span>
                              <input
                                type="text"
                                value={item.productionNotes ?? ""}
                                onChange={(e) => patchItem(item.skuId, { productionNotes: e.target.value })}
                                placeholder="e.g. 500 in production, done next week"
                                className="form-input text-sm"
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 text-right text-sm text-gray-700">
                    <span className="text-gray-500">Estimated PO subtotal:</span>{" "}
                    <span className="font-semibold">
                      ${selectedItems.reduce((s, i) => s + (i.unitCost || 0) * i.quantity, 0).toFixed(2)}
                    </span>
                    <span className="text-xs text-gray-400 ml-2">(excludes tariffs/shipping — captured at receipt)</span>
                  </div>
                </div>
              )}

              <div className="mb-6">
                <div className="flex items-center justify-between mb-1">
                  <label className="form-label mb-0">Add Raw Materials</label>
                  <button
                    type="button"
                    onClick={addCustomItem}
                    className="btn btn-secondary btn-sm"
                    title="Something not in the SKU list — tooling, freight, a one-off part. It is costed on the PO but never becomes inventory."
                  >
                    + Custom item
                  </button>
                </div>
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="form-input mb-3"
                  placeholder="Search by SKU or name..."
                />
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2 max-h-48 overflow-y-auto">
                  {availableSkus.map((sku) => (
                    <button
                      key={sku.id}
                      type="button"
                      onClick={() => addItem(sku)}
                      className="flex items-center gap-2 p-2 text-left rounded border bg-gray-50 border-gray-200 hover:border-blue-400 transition-colors"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="font-mono text-sm truncate">{sku.sku.toUpperCase()}</div>
                        <div className="text-xs text-gray-500 truncate">{sku.name}</div>
                      </div>
                      <svg className="w-5 h-5 text-green-500 flex-shrink-0" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                      </svg>
                    </button>
                  ))}
                  {availableSkus.length === 0 && (
                    <div className="col-span-full text-center text-gray-500 py-4">
                      {searchTerm ? "No materials match your search" : "All materials already added"}
                    </div>
                  )}
                </div>
              </div>

              <button type="submit" className="btn btn-primary" disabled={isSubmitting || selectedItems.length === 0}>
                {isSubmitting ? "Saving..." : editingPO ? "Save Changes" : "Create PO"}
              </button>
            </Form>
          </div>
        </div>
      )}

      {/* Tabs */}
      <div className="tabs">
        {tabs.map((tab) => (
          <Link
            key={tab.id}
            to={`/po?status=${tab.id}`}
            className={`tab ${currentStatus === tab.id ? "active" : ""}`}
          >
            {tab.label}
            <span className="ml-2 px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 text-xs">
              {tab.count}
            </span>
          </Link>
        ))}
      </div>

      {isMaster ? (
        <MasterPOView purchaseOrders={purchaseOrders} getStatusColor={getStatusColor} />
      ) : (
        <div className="card">
          {purchaseOrders.length === 0 ? (
            <div className="card-body">
              <div className="empty-state">
                <h3 className="empty-state-title">No purchase orders</h3>
                <p className="empty-state-description">
                  Create your first PO using the button above.
                </p>
              </div>
            </div>
          ) : (
            <div className="divide-y">
              {purchaseOrders.map((po) => {
                const totalOrdered = po.items.reduce((sum, i) => sum + i.quantityOrdered, 0);
                const totalReceived = po.items.reduce((sum, i) => sum + i.quantityReceived, 0);
                const isExpanded = expandedPO === po.id;

                return (
                  <div key={po.id} className="p-4">
                    <div
                      className="flex items-center justify-between cursor-pointer flex-wrap gap-3"
                      onClick={() => setExpandedPO(isExpanded ? null : po.id)}
                    >
                      <div className="flex items-center gap-4 flex-wrap">
                        <div>
                          <div className="font-mono font-semibold flex items-center gap-2">
                            {po.poNumber}
                            {po.parentPO && (
                              <span className="text-xs font-normal text-gray-500">
                                child of <Link
                                  to={`/po/${po.parentPO.id}`}
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-blue-600 hover:underline"
                                >{po.parentPO.poNumber}</Link>
                              </span>
                            )}
                          </div>
                          <div className="text-sm text-gray-500">
                            {po.items.length} item{po.items.length !== 1 ? "s" : ""}
                            {po.children.length > 0 && (
                              <span className="ml-2">
                                · {po.children.length} child{po.children.length !== 1 ? "ren" : ""}
                              </span>
                            )}
                          </div>
                        </div>
                        <span className={`badge ${getStatusColor(po.status)}`}>
                          {poStatusLabel(po.status)}
                        </span>
                        {po.parentPO && (
                          <span className="badge bg-purple-100 text-purple-800">Child</span>
                        )}
                        {po.hasVariance && (
                          <span className="badge bg-orange-100 text-orange-800">Variance</span>
                        )}
                      </div>
                      <div className="flex items-center gap-4 text-sm">
                        <div className="text-right">
                          <div className="text-gray-500">Submitted</div>
                          <div>{new Date(po.submittedAt).toLocaleDateString()}</div>
                        </div>
                        {po.estimatedArrival && (
                          <div className="text-right">
                            <div className="text-gray-500">ETA</div>
                            <div>{new Date(po.estimatedArrival).toLocaleDateString()}</div>
                          </div>
                        )}
                        <div className="text-right">
                          <div className="text-gray-500">Progress</div>
                          <div>{totalReceived}/{totalOrdered}</div>
                        </div>
                        {po.status === "IN_ROUTE" && po.trackingNumber && (
                          <div className="text-right">
                            <div className="text-gray-500">{po.carrier || "Tracking"}</div>
                            {carrierTrackingUrl(po.carrier, po.trackingNumber) ? (
                              <a
                                href={carrierTrackingUrl(po.carrier, po.trackingNumber)!}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="font-mono text-xs text-blue-600 hover:underline"
                              >
                                {po.trackingNumber} ↗
                              </a>
                            ) : (
                              <div className="font-mono text-xs">{po.trackingNumber}</div>
                            )}
                          </div>
                        )}
                        {po.status === "IN_REVIEW" && (
                          <Form method="post" onClick={(e) => e.stopPropagation()}>
                            <input type="hidden" name="intent" value="approve-review" />
                            <input type="hidden" name="poId" value={po.id} />
                            <button type="submit" className="btn btn-primary btn-sm whitespace-nowrap" disabled={isSubmitting}>
                              ✓ Approve
                            </button>
                          </Form>
                        )}
                        {po.status === "READY_TO_SEND" && (
                          <Form
                            method="post"
                            onClick={(e) => e.stopPropagation()}
                            onSubmit={(e) => {
                              if (!confirm(`Mark ${po.poNumber} as sent to ${po.vendorName}?`)) e.preventDefault();
                            }}
                          >
                            <input type="hidden" name="intent" value="mark-sent" />
                            <input type="hidden" name="poId" value={po.id} />
                            <button type="submit" className="btn btn-primary btn-sm whitespace-nowrap" disabled={isSubmitting}>
                              Sent to vendor
                            </button>
                          </Form>
                        )}
                        {["SUBMITTED", "PARTIAL"].includes(po.status) && totalOrdered > 0 && (
                          <Link
                            to={`/po/${po.id}?inroute=1`}
                            onClick={(e) => e.stopPropagation()}
                            className="btn btn-secondary btn-sm whitespace-nowrap"
                          >
                            🚚 In Route
                          </Link>
                        )}
                        {["SUBMITTED", "IN_ROUTE", "PARTIAL"].includes(po.status) && totalOrdered > 0 && (
                          <Link
                            to={`/po/${po.id}?split=1`}
                            onClick={(e) => e.stopPropagation()}
                            className="btn btn-secondary btn-sm whitespace-nowrap"
                          >
                            ↳ Split
                          </Link>
                        )}
                        {["SUBMITTED", "IN_ROUTE", "PARTIAL"].includes(po.status) && totalOrdered > 0 && (
                          <Link
                            to={`/po/${po.id}?receive=1`}
                            onClick={(e) => e.stopPropagation()}
                            className="btn btn-primary btn-sm whitespace-nowrap"
                          >
                            + Receive
                          </Link>
                        )}
                        <svg
                          className={`w-5 h-5 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                          fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor"
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                        </svg>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="mt-4 pt-4 border-t">
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4 text-sm">
                          <div>
                            <div className="text-xs font-semibold text-gray-500 uppercase">Ship to</div>
                            {po.shipToLocation ? (
                              <>
                                <div className="font-medium">{po.shipToLocation.name}</div>
                                <div className="text-gray-600">
                                  {addressOneLine(po.shipToLocation) || "No address on file"}
                                </div>
                              </>
                            ) : (
                              <div className="text-gray-400">Not set</div>
                            )}
                          </div>
                          <div>
                            <div className="text-xs font-semibold text-gray-500 uppercase">Vendor</div>
                            {po.vendor ? (
                              <>
                                <div className="font-medium">{po.vendor.name}</div>
                                <div className="text-gray-600">
                                  {addressOneLine(po.vendor) || "No address on file"}
                                </div>
                              </>
                            ) : (
                              <div className="text-gray-400">Not set</div>
                            )}
                          </div>
                        </div>

                        <table className="data-table mb-4">
                          <thead>
                            <tr>
                              <th>SKU</th>
                              <th>Name</th>
                              <th className="text-right">Ordered</th>
                              <th className="text-right">Received</th>
                              <th className="text-right">Ready to ship</th>
                              <th className="text-right">In production</th>
                              <th className="text-right">$/unit</th>
                              {isPreSend(po.status) && <th className="text-right">Actions</th>}
                            </tr>
                          </thead>
                          <tbody>
                            {po.items.map((item) => (
                              <tr key={item.id}>
                                <td className="font-mono text-sm">
                                  {item.sku ? (
                                    item.sku.sku.toUpperCase()
                                  ) : (
                                    <span className="badge bg-gray-100 text-gray-700">Custom</span>
                                  )}
                                </td>
                                <td>
                                  {poItemName(item)}
                                  {item.notes && (
                                    <div className="text-xs text-gray-500 italic mt-0.5">{item.notes}</div>
                                  )}
                                </td>
                                <td className="text-right">
                                  {isPreSend(po.status) ? (
                                    <Form method="post" className="inline-flex items-center gap-1">
                                      <input type="hidden" name="intent" value="edit-item" />
                                      <input type="hidden" name="poId" value={po.id} />
                                      <input type="hidden" name="itemId" value={item.id} />
                                      <input
                                        type="number" name="quantity"
                                        className="form-input w-20 text-sm text-right"
                                        defaultValue={item.quantityOrdered} min="0"
                                      />
                                      <button type="submit" className="btn btn-xs btn-ghost" title="Save">✓</button>
                                    </Form>
                                  ) : (
                                    item.quantityOrdered
                                  )}
                                </td>
                                <td className="text-right">
                                  <span className={
                                    item.quantityReceived >= item.quantityOrdered && item.quantityOrdered > 0
                                      ? "text-green-600 font-semibold"
                                      : item.quantityReceived > 0
                                      ? "text-orange-600"
                                      : "text-gray-400"
                                  }>
                                    {item.quantityReceived}
                                  </span>
                                </td>
                                <td className="text-right">{item.quantityReadyToShip}</td>
                                <td className="text-right">
                                  {Math.max(0, item.quantityOrdered - item.quantityReceived - item.quantityReadyToShip)}
                                </td>
                                <td className="text-right">
                                  {item.unitCost != null ? `$${item.unitCost.toFixed(2)}` : <span className="text-gray-400">—</span>}
                                </td>
                                {isPreSend(po.status) && (
                                  <td className="text-right">
                                    {po.items.length > 1 && (
                                      <Form method="post" className="inline" onSubmit={(e) => {
                                        if (!confirm("Remove this item from the PO?")) e.preventDefault();
                                      }}>
                                        <input type="hidden" name="intent" value="delete-item" />
                                        <input type="hidden" name="poId" value={po.id} />
                                        <input type="hidden" name="itemId" value={item.id} />
                                        <button type="submit" className="btn btn-xs btn-error" title="Remove item">✕</button>
                                      </Form>
                                    )}
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>

                        {po.children.length > 0 && (
                          <div className="mb-4">
                            <h4 className="text-sm font-semibold text-gray-700 mb-2">Children</h4>
                            <table className="data-table text-sm">
                              <thead>
                                <tr>
                                  <th>PO #</th>
                                  <th>Status</th>
                                  <th className="text-right">Total qty</th>
                                  <th>Tracking</th>
                                  <th>Date</th>
                                  <th></th>
                                </tr>
                              </thead>
                              <tbody>
                                {po.children.map((c) => {
                                  const cQty = c.items.reduce((s, i) => s + i.quantityOrdered, 0);
                                  return (
                                    <tr key={c.id}>
                                      <td className="font-mono">
                                        <Link to={`/po/${c.id}`} onClick={(e) => e.stopPropagation()} className="text-blue-600 hover:underline">
                                          {c.poNumber}
                                        </Link>
                                      </td>
                                      <td>
                                        <span className={`badge ${getStatusColor(c.status)}`}>{c.status}</span>
                                      </td>
                                      <td className="text-right">{cQty}</td>
                                      <td>{c.trackingNumber || "—"}</td>
                                      <td>{new Date(c.submittedAt).toLocaleDateString()}</td>
                                      <td className="text-right">
                                        <Link to={`/po/${c.id}`} onClick={(e) => e.stopPropagation()} className="text-blue-600 hover:underline text-xs">Open →</Link>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}

                        <div className="flex gap-3 flex-wrap">
                          <Link to={`/po/${po.id}`} className="btn btn-primary">
                            Open PO
                          </Link>
                          <Link to={`/po/${po.id}/pdf`} className="btn btn-ghost">
                            View PDF
                          </Link>
                          {["SUBMITTED", "IN_ROUTE", "PARTIAL"].includes(po.status) && (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); startEdit(po); }}
                              className="btn btn-secondary btn-sm"
                            >
                              Edit
                            </button>
                          )}
                          {po.status !== "APPROVED" && po.children.length === 0 && (
                            <Form method="post" onSubmit={(e) => {
                              if (!confirm(`Delete ${po.poNumber}? This cannot be undone.`)) e.preventDefault();
                            }}>
                              <input type="hidden" name="intent" value="delete" />
                              <input type="hidden" name="poId" value={po.id} />
                              <button type="submit" className="btn btn-error btn-sm" disabled={isSubmitting}>
                                Delete
                              </button>
                            </Form>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </Layout>
  );
}

function MasterPOView({
  purchaseOrders,
  getStatusColor,
}: {
  purchaseOrders: PO[];
  getStatusColor: (status: string) => string;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [dateMode, setDateMode] = useState<"received" | "po">("received");

  // Only show roots in master view; children render inside their parent's dropdown
  const rootPOs = useMemo(
    () => purchaseOrders.filter((po) => !po.parentPO),
    [purchaseOrders]
  );

  // For each root, build a per-SKU rollup across the root and its children
  const allRows = useMemo(
    () =>
      rootPOs.flatMap((root) => {
        // Collect every "delivery PO" — root + children
        type Delivery = {
          po: {
            id: string;
            poNumber: string;
            status: string;
            trackingNumber: string | null;
            carrier: string | null;
            tariffAmount: number;
            shippingCost: number;
            receivedAt: Date | null;
            hasVariance: boolean;
            submittedAt: Date;
          };
          isRoot: boolean;
        };
        const deliveries: Delivery[] = [
          {
            po: {
              id: root.id,
              poNumber: root.poNumber,
              status: root.status,
              trackingNumber: root.trackingNumber,
              carrier: root.carrier,
              tariffAmount: root.tariffAmount,
              shippingCost: root.shippingCost,
              receivedAt: root.receivedAt,
              hasVariance: root.hasVariance,
              submittedAt: root.submittedAt,
            },
            isRoot: true,
          },
          ...root.children.map((c) => ({
            po: {
              id: c.id,
              poNumber: c.poNumber,
              status: c.status,
              trackingNumber: c.trackingNumber,
              carrier: c.carrier,
              tariffAmount: c.tariffAmount,
              shippingCost: c.shippingCost,
              receivedAt: c.receivedAt,
              hasVariance: c.hasVariance,
              submittedAt: c.submittedAt,
            },
            isRoot: false,
          })),
        ];

        // Group all items (root + children) by SKU
        type ItemDelivery = {
          po: Delivery["po"];
          isRoot: boolean;
          quantityOrdered: number;
          quantityReceived: number;
          unitCost: number | null;
        };
        const skuMap = new Map<
          string,
          {
            sku: { sku: string; name: string };
            manufacturerName: string | null;
            entries: ItemDelivery[];
          }
        >();

        type ItemLike = {
          skuId: string | null;
          customName?: string | null;
          quantityOrdered: number;
          quantityReceived: number;
          unitCost: number | null;
          sku: { sku: string; name: string } | null;
          manufacturer?: { name: string } | null;
        };
        const addItems = (items: ItemLike[], d: Delivery) => {
          for (const item of items) {
            // Custom lines have no SKU id, so they group by their typed name.
            // Two lines called the same thing on different POs roll up
            // together, which is the behaviour people expect of this view.
            const key = item.skuId ?? `custom:${poItemName(item).toLowerCase()}`;
            const existing = skuMap.get(key);
            const entry: ItemDelivery = {
              po: d.po,
              isRoot: d.isRoot,
              quantityOrdered: item.quantityOrdered,
              quantityReceived: item.quantityReceived,
              unitCost: item.unitCost,
            };
            if (existing) {
              existing.entries.push(entry);
            } else {
              skuMap.set(key, {
                sku: { sku: poItemCode(item), name: poItemName(item) },
                manufacturerName:
                  "manufacturer" in item ? (item.manufacturer?.name ?? null) : null,
                entries: [entry],
              });
            }
          }
        };
        addItems(root.items, deliveries[0]);
        root.children.forEach((c, idx) => addItems(c.items, deliveries[idx + 1]));

        return Array.from(skuMap.entries()).map(([skuId, data]) => {
          const totalOrdered = data.entries.reduce((s, e) => s + e.quantityOrdered, 0);
          const totalReceived = data.entries.reduce((s, e) => s + e.quantityReceived, 0);
          // Items cost only — tariff/shipping are per-PO, shown per-delivery in the dropdown
          const totalCost = data.entries.reduce(
            (s, e) =>
              e.po.status === "RECEIVED" || e.po.status === "APPROVED"
                ? s + (e.unitCost ?? 0) * e.quantityReceived
                : s,
            0
          );

          return {
            rowId: `${root.id}-${skuId}`,
            root,
            skuId,
            sku: data.sku,
            manufacturerName: data.manufacturerName,
            entries: data.entries,
            totalOrdered,
            totalReceived,
            totalCost,
          };
        });
      }),
    [rootPOs]
  );

  const fromMs = dateFrom ? new Date(dateFrom).getTime() : null;
  const toMs = dateTo ? new Date(dateTo).getTime() + 24 * 60 * 60 * 1000 - 1 : null;

  const inDateRange = (d: Date | string | null) => {
    if (!d) return false;
    const t = new Date(d).getTime();
    if (fromMs != null && t < fromMs) return false;
    if (toMs != null && t > toMs) return false;
    return true;
  };

  const searchLower = search.trim().toLowerCase();
  const matchesSearch = (row: (typeof allRows)[number]) => {
    if (!searchLower) return true;
    if (row.root.poNumber.toLowerCase().includes(searchLower)) return true;
    if (row.sku.sku.toLowerCase().includes(searchLower)) return true;
    if (row.sku.name.toLowerCase().includes(searchLower)) return true;
    if (row.manufacturerName?.toLowerCase().includes(searchLower)) return true;
    if (
      row.entries.some(
        (e) =>
          e.po.poNumber.toLowerCase().includes(searchLower) ||
          e.po.trackingNumber?.toLowerCase().includes(searchLower)
      )
    )
      return true;
    return false;
  };

  const filteredRows = allRows
    .map((row) => {
      const visibleEntries =
        dateMode === "received" && (fromMs != null || toMs != null)
          ? row.entries.filter((e) =>
              e.po.status === "RECEIVED" || e.po.status === "APPROVED"
                ? inDateRange(e.po.receivedAt)
                : false
            )
          : row.entries;
      return { ...row, visibleEntries };
    })
    .filter((row) => {
      if (!matchesSearch(row)) return false;
      if (fromMs == null && toMs == null) return true;
      if (dateMode === "po") {
        return inDateRange(row.root.submittedAt);
      }
      return row.visibleEntries.length > 0;
    });

  const filtersActive = !!searchLower || dateFrom !== "" || dateTo !== "";
  const dateFiltered = dateMode === "received" && (fromMs != null || toMs != null);

  const clearFilters = () => {
    setSearch("");
    setDateFrom("");
    setDateTo("");
    setDateMode("received");
  };

  if (allRows.length === 0) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="empty-state">
            <h3 className="empty-state-title">No PO items</h3>
            <p className="empty-state-description">Create a PO to populate the master view.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Master PO View</h2>
        <p className="text-sm text-gray-500 mt-1">
          One row per PO line item, summed across the parent and its child POs.
          Click a row to see each delivery (parent receipt + child POs).
        </p>
      </div>
      <div className="card-body border-b">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
          <div className="form-group mb-0 lg:col-span-2">
            <label className="form-label">Search</label>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="form-input"
              placeholder="PO #, SKU, name, manufacturer, tracking..."
            />
          </div>
          <div className="form-group mb-0">
            <label className="form-label">Date filter applies to</label>
            <select
              value={dateMode}
              onChange={(e) => setDateMode(e.target.value as "received" | "po")}
              className="form-select"
            >
              <option value="received">Receipt date</option>
              <option value="po">PO submitted date</option>
            </select>
          </div>
          <div className="form-group mb-0">
            <label className="form-label">From</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="form-input"
            />
          </div>
          <div className="form-group mb-0">
            <label className="form-label">To</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="form-input"
            />
          </div>
        </div>
        <div className="flex items-center justify-between mt-3 text-sm text-gray-600">
          <div>
            Showing <span className="font-semibold">{filteredRows.length}</span> of{" "}
            {allRows.length} line item{allRows.length !== 1 ? "s" : ""}
          </div>
          {filtersActive && (
            <button type="button" onClick={clearFilters} className="btn btn-xs btn-ghost">
              Clear filters
            </button>
          )}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="data-table">
          <thead>
            <tr>
              <th>Root PO</th>
              <th>SKU</th>
              <th>Name</th>
              <th>Mfr</th>
              <th>Status</th>
              <th className="text-right">Ordered</th>
              <th className="text-right">Received</th>
              <th className="text-right">Items cost</th>
              <th>Deliveries</th>
            </tr>
          </thead>
          <tbody>
            {filteredRows.length === 0 && (
              <tr>
                <td colSpan={9} className="text-center text-gray-500 py-8">
                  No line items match the current filters.
                </td>
              </tr>
            )}
            {filteredRows.map((row) => {
              const isOpen = expanded === row.rowId;
              const visibleEntries = row.visibleEntries;
              const visibleApproved = visibleEntries.filter(
                (e) => e.po.status === "RECEIVED" || e.po.status === "APPROVED"
              );
              const displayedReceived = dateFiltered
                ? visibleApproved.reduce((s, e) => s + e.quantityReceived, 0)
                : row.totalReceived;
              const displayedCost = dateFiltered
                ? visibleApproved.reduce(
                    (s, e) => s + (e.unitCost ?? 0) * e.quantityReceived,
                    0
                  )
                : row.totalCost;

              return (
                <>
                  <tr
                    key={row.rowId}
                    className="cursor-pointer hover:bg-gray-50"
                    onClick={() => setExpanded(isOpen ? null : row.rowId)}
                  >
                    <td>
                      <Link
                        to={`/po/${row.root.id}`}
                        className="font-mono text-sm text-blue-600 hover:underline"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {row.root.poNumber}
                      </Link>
                    </td>
                    <td className="font-mono text-sm">{row.sku.sku.toUpperCase()}</td>
                    <td className="max-w-xs truncate">{row.sku.name}</td>
                    <td className="text-sm">{row.manufacturerName || "—"}</td>
                    <td>
                      <span className={`badge ${getStatusColor(row.root.status)}`}>
                        {row.root.status}
                      </span>
                    </td>
                    <td className="text-right">{row.totalOrdered}</td>
                    <td className="text-right">
                      <span className={
                        displayedReceived >= row.totalOrdered && row.totalOrdered > 0
                          ? "text-green-600 font-semibold"
                          : displayedReceived > 0
                          ? "text-orange-600"
                          : "text-gray-400"
                      }>
                        {displayedReceived}
                      </span>
                      {dateFiltered && <span className="ml-1 text-xs text-gray-400">in range</span>}
                    </td>
                    <td className="text-right font-semibold">${displayedCost.toFixed(2)}</td>
                    <td>
                      <div className="flex items-center gap-1 text-xs text-gray-600">
                        <span>
                          {visibleEntries.length} {visibleEntries.length === 1 ? "PO" : "POs"}
                        </span>
                        <svg
                          className={`w-4 h-4 transition-transform ${isOpen ? "rotate-180" : ""}`}
                          fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor"
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
                        </svg>
                      </div>
                    </td>
                  </tr>
                  {isOpen && visibleEntries.length > 0 && (
                    <tr>
                      <td colSpan={9} className="bg-gray-50 p-0">
                        <div className="p-4">
                          <table className="w-full text-sm">
                            <thead>
                              <tr className="text-left text-gray-600">
                                <th className="pb-2">PO</th>
                                <th className="pb-2">Status</th>
                                <th className="pb-2">Tracking</th>
                                <th className="pb-2">Carrier</th>
                                <th className="pb-2">Date</th>
                                <th className="pb-2 text-right">Ordered</th>
                                <th className="pb-2 text-right">Received</th>
                                <th className="pb-2 text-right">$/unit</th>
                                <th className="pb-2 text-right">Tariff</th>
                                <th className="pb-2 text-right">Shipping</th>
                                <th className="pb-2"></th>
                              </tr>
                            </thead>
                            <tbody>
                              {visibleEntries.map((e, idx) => (
                                <tr key={`${e.po.id}-${idx}`} className="border-t border-gray-200">
                                  <td className="py-2 font-mono">
                                    {e.po.poNumber}
                                    {e.isRoot && (
                                      <span className="ml-1 text-xs text-gray-400">(root)</span>
                                    )}
                                  </td>
                                  <td className="py-2">
                                    <span className={`badge ${getStatusColor(e.po.status)}`}>
                                      {e.po.status}
                                    </span>
                                    {e.po.hasVariance && (
                                      <span className="ml-1 badge bg-orange-100 text-orange-800">Var</span>
                                    )}
                                  </td>
                                  <td className="py-2">{e.po.trackingNumber || "—"}</td>
                                  <td className="py-2">{e.po.carrier || "—"}</td>
                                  <td className="py-2">
                                    {e.po.receivedAt
                                      ? new Date(e.po.receivedAt).toLocaleDateString()
                                      : <span className="text-gray-400">not received</span>}
                                  </td>
                                  <td className="py-2 text-right">{e.quantityOrdered}</td>
                                  <td className="py-2 text-right">{e.quantityReceived}</td>
                                  <td className="py-2 text-right">
                                    {e.unitCost != null ? `$${e.unitCost.toFixed(2)}` : "—"}
                                  </td>
                                  <td className="py-2 text-right">${e.po.tariffAmount.toFixed(2)}</td>
                                  <td className="py-2 text-right">${e.po.shippingCost.toFixed(2)}</td>
                                  <td className="py-2 text-right">
                                    <Link
                                      to={`/po/${e.po.id}`}
                                      className="text-blue-600 hover:underline text-xs"
                                      onClick={(ev) => ev.stopPropagation()}
                                    >
                                      Details →
                                    </Link>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </td>
                    </tr>
                  )}
                </>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Add or edit one address — either one of our facilities (the ship-to) or a
 * vendor. Rendered as a sibling card above the PO form rather than inside it,
 * because a form cannot be nested in another form and this needs its own
 * submit. React Router revalidates after the POST without remounting, so the
 * half-written PO in the form above survives saving an address.
 */
function AddressPanel({
  kind,
  record,
  isSubmitting,
  onClose,
}: {
  kind: "location" | "vendor";
  record: any | null;
  isSubmitting: boolean;
  onClose: () => void;
}) {
  const isLocation = kind === "location";
  const noun = isLocation ? "address" : "vendor";

  return (
    <div className="card mb-6 border border-blue-300">
      <div className="card-header flex items-center justify-between">
        <h2 className="card-title">
          {record ? `Edit ${noun}: ${record.name}` : `New ${isLocation ? "ship-to address" : "vendor"}`}
        </h2>
        <button type="button" onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700">
          Close
        </button>
      </div>
      <div className="card-body">
        <Form method="post" key={`${kind}-${record?.id || "new"}`}>
          <input type="hidden" name="intent" value={isLocation ? "save-location" : "save-vendor"} />
          <input type="hidden" name="recordId" value={record?.id || ""} />

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="form-group mb-0 md:col-span-2">
              <label className="form-label">{isLocation ? "Location name" : "Vendor name"}</label>
              <input
                type="text"
                name="name"
                required
                className="form-input"
                defaultValue={record?.name || ""}
                placeholder={isLocation ? "e.g. Gallatin" : "e.g. Acme Metals"}
              />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">Attention / contact</label>
              <input type="text" name="contactName" className="form-input" defaultValue={record?.contactName || ""} />
            </div>

            <div className="form-group mb-0 md:col-span-2">
              <label className="form-label">Street address</label>
              <input
                type="text"
                name="addressLine1"
                className="form-input"
                defaultValue={record?.addressLine1 || ""}
                placeholder="895 Industrial Pkwy"
              />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">Suite / unit</label>
              <input type="text" name="addressLine2" className="form-input" defaultValue={record?.addressLine2 || ""} />
            </div>

            <div className="form-group mb-0">
              <label className="form-label">City</label>
              <input type="text" name="city" className="form-input" defaultValue={record?.city || ""} />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">State</label>
              <input type="text" name="state" className="form-input" defaultValue={record?.state || ""} />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">ZIP</label>
              <input type="text" name="postalCode" className="form-input" defaultValue={record?.postalCode || ""} />
            </div>

            <div className="form-group mb-0">
              <label className="form-label">Country</label>
              <input
                type="text"
                name="country"
                className="form-input"
                defaultValue={record?.country ?? "United States"}
              />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">Phone</label>
              <input type="text" name="phone" className="form-input" defaultValue={record?.phone || ""} />
            </div>
            <div className="form-group mb-0">
              <label className="form-label">Email</label>
              <input type="email" name="email" className="form-input" defaultValue={record?.email || ""} />
            </div>
          </div>

          <div className="mt-4 flex gap-2">
            <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
              {record ? "Save changes" : `Add ${noun}`}
            </button>
            <button type="button" onClick={onClose} className="btn btn-secondary">
              Cancel
            </button>
          </div>
        </Form>
      </div>
    </div>
  );
}
