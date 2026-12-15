/**
 * Store wallet APIs — proxies remote master_auth (token never exposed to frontend).
 */
const express = require("express");
const { optionalStoreAuth } = require("../middleware/storeAuth");
const {
  isEnabled,
  fetchSuggestedAmounts,
} = require("../lib/masterAuthRemote");

const router = express.Router();

const CATALOG_USER_ID = String(
  process.env.MASTER_AUTH_WALLET_CATALOG_USER_ID || ""
).trim();

function resolveWalletUserId(req) {
  const fromCustomer = String(
    req.storeCustomer?.masterUserId || req.storeCustomer?._id || ""
  ).trim();
  if (fromCustomer) return fromCustomer;
  const fromQuery = String(req.query?.user_id || "").trim();
  if (fromQuery) return fromQuery;
  return CATALOG_USER_ID;
}

/**
 * GET /api/store/wallet/suggested-amounts
 * Auth optional: logged-in customer id preferred; else catalog fallback user.
 */
router.get("/wallet/suggested-amounts", optionalStoreAuth, async (req, res) => {
  try {
    if (!isEnabled()) {
      return res.status(503).json({
        success: false,
        message: "Wallet suggested amounts are unavailable",
        code: "master_auth_disabled",
      });
    }

    const userId = resolveWalletUserId(req);
    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "Login required to load wallet packs, or set catalog user id",
        code: "user_id_required",
      });
    }

    const pageSize = Number(req.query?.page_size || req.query?.pageSize || 20);
    const page = Number(req.query?.page || req.query?.age || 1);
    const data = await fetchSuggestedAmounts({ userId, pageSize, page });

    const active = (data.items || []).filter((row) => row.isActive !== false);
    // Mark a mid-tier pack as popular for UI (prefer ₹200, else ₹500).
    const popularAmount =
      active.find((r) => r.payableAmount === 200)?.payableAmount ||
      active.find((r) => r.payableAmount === 500)?.payableAmount ||
      null;

    const packs = active.map((row) => ({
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

    res.json({
      success: true,
      data: {
        packs,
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

module.exports = router;
