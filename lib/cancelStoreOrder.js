const StoreOrder = require("../models/StoreOrder");
const StoreCoupon = require("../models/StoreCoupon");
const { restoreStock } = require("./storeStock");
const { cancelShipmentForOrder } = require("./delhiverySync");
const { refundStoreOrderPayment } = require("./easebuzzLedger");

const CANCEL_REASONS = {
  ordered_by_mistake: "Ordered by mistake",
  changed_mind: "Changed my mind",
  found_better_price: "Found a better price or product",
  delivery_delay: "Delivery is taking longer than expected",
  wrong_address: "Incorrect shipping address or phone",
  payment_change: "Need to change payment method",
  other: "Other",
};

function resolveCancelReason(reasonInput) {
  const raw = String(reasonInput || "").trim();
  if (!raw) return "Customer requested cancellation";
  const key = raw.toLowerCase();
  if (CANCEL_REASONS[key]) return CANCEL_REASONS[key];
  return raw.slice(0, 200);
}

function appendAdminNote(existing, line) {
  const prev = String(existing || "").trim();
  const next = String(line || "").trim();
  if (!next) return prev;
  if (prev.includes(next)) return prev;
  return prev ? `${prev}\n${next}` : next;
}

async function rollbackCouponUsage(order) {
  if (!order?.couponCode || order.couponRolledBack) return false;
  try {
    const coupon = await StoreCoupon.findOne({
      code: String(order.couponCode).trim().toUpperCase(),
    });
    if (coupon && Number(coupon.usedCount || 0) > 0) {
      coupon.usedCount = Math.max(0, Number(coupon.usedCount || 0) - 1);
      await coupon.save();
    }
    return true;
  } catch (err) {
    console.warn("Coupon rollback during cancel:", err?.message || err);
    return false;
  }
}

async function processCancellationRefund(order) {
  const method = String(order.paymentMethod || "").toLowerCase();
  const payStatus = String(order.paymentStatus || "").toLowerCase();
  const total = Number(order.pricing?.total || 0);

  if (method === "online" && ["paid", "partial_refunded"].includes(payStatus)) {
    try {
      const refundRes = await refundStoreOrderPayment({
        orderId: String(order._id),
        cancelOrder: false,
        allowDemo: false,
      });
      if (refundRes?.ok) {
        const refreshed = await StoreOrder.findById(order._id);
        return {
          order: refreshed || order,
          refundStatus: "refunded",
          needsManualReview: false,
          adminNote: `[Customer Cancel] Easebuzz refund initiated (${refundRes.data?.refund?.merchantRefundId || "ok"}).`,
          refundInfo: {
            status: "refunded",
            method: "online",
            amount: refundRes.data?.refundedAmountInr ?? total,
            message:
              "Order cancelled. Refund has been initiated to your original payment method and usually reflects within 5–7 business days.",
          },
        };
      }
      return {
        order,
        refundStatus: "pending",
        needsManualReview: true,
        adminNote: `[Customer Cancel] Paid online (₹${total}) — auto-refund needs review (${refundRes?.message || "gateway error"}).`,
        refundInfo: {
          status: "pending",
          method: "online",
          amount: total,
          message: "Order cancelled. Our team will process your refund shortly.",
        },
      };
    } catch (err) {
      return {
        order,
        refundStatus: "pending",
        needsManualReview: true,
        adminNote: `[Customer Cancel] Paid online (₹${total}) — auto-refund error (${err?.message || "unknown"}).`,
        refundInfo: {
          status: "pending",
          method: "online",
          amount: total,
          message: "Order cancelled. Our team will process your refund shortly.",
        },
      };
    }
  }

  if (method === "wallet" && payStatus === "paid") {
    return {
      order,
      refundStatus: "pending",
      needsManualReview: true,
      adminNote: `[Customer Cancel] Paid via Wallet (₹${total}) — credit refund to customer wallet.`,
      refundInfo: {
        status: "pending",
        method: "wallet",
        amount: total,
        message: "Order cancelled. Our team will credit the refund to your wallet shortly.",
      },
    };
  }

  if (method === "online" && payStatus === "pending") {
    order.paymentStatus = "failed";
    return {
      order,
      refundStatus: "not_required",
      needsManualReview: false,
      adminNote: "",
      refundInfo: {
        status: "not_required",
        method: "online",
        amount: 0,
        message: "Order cancelled before payment was completed.",
      },
    };
  }

  return {
    order,
    refundStatus: "not_required",
    needsManualReview: false,
    adminNote: "",
    refundInfo: {
      status: "not_required",
      method: method || "cod",
      amount: 0,
      message: "Order cancelled. No payment was collected.",
    },
  };
}

/**
 * Cancel a store order anytime prior to delivery (Amazon-style customer cancel).
 * @param {object} orderDoc
 * @param {{ reason?: string, notes?: string, cancelledBy?: "customer" | "admin" }} [opts]
 */
async function cancelStoreOrder(orderDoc, opts = {}) {
  if (!orderDoc || orderDoc.isDeleted === true) {
    return { ok: false, httpStatus: 404, message: "Order not found" };
  }

  const previousStatus = String(orderDoc.status || "placed").toLowerCase();
  if (previousStatus === "delivered") {
    return {
      ok: false,
      httpStatus: 400,
      message: "Delivered orders cannot be cancelled. Please request a return or replacement instead.",
    };
  }

  if (previousStatus === "cancelled") {
    return {
      ok: true,
      alreadyCancelled: true,
      order: orderDoc,
      message: "Order is already cancelled.",
      refundInfo: {
        status: orderDoc.refundStatus || (orderDoc.paymentStatus === "refunded" ? "refunded" : "not_required"),
        method: orderDoc.paymentMethod || "cod",
        amount: Number(orderDoc.refundedAmountInr || 0),
        message: "Order is already cancelled.",
      },
    };
  }

  const resolvedReason = resolveCancelReason(opts.reason);
  const cleanNotes = String(opts.notes || "").trim().slice(0, 500);
  const cancelledBy = opts.cancelledBy || "customer";

  let order = orderDoc;
  let needsManualReview = Boolean(order.needsManualReview);
  let adminNote = String(order.adminNote || "").trim();

  // 1) Handle carrier cancellation first if an AWB exists
  const waybill = String(order.shipping?.waybill || "").trim();
  let carrierCancelled = false;
  if (waybill) {
    try {
      const delhiveryRes = await cancelShipmentForOrder(order, { cancelLocal: false });
      if (delhiveryRes?.ok) {
        carrierCancelled = true;
        order = delhiveryRes.order || order;
        adminNote = appendAdminNote(
          adminNote,
          `[Customer Cancel] Delhivery shipment cancelled (AWB ${waybill}).`,
        );
      } else {
        needsManualReview = true;
        adminNote = appendAdminNote(
          adminNote,
          `[Customer Cancel] Cancelled after ${previousStatus} (AWB ${waybill}); Delhivery cancel failed (${delhiveryRes?.message || "in transit"}) — intercept/RTO needed.`,
        );
      }
    } catch (err) {
      needsManualReview = true;
      adminNote = appendAdminNote(
        adminNote,
        `[Customer Cancel] Cancelled after ${previousStatus} (AWB ${waybill}); Delhivery cancel error (${err?.message || "unknown"}) — intercept/RTO needed.`,
      );
    }
  }

  // 2) Restore stock unless shipment is already in transit and carrier cancel failed
  const canRestoreStock = !waybill || carrierCancelled || previousStatus !== "shipped";
  if (order.stockDecremented && canRestoreStock) {
    for (const item of order.items || []) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await restoreStock(item.productId, item.variantId, item.quantity);
      } catch (stockErr) {
        console.error("Stock restore failed during customer cancel:", stockErr);
      }
    }
    order.stockDecremented = false;
  } else if (order.stockDecremented && !canRestoreStock) {
    adminNote = appendAdminNote(
      adminNote,
      "[Customer Cancel] Stock not auto-restored because parcel was already shipped; restore once RTO returns.",
    );
  }

  // 3) Roll back coupon usage count if applicable
  if (await rollbackCouponUsage(order)) {
    order.couponRolledBack = true;
  }

  // 4) Process refund for paid orders (Easebuzz auto-refund or manual review queue)
  const refundOutcome = await processCancellationRefund(order);
  order = refundOutcome.order;
  if (refundOutcome.needsManualReview) needsManualReview = true;
  if (refundOutcome.adminNote) {
    adminNote = appendAdminNote(adminNote, refundOutcome.adminNote);
  }

  order.status = "cancelled";
  order.cancelledAt = new Date().toISOString();
  order.cancelledBy = cancelledBy;
  order.cancellationReason = resolvedReason;
  if (cleanNotes) order.cancellationNotes = cleanNotes;
  order.refundStatus = refundOutcome.refundStatus;
  order.needsManualReview = needsManualReview;
  if (adminNote) order.adminNote = adminNote;

  await order.save();

  return {
    ok: true,
    alreadyCancelled: false,
    order,
    message: refundOutcome.refundInfo.message,
    refundInfo: refundOutcome.refundInfo,
  };
}

module.exports = {
  CANCEL_REASONS,
  cancelStoreOrder,
};
