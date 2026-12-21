// In-app notifications.
//
// There is no email or SMS in this app, so a notification is a row that shows
// up in the bell menu, on the Notifications page, and as a sidebar badge.
//
// Every notification carries two people:
//   userId      — who it is ABOUT (the worker who clocked in late, the person
//                 who wrote the PO). This is what the original clock-in
//                 notifications have always meant.
//   recipientId — who it is FOR. Null is the legacy shared admin feed; every
//                 notification raised now is addressed to a person, which is
//                 what makes per-person preferences possible at all.
//
// Who receives what is decided by app/utils/notification-types.ts plus each
// person's saved preferences. Nothing here hard-codes a role.

import prisma from "../db.server";
import type { NotificationType } from "@prisma/client";
import {
  NOTIFICATION_TYPE_BY_KEY,
  prefersNotification,
} from "./notification-types";

type NotifyArgs = {
  type: NotificationType;
  message: string;
  /** Who the notification is about; also excluded from the recipients. */
  aboutUserId: string;
  metadata?: Record<string, unknown>;
  /** Tell the person it is about as well. Off by default: they just did it. */
  includeSelf?: boolean;
};

/**
 * Work out who currently wants this kind of notification.
 *
 * Exported so the settings screen can show "3 people get this" without
 * duplicating the resolution rules and drifting from them.
 */
export async function recipientsFor(type: NotificationType): Promise<string[]> {
  const spec = NOTIFICATION_TYPE_BY_KEY[type];
  if (!spec) return [];

  const users = await prisma.user.findMany({
    where: { isActive: true, role: { in: spec.roles } },
    select: {
      id: true,
      role: true,
      notificationPreferences: { where: { type }, select: { enabled: true } },
    },
  });

  return users
    .filter((u) => prefersNotification(spec, u.role, u.notificationPreferences[0]?.enabled))
    .map((u) => u.id);
}

/**
 * Raise a notification for everyone who wants this type.
 *
 * Returns how many people were told, so a caller can say "nobody is set up to
 * be notified" rather than silently appear to have worked.
 */
export async function notifyWatchers(args: NotifyArgs): Promise<number> {
  const ids = await recipientsFor(args.type);
  const targets = args.includeSelf ? ids : ids.filter((id) => id !== args.aboutUserId);
  if (targets.length === 0) return 0;

  await prisma.notification.createMany({
    data: targets.map((id) => ({
      type: args.type,
      userId: args.aboutUserId,
      recipientId: id,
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

/**
 * What one person can see: anything addressed to them, plus the legacy shared
 * feed for admins. Managers do not get the shared feed — it carries clock-in
 * detail about other staff that predates addressed notifications.
 */
export const visibleToUser = (user: { id: string; role: string }) =>
  user.role === "ADMIN"
    ? { OR: [{ recipientId: null }, { recipientId: user.id }] }
    : { recipientId: user.id };
