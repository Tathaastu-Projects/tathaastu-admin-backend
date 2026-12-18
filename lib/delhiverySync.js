const StoreOrder = require("../models/StoreOrder");
const {
  getDelhiveryConfig,
  createShipment,
  trackShipment,
  cancelShipment,
  mapCarrierStatusToOrderStatus,
  publicTrackingUrl,
} = require("./delhivery");

function ensureShipping(order) {
  if (!order.shipping || typeof order.shipping !== "object") {
    order.shipping = {};
  }
  return order.shipping;
}

/**
 * Create Delhivery shipment for a store order and persist AWB.
 */
async function createShipmentForOrder(orderOrId, overrides = {}) {
  let order = orderOrId;
  if (!order || typeof order.save !== "function") {
    order = await StoreOrder.findById(orderOrId);
  }
  if (!order || order.isDeleted === true) {
    return { ok: false, action: "missing", message: "Order not found" };
  }

  const cfg = getDelhiveryConfig();
  if (!cfg.configured) {
    return { ok: false, action: "config_error", message: "Delhivery API token not configured", order };
  }

  if (order.status === "cancelled") {
    return { ok: false, action: "invalid_status", message: "Cannot ship a cancelled order", order };
  }
  if (order.status === "delivered") {
    return { ok: false, action: "invalid_status", message: "Order already delivered", order };
  }

  const existingWb = String(order.shipping?.waybill || "").trim();
  if (existingWb && !overrides.force) {
    return {
      ok: true,
      action: "already_created",
      message: `Shipment already exists (AWB ${existingWb})`,
      order,
    };
  }

  const created = await createShipment(order, overrides);
  const shipping = ensureShipping(order);
  shipping.carrier = "delhivery";
  shipping.waybill = created.waybill;
  shipping.trackingUrl = publicTrackingUrl(created.waybill);
  shipping.pickupName = created.pickupName;
  shipping.paymentMode = created.paymentMode;
  shipping.storePaymentMethod = created.storePaymentMethod || order.paymentMethod;
  shipping.carrierStatus = "Manifested";
  shipping.createdAt = new Date().toISOString();
  shipping.lastSyncedAt = new Date().toISOString();
  shipping.rawCreate = created.package || null;
  if (created.codFallbackNote) {
    shipping.codFallbackNote = created.codFallbackNote;
    const note = String(order.adminNote || "").trim();
    const tag = "[Delhivery] COD order shipped as Prepaid (account COD disabled).";
    if (!note.includes("COD order shipped as Prepaid")) {
      order.adminNote = note ? `${note}\n${tag}` : tag;
    }
  }
  order.shipping = shipping;

  if (["placed", "confirmed", "packed"].includes(order.status)) {
    order.status = "shipped";
  }

  await order.save();
  return {
    ok: true,
    action: "created",
    message: created.codFallbackNote
      ? `AWB ${created.waybill} created as Prepaid (Delhivery COD not enabled on account)`
      : `Delhivery shipment created · AWB ${created.waybill}`,
    order,
    waybill: created.waybill,
    warning: created.codFallbackNote || "",
  };
}

/**
 * Pull latest tracking from Delhivery and optionally update order.status.
 */
async function syncShipmentForOrder(orderOrId, options = {}) {
  const { applyStatus = true } = options;
  let order = orderOrId;
  if (!order || typeof order.save !== "function") {
    order = await StoreOrder.findById(orderOrId);
  }
  if (!order || order.isDeleted === true) {
    return { ok: false, action: "missing", message: "Order not found" };
  }

  const waybill = String(order.shipping?.waybill || "").trim();
  if (!waybill) {
    return { ok: false, action: "no_waybill", message: "No Delhivery waybill on this order", order };
  }

  const tracked = await trackShipment(waybill);
  const shipping = ensureShipping(order);
  const previousCarrier = shipping.carrierStatus || "";
  shipping.carrier = "delhivery";
  shipping.waybill = tracked.waybill || waybill;
  shipping.trackingUrl = publicTrackingUrl(shipping.waybill);
  shipping.carrierStatus = tracked.status || shipping.carrierStatus || "";
  shipping.carrierStatusType = tracked.statusType || "";
  shipping.carrierLocation = tracked.location || "";
  shipping.expectedDelivery = tracked.expectedDelivery || shipping.expectedDelivery || null;
  shipping.lastSyncedAt = new Date().toISOString();
  shipping.lastScanAt = tracked.statusDate || null;
  order.shipping = shipping;

  let statusChanged = false;
  const previousStatus = order.status;
  if (applyStatus) {
    const next = mapCarrierStatusToOrderStatus(tracked.status, order.status);
    if (next && next !== order.status) {
      order.status = next;
      statusChanged = true;
      if (next === "delivered" && !order.deliveredAt) {
        order.deliveredAt = new Date().toISOString();
      }
    }
  }

  await order.save();

  const msgParts = [
    `Carrier: ${tracked.status || "unknown"}`,
    statusChanged ? `order ${previousStatus} → ${order.status}` : null,
    previousCarrier && previousCarrier !== tracked.status
      ? `(was ${previousCarrier})`
      : null,
  ].filter(Boolean);

  return {
    ok: true,
    action: statusChanged ? "status_updated" : "synced",
    message: msgParts.join(" · "),
    order,
    tracked,
  };
}

/**
 * Cancel Delhivery shipment (if AWB exists) and mark order cancelled locally.
 */
async function cancelShipmentForOrder(orderOrId, options = {}) {
  const { cancelLocal = true, restoreStockFn } = options;
  let order = orderOrId;
  if (!order || typeof order.save !== "function") {
    order = await StoreOrder.findById(orderOrId);
  }
  if (!order || order.isDeleted === true) {
    return { ok: false, action: "missing", message: "Order not found" };
  }

  const waybill = String(order.shipping?.waybill || "").trim();
  let carrierCancelled = false;

  if (waybill) {
    try {
      await cancelShipment(waybill);
      carrierCancelled = true;
      const shipping = ensureShipping(order);
      shipping.carrierStatus = "Cancelled";
      shipping.cancelledAt = new Date().toISOString();
      shipping.lastSyncedAt = new Date().toISOString();
      order.shipping = shipping;
    } catch (err) {
      // If already cancelled / not cancellable, still allow local cancel when requested
      if (!cancelLocal) {
        return {
          ok: false,
          action: "cancel_failed",
          message: err.message || "Delhivery cancel failed",
          order,
        };
      }
      console.warn("[delhivery] cancel API:", err.message || err);
    }
  }

  if (cancelLocal && order.status !== "cancelled") {
    if (order.stockDecremented && typeof restoreStockFn === "function") {
      for (const item of order.items || []) {
        // eslint-disable-next-line no-await-in-loop
        await restoreStockFn(item.productId, item.variantId, item.quantity);
      }
      order.stockDecremented = false;
    }
    order.status = "cancelled";
  }

  await order.save();
  return {
    ok: true,
    action: carrierCancelled ? "cancelled_with_carrier" : "cancelled_local",
    message: carrierCancelled
      ? `Cancelled on Delhivery (AWB ${waybill}) and locally`
      : waybill
        ? `Local cancel done; Delhivery cancel may have failed for AWB ${waybill}`
        : "Order cancelled locally (no waybill)",
    order,
  };
}

/**
 * Batch sync open Delhivery shipments (scheduler).
 */
async function reconcileOpenDelhiveryShipments(options = {}) {
  const { limit = 40 } = options;
  const cfg = getDelhiveryConfig();
  if (!cfg.configured) {
    return { checked: 0, updated: 0, errors: 0, skipped: true };
  }

  const open = await StoreOrder.find({
    isDeleted: { $ne: true },
    "shipping.waybill": { $exists: true, $nin: [null, ""] },
    status: { $in: ["packed", "shipped", "confirmed"] },
  })
    .sort({ updatedAt: 1 })
    .limit(Math.min(Math.max(Number(limit) || 40, 1), 100));

  const summary = { checked: 0, updated: 0, errors: 0, skipped: false };
  for (const order of open) {
    summary.checked += 1;
    try {
      const result = await syncShipmentForOrder(order, { applyStatus: true });
      if (result.action === "status_updated") summary.updated += 1;
    } catch (err) {
      summary.errors += 1;
      console.error("[delhivery-sync]", order.orderNumber, err.message || err);
    }
  }
  return summary;
}

function startDelhiverySyncScheduler() {
  const enabled =
    String(process.env.DELHIVERY_SYNC_ENABLED || "true").toLowerCase() !== "false";
  if (!enabled) {
    console.log("⏸️  Delhivery shipment sync scheduler disabled");
    return null;
  }

  const cfg = getDelhiveryConfig();
  if (!cfg.configured) {
    console.log("⏸️  Delhivery sync skipped (no DELHIVERY_API_TOKEN)");
    return null;
  }

  const intervalMs = Math.max(
    Number(process.env.DELHIVERY_SYNC_INTERVAL_MS || 10 * 60 * 1000) || 10 * 60 * 1000,
    60 * 1000,
  );

  console.log(`🚚 Delhivery shipment sync every ${Math.round(intervalMs / 1000)}s`);

  const tick = async () => {
    try {
      const summary = await reconcileOpenDelhiveryShipments();
      if (summary.checked > 0 || summary.errors > 0) {
        console.log(
          `[delhivery-sync] checked=${summary.checked} updated=${summary.updated} errors=${summary.errors}`,
        );
      }
    } catch (err) {
      console.error("[delhivery-sync] tick failed:", err.message || err);
    }
  };

  // First tick after a short delay so boot isn't blocked
  setTimeout(tick, 20_000);
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

module.exports = {
  createShipmentForOrder,
  syncShipmentForOrder,
  cancelShipmentForOrder,
  reconcileOpenDelhiveryShipments,
  startDelhiverySyncScheduler,
};
