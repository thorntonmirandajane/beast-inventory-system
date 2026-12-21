// The catalogue of notifications: what exists, who may receive each one, and
// who gets it when they have not said otherwise.
//
// This is the single source of truth. Adding a notification is a value added
// to the NotificationType enum plus an entry here — no migration, no backfill,
// and the settings screen picks it up on its own.
//
// Client-safe (no `.server`): the settings screen renders from it.

import type { UserRole } from "@prisma/client";

export type NotificationTypeKey =
  | "PO_NEEDS_APPROVAL"
  | "SPOT_CHECK_REQUEST"
  | "LATE_CLOCK_IN"
  | "MISSED_CLOCK_IN"
  | "MISSED_CLOCK_OUT";

export type NotificationTypeSpec = {
  key: NotificationTypeKey;
  label: string;
  /** Shown under the label on the settings screen. Say what triggers it. */
  description: string;
  /** Heading it sits under. */
  group: string;
  /** Roles that may receive it at all; others never see it offered. */
  roles: UserRole[];
  /** Roles that get it without having chosen — an explicit preference wins. */
  defaultFor: UserRole[];
  /** Where the notification points. Static, or derived from its metadata. */
  link?: (metadata: Record<string, any> | null) => string | null;
};

export const NOTIFICATION_TYPES: NotificationTypeSpec[] = [
  {
    key: "PO_NEEDS_APPROVAL",
    label: "Purchase order needs approval",
    description:
      "A PO has been written and is waiting on approval before it can go to the vendor.",
    group: "Purchasing",
    roles: ["ADMIN"],
    // On by default for admins, which is what the old flag fell back to when
    // nobody had opted in.
    defaultFor: ["ADMIN"],
    link: (m) => (m?.poId ? `/po/${m.poId}` : "/po?status=in_review"),
  },
  {
    key: "SPOT_CHECK_REQUEST",
    label: "Spot check requested",
    description: "Someone has asked for named SKUs to be physically counted.",
    group: "Inventory",
    roles: ["ADMIN", "MANAGER"],
    defaultFor: ["ADMIN", "MANAGER"],
    link: () => "/inventory/spot-check",
  },
  {
    key: "LATE_CLOCK_IN",
    label: "Worker clocked in late",
    description: "Someone clocked in more than 10 minutes after their shift started.",
    group: "Time & labor",
    roles: ["ADMIN", "MANAGER"],
    // Admin-only by default: before preferences existed these went to the
    // shared admin feed, and managers never saw them.
    defaultFor: ["ADMIN"],
    link: () => "/time-entry-approvals",
  },
  {
    key: "MISSED_CLOCK_IN",
    label: "Worker missed a clock-in",
    description: "Someone scheduled to work has not clocked in.",
    group: "Time & labor",
    roles: ["ADMIN", "MANAGER"],
    defaultFor: ["ADMIN"],
    link: () => "/time-entry-approvals",
  },
  {
    key: "MISSED_CLOCK_OUT",
    label: "Worker missed a clock-out",
    description: "Someone clocked in and never clocked out.",
    group: "Time & labor",
    roles: ["ADMIN", "MANAGER"],
    defaultFor: ["ADMIN"],
    link: () => "/clock-out-entry",
  },
];

export const NOTIFICATION_TYPE_BY_KEY: Record<string, NotificationTypeSpec> =
  Object.fromEntries(NOTIFICATION_TYPES.map((t) => [t.key, t]));

/** The types this role can receive, in catalogue order. */
export const typesForRole = (role: UserRole) =>
  NOTIFICATION_TYPES.filter((t) => t.roles.includes(role));

/** Catalogue groups, in the order they first appear. */
export const notificationGroups = () => {
  const seen: string[] = [];
  for (const t of NOTIFICATION_TYPES) if (!seen.includes(t.group)) seen.push(t.group);
  return seen;
};

/**
 * Whether this person gets this notification: an explicit preference if they
 * have one, otherwise the catalogue default for their role.
 */
export function prefersNotification(
  spec: NotificationTypeSpec | undefined,
  role: UserRole,
  explicit: boolean | undefined,
): boolean {
  if (!spec) return false;
  if (!spec.roles.includes(role)) return false;
  return explicit ?? spec.defaultFor.includes(role);
}

export const notificationLabel = (type: string) =>
  NOTIFICATION_TYPE_BY_KEY[type]?.label ?? type.replaceAll("_", " ").toLowerCase();

export const notificationLink = (type: string, metadata: Record<string, any> | null) =>
  NOTIFICATION_TYPE_BY_KEY[type]?.link?.(metadata) ?? null;
