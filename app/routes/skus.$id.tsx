import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import type { InventoryState } from "@prisma/client";
import { useLoaderData, useActionData, Link, Form, useNavigation } from "react-router";
import { redirect } from "react-router";
import { requireUser, createAuditLog } from "../utils/auth.server";
import { Layout } from "../components/Layout";
import prisma from "../db.server";
import { calculateBuildEligibility, logInventoryMovement } from "../utils/inventory.server";
import { getUsedInProducts } from "../utils/bom.server";
import { resolveProcessConfig } from "../utils/process";
import { useState, useEffect, Fragment } from "react";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  try {
    console.log("[SKU Detail] Starting loader for ID:", params.id);
    const user = await requireUser(request);
    const { id } = params;

    console.log("[SKU Detail] Fetching SKU...");
    const sku = await prisma.sku.findUnique({
    where: { id },
    include: {
      bomComponents: {
        include: {
          componentSku: {
            include: {
              inventoryItems: {
                where: { quantity: { gt: 0 } },
              },
            },
          },
        },
        orderBy: { componentSku: { sku: "asc" } },
      },
      inventoryItems: {
        where: { quantity: { gt: 0 } },
        orderBy: { state: "asc" },
      },
      manufacturers: {
        include: {
          manufacturer: true,
        },
        orderBy: { isPreferred: "desc" },
      },
    },
  });

  if (!sku) {
    throw new Response("SKU not found", { status: 404 });
  }

  console.log("[SKU Detail] Getting used in products...");
  // Get all products that use this SKU (recursive)
  const usedInProducts = await getUsedInProducts(id!);

  console.log("[SKU Detail] Calculating build eligibility...");
  // Calculate build eligibility if this is a buildable SKU
  let buildEligibility = null;
  if (sku.type !== "RAW" && sku.bomComponents.length > 0) {
    buildEligibility = await calculateBuildEligibility(sku.id);
  }

  // Get inventory totals by state
  // For COMPLETED SKUs, only show COMPLETED state. For ASSEMBLY SKUs, only show ASSEMBLED state.
  const inventoryByState = sku.inventoryItems.reduce(
    (acc, item) => {
      // Filter: For COMPLETED SKUs, ignore ASSEMBLED. For ASSEMBLY SKUs, ignore COMPLETED.
      if (sku.type === "COMPLETED" && item.state === "ASSEMBLED") {
        return acc;
      }
      if (sku.type === "ASSEMBLY" && item.state === "COMPLETED") {
        return acc;
      }

      acc[item.state] = (acc[item.state] || 0) + item.quantity;
      return acc;
    },
    {} as Record<string, number>
  );

  console.log("[SKU Detail] Getting recent receiving...");
  // Get recent receiving records for this SKU
  const recentReceiving = await prisma.receivingRecord.findMany({
    where: { skuId: sku.id },
    orderBy: { receivedAt: "desc" },
    take: 10,
    include: {
      createdBy: true,
    },
  });

  console.log("[SKU Detail] Building activity log...");
  // Get activity log for this SKU
  const activities: Array<{
    id: string;
    type: string;
    description: string;
    quantity?: number;
    user?: string;
    timestamp: Date;
    metadata?: any;
  }> = [];

  console.log("[SKU Detail] Querying receiving records for activity log...");
  // Receiving records
  const receivingRecords = await prisma.receivingRecord.findMany({
    where: { skuId: sku.id },
    orderBy: { receivedAt: "desc" },
    take: 20,
    include: { createdBy: true },
  });
  receivingRecords.forEach((rec) => {
    if (rec.createdBy) {
      activities.push({
        id: rec.id,
        type: "RECEIVING",
        description: `Received ${rec.quantity} units${rec.poNumber ? ` (PO #${rec.poNumber})` : ""}`,
        quantity: rec.quantity,
        user: rec.createdBy.name,
        timestamp: rec.receivedAt,
        metadata: { status: rec.status },
      });
    }
  });

  console.log("[SKU Detail] Querying transfer items...");
  // Transfer records
  const transferItems = await prisma.transferItem.findMany({
    where: { skuId: sku.id },
    include: {
      transfer: {
        include: { createdBy: true },
      },
    },
    take: 20,
  });
  transferItems.forEach((item) => {
    if (item.transfer.createdBy) {
      activities.push({
        id: item.id,
        type: "TRANSFER",
        description: `Transferred ${item.quantity} units to ${item.transfer.destination}`,
        quantity: item.quantity,
        user: item.transfer.createdBy.name,
        timestamp: item.transfer.shippedAt,
        metadata: { destination: item.transfer.destination },
      });
    }
  });

  console.log("[SKU Detail] Querying work order consumptions...");
  // Work order consumption (where this SKU was used as a component)
  const workOrderConsumptions = await prisma.workOrderConsumption.findMany({
    where: { skuId: sku.id },
    include: {
      workOrder: {
        include: {
          outputSku: true,
          createdBy: true,
        },
      },
    },
    orderBy: { consumedAt: "desc" },
    take: 20,
  });
  workOrderConsumptions.forEach((consumption) => {
    if (consumption.workOrder.createdBy && consumption.workOrder.outputSku) {
      activities.push({
        id: consumption.id,
        type: "CONSUMED",
        description: `Consumed ${consumption.quantity} units to build ${consumption.workOrder.outputSku.sku}`,
        quantity: consumption.quantity,
        user: consumption.workOrder.createdBy.name,
        timestamp: consumption.consumedAt,
        metadata: { targetSku: consumption.workOrder.outputSku.sku },
      });
    }
  });

  console.log("[SKU Detail] Querying work orders...");
  // Work orders where this SKU was built
  const workOrders = await prisma.workOrder.findMany({
    where: { outputSkuId: sku.id },
    include: { createdBy: true },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  workOrders.forEach((wo) => {
    if (wo.createdBy) {
      activities.push({
        id: wo.id,
        type: "BUILT",
        description: `Built ${wo.quantityCompleted} units`,
        quantity: wo.quantityCompleted,
        user: wo.createdBy.name,
        timestamp: wo.createdAt,
        metadata: { status: wo.status },
      });
    }
  });

  console.log("[SKU Detail] Querying time entry lines...");
  // Worker time entries (tasks completed)
  const timeEntryLines = await prisma.timeEntryLine.findMany({
    where: {
      skuId: sku.id,
      timeEntry: { status: "APPROVED" },
    },
    include: {
      timeEntry: {
        include: { user: true },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  timeEntryLines.forEach((line) => {
    // Show all approved production. Some entries (admin-submitted / manual / CSV
    // imported) have no clock-out time — use clock-in as the timestamp so those
    // still appear and the Activity Log matches the movement ledger.
    if (line.timeEntry.user) {
      activities.push({
        id: line.id,
        type: "TASK_COMPLETED",
        description: `Completed ${line.quantityCompleted} units of ${line.processName}${line.adminAdjustedQuantity ? ` (adjusted to ${line.adminAdjustedQuantity})` : ""}`,
        quantity: line.adminAdjustedQuantity ?? line.quantityCompleted,
        user: line.timeEntry.user.name,
        timestamp: line.timeEntry.clockOutTime ?? line.timeEntry.clockInTime,
        metadata: { process: line.processName, isRejected: line.isRejected },
      });
    }
  });

  console.log("[SKU Detail] Sorting activities...");
  // Sort all activities by timestamp
  activities.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

  // Take most recent 50
  const recentActivities = activities.slice(0, 50);

  console.log("[SKU Detail] Getting all SKUs and manufacturers...");
  // Get all SKUs for editing BOM
  const allSkus = await prisma.sku.findMany({
    where: { isActive: true, id: { not: sku.id } },
    orderBy: [{ type: "asc" }, { sku: "asc" }],
  });

  // Get all manufacturers
  const allManufacturers = await prisma.manufacturer.findMany({
    where: { isActive: true },
    orderBy: { name: "asc" },
  });

  console.log("[SKU Detail] Getting process configs and unique categories...");
  // Get all active process configs for the dropdown
  const processConfigs = await prisma.processConfig.findMany({
    where: { isActive: true },
    select: { displayName: true, processName: true },
    orderBy: { displayName: "asc" },
  });

  // Get all unique Category values
  const uniqueCategories = await prisma.sku.findMany({
    where: { category: { not: null }, isActive: true },
    select: { category: true },
    distinct: ["category"],
    orderBy: { category: "asc" },
  });

  console.log("[SKU Detail] Getting inventory logs...");
  // Get inventory movement logs for this SKU
  const inventoryLogsRaw = await prisma.inventoryLog.findMany({
    where: { skuId: sku.id },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  // Resolve who performed each movement (the worker on the source time entry).
  const performerIds = Array.from(new Set(inventoryLogsRaw.map((l) => l.performedById).filter((x): x is string => !!x)));
  const performers = performerIds.length
    ? await prisma.user.findMany({ where: { id: { in: performerIds } }, select: { id: true, firstName: true, lastName: true } })
    : [];
  const performerMap = new Map(performers.map((p) => [p.id, `${p.firstName} ${p.lastName}`]));

  // Load the source time entries so each movement can show when the work was done
  // and its status inline.
  const entryIds = Array.from(new Set(inventoryLogsRaw.filter((l) => l.relatedResourceType === "TIME_ENTRY" && l.relatedResource).map((l) => l.relatedResource as string)));
  const srcEntries = entryIds.length
    ? await prisma.workerTimeEntry.findMany({
        where: { id: { in: entryIds } },
        select: { id: true, clockInTime: true, clockOutTime: true, status: true, user: { select: { firstName: true, lastName: true } } },
      })
    : [];
  const entryMap = new Map(srcEntries.map((e) => [e.id, e]));

  const inventoryLogs = inventoryLogsRaw.map((l) => {
    const entry = l.relatedResourceType === "TIME_ENTRY" && l.relatedResource ? entryMap.get(l.relatedResource) : null;
    return {
      ...l,
      performedByName: l.performedById ? performerMap.get(l.performedById) ?? null : null,
      source: entry
        ? {
            worker: `${entry.user.firstName} ${entry.user.lastName}`,
            workedAt: entry.clockInTime,
            status: entry.status,
          }
        : null,
    };
  });

  // Inline change notes: this SKU's edit/rename history from the audit log.
  const changeLogsRaw = await prisma.auditLog.findMany({
    where: { resourceType: "Sku", resourceId: sku.id },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const changeUserIds = Array.from(
    new Set(changeLogsRaw.map((l) => l.userId).filter((x): x is string => !!x))
  );
  const changeUsers = changeUserIds.length
    ? await prisma.user.findMany({
        where: { id: { in: changeUserIds } },
        select: { id: true, firstName: true, lastName: true },
      })
    : [];
  const changeUserMap = new Map(changeUsers.map((u) => [u.id, `${u.firstName} ${u.lastName}`]));
  const changeHistory = changeLogsRaw.map((l) => ({
    id: l.id,
    action: l.action,
    details: l.details as Record<string, unknown> | null,
    createdAt: l.createdAt,
    by: l.userId ? changeUserMap.get(l.userId) ?? null : null,
  }));

  console.log("[SKU Detail] Loader completed successfully");
    return {
      user,
      sku,
      changeHistory,
      buildEligibility,
      inventoryByState,
      usedInProducts,
      recentReceiving,
      recentActivities,
      inventoryLogs,
      allSkus,
      allManufacturers,
      processConfigs,
      uniqueCategories: uniqueCategories.map(c => c.category).filter(Boolean) as string[],
    };
  } catch (error) {
    console.error("[SKU Detail] ERROR in loader:", error);
    console.error("[SKU Detail] Error stack:", error instanceof Error ? error.stack : "No stack trace");
    console.error("[SKU Detail] Error message:", error instanceof Error ? error.message : String(error));
    throw new Response(
      JSON.stringify({
        error: error instanceof Error ? error.message : "Unknown error occurred",
        stack: error instanceof Error ? error.stack : undefined
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" }
      }
    );
  }
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const user = await requireUser(request);
  const { id } = params;
  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  if (intent === "delete") {
    // Check if SKU is used anywhere
    const usedInBom = await prisma.bomComponent.count({ where: { componentSkuId: id } });
    const hasInventory = await prisma.inventoryItem.count({ where: { skuId: id, quantity: { gt: 0 } } });

    if (usedInBom > 0) {
      return { error: "Cannot delete: This SKU is used as a component in other products" };
    }
    if (hasInventory > 0) {
      return { error: "Cannot delete: This SKU has inventory" };
    }

    // Delete BOM components first, then the SKU
    await prisma.bomComponent.deleteMany({ where: { parentSkuId: id } });
    await prisma.sku.delete({ where: { id } });

    await createAuditLog(user.id, "DELETE_SKU", "Sku", id!, {});

    return redirect("/skus");
  }

  if (intent === "update") {
    const name = (formData.get("name") as string)?.trim();
    const description = formData.get("description") as string;
    const isActive = formData.get("isActive") === "true";
    const category = formData.get("category") as string | null;
    const material = formData.get("material") as string | null;
    const upc = formData.get("upc") as string | null;
    const processOrderStr = formData.get("processOrder") as string | null;
    const processOrder = processOrderStr ? parseInt(processOrderStr, 10) : null;
    const grainStr = formData.get("grain") as string | null;
    const grain = grainStr ? parseInt(grainStr, 10) : null;
    const diameterStr = formData.get("diameter") as string | null;
    const diameter = diameterStr ? parseFloat(diameterStr) : null;

    if (!name) {
      return { error: "Name is required" };
    }

    const note = ((formData.get("note") as string) || "").trim();

    // The process is stored on the SKU as a plain string (`material`), not a
    // foreign key, and two writers used two conventions for it: this form saved
    // the internal name ("COMPLETE_PACKS") while the Process Times import saved
    // the display name ("Complete Packs"). Both are the same process, but they
    // are different strings — which is why the catalog's process filter listed
    // every process twice. Resolve whatever arrives to a real ProcessConfig and
    // always store its canonical processName.
    let materialValue: string | null = null;
    if (material && material.trim()) {
      const configs = await prisma.processConfig.findMany({
        select: { processName: true, displayName: true },
      });
      const match =
        configs.find((c) => c.processName === material) ??
        resolveProcessConfig(material, configs);
      if (!match) {
        return { error: `"${material}" isn't a known process. Pick one from the list, or add it on Process Times.` };
      }
      materialValue = match.processName;
    }

    // NOTE: This handler used to also wipe + recreate BOM components from
    // `components[N][skuId]` form fields, but the Edit SKU form on this
    // page no longer renders those inputs (BOM editing moved to the
    // Bill of Materials card with its own add/update/remove intents).
    // The old code silently deleted the entire BOM every time the user
    // clicked "Save Changes" on the Edit SKU form. Removed.

    // Snapshot before-values so we can record what actually changed.
    const before = await prisma.sku.findUnique({
      where: { id },
      select: {
        name: true, description: true, isActive: true, category: true,
        material: true, upc: true, processOrder: true, grain: true, diameter: true,
      },
    });

    const after = {
      name,
      description: description || null,
      isActive,
      // Category is free text with a datalist of existing values — there is no
      // Category table, so trimming is what keeps " Aluminum" from becoming a
      // second entry in that list.
      category: category?.trim() || null,
      // Canonical processName resolved above (both conventions collapse to one).
      material: materialValue,
      upc: upc || null,
      processOrder,
      grain,
      diameter,
    };

    await prisma.sku.update({ where: { id }, data: after });

    // Build a field-level diff for the inline change notes.
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (before) {
      for (const key of Object.keys(after) as (keyof typeof after)[]) {
        if ((before as Record<string, unknown>)[key] !== after[key]) {
          changes[key] = { from: (before as Record<string, unknown>)[key], to: after[key] };
        }
      }
    }

    await createAuditLog(user.id, "UPDATE_SKU", "Sku", id!, {
      changes,
      note: note || null,
    });

    return { success: true, message: "SKU updated successfully" };
  }

  if (intent === "rename-sku") {
    if (user.role !== "ADMIN") {
      return { error: "Only admins can change a SKU code." };
    }
    const newCode = ((formData.get("newSku") as string) || "").trim();
    const confirmCode = ((formData.get("confirmSku") as string) || "").trim();
    const note = ((formData.get("note") as string) || "").trim();

    const current = await prisma.sku.findUnique({
      where: { id },
      select: { sku: true, type: true },
    });
    if (!current) return { error: "SKU not found" };
    // Guardrail: completed (sold / Gallatin-stocked) SKUs are matched by code
    // in Shopify/ShipHero, so renaming them is out of scope. Only RAW/ASSEMBLY.
    if (current.type === "COMPLETED") {
      return { error: "Completed SKUs can't be renamed (they're matched by code in Shopify/ShipHero)." };
    }
    if (!newCode) return { error: "Enter the new SKU code." };
    if (!note) return { error: "A change note is required to change the SKU code." };
    if (newCode === current.sku) return { error: "The new code is the same as the current one." };
    if (confirmCode !== newCode) return { error: "The confirmation code doesn't match the new code." };

    const clash = await prisma.sku.findUnique({ where: { sku: newCode } });
    if (clash) return { error: `SKU code "${newCode}" is already in use.` };

    await prisma.sku.update({ where: { id }, data: { sku: newCode } });

    await createAuditLog(user.id, "RENAME_SKU", "Sku", id!, {
      changes: { sku: { from: current.sku, to: newCode } },
      note,
    });

    return {
      success: true,
      message: `SKU code changed from ${current.sku} to ${newCode}. Every bill of material now references the new code.`,
    };
  }

  if (intent === "add-manufacturer") {
    if (user.role !== "ADMIN") return { error: "Unauthorized" };
    const manufacturerName = (formData.get("manufacturerName") as string)?.trim();
    const existingManufacturerId = formData.get("existingManufacturerId") as string;
    const cost = formData.get("cost") as string;
    const leadTimeDays = formData.get("leadTimeDays") as string;
    const isPreferred = formData.get("isPreferred") === "true";
    const notes = formData.get("notes") as string;

    let manufacturerId = existingManufacturerId;

    // Create new manufacturer if name provided
    if (manufacturerName && !existingManufacturerId) {
      const existing = await prisma.manufacturer.findUnique({
        where: { name: manufacturerName },
      });

      if (existing) {
        manufacturerId = existing.id;
      } else {
        const newManufacturer = await prisma.manufacturer.create({
          data: { name: manufacturerName },
        });
        manufacturerId = newManufacturer.id;
      }
    }

    if (!manufacturerId) {
      return { error: "Please select or create a manufacturer" };
    }

    // Check if already exists
    const existing = await prisma.skuManufacturer.findUnique({
      where: {
        skuId_manufacturerId: {
          skuId: id!,
          manufacturerId,
        },
      },
    });

    if (existing) {
      return { error: "This manufacturer is already added to this SKU" };
    }

    // If this is set as preferred, unset other preferred
    if (isPreferred) {
      await prisma.skuManufacturer.updateMany({
        where: { skuId: id },
        data: { isPreferred: false },
      });
    }

    await prisma.skuManufacturer.create({
      data: {
        skuId: id!,
        manufacturerId,
        cost: cost ? parseFloat(cost) : null,
        leadTimeDays: leadTimeDays ? parseInt(leadTimeDays, 10) : null,
        isPreferred,
        notes: notes || null,
      },
    });

    await createAuditLog(user.id, "ADD_SKU_MANUFACTURER", "SkuManufacturer", id!, {
      manufacturerId,
    });

    return { success: true, message: "Manufacturer added successfully" };
  }

  if (intent === "remove-manufacturer") {
    if (user.role !== "ADMIN") return { error: "Unauthorized" };
    const skuManufacturerId = formData.get("skuManufacturerId") as string;

    await prisma.skuManufacturer.delete({
      where: { id: skuManufacturerId },
    });

    await createAuditLog(user.id, "REMOVE_SKU_MANUFACTURER", "SkuManufacturer", id!, {
      skuManufacturerId,
    });

    return { success: true, message: "Manufacturer removed" };
  }

  if (intent === "update-manufacturer") {
    if (user.role !== "ADMIN") return { error: "Unauthorized" };
    const skuManufacturerId = formData.get("skuManufacturerId") as string;
    const cost = formData.get("cost") as string;
    const leadTimeDays = formData.get("leadTimeDays") as string;
    const isPreferred = formData.get("isPreferred") === "true";
    const notes = formData.get("notes") as string;

    // If this is set as preferred, unset other preferred
    if (isPreferred) {
      await prisma.skuManufacturer.updateMany({
        where: { skuId: id, id: { not: skuManufacturerId } },
        data: { isPreferred: false },
      });
    }

    await prisma.skuManufacturer.update({
      where: { id: skuManufacturerId },
      data: {
        cost: cost ? parseFloat(cost) : null,
        leadTimeDays: leadTimeDays ? parseInt(leadTimeDays, 10) : null,
        isPreferred,
        notes: notes || null,
      },
    });

    await createAuditLog(user.id, "UPDATE_SKU_MANUFACTURER", "SkuManufacturer", id!, {
      skuManufacturerId,
    });

    return { success: true, message: "Manufacturer updated" };
  }

  if (intent === "set-inventory") {
    const state = formData.get("state") as string;
    const quantity = parseInt(formData.get("quantity") as string, 10);

    if (!state || isNaN(quantity) || quantity < 0) {
      return { error: "Invalid state or quantity" };
    }

    // Find existing inventory item for this state
    const existingItem = await prisma.inventoryItem.findFirst({
      where: { skuId: id, state },
    });

    if (existingItem) {
      if (quantity === 0) {
        // Delete if setting to 0
        await prisma.inventoryItem.delete({
          where: { id: existingItem.id },
        });
      } else {
        // Update existing
        await prisma.inventoryItem.update({
          where: { id: existingItem.id },
          data: { quantity },
        });
      }
    } else if (quantity > 0) {
      // Create new if doesn't exist and quantity > 0
      await prisma.inventoryItem.create({
        data: {
          skuId: id!,
          state,
          quantity,
        },
      });
    }

    // Mirror the correction into the ledger, so rebuilding a past day stays
    // arithmetically honest (see inventory-history.server.ts).
    const had = existingItem?.quantity ?? 0;
    if (had !== quantity) {
      await logInventoryMovement(
        id!,
        "ADJUSTED",
        quantity,
        undefined,
        state as InventoryState,
        undefined,
        "SKU_DETAIL",
        undefined,
        `SKU detail: set ${state} to ${quantity} (was ${had})`,
        user.id
      );
    }

    await createAuditLog(user.id, "SET_INVENTORY", "InventoryItem", id!, {
      state,
      quantity,
    });

    return { success: true, message: `Inventory for ${state} set to ${quantity}` };
  }

  if (intent === "add-bom-component") {
    const componentSkuId = formData.get("componentSkuId") as string;
    const quantity = parseInt(formData.get("quantity") as string, 10);

    if (!componentSkuId || isNaN(quantity) || quantity <= 0) {
      return { error: "Please select a component and provide a valid quantity" };
    }

    // Check if already exists
    const existing = await prisma.bomComponent.findUnique({
      where: {
        parentSkuId_componentSkuId: {
          parentSkuId: id!,
          componentSkuId,
        },
      },
    });

    if (existing) {
      return { error: "This component is already in the BOM" };
    }

    await prisma.bomComponent.create({
      data: {
        parentSkuId: id!,
        componentSkuId,
        quantity,
      },
    });

    await createAuditLog(user.id, "ADD_BOM_COMPONENT", "BomComponent", id!, {
      componentSkuId,
      quantity,
    });

    return { success: true, message: "Component added to BOM" };
  }

  if (intent === "remove-bom-component") {
    const bomComponentId = formData.get("bomComponentId") as string;

    await prisma.bomComponent.delete({
      where: { id: bomComponentId },
    });

    await createAuditLog(user.id, "REMOVE_BOM_COMPONENT", "BomComponent", id!, {
      bomComponentId,
    });

    return { success: true, message: "Component removed from BOM" };
  }

  if (intent === "update-bom-component") {
    const bomComponentId = formData.get("bomComponentId") as string;
    const quantity = parseInt(formData.get("quantity") as string, 10);

    if (isNaN(quantity) || quantity <= 0) {
      return { error: "Please provide a valid quantity" };
    }

    await prisma.bomComponent.update({
      where: { id: bomComponentId },
      data: { quantity },
    });

    await createAuditLog(user.id, "UPDATE_BOM_COMPONENT", "BomComponent", id!, {
      bomComponentId,
      quantity,
    });

    return { success: true, message: "Component quantity updated" };
  }

  return { error: "Invalid action" };
};

export default function SkuDetail() {
  const {
    user,
    sku,
    buildEligibility,
    inventoryByState,
    usedInProducts,
    recentReceiving,
    recentActivities,
    inventoryLogs,
    allManufacturers,
    allSkus,
    processConfigs,
    uniqueCategories,
    changeHistory,
  } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  // Build process display name map
  const processDisplayMap: Record<string, string> = {};
  for (const config of processConfigs) {
    processDisplayMap[config.processName] = config.displayName;
  }

  // State for component search
  const [componentSearch, setComponentSearch] = useState("");
  const [selectedComponentId, setSelectedComponentId] = useState("");
  const [expandedLog, setExpandedLog] = useState<string | null>(null);

  // SKU-code rename flow (RAW/ASSEMBLY only): closed → editing → verifying.
  const [renameStep, setRenameStep] = useState<"closed" | "edit" | "verify">("closed");
  const [newSku, setNewSku] = useState("");
  const [renameNote, setRenameNote] = useState("");
  const [confirmSku, setConfirmSku] = useState("");
  const canRenameSku = user.role === "ADMIN" && sku.type !== "COMPLETED";
  const resetRename = () => {
    setRenameStep("closed");
    setNewSku("");
    setRenameNote("");
    setConfirmSku("");
  };
  // Close the rename panel once a save succeeds (the loader has the new code).
  useEffect(() => {
    if (actionData && "success" in actionData && actionData.success) {
      setRenameStep("closed");
      setNewSku("");
      setRenameNote("");
      setConfirmSku("");
    }
  }, [actionData]);

  // Build current BOM map for form defaults
  const currentBom = new Map(sku.bomComponents.map((b) => [b.componentSku.id, b.quantity]));

  const getTypeColor = (type: string) => {
    switch (type) {
      case "RAW":
        return "bg-gray-100 text-gray-800";
      case "ASSEMBLY":
        return "bg-blue-100 text-blue-800";
      case "COMPLETED":
        return "bg-green-100 text-green-800";
      default:
        return "bg-gray-100 text-gray-800";
    }
  };

  const getStateColor = (state: string) => {
    switch (state) {
      case "RECEIVED":
        return "bg-yellow-100 text-yellow-800";
      case "RAW":
        return "bg-gray-100 text-gray-800";
      case "ASSEMBLED":
        return "bg-blue-100 text-blue-800";
      case "COMPLETED":
        return "bg-green-100 text-green-800";
      case "TRANSFERRED":
        return "bg-purple-100 text-purple-800";
      default:
        return "bg-gray-100 text-gray-800";
    }
  };

  const totalInventory = Object.values(inventoryByState).reduce(
    (sum, qty) => sum + qty,
    0
  );

  return (
    <Layout user={user}>
      {/* Header */}
      <div className="mb-6">
        <Link to="/skus" className="text-sm text-gray-500 hover:text-gray-700">
          ← Back to SKU Catalog
        </Link>
      </div>

      {actionData?.error && (
        <div className="alert alert-error">{actionData.error}</div>
      )}
      {actionData?.success && (
        <div className="alert alert-success">{actionData.message}</div>
      )}

      <div className="page-header">
        <div>
          <div className="flex items-center gap-3 mb-2">
            <h1 className="page-title font-mono">{sku.sku}</h1>
            <span className={`badge ${getTypeColor(sku.type)}`}>{sku.type}</span>
            {sku.category && (
              <span className="badge bg-purple-100 text-purple-800">{sku.category.replaceAll("_", " ")}</span>
            )}
            {sku.material && (
              <span className="badge bg-yellow-100 text-yellow-800">{processDisplayMap[sku.material] || sku.material}</span>
            )}
            {!sku.isActive && (
              <span className="badge bg-red-100 text-red-800">Inactive</span>
            )}
          </div>
          <p className="page-subtitle">{sku.name}</p>
        </div>
      </div>

      {/* Stats Grid */}
      <div className="stats-grid mb-6">
        <div className="stat-card">
          <div className="stat-value">{totalInventory}</div>
          <div className="stat-label">Total Inventory</div>
        </div>
        {buildEligibility && (
          <>
            <div className="stat-card">
              <div
                className={`stat-value ${
                  buildEligibility.maxBuildable > 0
                    ? "text-green-600"
                    : "text-red-600"
                }`}
              >
                {buildEligibility.maxBuildable}
              </div>
              <div className="stat-label">Max Buildable</div>
            </div>
            {buildEligibility.bottleneck && (
              <div className="stat-card">
                <div className="stat-value text-sm font-mono">
                  {buildEligibility.bottleneck.sku}
                </div>
                <div className="stat-label">Bottleneck Component</div>
              </div>
            )}
          </>
        )}
        <div className="stat-card">
          <div className="stat-value">{sku.bomComponents.length}</div>
          <div className="stat-label">Components</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{usedInProducts.length}</div>
          <div className="stat-label">Used In</div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Inventory by State */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Inventory by State</h2>
          </div>
          <div className="card-body">
            {Object.keys(inventoryByState).length === 0 ? (
              <p className="text-gray-500 mb-4">No inventory for this SKU</p>
            ) : (
              <div className="space-y-3 mb-4">
                {Object.entries(inventoryByState).map(([state, qty]) => (
                  <div
                    key={state}
                    className="flex justify-between items-center p-3 bg-gray-50 rounded-lg"
                  >
                    <span className={`badge ${getStateColor(state)}`}>{state}</span>
                    <span className="font-semibold">{qty}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Note about editing inventory */}
            {user.role === "ADMIN" && (
              <div className="border-t pt-4">
                <p className="text-sm text-gray-500">
                  To adjust inventory quantities, use the <Link to="/inventory" className="text-blue-600 hover:underline">Inventory page</Link> with inline editing.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Bill of Materials */}
        {(sku.type === "ASSEMBLY" || sku.type === "COMPLETED") && (
          <div className="card">
            <div className="card-header flex items-center justify-between">
              <div>
                <h2 className="card-title">Bill of Materials</h2>
                <p className="text-sm text-gray-500">Components needed to build this SKU</p>
              </div>
            </div>
            <div className="card-body">
              {sku.bomComponents.length === 0 ? (
                <div className="text-center text-gray-500 py-4">
                  No components added yet
                </div>
              ) : (
                <table className="data-table mb-4">
                  <thead>
                    <tr>
                      <th>Order</th>
                      <th>Component SKU</th>
                      <th>Name</th>
                      <th className="text-right">Qty Needed</th>
                      <th className="text-right">Available</th>
                      {user.role === "ADMIN" && <th></th>}
                    </tr>
                  </thead>
                  <tbody>
                    {sku.bomComponents
                      .sort((a, b) => {
                        // Sort by processOrder (nulls last), then by SKU
                        const orderA = a.componentSku.processOrder ?? 999999;
                        const orderB = b.componentSku.processOrder ?? 999999;
                        if (orderA !== orderB) return orderA - orderB;
                        return a.componentSku.sku.localeCompare(b.componentSku.sku);
                      })
                      .map((bom) => {
                        const available = bom.componentSku.inventoryItems.reduce(
                          (sum, item) => sum + item.quantity,
                          0
                        );
                        return (
                          <tr key={bom.id}>
                            <td>
                              <span className="text-gray-600 font-mono text-sm">
                                {bom.componentSku.processOrder ?? "—"}
                              </span>
                            </td>
                            <td>
                              <Link
                                to={`/skus/${bom.componentSku.id}`}
                                className="font-mono text-sm text-blue-600 hover:underline"
                              >
                                {bom.componentSku.sku}
                              </Link>
                            </td>
                            <td className="max-w-xs truncate text-sm">
                              {bom.componentSku.name}
                            </td>
                          <td className="text-right font-semibold">{bom.quantity}</td>
                          <td
                            className={`text-right font-semibold ${
                              available >= bom.quantity
                                ? "text-green-600"
                                : "text-red-600"
                            }`}
                          >
                            {available}
                          </td>
                          {user.role === "ADMIN" && (
                            <td>
                              <div className="flex items-center gap-2 justify-end">
                                <Form method="post" className="flex items-center gap-2">
                                  <input type="hidden" name="intent" value="update-bom-component" />
                                  <input type="hidden" name="bomComponentId" value={bom.id} />
                                  <input
                                    type="number"
                                    name="quantity"
                                    className="form-input w-20 text-sm"
                                    min="1"
                                    defaultValue={bom.quantity}
                                    required
                                  />
                                  <button
                                    type="submit"
                                    className="btn btn-sm btn-secondary whitespace-nowrap"
                                    disabled={isSubmitting}
                                  >
                                    Update
                                  </button>
                                </Form>
                                <Form method="post">
                                  <input type="hidden" name="intent" value="remove-bom-component" />
                                  <input type="hidden" name="bomComponentId" value={bom.id} />
                                  <button
                                    type="submit"
                                    className="btn btn-sm btn-danger whitespace-nowrap"
                                    disabled={isSubmitting}
                                  >
                                    Remove
                                  </button>
                                </Form>
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {/* Add component form */}
              {user.role === "ADMIN" && (
                <Form method="post" className="border-t pt-4">
                  <input type="hidden" name="intent" value="add-bom-component" />
                  <h3 className="font-semibold mb-3">Add Component</h3>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="md:col-span-2">
                      <label htmlFor="componentSkuSearch" className="form-label">
                        Component SKU
                      </label>
                      <input
                        type="text"
                        id="componentSkuSearch"
                        className="form-input mb-2"
                        placeholder="Filter by SKU or name..."
                        value={componentSearch}
                        onChange={(e) => setComponentSearch(e.target.value)}
                      />
                      <select
                        name="componentSkuId"
                        value={selectedComponentId}
                        onChange={(e) => setSelectedComponentId(e.target.value)}
                        className="form-select"
                        required
                      >
                        <option value="">Select a component...</option>
                        {allSkus
                          .filter((s) => {
                            if (!componentSearch) return true;
                            const q = componentSearch.toLowerCase();
                            return (
                              s.sku.toLowerCase().includes(q) ||
                              s.name.toLowerCase().includes(q)
                            );
                          })
                          .map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.sku} | {s.name} ({s.type})
                            </option>
                          ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="bom-quantity" className="form-label">
                        Quantity
                      </label>
                      <div className="flex gap-2">
                        <input
                          type="number"
                          id="bom-quantity"
                          name="quantity"
                          className="form-input flex-1"
                          min="1"
                          required
                        />
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={isSubmitting || !selectedComponentId}
                        >
                          Add
                        </button>
                      </div>
                    </div>
                  </div>
                </Form>
              )}
            </div>
          </div>
        )}

        {/* Manufacturers — admin only (managers should not see vendor/cost info) */}
        {user.role === "ADMIN" && (
        <div className="card">
          <div className="card-header flex items-center justify-between">
            <div>
              <h2 className="card-title">Manufacturers</h2>
              <p className="text-sm text-gray-500">Suppliers for this SKU with cost and lead time</p>
            </div>
          </div>
          <div className="card-body">
            {sku.manufacturers.length === 0 ? (
              <div className="text-center text-gray-500 py-4">
                No manufacturers added yet
              </div>
            ) : (
              <table className="data-table mb-4">
                <thead>
                  <tr>
                    <th>Manufacturer</th>
                    <th className="text-right">Cost/Unit</th>
                    <th className="text-right">Lead Time</th>
                    <th>Preferred</th>
                    <th>Notes</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {sku.manufacturers.map((sm) => (
                    <tr key={sm.id}>
                      <td className="font-semibold">{sm.manufacturer.name}</td>
                      <td className="text-right">
                        {sm.cost ? `$${sm.cost.toFixed(2)}` : "—"}
                      </td>
                      <td className="text-right">
                        {sm.leadTimeDays ? `${sm.leadTimeDays} days` : "—"}
                      </td>
                      <td>
                        {sm.isPreferred && (
                          <span className="badge bg-green-100 text-green-700">
                            Preferred
                          </span>
                        )}
                      </td>
                      <td className="text-sm text-gray-500 max-w-xs truncate">
                        {sm.notes || "—"}
                      </td>
                      <td>
                        <Form method="post">
                          <input type="hidden" name="intent" value="remove-manufacturer" />
                          <input type="hidden" name="skuManufacturerId" value={sm.id} />
                          <button
                            type="submit"
                            className="text-red-600 hover:text-red-800 text-sm"
                          >
                            Remove
                          </button>
                        </Form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {/* Add Manufacturer Form */}
            <div className="border-t pt-4">
              <h3 className="font-semibold mb-3">Add Manufacturer</h3>
              <Form method="post" className="space-y-3">
                <input type="hidden" name="intent" value="add-manufacturer" />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="form-group">
                    <label className="form-label">Select Existing</label>
                    <select name="existingManufacturerId" className="form-select">
                      <option value="">— Or create new below —</option>
                      {allManufacturers.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label">Or Create New</label>
                    <input
                      type="text"
                      name="manufacturerName"
                      className="form-input"
                      placeholder="New manufacturer name"
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Cost Per Unit ($)</label>
                    <input
                      type="number"
                      name="cost"
                      step="0.01"
                      className="form-input"
                      placeholder="0.00"
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Lead Time (days)</label>
                    <input
                      type="number"
                      name="leadTimeDays"
                      className="form-input"
                      placeholder="30"
                    />
                  </div>
                  <div className="form-group">
                    <label className="form-label">Notes</label>
                    <input
                      type="text"
                      name="notes"
                      className="form-input"
                      placeholder="Optional notes"
                    />
                  </div>
                  <div className="form-group flex items-center">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        name="isPreferred"
                        value="true"
                        className="form-checkbox"
                      />
                      <span>Mark as Preferred</span>
                    </label>
                  </div>
                </div>
                <button type="submit" className="btn btn-primary">
                  Add Manufacturer
                </button>
              </Form>
            </div>
          </div>
        </div>
        )}

        {/* Used In */}
        {usedInProducts.length > 0 && (
          <div className="card">
            <div className="card-header">
              <h2 className="card-title">Used In</h2>
              <p className="text-sm text-gray-500">All products that use this SKU (including indirect)</p>
            </div>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Parent SKU</th>
                  <th>Name</th>
                  <th>Type</th>
                  <th className="text-right">Qty Per</th>
                </tr>
              </thead>
              <tbody>
                {usedInProducts.map((product) => (
                  <tr key={product.id}>
                    <td>
                      <Link
                        to={`/skus/${product.id}`}
                        className="font-mono text-sm text-blue-600 hover:underline"
                        style={{ paddingLeft: `${product.depth * 20}px` }}
                      >
                        {product.depth > 0 && "└─ "}
                        {product.sku}
                      </Link>
                    </td>
                    <td className="max-w-xs truncate text-sm">
                      {product.name}
                    </td>
                    <td>
                      <span className={`badge ${getTypeColor(product.type)}`}>
                        {product.type}
                      </span>
                    </td>
                    <td className="text-right font-semibold">{product.quantity}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Inventory Movement Log */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Inventory Movement Log</h2>
            <p className="text-sm text-gray-500">Track all inventory movements for this SKU</p>
          </div>
          <div className="card-body">
            {inventoryLogs && inventoryLogs.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Date/Time</th>
                      <th>Action</th>
                      <th>Quantity</th>
                      <th>From State</th>
                      <th>To State</th>
                      <th>Process</th>
                      <th>Related To</th>
                      <th>Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {inventoryLogs.map((log) => {
                      const formatAction = (action: string) => {
                        return action.replace(/_/g, ' ');
                      };

                      const getActionColor = (action: string) => {
                        switch (action) {
                          case "RECEIVED":
                            return "bg-blue-100 text-blue-800";
                          case "PRODUCED":
                            return "bg-green-100 text-green-800";
                          case "CONSUMED":
                            return "bg-orange-100 text-orange-800";
                          case "TRANSFERRED_OUT":
                            return "bg-purple-100 text-purple-800";
                          case "TRANSFERRED_IN":
                            return "bg-indigo-100 text-indigo-800";
                          case "DISPOSED":
                            return "bg-red-100 text-red-800";
                          case "ADJUSTED":
                            return "bg-yellow-100 text-yellow-800";
                          default:
                            return "bg-gray-100 text-gray-800";
                        }
                      };

                      const isOpen = expandedLog === log.id;
                      const who = log.action === "CONSUMED" || log.action === "DISPOSED" ? "Consumed by" : "Produced by";
                      return (
                        <Fragment key={log.id}>
                          <tr className="cursor-pointer hover:bg-gray-50" onClick={() => setExpandedLog(isOpen ? null : log.id)}>
                            <td className="text-sm whitespace-nowrap">
                              <span className="text-gray-400 mr-1">{isOpen ? "▾" : "▸"}</span>
                              {new Date(log.createdAt).toLocaleString()}
                            </td>
                            <td>
                              <span className={`badge text-xs ${getActionColor(log.action)}`}>
                                {formatAction(log.action)}
                              </span>
                            </td>
                            <td className="font-semibold">{log.quantity.toLocaleString()}</td>
                            <td className="text-sm">
                              {log.fromState ? <span className="badge bg-gray-100 text-gray-700 text-xs">{log.fromState}</span> : <span className="text-gray-400">—</span>}
                            </td>
                            <td className="text-sm">
                              {log.toState ? <span className="badge bg-gray-100 text-gray-700 text-xs">{log.toState}</span> : <span className="text-gray-400">—</span>}
                            </td>
                            <td className="text-sm">
                              {log.processName ? <span className="font-mono text-xs">{log.processName}</span> : <span className="text-gray-400">—</span>}
                            </td>
                            <td className="text-sm">
                              {log.performedByName ? <span>{log.performedByName}</span> : <span className="text-gray-400">—</span>}
                            </td>
                            <td className="text-sm max-w-xs truncate">
                              {log.notes || <span className="text-gray-400">—</span>}
                            </td>
                          </tr>
                          {isOpen && (
                            <tr>
                              <td colSpan={8} className="bg-gray-50 p-4">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-x-10 gap-y-1 text-sm max-w-3xl">
                                  <div className="flex justify-between border-b py-1"><span className="text-gray-500">Movement</span><span className="font-medium">{formatAction(log.action)} {log.quantity.toLocaleString()}</span></div>
                                  <div className="flex justify-between border-b py-1"><span className="text-gray-500">{who}</span><span className="font-medium">{log.performedByName ?? "—"}</span></div>
                                  <div className="flex justify-between border-b py-1"><span className="text-gray-500">State</span><span>{log.fromState ?? "—"} → {log.toState ?? "—"}</span></div>
                                  <div className="flex justify-between border-b py-1"><span className="text-gray-500">Process</span><span className="font-mono text-xs">{log.processName ?? "—"}</span></div>
                                  <div className="flex justify-between border-b py-1"><span className="text-gray-500">Moved (approved) at</span><span>{new Date(log.createdAt).toLocaleString()}</span></div>
                                  {log.source ? (
                                    <div className="flex justify-between border-b py-1"><span className="text-gray-500">Work done</span><span>{new Date(log.source.workedAt).toLocaleDateString()} · {log.source.status}</span></div>
                                  ) : (
                                    <div className="flex justify-between border-b py-1"><span className="text-gray-500">Source</span><span>{log.relatedResourceType ?? "—"}</span></div>
                                  )}
                                  {log.notes && <div className="flex justify-between border-b py-1 md:col-span-2"><span className="text-gray-500">Notes</span><span className="text-right">{log.notes}</span></div>}
                                </div>
                                {log.relatedResourceType === "TIME_ENTRY" && log.relatedResource && (
                                  <div className="mt-3">
                                    <Link to={`/quality-control?entryId=${log.relatedResource}`} className="text-blue-600 hover:underline text-sm">Open source entry in Quality Control ↗</Link>
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="text-center text-gray-500 py-8">
                <p>No inventory movements recorded yet</p>
              </div>
            )}
          </div>
        </div>

        {/* Activity Log */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Activity Log</h2>
            <p className="text-sm text-gray-500">Recent changes and transactions for this SKU</p>
          </div>
          <div className="card-body">
            {recentActivities.length > 0 ? (
              <div className="space-y-3 max-h-96 overflow-y-auto">
                {recentActivities.map((activity) => {
                  const getActivityIcon = (type: string) => {
                    switch (type) {
                      case "RECEIVING":
                        return "📦";
                      case "TRANSFER":
                        return "🚚";
                      case "CONSUMED":
                        return "🔨";
                      case "BUILT":
                        return "🏭";
                      case "TASK_COMPLETED":
                        return "✅";
                      default:
                        return "📋";
                    }
                  };

                  const getActivityColor = (type: string) => {
                    switch (type) {
                      case "RECEIVING":
                        return "bg-blue-50 border-blue-200";
                      case "TRANSFER":
                        return "bg-purple-50 border-purple-200";
                      case "CONSUMED":
                        return "bg-orange-50 border-orange-200";
                      case "BUILT":
                        return "bg-green-50 border-green-200";
                      case "TASK_COMPLETED":
                        return "bg-teal-50 border-teal-200";
                      default:
                        return "bg-gray-50 border-gray-200";
                    }
                  };

                  return (
                    <div
                      key={`${activity.type}-${activity.id}`}
                      className={`p-3 rounded-lg border ${getActivityColor(activity.type)}`}
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex items-start gap-3 flex-1">
                          <span className="text-2xl">{getActivityIcon(activity.type)}</span>
                          <div className="flex-1">
                            <p className="text-sm font-medium text-gray-900">
                              {activity.description}
                            </p>
                            <div className="flex items-center gap-3 mt-1 text-xs text-gray-500">
                              <span>{activity.user}</span>
                              <span>•</span>
                              <span>
                                {new Date(activity.timestamp).toLocaleDateString("en-US", {
                                  month: "short",
                                  day: "numeric",
                                  year: "numeric",
                                  hour: "numeric",
                                  minute: "2-digit",
                                })}
                              </span>
                            </div>
                            {activity.metadata?.status && activity.type === "RECEIVING" && (
                              <span
                                className={`inline-block mt-2 px-2 py-0.5 text-xs rounded ${
                                  activity.metadata.status === "APPROVED"
                                    ? "bg-green-100 text-green-700"
                                    : activity.metadata.status === "REJECTED"
                                    ? "bg-red-100 text-red-700"
                                    : "bg-yellow-100 text-yellow-700"
                                }`}
                              >
                                {activity.metadata.status}
                              </span>
                            )}
                            {activity.metadata?.isRejected && (
                              <span className="inline-block mt-2 px-2 py-0.5 text-xs rounded bg-red-100 text-red-700">
                                Rejected
                              </span>
                            )}
                          </div>
                        </div>
                        {activity.quantity !== undefined && (
                          <div className="text-right ml-4">
                            <span
                              className={`font-bold text-lg ${
                                activity.type === "TRANSFER" || activity.type === "CONSUMED"
                                  ? "text-red-600"
                                  : "text-green-600"
                              }`}
                            >
                              {activity.type === "TRANSFER" || activity.type === "CONSUMED" ? "-" : "+"}
                              {activity.quantity}
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="text-center py-8 text-gray-500">
                No activity recorded for this SKU yet
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Edit SKU Form */}
      {/* Change SKU Code (RAW/ASSEMBLY only) — gated, requires a note + verify */}
      {canRenameSku && (
        <div className="card mt-6">
          <div className="card-header">
            <h2 className="card-title">SKU Code</h2>
          </div>
          <div className="card-body">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="font-mono text-lg">{sku.sku}</span>
              {renameStep === "closed" && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRenameStep("edit")}>
                  Change SKU Code
                </button>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-1">
              Changing the code updates it everywhere it's used — every bill of material references this SKU, so they all follow automatically.
            </p>

            {renameStep === "edit" && (
              <div className="mt-4 space-y-3 border-t pt-4">
                <div className="form-group mb-0">
                  <label className="form-label">New SKU code *</label>
                  <input
                    type="text"
                    className="form-input font-mono"
                    value={newSku}
                    onChange={(e) => setNewSku(e.target.value)}
                    placeholder="Enter new code"
                  />
                </div>
                <div className="form-group mb-0">
                  <label className="form-label">Change note * (saved to the change history)</label>
                  <textarea
                    className="form-textarea"
                    rows={2}
                    value={renameNote}
                    onChange={(e) => setRenameNote(e.target.value)}
                    placeholder="Why is this code changing?"
                  />
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!newSku.trim() || !renameNote.trim() || newSku.trim() === sku.sku}
                    onClick={() => { setConfirmSku(""); setRenameStep("verify"); }}
                  >
                    Review change
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={resetRename}>Cancel</button>
                </div>
              </div>
            )}

            {renameStep === "verify" && (
              <div className="mt-4 space-y-3 border-t pt-4">
                <div className="alert alert-warning">
                  Change <span className="font-mono font-semibold">{sku.sku}</span> →{" "}
                  <span className="font-mono font-semibold">{newSku.trim()}</span>? This updates the code in every bill of material that uses it.
                </div>
                <div className="text-sm"><span className="text-gray-500">Note:</span> {renameNote.trim()}</div>
                <div className="form-group mb-0">
                  <label className="form-label">Re-type the new code to confirm *</label>
                  <input
                    type="text"
                    className="form-input font-mono"
                    value={confirmSku}
                    onChange={(e) => setConfirmSku(e.target.value)}
                    placeholder={newSku.trim()}
                  />
                </div>
                <Form method="post">
                  <input type="hidden" name="intent" value="rename-sku" />
                  <input type="hidden" name="newSku" value={newSku.trim()} />
                  <input type="hidden" name="confirmSku" value={confirmSku.trim()} />
                  <input type="hidden" name="note" value={renameNote.trim()} />
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={isSubmitting || confirmSku.trim() !== newSku.trim()}
                    >
                      {isSubmitting ? "Applying…" : "Confirm & change code"}
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRenameStep("edit")}>Back</button>
                  </div>
                </Form>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Inline change notes */}
      {changeHistory.length > 0 && (
        <div className="card mt-6">
          <div className="card-header">
            <h2 className="card-title">Change Notes</h2>
          </div>
          <div className="card-body">
            <div className="space-y-3">
              {changeHistory.map((h) => {
                const details = (h.details || {}) as { changes?: Record<string, { from: unknown; to: unknown }>; note?: string | null };
                const changes = details.changes;
                const note = details.note;
                const label =
                  h.action === "RENAME_SKU" ? "Code changed"
                  : h.action === "UPDATE_SKU" ? "Edited"
                  : h.action === "CREATE_SKU" ? "Created"
                  : h.action === "DELETE_SKU" ? "Deleted"
                  : h.action;
                const fmt = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));
                return (
                  <div key={h.id} className="border-b last:border-0 pb-3 last:pb-0">
                    <div className="flex justify-between gap-2 text-sm flex-wrap">
                      <span className="font-semibold">{label}</span>
                      <span className="text-gray-500">
                        {new Date(h.createdAt).toLocaleString()}{h.by ? ` · ${h.by}` : ""}
                      </span>
                    </div>
                    {changes && Object.keys(changes).length > 0 && (
                      <div className="mt-1 space-y-0.5">
                        {Object.entries(changes).map(([field, ch]) => (
                          <div key={field} className="text-xs text-gray-600">
                            <span className="font-medium">{field}</span>:{" "}
                            <span className="font-mono">{fmt(ch.from)}</span> → <span className="font-mono">{fmt(ch.to)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                    {note && <div className="text-sm mt-1"><span className="text-gray-500">Note:</span> {note}</div>}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {user.role === "ADMIN" && (
        <div className="card mt-6">
          <div className="card-header">
            <h2 className="card-title">Edit SKU</h2>
          </div>
          <div className="card-body">
            <Form method="post">
              <input type="hidden" name="intent" value="update" />

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
                <div className="form-group">
                  <label className="form-label">SKU Code</label>
                  <input
                    type="text"
                    className="form-input font-mono bg-gray-100"
                    value={sku.sku}
                    disabled
                  />
                  <p className="text-sm text-gray-500 mt-1">
                    {canRenameSku ? "Use “Change SKU Code” above to rename it." : "SKU code cannot be changed"}
                  </p>
                </div>
                {sku.type === "COMPLETED" ? (
                  <div className="form-group">
                    <label className="form-label">UPC Code</label>
                    <input
                      type="text"
                      name="upc"
                      className="form-input font-mono"
                      defaultValue={sku.upc || ""}
                      placeholder="Enter UPC code..."
                    />
                    <p className="text-sm text-gray-500 mt-1">Optional barcode for completed products</p>
                  </div>
                ) : null}
                <div className="form-group">
                  <label className="form-label">Status</label>
                  <select name="isActive" className="form-select" defaultValue={sku.isActive.toString()}>
                    <option value="true">Active</option>
                    <option value="false">Inactive</option>
                  </select>
                </div>
                <div className="form-group md:col-span-2">
                  <label className="form-label">Name *</label>
                  <input
                    type="text"
                    name="name"
                    className="form-input"
                    required
                    defaultValue={sku.name}
                  />
                </div>
                <div className="form-group">
                  <label className="form-label">Process</label>
                  <select
                    name="material"
                    className="form-select"
                    // Resolve the stored value (which may be a displayName OR an
                    // internal processName) to the matching config so the saved
                    // process pre-selects instead of falling back to "No process".
                    defaultValue={resolveProcessConfig(sku.material, processConfigs)?.processName || ""}
                  >
                    <option value="">No process</option>
                    {processConfigs.map((config) => (
                      <option key={config.processName} value={config.processName}>
                        {config.displayName}
                      </option>
                    ))}
                  </select>
                  <p className="text-xs text-gray-500 mt-1">
                    Select the process this SKU goes through
                  </p>
                </div>
                <div className="form-group">
                  <label className="form-label">Category</label>
                  <input
                    type="text"
                    name="category"
                    className="form-input"
                    placeholder="e.g., Aluminum, Titanium (100g)"
                    defaultValue={sku.category || ""}
                    list="category-options"
                  />
                  <datalist id="category-options">
                    {uniqueCategories.map((category) => (
                      <option key={category} value={category} />
                    ))}
                  </datalist>
                  <p className="text-xs text-gray-500 mt-1">
                    Select from existing or type a new value
                  </p>
                </div>
                <div className="form-group">
                  <label className="form-label">Process Order</label>
                  <input
                    type="number"
                    name="processOrder"
                    className="form-input"
                    placeholder="e.g., 1, 2, 3..."
                    defaultValue={sku.processOrder || ""}
                    min="1"
                    step="1"
                  />
                  <p className="text-xs text-gray-500 mt-1">
                    Workflow sequence number for this SKU
                  </p>
                </div>
                <div className="form-group">
                  <label className="form-label">Grain</label>
                  <select
                    name="grain"
                    className="form-select"
                    defaultValue={sku.grain != null ? String(sku.grain) : ""}
                  >
                    <option value="">— Not applicable —</option>
                    <option value="100">100</option>
                    <option value="125">125</option>
                    <option value="150">150</option>
                  </select>
                </div>
                <div className="form-group">
                  <label className="form-label">Diameter</label>
                  <select
                    name="diameter"
                    className="form-select"
                    defaultValue={sku.diameter != null ? String(sku.diameter) : ""}
                  >
                    <option value="">— Not applicable —</option>
                    <option value="2.0">2.0″</option>
                    <option value="2.3">2.3″</option>
                  </select>
                </div>
                <div className="form-group md:col-span-2">
                  <label className="form-label">Description</label>
                  <textarea
                    name="description"
                    className="form-textarea"
                    rows={2}
                    defaultValue={sku.description || ""}
                  />
                </div>
              </div>

              <div className="form-group mb-4">
                <label className="form-label">Change note (optional)</label>
                <input
                  type="text"
                  name="note"
                  className="form-input"
                  placeholder="Describe what changed and why — saved to the change history"
                />
              </div>

              <div className="flex gap-3">
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isSubmitting}
                >
                  {isSubmitting ? "Saving..." : "Save Changes"}
                </button>
              </div>
            </Form>
          </div>
        </div>
      )}

      {/* Delete SKU */}
      {user.role === "ADMIN" && (
        <div className="card mt-6 border-red-200">
          <div className="card-header bg-red-50">
            <h2 className="card-title text-red-800">Danger Zone</h2>
          </div>
          <div className="card-body">
            <p className="text-sm text-gray-600 mb-4">
              Deleting a SKU is permanent. You can only delete SKUs that:
            </p>
            <ul className="list-disc list-inside text-sm text-gray-600 mb-4">
              <li>Are not used as a component in other products</li>
              <li>Have no inventory</li>
            </ul>
            <Form method="post" onSubmit={(e) => {
              if (!confirm(`Are you sure you want to delete ${sku.sku}? This cannot be undone.`)) {
                e.preventDefault();
              }
            }}>
              <input type="hidden" name="intent" value="delete" />
              <button
                type="submit"
                className="btn bg-red-600 text-white hover:bg-red-700"
                disabled={isSubmitting}
              >
                Delete SKU
              </button>
            </Form>
          </div>
        </div>
      )}
    </Layout>
  );
}
