// In-app notifications.
//
// There is no email or SMS in this app, so a notification is a row that shows
// up on the Notifications page and as a badge in the sidebar.
//
// Every notification carries two people:
//   userId      — who it is ABOUT (the worker who clocked in late, the person
//                 who wrote the PO). This is what the original clock-in
//                 notifications have always meant.
//   recipientId — who it is FOR. Null is the shared admin feed, which is how
//                 everything behaved before notifications could be addressed.

import prisma from "../db.server";
import type { NotificationType, UserRole } from "@prisma/client";

type NotifyArgs = {
  /** The per-user opt-in column that says who watches for this kind of thing. */
  flag: "notifyOnPOReview" | "notifyOnSpotCheck";
  /**
   * Who to tell when nobody has opted in yet, which is how every database
   * starts out. Without a fallback the first few weeks of a new notification
   * would go to nobody and look like it was broken.
   */
  fallbackRoles: UserRole[];
  type: NotificationType;
  message: string;
  /** Who the notification is about; also excluded from the recipients. */
  aboutUserId: string;
  metadata?: Record<string, unknown>;
  /** Tell the person it is about as well. Off by default: they just did it. */
  includeSelf?: boolean;
};

/**
 * Notify whoever watches for `flag`.
 *
 * Returns how many people were told, so a caller can say "nobody is set up to
 * be notified" rather than silently appear to have worked.
 */
export async function notifyWatchers(args: NotifyArgs): Promise<number> {
  const watchers = await prisma.user.findMany({
    where: { isActive: true, [args.flag]: true },
    select: { id: true },
  });

  const recipients = watchers.length
    ? watchers
    : await prisma.user.findMany({
        where: { isActive: true, role: { in: args.fallbackRoles } },
        select: { id: true },
      });

  const targets = args.includeSelf
    ? recipients
    : recipients.filter((r) => r.id !== args.aboutUserId);
  if (targets.length === 0) return 0;

  await prisma.notification.createMany({
    data: targets.map((t) => ({
      type: args.type,
      userId: args.aboutUserId,
      recipientId: t.id,
      message: args.message,
      metadata: args.metadata ? JSON.stringify(args.metadata) : null,
    })),
  });

  return targets.length;
}

/**
 * Mark the outstanding notifications for one resource as read, for everyone.
 *
 * Used when the thing being asked for has been dealt with: leaving the request
 * unread would have people open something already handled. Matches on the
 * metadata JSON, which is why the callers write a stable key into it.
 */
export async function clearNotificationsFor(
  type: NotificationType,
  metadataKey: string,
  metadataValue: string,
) {
  await prisma.notification.updateMany({
    where: {
      type,
      isRead: false,
      metadata: { contains: `"${metadataKey}":"${metadataValue}"` },
    },
    data: { isRead: true },
  });
}
