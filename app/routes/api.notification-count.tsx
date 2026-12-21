import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { requireUser } from "../utils/auth.server";
import prisma from "../db.server";
import { visibleToUser } from "../utils/notify.server";
import { notificationLink } from "../utils/notification-types";

/**
 * Feeds the bell menu and the sidebar badges.
 *
 * The Layout has no loader of its own, so rather than thread this through
 * every route's loader it is fetched from the sidebar: on navigation, and on a
 * timer so a notification raised while someone sits on one page still shows up.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireUser(request);
  if (user.role === "WORKER") {
    return { unread: 0, posInReview: 0, openSpotChecks: 0, recent: [] };
  }

  const mine = visibleToUser(user);

  const [unread, posInReview, openSpotChecks, rows] = await Promise.all([
    prisma.notification.count({ where: { ...mine, isRead: false } }),
    user.role === "ADMIN"
      ? prisma.purchaseOrder.count({ where: { status: "IN_REVIEW" } })
      : Promise.resolve(0),
    prisma.spotCheckRequest.count({ where: { status: "OPEN" } }),
    prisma.notification.findMany({
      where: mine,
      orderBy: [{ isRead: "asc" }, { createdAt: "desc" }],
      take: 8,
      select: { id: true, type: true, message: true, isRead: true, createdAt: true, metadata: true },
    }),
  ]);

  const recent = rows.map((n) => {
    // A malformed metadata row must not take down the bell on every page.
    let meta: Record<string, any> | null = null;
    try {
      meta = n.metadata ? JSON.parse(n.metadata) : null;
    } catch {
      meta = null;
    }
    return {
      id: n.id,
      type: n.type,
      message: n.message,
      isRead: n.isRead,
      createdAt: n.createdAt,
      link: notificationLink(n.type, meta),
    };
  });

  return { unread, posInReview, openSpotChecks, recent };
};

/** Mark read from the bell, without leaving the page. */
export const action = async ({ request }: ActionFunctionArgs) => {
  const user = await requireUser(request);
  if (user.role === "WORKER") return { error: "Unauthorized" };

  const formData = await request.formData();
  const intent = String(formData.get("intent") || "");
  const mine = visibleToUser(user);

  if (intent === "mark-read") {
    const id = String(formData.get("notificationId") || "");
    // Scoped to what this person can see, so an id from elsewhere does nothing.
    await prisma.notification.updateMany({ where: { id, ...mine }, data: { isRead: true } });
    return { success: true };
  }

  if (intent === "mark-all-read") {
    await prisma.notification.updateMany({
      where: { isRead: false, ...mine },
      data: { isRead: true },
    });
    return { success: true };
  }

  return { error: "Invalid action" };
};
