// How a purchase order line is described, whether it is a catalogue SKU or a
// custom item typed in by hand.
//
// A custom line has no `skuId` and carries `customName` instead. It is
// deliberately invisible to everything that reasons about stock — incoming
// supply, forecasting, valuation, the brain feeds — because buying a die or
// paying for freight never becomes inventory. Those callers filter on
// `skuId: { not: null }`; this module is only about display.

export type POItemLike = {
  sku?: { sku: string; name: string } | null;
  customName?: string | null;
};

export const isCustomLine = (item: POItemLike) => !item.sku;

/** The code column: a SKU code, or a marker for a custom line. */
export const poItemCode = (item: POItemLike) => item.sku?.sku ?? "CUSTOM";

/** The description column. */
export const poItemName = (item: POItemLike) =>
  item.sku?.name ?? (item.customName || "").trim() ?? "";

/** "SKU — Name", for one-line contexts like a confirmation message. */
export const poItemLabel = (item: POItemLike) =>
  item.sku ? `${item.sku.sku} — ${item.sku.name}` : (item.customName || "").trim() || "Custom item";
