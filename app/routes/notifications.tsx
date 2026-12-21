import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { useLoaderData, useActionData, Form, useNavigation, Link, useSearchParams } from "react-router";
import { requireUser } from "../utils/auth.server";
import { Layout } from "../components/Layout";
import prisma from "../db.server";
import { visibleToUser, recipientsFor } from "../utils/notify.server";
import { createAuditLog } from "../utils/auth.server";
import type { NotificationType } from "@prisma/client";
import {
  NOTIFICATION_TYPES,
  notificationGroups,
  notificationLink,
  prefersNotification,
  typesForRole,
} from "../utils/notification-types";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireUser(request);

  // Managers get here too, because a notification can now be addressed to a
  // specific person and they would otherwise have no way to read their own.
  // What they do NOT get is the shared admin feed: that carries clock-in and
  // payroll-adjacent detail about other staff.
  if (user.role !== "ADMIN" && user.role !== "MANAGER") {
    throw new Response("Unauthorized", { status: 403 });
  }

  const mine = visibleToUser(user);

  const notifications = await prisma.notification.findMany({
    where: mine,
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  const unreadCount = await prisma.notification.count({
    where: { ...mine, isRead: false },
  });

  const pendingScheduleRequests =
    user.role === "ADMIN"
      ? await prisma.scheduleRequest.count({ where: { status: "PENDING" } })
      : 0;

  // Settings. An admin manages everyone; anyone else manages only themselves,
  // which keeps one screen rather than two that drift apart.
  const people = await prisma.user.findMany({
    where:
      user.role === "ADMIN"
        ? { isActive: true, role: { in: ["ADMIN", "MANAGER"] } }
        : { id: user.id },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      role: true,
      notificationPreferences: { select: { type: true, enabled: true } },
    },
    orderBy: [{ role: "asc" }, { firstName: "asc" }],
  });

  // Resolved on the server so the screen shows what would actually happen,
  // defaults included, rather than re-deriving the rules in the browser.
  const settings = people.map((u) => ({
    id: u.id,
    name: `${u.firstName} ${u.lastName}`.trim(),
    role: u.role,
    prefs: Object.fromEntries(
      typesForRole(u.role).map((t) => [
        t.key,
        {
          on: prefersNotification(
            t,
            u.role,
            u.notificationPreferences.find((p) => p.type === t.key)?.enabled,
          ),
          explicit: u.notificationPreferences.some((p) => p.type === t.key),
        },
      ]),
    ) as Record<string, { on: boolean; explicit: boolean }>,
  }));

  // "Nobody receives this" is the failure people actually hit, so count it.
  const coverage: Record<string, number> = {};
  for (const t of NOTIFICATION_TYPES) coverage[t.key] = (await recipientsFor(t.key)).length;

  return { user, notifications, unreadCount, pendingScheduleRequests, settings, coverage };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const user = await requireUser(request);

  if (user.role !== "ADMIN" && user.role !== "MANAGER") {
    return { error: "Unauthorized" };
  }

  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  if (intent === "mark-read") {
    const notificationId = formData.get("notificationId") as string;

    // Scoped to what this person can actually see, so an id guessed or kept
    // from another session cannot mark someone else's notification read.
    await prisma.notification.updateMany({
      where: { id: notificationId, ...visibleToUser(user) },
      data: { isRead: true },
    });

    return { success: true };
  }

  if (intent === "mark-all-read") {
    await prisma.notification.updateMany({
      // Only what this person can actually see, so one person clearing their
      // list does not silently clear someone else's.
      where: { isRead: false, ...visibleToUser(user) },
      data: { isRead: true },
    });

    return { success: true, message: "All notifications marked as read" };
  }

  if (intent === "save-preferences") {
    // Every switch on the screen posts a `scope` of "<userId>:<TYPE>". An
    // unchecked box sends nothing at all, so the scopes are what say which
    // switches were on screen; without them "off" and "not shown" would be
    // indistinguishable and saving would wipe rows the form never rendered.
    const scopes = formData.getAll("scope").map(String);
    const on = new Set(formData.getAll("on").map(String));

    const people = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, role: true },
    });
    const roleById = new Map(people.map((p) => [p.id, p.role]));

    const writes: { userId: string; type: NotificationType; enabled: boolean }[] = [];
    for (const scope of scopes) {
      const [userId, type] = scope.split(":");
      if (!userId || !type) continue;
      // A non-admin may only change their own, whatever the form posted.
      if (user.role !== "ADMIN" && userId !== user.id) continue;
      const role = roleById.get(userId);
      const spec = NOTIFICATION_TYPES.find((t) => t.key === type);
      // Ignore a type that role cannot receive: it would be a row nothing reads.
      if (!role || !spec || !spec.roles.includes(role)) continue;
      writes.push({ userId, type: type as NotificationType, enabled: on.has(scope) });
    }

    for (const w of writes) {
      await prisma.notificationPreference.upsert({
        where: { userId_type: { userId: w.userId, type: w.type } },
        create: w,
        update: { enabled: w.enabled },
      });
    }

    await createAuditLog(user.id, "SAVE_NOTIFICATION_PREFERENCES", "User", user.id, {
      changed: writes.length,
    });

    return { success: true, message: "Notification settings saved." };
  }

  return { error: "Invalid action" };
};

export default function Notifications() {
  const { user, notifications, unreadCount, pendingScheduleRequests, settings, coverage } =
    useLoaderData<typeof loader>();
  const [searchParams] = useSearchParams();
  const tab = searchParams.get("tab") === "settings" ? "settings" : "inbox";
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const formatTime = (date: Date | string) => {
    const d = new Date(date);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffMins = Math.floor(diffMs / 1000 / 60);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);

    if (diffMins < 1) return "Just now";
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    if (diffDays < 7) return `${diffDays}d ago`;

    return d.toLocaleDateString();
  };

  const getNotificationIcon = (type: string) => {
    switch (type) {
      case "SPOT_CHECK_REQUEST":
        return (
          <svg className="w-5 h-5 text-blue-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 006 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 016 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 016-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0018 18a8.967 8.967 0 00-6 2.292m0-14.25v14.25" />
          </svg>
        );
      case "PO_NEEDS_APPROVAL":
        return (
          <svg className="w-5 h-5 text-amber-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0A2.25 2.25 0 0013.5 2.25H12a2.25 2.25 0 00-2.25 2.25v.75m0 0H5.25A2.25 2.25 0 003 7.5v11.25A2.25 2.25 0 005.25 21h3.75" />
          </svg>
        );
      case "LATE_CLOCK_IN":
        return (
          <svg className="w-5 h-5 text-yellow-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
        );
      case "MISSED_CLOCK_IN":
        return (
          <svg className="w-5 h-5 text-red-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126zM12 15.75h.007v.008H12v-.008z" />
          </svg>
        );
      case "MISSED_CLOCK_OUT":
        return (
          <svg className="w-5 h-5 text-orange-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
          </svg>
        );
      default:
        return (
          <svg className="w-5 h-5 text-gray-600" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0" />
          </svg>
        );
    }
  };

  return (
    <Layout user={user}>
      <div className="page-header">
        <h1 className="page-title">Notifications</h1>
        <p className="page-subtitle">
          {tab === "settings"
            ? user.role === "ADMIN"
              ? "Choose who gets told about what. Everything here is in-app only — there is no email or SMS."
              : "Choose what you get told about. Everything here is in-app only."
            : "What has happened that someone should look at."}
        </p>
      </div>

      <div className="flex gap-2 mb-6 border-b">
        <Link
          to="/notifications"
          className={`px-4 py-2 -mb-px border-b-2 text-sm font-medium ${
            tab === "inbox"
              ? "border-blue-600 text-blue-700"
              : "border-transparent text-gray-500 hover:text-gray-700"
          }`}
        >
          Inbox{unreadCount > 0 ? ` (${unreadCount})` : ""}
        </Link>
        <Link
          to="/notifications?tab=settings"
          className={`px-4 py-2 -mb-px border-b-2 text-sm font-medium ${
            tab === "settings"
              ? "border-blue-600 text-blue-700"
              : "border-transparent text-gray-500 hover:text-gray-700"
          }`}
        >
          Settings
        </Link>
      </div>

      {tab === "settings" && (
        <NotificationSettings
          settings={settings}
          coverage={coverage}
          isAdmin={user.role === "ADMIN"}
          isSubmitting={isSubmitting}
        />
      )}

      {tab === "inbox" && pendingScheduleRequests > 0 && (
        <div className="alert alert-warning flex items-center justify-between">
          <span>
            <strong>{pendingScheduleRequests}</strong> schedule request{pendingScheduleRequests === 1 ? "" : "s"} awaiting review.
          </span>
          <Link to="/schedules?view=requests" className="btn btn-primary btn-sm">Review requests</Link>
        </div>
      )}

      {actionData?.error && (
        <div className="alert alert-error">{actionData.error}</div>
      )}
      {actionData?.success && actionData.message && (
        <div className="alert alert-success">{actionData.message}</div>
      )}

      {tab === "inbox" && (
      <div className="card mb-6">
        <div className="card-header flex items-center justify-between">
          <div>
            <h2 className="card-title">Recent Notifications</h2>
            {unreadCount > 0 && (
              <p className="text-sm text-gray-500">{unreadCount} unread</p>
            )}
          </div>
          {unreadCount > 0 && (
            <Form method="post">
              <input type="hidden" name="intent" value="mark-all-read" />
              <button
                type="submit"
                className="btn btn-sm btn-secondary"
                disabled={isSubmitting}
              >
                Mark All Read
              </button>
            </Form>
          )}
        </div>
        <div className="divide-y">
          {notifications.length === 0 ? (
            <div className="card-body">
              <div className="text-center text-gray-500 py-8">
                No notifications yet
              </div>
            </div>
          ) : (
            notifications.map((notification) => {
              // Guard against a malformed metadata row taking down the whole
              // page during render.
              const metadata = (() => {
                if (!notification.metadata) return null;
                try {
                  return JSON.parse(notification.metadata);
                } catch {
                  return null;
                }
              })();

              return (
                <div
                  key={notification.id}
                  className={`p-4 flex items-start gap-4 ${
                    !notification.isRead ? "bg-blue-50" : "bg-white"
                  }`}
                >
                  <div className="flex-shrink-0 mt-1">
                    {getNotificationIcon(notification.type)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-900">
                      {notification.message}
                    </p>
                    {metadata?.spotCheckRequestId && (
                      <Link
                        to="/inventory/spot-check"
                        className="mt-1 inline-block text-xs font-medium text-blue-600 hover:underline"
                      >
                        Open spot checks →
                      </Link>
                    )}
                    {metadata?.poId && (
                      <Link
                        to={`/po/${metadata.poId}`}
                        className="mt-1 inline-block text-xs font-medium text-blue-600 hover:underline"
                      >
                        Open {metadata.poNumber || "the PO"} →
                      </Link>
                    )}
                    {metadata && (
                      <div className="mt-1 text-xs text-gray-500">
                        {metadata.scheduledTime && (
                          <span className="mr-3">
                            Scheduled: {metadata.scheduledTime}
                          </span>
                        )}
                        {metadata.actualTime && (
                          <span className="mr-3">
                            Actual: {metadata.actualTime}
                          </span>
                        )}
                        {metadata.minutesLate && (
                          <span className="font-semibold text-yellow-600">
                            {metadata.minutesLate} min late
                          </span>
                        )}
                      </div>
                    )}
                    <p className="mt-1 text-xs text-gray-500">
                      {formatTime(notification.createdAt)}
                    </p>
                  </div>
                  {!notification.isRead && (
                    <Form method="post">
                      <input type="hidden" name="intent" value="mark-read" />
                      <input
                        type="hidden"
                        name="notificationId"
                        value={notification.id}
                      />
                      <button
                        type="submit"
                        className="text-sm text-blue-600 hover:text-blue-800"
                        disabled={isSubmitting}
                      >
                        Mark Read
                      </button>
                    </Form>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
      )}
    </Layout>
  );
}

/**
 * Who gets told about what.
 *
 * One switch per person per notification type. An admin sees everyone who
 * could receive something; anyone else sees only their own row. A type that
 * a role cannot receive is not rendered at all rather than rendered disabled,
 * because an inert switch invites people to click it.
 *
 * The "nobody" warning is the point of the screen: the failure people hit is
 * not a wrong setting, it is a notification that reaches no one.
 */
function NotificationSettings({
  settings,
  coverage,
  isAdmin,
  isSubmitting,
}: {
  settings: {
    id: string;
    name: string;
    role: string;
    prefs: Record<string, { on: boolean; explicit: boolean }>;
  }[];
  coverage: Record<string, number>;
  isAdmin: boolean;
  isSubmitting: boolean;
}) {
  const orphaned = NOTIFICATION_TYPES.filter((t) => (coverage[t.key] ?? 0) === 0);

  return (
    <Form method="post">
      <input type="hidden" name="intent" value="save-preferences" />

      {isAdmin && orphaned.length > 0 && (
        <div className="alert alert-warning">
          <strong>Nobody is set to receive:</strong>{" "}
          {orphaned.map((t) => t.label).join(", ")}. Those will be raised and read by
          no one.
        </div>
      )}

      {notificationGroups().map((group) => {
        const types = NOTIFICATION_TYPES.filter((t) => t.group === group);
        // Only show a group if somebody on this screen can receive one of them.
        const relevant = types.filter((t) =>
          settings.some((p) => t.roles.includes(p.role as any)),
        );
        if (relevant.length === 0) return null;

        return (
          <div key={group} className="card mb-6">
            <div className="card-header">
              <h2 className="card-title">{group}</h2>
            </div>
            <div className="card-body space-y-6">
              {relevant.map((type) => {
                const rows = settings.filter((p) => type.roles.includes(p.role as any));
                const count = coverage[type.key] ?? 0;
                return (
                  <div key={type.key} className="border-b last:border-b-0 pb-5 last:pb-0">
                    <div className="flex items-start justify-between gap-4 flex-wrap">
                      <div>
                        <h3 className="font-medium">{type.label}</h3>
                        <p className="text-sm text-gray-500">{type.description}</p>
                      </div>
                      <span
                        className={`badge ${
                          count === 0 ? "bg-red-100 text-red-800" : "bg-gray-100 text-gray-700"
                        }`}
                      >
                        {count === 0
                          ? "Nobody"
                          : `${count} ${count === 1 ? "person" : "people"}`}
                      </span>
                    </div>

                    <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
                      {rows.map((person) => {
                        const scope = `${person.id}:${type.key}`;
                        const pref = person.prefs[type.key];
                        return (
                          <label
                            key={person.id}
                            className="flex items-center gap-2 text-sm"
                            title={
                              pref?.explicit
                                ? "Set explicitly"
                                : `Default for ${person.role.toLowerCase()}s`
                            }
                          >
                            {/* The scope says this switch was on screen. An
                                unchecked box posts nothing, so without it the
                                server cannot tell "off" from "not shown". */}
                            <input type="hidden" name="scope" value={scope} />
                            <input
                              type="checkbox"
                              name="on"
                              value={scope}
                              defaultChecked={pref?.on ?? false}
                            />
                            <span>
                              {isAdmin ? person.name : "Me"}
                              {!pref?.explicit && (
                                <span className="text-xs text-gray-400"> (default)</span>
                              )}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      <div className="flex items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={isSubmitting}>
          Save settings
        </button>
        <p className="text-sm text-gray-500">
          Until someone is switched on or off here, the default for their role applies.
        </p>
      </div>
    </Form>
  );
}
