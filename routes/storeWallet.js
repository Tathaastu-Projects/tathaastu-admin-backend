/**
 * Store wallet APIs — proxies remote master_auth (token never exposed to frontend).
 */
const crypto = require("crypto");
const express = require("express");
const { optionalStoreAuth, requireStoreAuth } = require("../middleware/storeAuth");
const {
  isEnabled,
  fetchSuggestedAmounts,
  fetchWalletBalance,
  fetchWalletHistory,
  createWalletCheckoutPayment,
  debitWalletAmount,
} = require("../lib/masterAuthRemote");
const { phoneLast10 } = require("../lib/phone");

const router = express.Router();

/**
 * Wallet balance / history / packs always use the logged-in customer only.
 * Never fall back to a hardcoded catalog user_id (that leaked another account's balance).
 */
function resolveWalletUserId(req) {
  return String(
    req.storeCustomer?.masterUserId || req.storeCustomer?._id || ""
  ).trim();
}

function mapPacks(data) {
  const active = (data.items || []).filter((row) => row.isActive !== false);
  const popularAmount =
    active.find((r) => r.payableAmount === 200)?.payableAmount ||
    active.find((r) => r.payableAmount === 500)?.payableAmount ||
    null;

  return active.map((row) => ({
    amount: row.payableAmount,
    extraPercent: row.bonusPercentage,
    bonusAmount: Math.round((row.bonusAmountPaise || 0) / 100),
    totalCredit: Math.round((row.totalCreditPaise || 0) / 100),
    suggestedAmountId: row.suggestedAmountId,
    popular: popularAmount != null && row.payableAmount === popularAmount,
    payableAmountPaise: row.payableAmountPaise,
    bonusAmountPaise: row.bonusAmountPaise,
    totalCreditPaise: row.totalCreditPaise,
    validFrom: row.validFrom,
    validUntil: row.validUntil,
  }));
}

function remoteUnavailable(res, message) {
  return res.status(503).json({
    success: false,
    message,
    code: "master_auth_disabled",
  });
}

function needLogin(res, message = "Login required to view your wallet") {
  return res.status(401).json({
    success: false,
    message,
    code: "login_required",
  });
}

/**
 * GET /api/store/wallet/suggested-amounts
 */
router.get("/wallet/suggested-amounts", optionalStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) return remoteUnavailable(res, "Wallet suggested amounts are unavailable");
    const userId = resolveWalletUserId(req);
    if (!userId) return needLogin(res, "Login required to load wallet packs");

    const pageSize = Number(req.query?.page_size || req.query?.pageSize || 20);
    const page = Number(req.query?.page || req.query?.age || 1);
    const data = await fetchSuggestedAmounts({ userId, pageSize, page });

    res.json({
      success: true,
      data: {
        packs: mapPacks(data),
        page: data.page,
        pageSize: data.pageSize,
        total: data.total,
        userId,
      },
    });
  } catch (error) {
    console.error("wallet suggested-amounts error:", error?.message || error);
    res.status(error?.httpStatus && error.httpStatus >= 400 ? 502 : 500).json({
      success: false,
      message: error?.message || "Failed to load suggested amounts",
      code: error?.code || "suggested_amounts_failed",
    });
  }
});

/**
 * GET /api/store/wallet/balance
 */
router.get("/wallet/balance", optionalStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) return remoteUnavailable(res, "Wallet balance is unavailable");
    const userId = resolveWalletUserId(req);
    if (!userId) return needLogin(res, "Login required to load wallet balance");

    const balance = await fetchWalletBalance({ userId });
    res.json({ success: true, data: { ...balance, userId } });
  } catch (error) {
    console.error("wallet balance error:", error?.message || error);
    res.status(error?.httpStatus && error.httpStatus >= 400 ? 502 : 500).json({
      success: false,
      message: error?.message || "Failed to load wallet balance",
      code: error?.code || "wallet_balance_failed",
    });
  }
});

/**
 * GET /api/store/wallet/history
 * Paginated ledger — master token stays on server.
 */
router.get("/wallet/history", optionalStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) return remoteUnavailable(res, "Wallet history is unavailable");
    const userId = resolveWalletUserId(req);
    if (!userId) return needLogin(res, "Login required to load wallet history");

    const pageSize = Number(req.query?.page_size || req.query?.pageSize || 20);
    const page = Number(req.query?.page || 1);
    const history = await fetchWalletHistory({ userId, pageSize, page });

    res.json({
      success: true,
      data: {
        ...history,
        userId,
      },
    });
  } catch (error) {
    console.error("wallet history error:", error?.message || error);
    res.status(error?.httpStatus && error.httpStatus >= 400 ? 502 : 500).json({
      success: false,
      message: error?.message || "Failed to load wallet history",
      code: error?.code || "wallet_history_failed",
    });
  }
});

/**
 * GET /api/store/wallet/summary
 * One-screen: balance + packs + recent history (parallel, token never leaves backend).
 */
router.get("/wallet/summary", optionalStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) return remoteUnavailable(res, "Wallet is unavailable");
    const userId = resolveWalletUserId(req);
    if (!userId) return needLogin(res, "Login required to view your wallet");

    const pageSize = Number(req.query?.page_size || req.query?.pageSize || 20);
    const page = Number(req.query?.page || req.query?.age || 1);
    const historyPageSize = Number(req.query?.history_page_size || 20);
    const historyPage = Number(req.query?.history_page || 1);

    const [balanceResult, packsResult, historyResult] = await Promise.allSettled([
      fetchWalletBalance({ userId }),
      fetchSuggestedAmounts({ userId, pageSize, page }),
      fetchWalletHistory({ userId, pageSize: historyPageSize, page: historyPage }),
    ]);

    if (
      balanceResult.status === "rejected" &&
      packsResult.status === "rejected" &&
      historyResult.status === "rejected"
    ) {
      const err = balanceResult.reason || packsResult.reason || historyResult.reason;
      return res.status(502).json({
        success: false,
        message: err?.message || "Failed to load wallet",
        code: err?.code || "wallet_summary_failed",
      });
    }

    const balance =
      balanceResult.status === "fulfilled"
        ? balanceResult.value
        : {
            availableBalance: 0,
            totalCredit: 0,
            totalDebit: 0,
            lastCreditAt: null,
            lastDebitAt: null,
          };

    const packsData =
      packsResult.status === "fulfilled"
        ? packsResult.value
        : { items: [], page, pageSize, total: 0 };

    const history =
      historyResult.status === "fulfilled"
        ? historyResult.value
        : {
            items: [],
            page: historyPage,
            pageSize: historyPageSize,
            total: 0,
            totalPages: 0,
            hasNext: false,
            hasPrevious: false,
          };

    res.json({
      success: true,
      data: {
        userId,
        balance: { ...balance, userId },
        packs: mapPacks(packsData),
        page: packsData.page,
        pageSize: packsData.pageSize,
        total: packsData.total,
        history,
        partial: {
          balance: balanceResult.status === "rejected",
          packs: packsResult.status === "rejected",
          history: historyResult.status === "rejected",
        },
      },
    });
  } catch (error) {
    console.error("wallet summary error:", error?.message || error);
    res.status(500).json({
      success: false,
      message: error?.message || "Failed to load wallet summary",
      code: error?.code || "wallet_summary_failed",
    });
  }
});

/**
 * POST /api/store/wallet/debit
 * Body: { amount, reason?, idempotencyKey?, platform? }
 * Login required. Used for store order wallet payments (master token server-only).
 */
router.post("/wallet/debit", requireStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) return remoteUnavailable(res, "Wallet debit is unavailable");
    const userId = resolveWalletUserId(req);
    if (!userId) return needLogin(res, "Login required to pay with wallet");

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid debit amount",
        code: "invalid_amount",
      });
    }

    const idempotencyKey = String(
      req.body?.idempotencyKey ||
        req.body?.idempotency_key ||
        `store-debit-${userId}-${crypto.randomBytes(8).toString("hex")}`
    ).trim();

    const debit = await debitWalletAmount({
      userId,
      amount,
      platform: String(req.body?.platform || "STORE").trim() || "STORE",
      reason: String(req.body?.reason || "Store order payment").trim(),
      idempotencyKey,
    });

    res.json({
      success: true,
      data: {
        entryId: debit.entryId,
        status: debit.status,
        amount: debit.amount,
        amountPaise: debit.amountPaise,
        currency: debit.currency,
        availableBalanceAfterDebit: debit.availableBalanceAfterDebit,
        reference: debit.reference,
        platform: debit.platform,
        createdAt: debit.createdAt,
        userId: debit.userId,
      },
      message: "Wallet debited successfully",
    });
  } catch (error) {
    console.error("wallet debit error:", error?.message || error);
    const status =
      error?.httpStatus === 400 || error?.httpStatus === 402 || error?.httpStatus === 409
        ? error.httpStatus
        : error?.httpStatus && error.httpStatus >= 400
          ? 502
          : 500;
    res.status(status).json({
      success: false,
      message: error?.message || "Failed to debit wallet",
      code: error?.code || "wallet_debit_failed",
    });
  }
});

/**
 * POST /api/store/wallet/checkout
 * Body: { suggestedAmountId, firstname?, email?, phone?, metadata? }
 * Login required. Proxies remote checkout-payment; returns Easebuzz paymentUrl.
 * Master token never leaves this server.
 */
router.post("/wallet/checkout", requireStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) return remoteUnavailable(res, "Wallet checkout is unavailable");

    const userId = resolveWalletUserId(req);
    if (!userId) {
      return needLogin(res, "Login required for wallet recharge");
    }

    const suggestedAmountId = String(
      req.body?.suggestedAmountId || req.body?.suggested_amount_id || ""
    ).trim();
    if (!suggestedAmountId) {
      return res.status(400).json({
        success: false,
        message: "Select a recharge pack first",
        code: "suggested_amount_required",
      });
    }

    const customer = req.storeCustomer || {};
    const firstname = String(
      req.body?.firstname || req.body?.customer?.firstname || customer.name || ""
    ).trim();
    const emailRaw = String(
      req.body?.email || req.body?.customer?.email || customer.email || ""
    )
      .trim()
      .toLowerCase();
    const email =
      emailRaw && !emailRaw.includes("@users.abhimantrit.local")
        ? emailRaw
        : `wallet.${phoneLast10(customer.phone) || "user"}@users.abhimantrit.local`;
    const phone = phoneLast10(
      req.body?.phone || req.body?.customer?.phone || customer.phone || ""
    );

    if (!firstname || phone.length !== 10) {
      return res.status(400).json({
        success: false,
        message: "Name and a valid 10-digit mobile number are required for payment",
        code: "invalid_customer",
      });
    }

    const idempotencyKey = String(
      req.body?.idempotencyKey ||
        req.body?.idempotency_key ||
        `wallet-${userId}-${suggestedAmountId}-${crypto.randomBytes(8).toString("hex")}`
    ).trim();

    const checkout = await createWalletCheckoutPayment({
      userId,
      suggestedAmountId,
      idempotencyKey,
      customer: { firstname, email, phone },
      metadata: {
        source: "abhimantrit_storefront",
        platform: "web",
        ...(req.body?.metadata && typeof req.body.metadata === "object"
          ? req.body.metadata
          : {}),
      },
    });

    if (!checkout.paymentUrl || !checkout.accessKey) {
      return res.status(502).json({
        success: false,
        message: "Payment link was not created. Please try again.",
        code: "missing_access_key",
      });
    }

    // Do not expose raw master payloads; only what the storefront needs to pay.
    res.json({
      success: true,
      data: {
        paymentUrl: checkout.paymentUrl,
        accessKey: checkout.accessKey,
        reference: checkout.reference,
        transactionId: checkout.transactionId,
        amount: checkout.amount,
        currency: checkout.currency,
        gateway: checkout.gateway,
        gatewayEnvironment: checkout.gatewayEnvironment,
        status: checkout.status,
        checkoutState: checkout.checkoutState,
        checkoutExpiresAt: checkout.checkoutExpiresAt,
        suggestedAmountId: checkout.suggestedAmountId,
        walletRecharge: checkout.walletRecharge,
        userId: checkout.userId,
      },
      message: "Redirect to Easebuzz to complete payment",
    });
  } catch (error) {
    console.error("wallet checkout error:", error?.message || error);
    res.status(error?.httpStatus && error.httpStatus >= 400 ? 502 : 500).json({
      success: false,
      message: error?.message || "Failed to start wallet payment",
      code: error?.code || "wallet_checkout_failed",
    });
  }
});

module.exports = router;
