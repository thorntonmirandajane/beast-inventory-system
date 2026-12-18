// The two steps a purchase order takes before it reaches a vendor, plus the
// notification that tells an approver there is something waiting.
//
// Shared by the PO list and the PO detail page so both offer the same buttons
// and neither can drift from the other's rules.

import prisma from "../db.server";
import { createAuditLog } from "./auth.server";

type Actor = { id: string; firstName: string; lastName: string; role: string };

/**
 * One shape for both outcomes, with every key optional. The PO routes render
 * `actionData?.error` and `actionData?.success` against a union of everything
 * their action can return, and a member missing one of those keys makes that
 * access a type error at every call site.
 */
export type POActionResult = {
  error?: string;
  success?: boolean;
  message?: string;
  /** Set when an address or vendor was saved, so the form can select it. */
  savedId?: string;
  savedKind?: "location" | "vendor";
  /** Set when a split created a child PO, so the page can link to it. */
  childId?: string;
};
type WorkflowResult = POActionResult;

/**
 * Tell whoever is set to watch for new POs that one is waiting.
 *
 * Recipients are the active users with `notifyOnPOReview`. If nobody has been
 * ticked yet — which is how every database starts out — this falls back to all
 * active admins, so a PO waiting on approval is never silently unannounced.
 * The person who wrote the PO is left out: they already know.
 */
export async function notifyPONeedsApproval(
  po: { id: string; poNumber: string; vendorName: string },
  createdBy: Actor,
  opts: { reason?: string } = {},
) {
  const watchers = await prisma.user.findMany({
    where: { isActive: true, notifyOnPOReview: true },
    select: { id: true },
  });
  const recipients = watchers.length
    ? watchers
    : await prisma.user.findMany({
        where: { isActive: true, role: "ADMIN" },
        select: { id: true },
      });

  const targets = recipients.filter((r) => r.id !== createdBy.id);
  if (targets.length === 0) return 0;

  const who = `${createdBy.firstName} ${createdBy.lastName}`.trim();
  const message = opts.reason
    ? `${po.poNumber} (${po.vendorName}) was changed by ${who} after approval and needs approving again.`
    : `${po.poNumber} (${po.vendorName}) was created by ${who} and needs approval before it goes to the vendor.`;

  await prisma.notification.createMany({
    data: targets.map((t) => ({
      type: "PO_NEEDS_APPROVAL" as const,
      // userId is who the notification is ABOUT, matching the existing
      // clock-in notifications; recipientId is who it is FOR.
      userId: createdBy.id,
      recipientId: t.id,
      message,
      metadata: JSON.stringify({ poId: po.id, poNumber: po.poNumber, reason: opts.reason ?? "created" }),
    })),
  });

  return targets.length;
}

/** An approver signs off: the order may now be placed. */
export async function approvePOReview(poId: string, user: Actor): Promise<WorkflowResult> {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id: poId },
    select: { id: true, poNumber: true, status: true },
  });
  if (!po) return { error: "PO not found" };
  if (po.status !== "IN_REVIEW") {
    return { error: `${po.poNumber} is not in review (it is ${po.status.toLowerCase().replace(/_/g, " ")}).` };
  }

  await prisma.purchaseOrder.update({
    where: { id: poId },
    data: { status: "READY_TO_SEND", reviewApprovedById: user.id, reviewApprovedAt: new Date() },
  });

  // Clear the request from the approvers' feed — it has been dealt with, and
  // leaving it unread would have them open an already-approved PO.
  await prisma.notification.updateMany({
    where: { type: "PO_NEEDS_APPROVAL", isRead: false, metadata: { contains: `"poId":"${poId}"` } },
    data: { isRead: true },
  });

  await createAuditLog(user.id, "APPROVE_PO_REVIEW", "PurchaseOrder", poId, { poNumber: po.poNumber });
  return { success: true, message: `${po.poNumber} approved. Send it to the vendor when you are ready.` };
}

/** The approved PO has gone to the vendor: from here it is a live order. */
export async function markPOSentToVendor(poId: string, user: Actor): Promise<WorkflowResult> {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id: poId },
    select: { id: true, poNumber: true, status: true, vendorName: true },
  });
  if (!po) return { error: "PO not found" };
  if (po.status !== "READY_TO_SEND") {
    return {
      error:
        po.status === "IN_REVIEW"
          ? `${po.poNumber} still needs approving before it can go to the vendor.`
          : `${po.poNumber} has already been sent (it is ${po.status.toLowerCase().replace(/_/g, " ")}).`,
    };
  }

  await prisma.purchaseOrder.update({
    where: { id: poId },
    data: { status: "SUBMITTED", sentToVendorById: user.id, sentToVendorAt: new Date() },
  });

  await createAuditLog(user.id, "SEND_PO_TO_VENDOR", "PurchaseOrder", poId, {
    poNumber: po.poNumber,
    vendorName: po.vendorName,
  });
  return { success: true, message: `${po.poNumber} marked as sent to ${po.vendorName}.` };
}
