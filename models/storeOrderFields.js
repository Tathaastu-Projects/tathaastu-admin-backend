/**
 * Soft schema for store_orders (file DB / Mongo-compatible document shape).
 * Not enforced by Mongoose — document contract for checkout + Easebuzz.
 *
 * Unique-ish fields enforced in application code:
 * - easebuzzPaymentId (easepayid) — replay blocked in applyPaidAtomically
 * - orderNumber — generated unique
 *
 * Payment hold TTL: paymentExpiresAt (default 15 minutes from initiate).
 */
module.exports = {
  ORDER_STATUSES: ["placed", "confirmed", "packed", "shipped", "delivered", "cancelled"],
  PAYMENT_STATUSES: [
    "pending",
    "paid",
    "failed",
    "expired",
    "partial_refunded",
    "refunded",
  ],
  PAYMENT_METHODS: ["cod", "online"],
  /** Document fields used by Easebuzz flow */
  EASEBUZZ_FIELDS: [
    "easebuzzTxnId",
    "easebuzzPaymentId", // easepayid
    "easebuzzAccessKey",
    "easebuzzStatus",
    "easebuzzBankRef",
    "paymentRawResponse",
    "paymentExpiresAt",
    "paymentInitiatedAt",
    "paymentSyncedAt",
    "paymentSyncSource",
    "refundedAmountInr",
    "paymentToken", // not stored — issued HMAC to client only
  ],
  /** Delhivery / carrier fulfillment (nested under `shipping`) */
  SHIPPING_FIELDS: [
    "shipping.carrier", // e.g. delhivery
    "shipping.waybill", // AWB
    "shipping.trackingUrl",
    "shipping.carrierStatus", // Manifested / In Transit / Delivered …
    "shipping.carrierStatusType",
    "shipping.carrierLocation",
    "shipping.expectedDelivery",
    "shipping.pickupName",
    "shipping.paymentMode", // COD / Prepaid
    "shipping.createdAt",
    "shipping.lastSyncedAt",
    "shipping.cancelledAt",
  ],
  CANCELLATION_FIELDS: [
    "cancelledAt",
    "cancelledBy",
    "cancellationReason",
    "cancellationNotes",
    "refundStatus",
    "couponRolledBack",
  ],
};
