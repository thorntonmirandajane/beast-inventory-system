// Purchase order status vocabulary, in one place so the list, the detail page
// and the printed PO can never drift apart.
//
// A PO moves: IN_REVIEW -> READY_TO_SEND -> SUBMITTED -> IN_ROUTE ->
// PARTIAL/RECEIVED -> APPROVED.
//
// Two of those are sign-offs and they are easy to confuse. READY_TO_SEND is
// "an approver said we may place this order". APPROVED is the long-standing
// end of the line: the goods arrived and were added to inventory. They are
// stored in different columns and labelled differently on purpose.

export const PO_STATUS_LABEL: Record<string, string> = {
  IN_REVIEW: "In Review",
  READY_TO_SEND: "Approved",
  SUBMITTED: "Submitted",
  IN_ROUTE: "In Route",
  PARTIAL: "Partial",
  RECEIVED: "Received",
  APPROVED: "Completed",
  CANCELLED: "Cancelled",
};

/** Longer wording, for the printed PO where there is room to be unambiguous. */
export const PO_STATUS_LONG_LABEL: Record<string, string> = {
  IN_REVIEW: "IN REVIEW — NOT YET APPROVED",
  READY_TO_SEND: "APPROVED — NOT YET SENT",
  SUBMITTED: "SENT TO VENDOR",
  IN_ROUTE: "IN ROUTE",
  PARTIAL: "PARTIALLY RECEIVED",
  RECEIVED: "FULLY RECEIVED",
  APPROVED: "RECEIVED & COMPLETED",
  CANCELLED: "CANCELLED",
};

export const poStatusLabel = (status: string) => PO_STATUS_LABEL[status] ?? status;
export const poStatusLongLabel = (status: string) => PO_STATUS_LONG_LABEL[status] ?? status;

export const PO_STATUS_COLOR: Record<string, string> = {
  IN_REVIEW: "bg-amber-100 text-amber-800",
  READY_TO_SEND: "bg-teal-100 text-teal-800",
  SUBMITTED: "bg-yellow-100 text-yellow-800",
  IN_ROUTE: "bg-indigo-100 text-indigo-800",
  PARTIAL: "bg-orange-100 text-orange-800",
  RECEIVED: "bg-blue-100 text-blue-800",
  APPROVED: "bg-green-100 text-green-800",
  CANCELLED: "bg-red-100 text-red-800",
};

export const poStatusColor = (status: string) =>
  PO_STATUS_COLOR[status] ?? "bg-gray-100 text-gray-800";

/** Before this point the order has not been placed, so it is still editable. */
export const PRE_SEND_STATUSES = ["IN_REVIEW", "READY_TO_SEND"] as const;

export const isPreSend = (status: string) =>
  (PRE_SEND_STATUSES as readonly string[]).includes(status);
