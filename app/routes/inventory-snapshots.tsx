import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { useLoaderData, useActionData, Form, useNavigation, useNavigate } from "react-router";
import { requireRole } from "../utils/auth.server";
import { Layout } from "../components/Layout";
import prisma from "../db.server";
import { captureSnapshot, captureSnapshotIfStale, type SnapshotRow } from "../utils/inventory-snapshot.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireRole(request, ["ADMIN"]);
  // Make sure today's snapshot exists (also captured from the Inventory page).
  await captureSnapshotIfStale();

  const list = await prisma.inventoryValuationSnapshot.findMany({
    select: { date: true, capturedAt: true, totalValue: true },
    orderBy: { date: "desc" },
    take: 120,
  });

  const url = new URL(request.url);
  const requested = url.searchParams.get("date");
  const selectedDate = (requested && list.some((s) => s.date === requested) ? requested : list[0]?.date) ?? null;

  const selected = selectedDate
    ? await prisma.inventoryValuationSnapshot.findUnique({ where: { date: selectedDate } })
    : null;

  return {
    user,
    list,
    selectedDate,
    capturedAt: selected?.capturedAt.toISOString() ?? null,
    totalValue: selected?.totalValue ?? 0,
    rows: (selected?.data as unknown as SnapshotRow[]) ?? [],
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  await requireRole(request, ["ADMIN"]);
  const form = await request.formData();
  if (form.get("intent") === "capture-now") {
    const r = await captureSnapshot();
    return { success: true, message: `Snapshot captured for ${r.date}: ${r.rows} SKUs, $${r.totalValue.toFixed(2)} total value.` };
  }
  return { error: "Unknown action" };
};

const money = (n: number | null) => (n == null ? "—" : `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const num = (n: number) => n.toLocaleString();

function csvEscape(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export default function InventorySnapshots() {
  const { user, list, selectedDate, capturedAt, totalValue, rows } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const nav = useNavigation();
  const navigate = useNavigate();
  const busy = nav.state !== "idle";

  const download = () => {
    const header = ["Date", "SKU", "Name", "Type", "Category", "RAW", "ASSEMBLED", "COMPLETED", "Total Qty", "Unit Cost", "Cost Source", "Inventory Value"];
    const lines = [header.join(",")];
    for (const r of rows) {
      lines.push([
        selectedDate ?? "", r.sku, r.name, r.type, r.category ?? "",
        r.raw, r.assembled, r.completed, r.totalQty,
        r.unitCost == null ? "" : r.unitCost.toFixed(4),
        r.costSource, r.value.toFixed(2),
      ].map((c) => csvEscape(String(c))).join(","));
    }
    lines.push(["", "", "", "", "", "", "", "", "", "", "TOTAL", totalValue.toFixed(2)].map((c) => csvEscape(String(c))).join(","));
    const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `inventory-${selectedDate ?? "snapshot"}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <Layout user={user}>
      <div className="page-header flex justify-between items-start">
        <div>
          <h1 className="page-title">Inventory Value History</h1>
          <p className="page-subtitle">Daily snapshots of on-hand quantities and value. Pick a date to view or export.</p>
        </div>
        <Form method="post">
          <input type="hidden" name="intent" value="capture-now" />
          <button type="submit" className="btn btn-secondary" disabled={busy}>
            {busy ? "Capturing…" : "Capture today's snapshot"}
          </button>
        </Form>
      </div>

      {actionData?.error && <div className="alert alert-error">{actionData.error}</div>}
      {actionData?.success && <div className="alert alert-success">{actionData.message}</div>}

      {list.length === 0 ? (
        <div className="card"><div className="card-body text-gray-500">No snapshots captured yet. One is captured automatically on load; click “Capture today's snapshot” to force one.</div></div>
      ) : (
        <>
          <div className="card mb-4">
            <div className="card-body flex flex-wrap items-center gap-4">
              <div>
                <label className="form-label">Snapshot date</label>
                <select
                  className="form-select"
                  value={selectedDate ?? ""}
                  onChange={(e) => navigate(`/inventory-snapshots?date=${e.target.value}`)}
                >
                  {list.map((s) => (
                    <option key={s.date} value={s.date}>
                      {s.date} — ${s.totalValue.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                    </option>
                  ))}
                </select>
              </div>
              <div className="text-sm text-gray-600">
                <div>Captured: {capturedAt ? new Date(capturedAt).toLocaleString() : "—"}</div>
                <div>SKUs: {num(rows.length)}</div>
                <div className="font-semibold text-gray-800">Total value: {money(totalValue)}</div>
              </div>
              <div className="ml-auto">
                <button type="button" className="btn btn-primary" onClick={download} disabled={rows.length === 0}>Download CSV</button>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-body overflow-x-auto">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>SKU</th><th>Name</th><th>Type</th>
                    <th className="text-right">RAW</th>
                    <th className="text-right">ASSEMBLED</th>
                    <th className="text-right">COMPLETED</th>
                    <th className="text-right">Total</th>
                    <th className="text-right">Unit Cost</th>
                    <th className="text-right">Value</th>
                    <th>Cost src</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.sku}>
                      <td className="font-mono">{r.sku}</td>
                      <td>{r.name}</td>
                      <td>{r.type}</td>
                      <td className="text-right">{num(r.raw)}</td>
                      <td className="text-right">{num(r.assembled)}</td>
                      <td className="text-right">{num(r.completed)}</td>
                      <td className="text-right font-medium">{num(r.totalQty)}</td>
                      <td className="text-right">{money(r.unitCost)}</td>
                      <td className="text-right">{r.value > 0 ? money(r.value) : "—"}</td>
                      <td className="text-xs text-gray-500">{r.costSource === "po" ? "PO" : r.costSource === "vendor" ? "vendor" : "—"}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-gray-50 font-bold">
                    <td colSpan={8} className="text-right">TOTAL VALUE</td>
                    <td className="text-right text-green-600">{money(totalValue)}</td>
                    <td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </>
      )}
    </Layout>
  );
}
