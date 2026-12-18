import type { LoaderFunctionArgs } from "react-router";
import { requireUser } from "../utils/auth.server";
import prisma from "../db.server";

/**
 * Unread count for the nav badge, plus how many POs are sitting in review.
 *
 * The Layout has no loader of its own, so rather than thread a count through
 * every route's loader this is fetched once per page from the sidebar. Both
 * queries are counts on indexed columns.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireUser(request);
  // Managers reach the Spot Check page too, so they get that count and their
  // own unread notifications; only admins see the PO figure.
  if (user.role === "WORKER") return { unread: 0, posInReview: 0, openSpotChecks: 0 };

  const [unread, posInReview, openSpotChecks] = await Promise.all([
    prisma.notification.count({
      where: { isRead: false, OR: [{ recipientId: null }, { recipientId: user.id }] },
    }),
    user.role === "ADMIN"
      ? prisma.purchaseOrder.count({ where: { status: "IN_REVIEW" } })
      : Promise.resolve(0),
    prisma.spotCheckRequest.count({ where: { status: "OPEN" } }),
  ]);

  return { unread, posInReview, openSpotChecks };
};
