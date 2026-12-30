import type { LoaderFunctionArgs } from "react-router";
import { useLoaderData, Link } from "react-router";
import { useEffect, useRef, useState } from "react";
import { requireRole } from "../utils/auth.server";
import prisma from "../db.server";
import { addressLines } from "../utils/address";
import { poStatusLongLabel } from "../utils/po-status";
import { poItemName } from "../utils/po-item";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const user = await requireRole(request, ["ADMIN"]);
  const { id } = params;

  const po = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: {
      items: {
        include: {
          sku: true,
        },
      },
      createdBy: true,
      approvedBy: true,
      shipToLocation: true,
      vendor: true,
    },
  });

  if (!po) {
    throw new Response("NOT FOUND", { status: 404 });
  }

  return { user, po };
};

export default function POPdf() {
  const { user, po } = useLoaderData<typeof loader>();
  const printRef = useRef<HTMLDivElement>(null);

  const totalOrdered = po.items.reduce((sum, i) => sum + i.quantityOrdered, 0);
  const totalReceived = po.items.reduce((sum, i) => sum + i.quantityReceived, 0);

  const handlePrint = () => {
    window.print();
  };

  return (
    <>
      {/* Screen view controls */}
      <div className="print-hide bg-gray-100 min-h-screen">
        <div className="max-w-4xl mx-auto p-6">
          <div className="mb-6 flex items-center justify-between">
            <Link to="/po" className="text-sm text-gray-500 hover:text-gray-700">
              ← BACK TO PURCHASE ORDERS
            </Link>
            <button onClick={handlePrint} className="btn btn-primary">
              PRINT / DOWNLOAD PDF
            </button>
          </div>

          <div className="bg-white rounded-lg shadow-lg p-8" ref={printRef}>
            <PODocument po={po} totalOrdered={totalOrdered} totalReceived={totalReceived} />
          </div>
        </div>
      </div>

      {/* Print view */}
      <div className="print-show">
        <PODocument po={po} totalOrdered={totalOrdered} totalReceived={totalReceived} />
      </div>

      <style>{`
        @media screen {
          .print-show {
            display: none;
          }
        }

        @media print {
          @page {
            size: letter;
            margin: 0.5in;
          }

          body {
            margin: 0;
            padding: 0;
            -webkit-print-color-adjust: exact;
            print-color-adjust: exact;
          }

          .print-hide {
            display: none !important;
          }

          .print-show {
            display: block !important;
          }
        }
      `}</style>
    </>
  );
}

const money = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD" });

function PODocument({
  po,
  totalOrdered,
  totalReceived,
}: {
  po: any;
  totalOrdered: number;
  totalReceived: number;
}) {
  // Priced on what was ordered, not what has arrived: this is the order
  // document. Lines with no unit cost contribute nothing rather than zero-ing
  // the order out, and `anyPriced` keeps a PO that was never costed from
  // printing a column of dashes and a $0.00 total.
  const subtotal = po.items.reduce(
    (sum: number, i: any) => sum + (i.unitCost ?? 0) * i.quantityOrdered,
    0,
  );
  const anyPriced = po.items.some((i: any) => i.unitCost != null);
  const tariff = po.tariffAmount || 0;
  const shipping = po.shippingCost || 0;
  const grandTotal = subtotal + tariff + shipping;

  return (
    <div className="po-document">
      {/* Header */}
      <div className="flex justify-between items-start mb-8 pb-4 border-b-2 border-gray-800">
        <div>
          <h1 className="text-3xl font-bold tracking-wider">BEAST</h1>
          <p className="text-sm text-gray-600">INVENTORY MANAGEMENT SYSTEM</p>
        </div>
        <div className="text-right">
          <h2 className="text-2xl font-bold">PURCHASE ORDER</h2>
          <p className="text-xl font-mono mt-1">{po.poNumber}</p>
        </div>
      </div>

      {(po.status === "IN_REVIEW" || po.status === "READY_TO_SEND") && (
        <div className="mb-6 p-3 border-2 border-gray-800 text-center">
          <p className="font-bold tracking-wider">
            {po.status === "IN_REVIEW" ? "DRAFT — NOT APPROVED" : "DRAFT — APPROVED, NOT YET SENT"}
          </p>
          <p className="text-xs text-gray-600">This is not a placed order.</p>
        </div>
      )}

      {/* Addresses: who the order goes to, and where the goods are delivered. */}
      <div className="grid grid-cols-2 gap-8 mb-8">
        <div>
          <h3 className="text-sm font-semibold text-gray-500 mb-1">VENDOR</h3>
          <p className="text-lg font-semibold">
            {(po.vendor?.name || po.vendorName).toUpperCase()}
          </p>
          {addressLines(po.vendor).map((line: string, i: number) => (
            <p key={i} className="text-sm text-gray-700 leading-snug">
              {line}
            </p>
          ))}
        </div>
        <div>
          <h3 className="text-sm font-semibold text-gray-500 mb-1">SHIP TO</h3>
          {po.shipToLocation ? (
            <>
              <p className="text-lg font-semibold">{po.shipToLocation.name.toUpperCase()}</p>
              {addressLines(po.shipToLocation).map((line: string, i: number) => (
                <p key={i} className="text-sm text-gray-700 leading-snug">
                  {line}
                </p>
              ))}
            </>
          ) : (
            <p className="text-sm text-gray-400">—</p>
          )}
        </div>
      </div>

      {/* Dates + status */}
      <div className="grid grid-cols-4 gap-4 mb-8 p-4 bg-gray-50 rounded">
        <div>
          <h3 className="text-xs font-semibold text-gray-500 mb-1">STATUS</h3>
          <p className="font-medium">{poStatusLongLabel(po.status)}</p>
        </div>
        <div>
          <h3 className="text-xs font-semibold text-gray-500 mb-1">ORDER DATE</h3>
          <p className="font-medium">
            {new Date(po.sentToVendorAt || po.submittedAt).toLocaleDateString("en-US", {
              year: "numeric",
              month: "long",
              day: "numeric",
            })}
          </p>
        </div>
        <div>
          <h3 className="text-xs font-semibold text-gray-500 mb-1">ESTIMATED ARRIVAL</h3>
          <p className="font-medium">
            {po.estimatedArrival
              ? new Date(po.estimatedArrival).toLocaleDateString("en-US", {
                  year: "numeric",
                  month: "long",
                  day: "numeric",
                })
              : "—"}
          </p>
        </div>
        <div>
          <h3 className="text-xs font-semibold text-gray-500 mb-1">RECEIVED DATE</h3>
          <p className="font-medium">
            {po.receivedAt
              ? new Date(po.receivedAt).toLocaleDateString("en-US", {
                  year: "numeric",
                  month: "long",
                  day: "numeric",
                })
              : "—"}
          </p>
        </div>
      </div>

      {/* Created By */}
      <div className="mb-6">
        <h3 className="text-xs font-semibold text-gray-500 mb-1">CREATED BY</h3>
        <p className="font-medium">
          {po.createdBy.firstName.toUpperCase()} {po.createdBy.lastName.toUpperCase()}
        </p>
      </div>

      {/* Items Table. Fixed column widths (table-fixed + colgroup) keep the
          layout stable no matter how long a description is or how many lines
          the PO has: the SKU and description wrap inside their own columns
          instead of stretching the table or colliding, every cell has
          horizontal padding so columns never run together, and the numbers use
          tabular figures so they line up down each column. Rows avoid breaking
          across printed pages. Slightly tighter type than a one-line PO so a
          long end-of-year order still reads cleanly. */}
      <table className="w-full table-fixed mb-8">
        <colgroup>
          <col style={{ width: anyPriced ? "4%" : "5%" }} />
          <col style={{ width: anyPriced ? "17%" : "22%" }} />
          <col style={{ width: anyPriced ? "31%" : "46%" }} />
          <col style={{ width: "9%" }} />
          <col style={{ width: "9%" }} />
          <col style={{ width: "9%" }} />
          {anyPriced && <col style={{ width: "10%" }} />}
          {anyPriced && <col style={{ width: "11%" }} />}
        </colgroup>
        <thead>
          <tr className="border-b-2 border-gray-800">
            <th className="text-left py-2 pl-0 pr-3 text-xs font-semibold tracking-wide">#</th>
            <th className="text-left py-2 px-3 text-xs font-semibold tracking-wide">SKU</th>
            <th className="text-left py-2 px-3 text-xs font-semibold tracking-wide">DESCRIPTION</th>
            <th className="text-right py-2 px-3 text-xs font-semibold tracking-wide whitespace-nowrap">ORDERED</th>
            <th className="text-right py-2 px-3 text-xs font-semibold tracking-wide whitespace-nowrap">RECEIVED</th>
            <th className="text-right py-2 px-3 text-xs font-semibold tracking-wide whitespace-nowrap">PENDING</th>
            {anyPriced && <th className="text-right py-2 px-3 text-xs font-semibold tracking-wide">UNIT PRICE</th>}
            {anyPriced && <th className="text-right py-2 pl-3 pr-0 text-xs font-semibold tracking-wide">LINE TOTAL</th>}
          </tr>
        </thead>
        <tbody>
          {po.items.map((item: any, index: number) => (
            <tr key={item.id} className="border-b border-gray-200 align-top break-inside-avoid">
              <td className="py-2 pl-0 pr-3 text-sm">{index + 1}</td>
              {/* A custom line has no SKU code. The vendor needs the
                  description, not an invented code, so the cell is left blank
                  rather than printing a placeholder. break-words keeps even a
                  very long SKU fully visible inside its column. */}
              <td className="py-2 px-3 font-mono text-sm break-words">{item.sku ? item.sku.sku.toUpperCase() : ""}</td>
              <td className="py-2 px-3 text-sm break-words leading-snug">{poItemName(item).toUpperCase()}</td>
              <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">{item.quantityOrdered}</td>
              <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">{item.quantityReceived}</td>
              <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">
                {item.quantityOrdered - item.quantityReceived}
              </td>
              {anyPriced && (
                <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">
                  {item.unitCost != null ? money(item.unitCost) : "—"}
                </td>
              )}
              {anyPriced && (
                <td className="py-2 pl-3 pr-0 text-sm text-right whitespace-nowrap tabular-nums">
                  {item.unitCost != null ? money(item.unitCost * item.quantityOrdered) : "—"}
                </td>
              )}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-gray-800 font-semibold">
            <td colSpan={3} className="py-2 pl-0 pr-3 text-sm">
              TOTAL
            </td>
            <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">{totalOrdered}</td>
            <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">{totalReceived}</td>
            <td className="py-2 px-3 text-sm text-right whitespace-nowrap tabular-nums">{totalOrdered - totalReceived}</td>
            {anyPriced && <td className="py-2 px-3 text-sm text-right"></td>}
            {anyPriced && <td className="py-2 pl-3 pr-0 text-sm text-right whitespace-nowrap tabular-nums">{money(subtotal)}</td>}
          </tr>
        </tfoot>
      </table>

      {/* Money. Tariff and shipping are only known once the PO is received, so
          they appear only when they have been entered. */}
      {anyPriced && (
        <div className="flex justify-end mb-8">
          <div className="w-72">
            <div className="flex justify-between py-1 text-sm">
              <span className="text-gray-600">SUBTOTAL</span>
              <span className="font-medium">{money(subtotal)}</span>
            </div>
            {tariff > 0 && (
              <div className="flex justify-between py-1 text-sm">
                <span className="text-gray-600">TARIFF</span>
                <span className="font-medium">{money(tariff)}</span>
              </div>
            )}
            {shipping > 0 && (
              <div className="flex justify-between py-1 text-sm">
                <span className="text-gray-600">SHIPPING</span>
                <span className="font-medium">{money(shipping)}</span>
              </div>
            )}
            <div className="flex justify-between py-2 mt-1 border-t-2 border-gray-800 text-base font-bold">
              <span>TOTAL</span>
              <span>{money(grandTotal)}</span>
            </div>
            {tariff === 0 && shipping === 0 && (
              <p className="text-xs text-gray-400 mt-1 text-right">
                Excludes tariffs and shipping
              </p>
            )}
          </div>
        </div>
      )}

      {/* Notes */}
      {po.notes && (
        <div className="mb-8">
          <h3 className="text-sm font-semibold text-gray-500 mb-2">NOTES</h3>
          <p className="p-3 bg-gray-50 rounded text-sm">{po.notes}</p>
        </div>
      )}

      {/* Approval Section */}
      {po.status === "APPROVED" && po.approvedBy && (
        <div className="mt-8 pt-4 border-t border-gray-300">
          <div className="grid grid-cols-2 gap-8">
            <div>
              <h3 className="text-xs font-semibold text-gray-500 mb-1">APPROVED BY</h3>
              <p className="font-medium">
                {po.approvedBy.firstName.toUpperCase()} {po.approvedBy.lastName.toUpperCase()}
              </p>
            </div>
            <div className="text-right">
              <h3 className="text-xs font-semibold text-gray-500 mb-1">APPROVED DATE</h3>
              <p className="font-medium">
                {po.approvedAt
                  ? new Date(po.approvedAt).toLocaleDateString("en-US", {
                      year: "numeric",
                      month: "long",
                      day: "numeric",
                    })
                  : "—"}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Signature Lines (for printing) */}
      <div className="mt-12 pt-8 border-t border-gray-300">
        <div className="grid grid-cols-2 gap-16">
          <div>
            <div className="border-b border-gray-400 h-8 mb-2"></div>
            <p className="text-xs text-gray-500">RECEIVING SIGNATURE</p>
          </div>
          <div>
            <div className="border-b border-gray-400 h-8 mb-2"></div>
            <p className="text-xs text-gray-500">DATE</p>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div className="mt-8 pt-4 border-t border-gray-200 text-center text-xs text-gray-400">
        <p>BEAST INVENTORY MANAGEMENT SYSTEM</p>
        <p>GENERATED: {new Date().toLocaleString()}</p>
      </div>
    </div>
  );
}
