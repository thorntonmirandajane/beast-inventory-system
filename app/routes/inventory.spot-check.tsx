import { useEffect, useMemo, useRef, useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { useLoaderData, useActionData, Form, useNavigation } from "react-router";
import { requireRole, createAuditLog } from "../utils/auth.server";
import { Layout } from "../components/Layout";
import prisma from "../db.server";
import { applyOpeningCounts, getAvailableQuantity } from "../utils/inventory.server";
import { resolveProcessConfig } from "../utils/process";
import {
  closeSpotCheckRequest,
  createSpotCheckRequest,
  recordSpotCheckCount,
} from "../utils/spot-check.server";

type SpotType = "RAW" | "ASSEMBLY" | "COMPLETED";

type SpotSku = {
  id: string;
  sku: string;
  name: string;
  type: SpotType;
  process: string; // "" for raws/completed or no matching process
  upc: string; // "" if none; used to match completed-unit barcode labels
  onHand: number;
};

const AVAILABLE_STATE: Record<SpotType, "RAW" | "ASSEMBLED" | "COMPLETED"> = {
  RAW: "RAW",
  ASSEMBLY: "ASSEMBLED",
  COMPLETED: "COMPLETED",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const user = await requireRole(request, ["ADMIN", "MANAGER"]);

  const [skus, processConfigs] = await Promise.all([
    prisma.sku.findMany({
      where: { isActive: true, type: { in: ["RAW", "ASSEMBLY", "COMPLETED"] } },
      select: { id: true, sku: true, name: true, type: true, material: true, upc: true },
      orderBy: [{ type: "asc" }, { sku: "asc" }],
    }),
    prisma.processConfig.findMany({
      where: { isActive: true },
      select: { displayName: true, processOrder: true },
      orderBy: { processOrder: "asc" },
    }),
  ]);

  const items: SpotSku[] = await Promise.all(
    skus.map(async (s) => {
      const type = s.type as SpotType;
      const onHand = await getAvailableQuantity(s.id, [AVAILABLE_STATE[type]]);
      const process =
        type === "ASSEMBLY"
          ? resolveProcessConfig(s.material, processConfigs)?.displayName ?? ""
          : "";
      return { id: s.id, sku: s.sku, name: s.name, type, process, upc: s.upc ?? "", onHand };
    })
  );

  const openRequests = await prisma.spotCheckRequest.findMany({
    where: { status: "OPEN" },
    include: {
      requestedBy: { select: { firstName: true, lastName: true } },
      items: {
        include: { sku: { select: { id: true, sku: true, name: true } } },
        orderBy: { sku: { sku: "asc" } },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return { user, items, openRequests };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const user = await requireRole(request, ["ADMIN", "MANAGER"]);

  const formData = await request.formData();
  const intent = String(formData.get("intent") || "count");

  if (intent === "request") {
    const skuIds = formData.getAll("skuIds").map(String);
    const note = String(formData.get("note") || "");
    return createSpotCheckRequest(skuIds, note, user);
  }

  if (intent === "close" || intent === "cancel") {
    return closeSpotCheckRequest(
      String(formData.get("requestId") || ""),
      user,
      intent === "close" ? "DONE" : "CANCELLED",
    );
  }

  const sku = String(formData.get("sku") || "").trim();
  const newQtyRaw = String(formData.get("newQty") || "").trim();

  if (!sku) return { error: "Pick a SKU first." };
  if (newQtyRaw === "" || !/^-?\d+$/.test(newQtyRaw)) {
    return { error: "Enter a whole-number count." };
  }
  const newQty = parseInt(newQtyRaw, 10);
  if (newQty < 0) return { error: "Count can't be negative." };

  const result = await applyOpeningCounts([{ sku, qty: newQty }], user.id, {
    dryRun: false,
    source: "SPOT_CHECK",
  });

  if (result.unknownSkus.length > 0) {
    return { error: `SKU "${sku}" not found.` };
  }
  const item = result.items[0];

  await createAuditLog(user.id, "SPOT_CHECK_COUNT", "InventoryItem", item.sku, {
    from: item.current,
    to: item.newQty,
    delta: item.delta,
    state: item.state,
  });

  // Tick this SKU off any open request that asked for it, and close a request
  // once nothing on it is outstanding.
  const skuRow = await prisma.sku.findFirst({ where: { sku }, select: { id: true } });
  const closed = skuRow
    ? (await recordSpotCheckCount(skuRow.id, item.current, item.newQty, user)).closed
    : [];

  return { applied: item, closedRequests: closed.length };
};

export default function SpotCheck() {
  const { user, items, openRequests } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const [type, setType] = useState<SpotType>("RAW");
  const [processFilter, setProcessFilter] = useState<string>("ALL");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string>("");
  const [newQty, setNewQty] = useState<string>("");
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);

  // "Request a spot check": which SKUs to have counted, and a note.
  const [requesting, setRequesting] = useState(false);
  const [requestIds, setRequestIds] = useState<string[]>([]);
  const [requestSearch, setRequestSearch] = useState("");

  // Close the request panel once a request goes through, so the page does not
  // sit there still holding a basket of SKUs that have already been asked for.
  const requestSucceeded = !!(actionData && "success" in actionData && actionData.success);
  useEffect(() => {
    if (!requestSucceeded) return;
    setRequesting(false);
    setRequestIds([]);
    setRequestSearch("");
  }, [requestSucceeded, actionData]);

  const toggleRequestSku = (id: string) =>
    setRequestIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));

  const requestCandidates = useMemo(() => {
    const q = requestSearch.trim().toLowerCase();
    if (!q) return items.slice(0, 40);
    return items
      .filter((i) => i.sku.toLowerCase().includes(q) || i.name.toLowerCase().includes(q))
      .slice(0, 40);
  }, [items, requestSearch]);

  /** Jump the counting form straight to a SKU somebody asked about. */
  function pickRequested(skuId: string) {
    const match = items.find((i) => i.id === skuId);
    if (!match) return;
    setType(match.type);
    setProcessFilter("ALL");
    setSearch("");
    setSelectedId(match.id);
    setNewQty(String(match.onHand));
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // Distinct processes among assemblies, for the sort/filter dropdown.
  const processes = useMemo(() => {
    const set = new Set<string>();
    items.forEach((i) => {
      if (i.type === "ASSEMBLY" && i.process) set.add(i.process);
    });
    return Array.from(set).sort();
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items
      .filter((i) => i.type === type)
      .filter((i) => type !== "ASSEMBLY" || processFilter === "ALL" || i.process === processFilter)
      .filter((i) => !q || i.sku.toLowerCase().includes(q) || i.name.toLowerCase().includes(q));
  }, [items, type, processFilter, search]);

  const selected = items.find((i) => i.id === selectedId) || null;
  const parsed = /^\d+$/.test(newQty.trim()) ? parseInt(newQty.trim(), 10) : null;
  const delta = selected && parsed !== null ? parsed - selected.onHand : null;

  function pick(id: string) {
    setSelectedId(id);
    const s = items.find((i) => i.id === id);
    setNewQty(s ? String(s.onHand) : "");
  }

  function switchType(t: SpotType) {
    setType(t);
    setProcessFilter("ALL");
    setSelectedId("");
    setNewQty("");
  }

  // Barcode labels encode the SKU (uppercased) or, for completed units, the UPC.
  function handleScan(code: string) {
    const c = code.trim();
    const cu = c.toUpperCase();
    const match =
      items.find((i) => i.sku.toUpperCase() === cu) ||
      items.find((i) => i.upc && i.upc.trim() === c);
    if (!match) {
      setScanMsg(`No SKU matches barcode "${c}". Keep scanning or enter it by hand.`);
      return; // leave the camera running
    }
    setScanning(false);
    setScanMsg(`Scanned ${match.sku}.`);
    setType(match.type);
    setProcessFilter("ALL");
    setSearch("");
    setSelectedId(match.id);
    setNewQty(String(match.onHand));
  }

  return (
    <Layout user={user}>
      <div className="page-header">
        <h1 className="page-title">Spot Check</h1>
        <p className="page-subtitle">
          Pick a SKU, compare its on-hand count to what you physically have, and correct it.
          A higher number adds inventory; a lower one removes it — logged as an adjustment.
        </p>
      </div>

      {actionData && "error" in actionData && actionData.error && (
        <div className="alert alert-error mb-6">{actionData.error}</div>
      )}
      {actionData && "success" in actionData && actionData.success && "message" in actionData && (
        <div className="alert alert-success mb-6">{actionData.message}</div>
      )}
      {actionData && "applied" in actionData && actionData.applied && (
        <div className="alert alert-success mb-6">
          <strong>{actionData.applied.sku}</strong> set to{" "}
          {actionData.applied.newQty.toLocaleString()} (was{" "}
          {actionData.applied.current.toLocaleString()}) —{" "}
          {actionData.applied.delta === 0 ? (
            "no change"
          ) : (
            <span className={actionData.applied.delta > 0 ? "text-green-700" : "text-red-700"}>
              {actionData.applied.delta > 0 ? "added" : "removed"}{" "}
              {Math.abs(actionData.applied.delta).toLocaleString()}
            </span>
          )}
          .
        </div>
      )}

      {scanning && (
        <BarcodeScanner onDetected={handleScan} onClose={() => setScanning(false)} />
      )}

      {/* What people have asked to have counted. Top of the page on purpose:
          this is the work, and it is easy to miss below the counting form. */}
      {openRequests.length > 0 && (
        <div className="card mb-6 border border-amber-300">
          <div className="card-header">
            <h2 className="card-title">
              Requested spot checks ({openRequests.length})
            </h2>
          </div>
          <div className="card-body space-y-4">
            {openRequests.map((req) => {
              const done = req.items.filter((i) => i.countedAt).length;
              return (
                <div key={req.id} className="border rounded p-3 bg-amber-50">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div>
                      <div className="text-sm font-medium">
                        {req.requestedBy.firstName} {req.requestedBy.lastName}
                        <span className="text-gray-500 font-normal">
                          {" · "}
                          {new Date(req.createdAt).toLocaleDateString()}
                        </span>
                      </div>
                      <div className="text-xs text-gray-600">
                        {done} of {req.items.length} counted
                      </div>
                    </div>
                    <div className="flex gap-2">
                      <Form method="post">
                        <input type="hidden" name="intent" value="close" />
                        <input type="hidden" name="requestId" value={req.id} />
                        <button type="submit" className="btn btn-secondary btn-sm" disabled={isSubmitting}>
                          Mark done
                        </button>
                      </Form>
                      <Form
                        method="post"
                        onSubmit={(e) => {
                          if (!confirm("Cancel this spot check request?")) e.preventDefault();
                        }}
                      >
                        <input type="hidden" name="intent" value="cancel" />
                        <input type="hidden" name="requestId" value={req.id} />
                        <button type="submit" className="btn btn-ghost btn-sm" disabled={isSubmitting}>
                          Cancel
                        </button>
                      </Form>
                    </div>
                  </div>

                  {req.note && (
                    <p className="mt-2 text-sm text-gray-800 bg-white border rounded p-2">
                      {req.note}
                    </p>
                  )}

                  <div className="mt-2 flex flex-wrap gap-2">
                    {req.items.map((it) => (
                      <button
                        key={it.id}
                        type="button"
                        onClick={() => pickRequested(it.sku.id)}
                        title={
                          it.countedAt
                            ? `Counted: ${it.previousQty} to ${it.countedQty}`
                            : `Count ${it.sku.sku} — ${it.sku.name}`
                        }
                        className={`text-xs font-mono px-2 py-1 rounded border ${
                          it.countedAt
                            ? "bg-green-100 border-green-300 text-green-800 line-through"
                            : "bg-white border-gray-300 hover:bg-blue-50"
                        }`}
                      >
                        {it.countedAt ? "✓ " : ""}
                        {it.sku.sku.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Ask someone else to count something. */}
      <div className="card mb-6">
        <div className="card-header flex items-center justify-between">
          <h2 className="card-title">Request a spot check</h2>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setRequesting((v) => !v)}
          >
            {requesting ? "Close" : "+ New request"}
          </button>
        </div>
        {requesting && (
          <div className="card-body">
            <Form method="post">
              <input type="hidden" name="intent" value="request" />
              {requestIds.map((id) => (
                <input key={id} type="hidden" name="skuIds" value={id} />
              ))}

              <div className="form-group">
                <label className="form-label">
                  SKUs to count ({requestIds.length} selected)
                </label>
                {requestIds.length > 0 && (
                  <div className="flex flex-wrap gap-2 mb-2">
                    {requestIds.map((id) => {
                      const sku = items.find((i) => i.id === id);
                      if (!sku) return null;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => toggleRequestSku(id)}
                          className="text-xs font-mono px-2 py-1 rounded bg-blue-100 border border-blue-300 hover:bg-blue-200"
                          title="Remove"
                        >
                          {sku.sku.toUpperCase()} ✕
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  type="text"
                  className="form-input"
                  placeholder="Search by SKU or name..."
                  value={requestSearch}
                  onChange={(e) => setRequestSearch(e.target.value)}
                />
                <div className="mt-2 max-h-56 overflow-y-auto border rounded divide-y">
                  {requestCandidates.length === 0 ? (
                    <div className="p-3 text-sm text-gray-500">No SKU matches that.</div>
                  ) : (
                    requestCandidates.map((i) => (
                      <label
                        key={i.id}
                        className="flex items-center gap-3 p-2 text-sm hover:bg-gray-50 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={requestIds.includes(i.id)}
                          onChange={() => toggleRequestSku(i.id)}
                        />
                        <span className="font-mono">{i.sku.toUpperCase()}</span>
                        <span className="text-gray-600 flex-1 truncate">{i.name}</span>
                        <span className="text-gray-400 text-xs">{i.onHand} on hand</span>
                      </label>
                    ))
                  )}
                </div>
                {!requestSearch && (
                  <p className="text-xs text-gray-500 mt-1">
                    Showing the first 40 SKUs — search to narrow it down.
                  </p>
                )}
              </div>

              <div className="form-group">
                <label className="form-label">Note (optional)</label>
                <textarea
                  name="note"
                  rows={2}
                  className="form-input"
                  placeholder="e.g. numbers look off after the last build"
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                disabled={isSubmitting || requestIds.length === 0}
              >
                Send request
              </button>
            </Form>
          </div>
        )}
      </div>

      <div className="card mb-6">
        <div className="card-body space-y-4">
          {/* Scan (mobile) */}
          <div>
            <button
              type="button"
              className="btn btn-primary w-full sm:w-auto"
              onClick={() => {
                setScanMsg(null);
                setScanning(true);
              }}
            >
              📷 Scan barcode
            </button>
            {scanMsg && <p className="text-sm text-gray-600 mt-2">{scanMsg}</p>}
          </div>

          {/* Type toggle */}
          <div>
            <label className="form-label">SKU type</label>
            <div className="flex gap-2 flex-wrap">
              {(["RAW", "ASSEMBLY", "COMPLETED"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => switchType(t)}
                  className={`btn ${type === t ? "btn-primary" : "btn-secondary"}`}
                >
                  {t === "RAW" ? "Raw materials" : t === "ASSEMBLY" ? "Assembly SKUs" : "Completed units"}
                </button>
              ))}
            </div>
          </div>

          {/* Process filter (assemblies only) */}
          {type === "ASSEMBLY" && (
            <div className="form-group">
              <label htmlFor="processFilter" className="form-label">Sort by process</label>
              <select
                id="processFilter"
                className="form-input"
                value={processFilter}
                onChange={(e) => {
                  setProcessFilter(e.target.value);
                  setSelectedId("");
                  setNewQty("");
                }}
              >
                <option value="ALL">All processes</option>
                {processes.map((p) => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
          )}

          {/* Search + SKU picker */}
          <div className="form-group">
            <label htmlFor="search" className="form-label">Find SKU</label>
            <input
              id="search"
              className="form-input"
              placeholder="Type to filter by SKU or name…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="form-group">
            <label htmlFor="skuPick" className="form-label">SKU ({filtered.length})</label>
            <select
              id="skuPick"
              className="form-input"
              value={selectedId}
              onChange={(e) => pick(e.target.value)}
              size={Math.min(8, Math.max(3, filtered.length))}
            >
              {filtered.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.sku} — {i.name} ({i.onHand.toLocaleString()} on hand)
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Adjust panel */}
      {selected && (
        <div className="card">
          <div className="card-header">
            <h2 className="card-title font-mono">{selected.sku}</h2>
          </div>
          <div className="card-body">
            <p className="text-sm text-gray-600 mb-4">
              {selected.name}
              {selected.type === "ASSEMBLY" && selected.process ? ` · ${selected.process}` : ""}
            </p>

            <div className="flex flex-wrap items-end gap-6 mb-4">
              <div>
                <div className="text-xs uppercase text-gray-500">System on hand</div>
                <div className="text-2xl font-semibold">{selected.onHand.toLocaleString()}</div>
              </div>
              <Form method="post" className="flex items-end gap-3">
                <input type="hidden" name="sku" value={selected.sku} />
                <div className="form-group mb-0">
                  <label htmlFor="newQty" className="form-label">Actual count</label>
                  <input
                    id="newQty"
                    name="newQty"
                    type="number"
                    min={0}
                    step={1}
                    className="form-input w-32"
                    value={newQty}
                    onChange={(e) => setNewQty(e.target.value)}
                  />
                </div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={isSubmitting || delta === 0 || parsed === null}
                  onClick={(e) => {
                    if (
                      !confirm(
                        `Set ${selected.sku} to ${parsed?.toLocaleString()} (was ${selected.onHand.toLocaleString()})?`
                      )
                    ) {
                      e.preventDefault();
                    }
                  }}
                >
                  {isSubmitting ? "Saving…" : "Apply count"}
                </button>
              </Form>
              {delta !== null && (
                <div>
                  <div className="text-xs uppercase text-gray-500">Change</div>
                  <div
                    className={
                      "text-2xl font-semibold " +
                      (delta > 0 ? "text-green-700" : delta < 0 ? "text-red-700" : "text-gray-400")
                    }
                  >
                    {delta > 0 ? "+" : ""}
                    {delta.toLocaleString()}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}

function BarcodeScanner({
  onDetected,
  onClose,
}: {
  onDetected: (code: string) => void;
  onClose: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onDetectedRef = useRef(onDetected);
  onDetectedRef.current = onDetected;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let controls: { stop: () => void } | undefined;
    let cancelled = false;
    (async () => {
      try {
        const { BrowserMultiFormatReader } = await import("@zxing/browser");
        const reader = new BrowserMultiFormatReader();
        controls = await reader.decodeFromConstraints(
          { video: { facingMode: { ideal: "environment" } } },
          videoRef.current ?? undefined,
          (result) => {
            if (result && !cancelled) onDetectedRef.current(result.getText());
          }
        );
      } catch (e) {
        setError(
          e instanceof Error
            ? e.message
            : "Could not start the camera — check camera permission and that you're on HTTPS."
        );
      }
    })();
    return () => {
      cancelled = true;
      try {
        controls?.stop();
      } catch {
        /* already stopped */
      }
    };
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/80 flex flex-col items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-lg overflow-hidden w-full max-w-md"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-3 flex items-center justify-between border-b">
          <span className="font-medium">Point at the SKU barcode</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        {error ? (
          <div className="alert alert-error m-4">{error}</div>
        ) : (
          <video
            ref={videoRef}
            className="w-full bg-black"
            style={{ aspectRatio: "3 / 4", objectFit: "cover" }}
            muted
            playsInline
          />
        )}
        <p className="text-xs text-gray-500 p-3">
          Hold steady over the barcode. It selects the SKU automatically.
        </p>
      </div>
    </div>
  );
}
