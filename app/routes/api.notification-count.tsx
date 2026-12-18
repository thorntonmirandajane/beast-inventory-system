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
  if (user.role !== "ADMIN") return { unread: 0, posInReview: 0 };

  const [unread, posInReview] = await Promise.all([
    prisma.notification.count({
      where: { isRead: false, OR: [{ recipientId: null }, { recipientId: user.id }] },
    }),
    prisma.purchaseOrder.count({ where: { status: "IN_REVIEW" } }),
  ]);

  return { unread, posInReview };
};
