// Spot check requests: asking for named SKUs to be physically counted.
//
// The counting itself is unchanged — it still runs through applyOpeningCounts
// on the Spot Check page and still writes an ADJUSTED inventory log. A request
// only records who asked, for what, and whether it has been done.

import prisma from "../db.server";
import { createAuditLog } from "./auth.server";
import { clearNotificationsFor, notifyWatchers } from "./notify.server";

type Actor = { id: string; firstName: string; lastName: string };

export type SpotCheckResult = { error?: string; success?: boolean; message?: string };

/**
 * Raise a request for one or more SKUs to be counted, and tell whoever watches
 * for them.
 *
 * Falls back to admins and managers when nobody has opted in, since the Spot
 * Check page itself is open to both roles.
 */
export async function createSpotCheckRequest(
  skuIds: string[],
  note: string,
  user: Actor,
): Promise<SpotCheckResult> {
  // De-duplicate before hitting the database: the unique index on
  // (requestId, skuId) would otherwise turn a double-click in the picker into
  // an opaque constraint error.
  const ids = Array.from(new Set(skuIds.map((s) => s.trim()).filter(Boolean)));
  if (ids.length === 0) return { error: "Pick at least one SKU to have counted." };

  const skus = await prisma.sku.findMany({
    where: { id: { in: ids } },
    select: { id: true, sku: true },
    orderBy: { sku: "asc" },
  });
  if (skus.length !== ids.length) {
    return { error: "One of those SKUs no longer exists. Reload the page and try again." };
  }

  const request = await prisma.spotCheckRequest.create({
    data: {
      note: note.trim() || null,
      requestedById: user.id,
      items: { create: skus.map((s) => ({ skuId: s.id })) },
    },
  });

  const who = `${user.firstName} ${user.lastName}`.trim();
  const names = skus.map((s) => s.sku).join(", ");
  const listed = skus.length <= 5 ? names : `${skus.slice(0, 5).map((s) => s.sku).join(", ")} and ${skus.length - 5} more`;

  const notified = await notifyWatchers({
    flag: "notifyOnSpotCheck",
    fallbackRoles: ["ADMIN", "MANAGER"],
    type: "SPOT_CHECK_REQUEST",
    aboutUserId: user.id,
    message:
      `${who} asked for a spot check on ${skus.length} SKU${skus.length === 1 ? "" : "s"}: ${listed}.` +
      (note.trim() ? ` Note: ${note.trim()}` : ""),
    metadata: { spotCheckRequestId: request.id, skuCount: skus.length },
  });

  await createAuditLog(user.id, "REQUEST_SPOT_CHECK", "SpotCheckRequest", request.id, {
    skuCount: skus.length,
    skus: skus.map((s) => s.sku),
  });

  return {
    success: true,
    message:
      `Spot check requested for ${skus.length} SKU${skus.length === 1 ? "" : "s"}.` +
      (notified > 0
        ? ` ${notified} ${notified === 1 ? "person has" : "people have"} been notified.`
        : " Nobody is set to be notified, so tell them yourself — tick “Notify about spot checks” on the Users page."),
  };
}

/**
 * Record that a SKU has been counted against any open request asking for it.
 *
 * Called after a count is applied. One count can satisfy the same SKU on
 * several open requests, which is deliberate: two people asking for the same
 * count should both get it.
 */
export async function recordSpotCheckCount(
  skuId: string,
  previousQty: number,
  countedQty: number,
  user: Actor,
) {
  const open = await prisma.spotCheckRequestItem.findMany({
    where: { skuId, countedAt: null, request: { status: "OPEN" } },
    select: { id: true, requestId: true },
  });
  if (open.length === 0) return { closed: [] as string[] };

  await prisma.spotCheckRequestItem.updateMany({
    where: { id: { in: open.map((i) => i.id) } },
    data: { countedAt: new Date(), countedById: user.id, previousQty, countedQty },
  });

  // A request with nothing left outstanding closes itself. Doing this here
  // rather than on the next page load means the badge and the open list are
  // right the moment the count is saved.
  const closed: string[] = [];
  for (const requestId of Array.from(new Set(open.map((i) => i.requestId)))) {
    const remaining = await prisma.spotCheckRequestItem.count({
      where: { requestId, countedAt: null },
    });
    if (remaining === 0) {
      await prisma.spotCheckRequest.update({
        where: { id: requestId },
        data: { status: "DONE", closedAt: new Date(), closedById: user.id },
      });
      await clearNotificationsFor("SPOT_CHECK_REQUEST", "spotCheckRequestId", requestId);
      closed.push(requestId);
    }
  }

  return { closed };
}

/** Close a request by hand, whether or not everything on it was counted. */
export async function closeSpotCheckRequest(
  requestId: string,
  user: Actor,
  status: "DONE" | "CANCELLED",
): Promise<SpotCheckResult> {
  const request = await prisma.spotCheckRequest.findUnique({
    where: { id: requestId },
    select: { id: true, status: true },
  });
  if (!request) return { error: "That spot check request no longer exists." };
  if (request.status !== "OPEN") return { error: "That request has already been closed." };

  await prisma.spotCheckRequest.update({
    where: { id: requestId },
    data: { status, closedAt: new Date(), closedById: user.id },
  });
  await clearNotificationsFor("SPOT_CHECK_REQUEST", "spotCheckRequestId", requestId);
  await createAuditLog(user.id, `CLOSE_SPOT_CHECK_${status}`, "SpotCheckRequest", requestId, {});

  return {
    success: true,
    message: status === "DONE" ? "Marked as done." : "Request cancelled.",
  };
}
