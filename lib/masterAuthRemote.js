/**
 * Outbound client for Thirve Global master_auth (token + user).
 * Master key never leaves this process — store login/signup call this before local DB writes.
 * Access token is cached in-memory so hot paths stay near Postman latency.
 */
const https = require("https");
const http = require("http");
const { URL } = require("url");
const { phoneLast10, normalizeCountryCode } = require("./phone");

const BASE_URL = String(
  process.env.MASTER_AUTH_REMOTE_BASE_URL ||
    "https://api.thirveglobaltech.com/tathasstuconsult/api/v1/master_auth"
).replace(/\/$/, "");

const MASTER_KEY = String(
  process.env.MASTER_AUTH_REMOTE_KEY ||
    process.env.MASTER_AUTH_KEY ||
    ""
).trim();

const ENABLED =
  String(process.env.MASTER_AUTH_REMOTE_ENABLED || "true").toLowerCase() !== "false";

const PLATFORM = String(process.env.MASTER_AUTH_REMOTE_PLATFORM || "web").trim() || "web";
const APP_VERSION =
  String(process.env.MASTER_AUTH_REMOTE_APP_VERSION || "1.0.0").trim() || "1.0.0";

const TOKEN_REFRESH_SKEW_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 12_000;

/** @type {{ accessToken: string, expiresAtMs: number } | null} */
let tokenCache = null;
/** @type {Promise<string> | null} */
let tokenInflight = null;

function isEnabled() {
  return ENABLED && Boolean(MASTER_KEY) && Boolean(BASE_URL);
}

function unwrapData(payload) {
  if (!payload || typeof payload !== "object") return null;
  const outer = payload.data;
  if (outer && typeof outer === "object" && outer.data && typeof outer.data === "object") {
    return outer.data;
  }
  if (outer && typeof outer === "object") return outer;
  return null;
}

function requestJson(method, urlString, { headers = {}, body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (err) {
      reject(err);
      return;
    }

    const isHttps = parsed.protocol === "https:";
    const lib = isHttps ? https : http;
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const reqHeaders = {
      Accept: "application/json",
      "X-Platform": PLATFORM,
      "X-App-Version": APP_VERSION,
      Connection: "close",
      ...headers,
    };
    if (payload) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = payload.length;
    }

    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search || ""}`,
        method,
        headers: reqHeaders,
        agent: false,
        timeout: timeoutMs,
        servername: parsed.hostname,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = rawText ? JSON.parse(rawText) : null;
          } catch (_e) {
            reject(
              new Error(
                `master_auth remote returned non-JSON (HTTP ${res.statusCode || 0})`
              )
            );
            return;
          }
          resolve({
            httpStatus: res.statusCode || 0,
            json,
            rawText,
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("master_auth remote request timed out"));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function fetchAccessToken() {
  if (!MASTER_KEY) {
    throw new Error("MASTER_AUTH_REMOTE_KEY is not configured");
  }

  const { httpStatus, json } = await requestJson("POST", `${BASE_URL}/token`, {
    headers: { "X-Master-Key": MASTER_KEY },
  });

  const data = unwrapData(json);
  const accessToken = String(data?.access_token || "").trim();
  const expiresIn = Number(data?.expires_in || 3600);

  if (!accessToken || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to issue master_auth token (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_token_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  const ttlMs = (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000;
  tokenCache = {
    accessToken,
    expiresAtMs: Date.now() + ttlMs,
  };
  return accessToken;
}

async function getAccessToken() {
  const now = Date.now();
  if (tokenCache?.accessToken && now < tokenCache.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
    return tokenCache.accessToken;
  }
  if (tokenInflight) return tokenInflight;

  tokenInflight = fetchAccessToken()
    .catch((err) => {
      tokenCache = null;
      throw err;
    })
    .finally(() => {
      tokenInflight = null;
    });

  return tokenInflight;
}

/**
 * Ensure user exists on remote master_auth. Returns remote user_id (same id for local create).
 * Remote body accepts ONLY country_code + phone_number (extra fields → 422).
 * @param {{ phone: string, countryCode?: string }} input
 */
async function ensureRemoteMasterUser(input) {
  if (!isEnabled()) {
    return { skipped: true, userId: null, created: false, raw: null };
  }

  const countryCode = normalizeCountryCode(input?.countryCode || "+91");
  const phoneNumber = phoneLast10(input?.phone);
  if (!phoneNumber || phoneNumber.length !== 10) {
    const err = new Error("Valid 10-digit phone is required for master_auth sync");
    err.code = "invalid_phone";
    throw err;
  }

  const accessToken = await getAccessToken();
  const body = {
    country_code: countryCode,
    phone_number: phoneNumber,
  };

  let result = await requestJson("POST", `${BASE_URL}/user`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    body,
  });

  // One retry on auth failure with a fresh token (expired cache race).
  if (result.httpStatus === 401) {
    tokenCache = null;
    const fresh = await fetchAccessToken();
    result = await requestJson("POST", `${BASE_URL}/user`, {
      headers: { Authorization: `Bearer ${fresh}` },
      body,
    });
  }

  const { httpStatus, json } = result;
  const data = unwrapData(json);
  const userId = String(data?.user_id || "").trim();

  if (!userId || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to sync master_auth user (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_user_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  return {
    skipped: false,
    userId,
    created: Boolean(data?.created),
    countryCode: data?.country_code || countryCode,
    phoneNumber: data?.phone_number || phoneNumber,
    userType: data?.user_type || "USER",
    raw: data,
  };
}

function clearMasterAuthTokenCache() {
  tokenCache = null;
}

/** @type {Map<string, { expiresAtMs: number, value: object }>} */
const suggestedCache = new Map();
const SUGGESTED_CACHE_TTL_MS = Number(process.env.MASTER_AUTH_SUGGESTED_CACHE_MS || 60_000);

function mapSuggestedItem(row) {
  const payableAmount = Number(row?.payable_amount);
  const bonusPercentage = Number(row?.bonus_percentage);
  const payablePaise = Number(row?.payable_amount_paise);
  const bonusPaise = Number(row?.bonus_amount_paise);
  const totalCreditPaise = Number(row?.total_credit_paise);
  return {
    suggestedAmountId: String(row?.suggested_amount_id || "").trim(),
    payableAmount: Number.isFinite(payableAmount) ? payableAmount : 0,
    bonusPercentage: Number.isFinite(bonusPercentage) ? bonusPercentage : 0,
    type: String(row?.type || "WALLET"),
    isActive: row?.is_active !== false,
    validFrom: row?.valid_from || null,
    validUntil: row?.valid_until || null,
    payableAmountPaise: Number.isFinite(payablePaise) ? payablePaise : Math.round(payableAmount * 100),
    bonusAmountPaise: Number.isFinite(bonusPaise) ? bonusPaise : 0,
    totalCreditPaise: Number.isFinite(totalCreditPaise) ? totalCreditPaise : 0,
    createdAt: row?.created_at || null,
    updatedAt: row?.updated_at || null,
  };
}

/**
 * Wallet suggested recharge packs from remote master_auth.
 * @param {{ userId: string, pageSize?: number, page?: number }} input
 */
async function fetchSuggestedAmounts(input) {
  if (!isEnabled()) {
    const err = new Error("Master auth remote is disabled");
    err.code = "master_auth_disabled";
    throw err;
  }

  const userId = String(input?.userId || "").trim();
  if (!userId) {
    const err = new Error("user_id is required for suggested amounts");
    err.code = "invalid_user_id";
    throw err;
  }

  const pageSize = Math.min(Math.max(Number(input?.pageSize) || 20, 1), 50);
  const page = Math.min(Math.max(Number(input?.page) || 1, 1), 100);
  const cacheKey = `${userId}:${pageSize}:${page}`;
  const cached = suggestedCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAtMs) {
    return cached.value;
  }

  const accessToken = await getAccessToken();
  const qs = new URLSearchParams({
    page_size: String(pageSize),
    user_id: userId,
    // Remote accepts either `page` or legacy `age` for page index.
    page: String(page),
    age: String(page),
  });

  let result = await requestJson(
    "GET",
    `${BASE_URL}/suggested-amounts?${qs.toString()}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );

  if (result.httpStatus === 401) {
    tokenCache = null;
    const fresh = await fetchAccessToken();
    result = await requestJson(
      "GET",
      `${BASE_URL}/suggested-amounts?${qs.toString()}`,
      { headers: { Authorization: `Bearer ${fresh}` } }
    );
  }

  const { httpStatus, json } = result;
  const data = unwrapData(json);
  if (!data || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to load suggested amounts (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_suggested_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  const items = Array.isArray(data.items) ? data.items.map(mapSuggestedItem) : [];
  const value = {
    items,
    page: Number(data.page) || page,
    pageSize: Number(data.page_size) || pageSize,
    total: Number(data.total) || items.length,
  };

  if (SUGGESTED_CACHE_TTL_MS > 0) {
    suggestedCache.set(cacheKey, {
      expiresAtMs: Date.now() + SUGGESTED_CACHE_TTL_MS,
      value,
    });
  }

  return value;
}

/**
 * Wallet balance for a master_auth user_id.
 * @param {{ userId: string }} input
 */
async function fetchWalletBalance(input) {
  if (!isEnabled()) {
    const err = new Error("Master auth remote is disabled");
    err.code = "master_auth_disabled";
    throw err;
  }

  const userId = String(input?.userId || "").trim();
  if (!userId) {
    const err = new Error("user_id is required for wallet balance");
    err.code = "invalid_user_id";
    throw err;
  }

  const accessToken = await getAccessToken();
  const qs = new URLSearchParams({ user_id: userId });
  const url = `${BASE_URL}/wallet/balance?${qs.toString()}`;

  let result = await requestJson("GET", url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (result.httpStatus === 401) {
    tokenCache = null;
    const fresh = await fetchAccessToken();
    result = await requestJson("GET", url, {
      headers: { Authorization: `Bearer ${fresh}` },
    });
  }

  const { httpStatus, json } = result;
  const data = unwrapData(json);
  if (!data || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to load wallet balance (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_balance_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  const available = Number(data.available_balance);
  const totalCredit = Number(data.total_credit);
  const totalDebit = Number(data.total_debit);

  return {
    availableBalance: Number.isFinite(available) ? available : 0,
    totalCredit: Number.isFinite(totalCredit) ? totalCredit : 0,
    totalDebit: Number.isFinite(totalDebit) ? totalDebit : 0,
    lastCreditAt: data.last_credit_at || null,
    lastDebitAt: data.last_debit_at || null,
    availableBalanceRaw: String(data.available_balance ?? "0"),
    totalCreditRaw: String(data.total_credit ?? "0"),
    totalDebitRaw: String(data.total_debit ?? "0"),
  };
}

function mapHistoryItem(row) {
  const amountPaise = Number(row?.amount_paise);
  const paidPaise = row?.paid_amount_paise == null ? null : Number(row.paid_amount_paise);
  const bonusPaise = row?.bonus_amount_paise == null ? null : Number(row.bonus_amount_paise);
  const type = String(row?.type || "").toUpperCase() === "CREDIT" ? "CREDIT" : "DEBIT";
  return {
    entryId: String(row?.entry_id || "").trim(),
    type,
    amountPaise: Number.isFinite(amountPaise) ? amountPaise : 0,
    amount: Number.isFinite(amountPaise) ? amountPaise / 100 : 0,
    reason: String(row?.reason || "").trim(),
    reference: String(row?.reference || "").trim(),
    createdAt: row?.created_at || null,
    paidAmountPaise: Number.isFinite(paidPaise) ? paidPaise : null,
    bonusAmountPaise: Number.isFinite(bonusPaise) ? bonusPaise : null,
    paymentTransactionId: row?.payment_transaction_id
      ? String(row.payment_transaction_id)
      : null,
    suggestedAmountId: row?.suggested_amount_id ? String(row.suggested_amount_id) : null,
  };
}

/**
 * Wallet ledger history for a master_auth user_id.
 * @param {{ userId: string, page?: number, pageSize?: number }} input
 */
async function fetchWalletHistory(input) {
  if (!isEnabled()) {
    const err = new Error("Master auth remote is disabled");
    err.code = "master_auth_disabled";
    throw err;
  }

  const userId = String(input?.userId || "").trim();
  if (!userId) {
    const err = new Error("user_id is required for wallet history");
    err.code = "invalid_user_id";
    throw err;
  }

  const pageSize = Math.min(Math.max(Number(input?.pageSize) || 20, 1), 50);
  const page = Math.min(Math.max(Number(input?.page) || 1, 1), 100);

  const accessToken = await getAccessToken();
  const qs = new URLSearchParams({
    user_id: userId,
    page: String(page),
    page_size: String(pageSize),
  });
  const url = `${BASE_URL}/wallet/history?${qs.toString()}`;

  let result = await requestJson("GET", url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (result.httpStatus === 401) {
    tokenCache = null;
    const fresh = await fetchAccessToken();
    result = await requestJson("GET", url, {
      headers: { Authorization: `Bearer ${fresh}` },
    });
  }

  const { httpStatus, json } = result;
  const data = unwrapData(json);
  if (!data || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to load wallet history (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_history_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  const items = Array.isArray(data.items) ? data.items.map(mapHistoryItem) : [];
  return {
    items,
    page: Number(data.page) || page,
    pageSize: Number(data.page_size) || pageSize,
    total: Number(data.total) || items.length,
    totalPages: Number(data.total_pages) || 1,
    hasNext: Boolean(data.has_next),
    hasPrevious: Boolean(data.has_previous),
  };
}

/**
 * Start wallet recharge checkout on remote master_auth (returns Easebuzz access_key).
 * @param {{
 *   userId: string,
 *   suggestedAmountId: string,
 *   idempotencyKey: string,
 *   customer: { firstname: string, email: string, phone: string },
 *   metadata?: object,
 * }} input
 */
async function createWalletCheckoutPayment(input) {
  if (!isEnabled()) {
    const err = new Error("Master auth remote is disabled");
    err.code = "master_auth_disabled";
    throw err;
  }

  const userId = String(input?.userId || "").trim();
  const suggestedAmountId = String(input?.suggestedAmountId || "").trim();
  const idempotencyKey = String(input?.idempotencyKey || "").trim();
  const firstname = String(input?.customer?.firstname || "").trim();
  const email = String(input?.customer?.email || "").trim().toLowerCase();
  const phone = phoneLast10(input?.customer?.phone);

  if (!userId) {
    const err = new Error("user_id is required");
    err.code = "invalid_user_id";
    throw err;
  }
  if (!suggestedAmountId) {
    const err = new Error("suggested_amount_id is required");
    err.code = "invalid_suggested_amount";
    throw err;
  }
  if (!idempotencyKey) {
    const err = new Error("idempotency_key is required");
    err.code = "invalid_idempotency_key";
    throw err;
  }
  if (!firstname || !email || phone.length !== 10) {
    const err = new Error("Customer firstname, email and 10-digit phone are required");
    err.code = "invalid_customer";
    throw err;
  }

  const accessToken = await getAccessToken();
  const body = {
    user_id: userId,
    product_type: "WALLET",
    suggested_amount_id: suggestedAmountId,
    idempotency_key: idempotencyKey,
    customer: {
      firstname,
      email,
      phone,
    },
    metadata: input?.metadata && typeof input.metadata === "object" ? input.metadata : {},
  };

  let result = await requestJson("POST", `${BASE_URL}/checkout-payment`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    body,
  });

  if (result.httpStatus === 401) {
    tokenCache = null;
    const fresh = await fetchAccessToken();
    result = await requestJson("POST", `${BASE_URL}/checkout-payment`, {
      headers: { Authorization: `Bearer ${fresh}` },
      body,
    });
  }

  const { httpStatus, json } = result;
  const data = unwrapData(json);
  if (!data || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to create wallet checkout (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_checkout_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  const accessKey = String(data.access_key || "").trim();
  const gatewayEnv = String(data.gateway_environment || "prod").toLowerCase();
  const isProd = gatewayEnv === "prod" || gatewayEnv === "production" || gatewayEnv === "live";
  const payBase = isProd ? "https://pay.easebuzz.in" : "https://testpay.easebuzz.in";
  const paymentUrl = accessKey ? `${payBase}/pay/${accessKey}` : "";

  const recharge = data.wallet_recharge || {};
  const payablePaise = Number(recharge.payable_amount_paise);
  const bonusPaise = Number(recharge.bonus_amount_paise);
  const creditPaise = Number(recharge.total_credit_paise);
  const amountNum = Number(data.amount);

  return {
    reference: String(data.reference || "").trim(),
    transactionId: String(data.transaction_id || "").trim(),
    productType: String(data.product_type || "WALLET"),
    productId: String(data.product_id || suggestedAmountId).trim(),
    suggestedAmountId: String(data.suggested_amount_id || suggestedAmountId).trim(),
    amount: Number.isFinite(amountNum) ? amountNum : 0,
    amountRaw: String(data.amount ?? ""),
    currency: String(data.currency || "INR"),
    gateway: String(data.gateway || "EASEBUZZ"),
    gatewayEnvironment: isProd ? "prod" : "test",
    status: String(data.status || "").trim(),
    checkoutState: String(data.checkout_state || "").trim(),
    checkoutExpiresAt: data.checkout_expires_at || null,
    requiredPaymentGateway: data.required_payment_gateway !== false,
    accessKey,
    paymentUrl,
    userId: String(data.user_id || userId).trim(),
    walletRecharge: {
      payableAmountPaise: Number.isFinite(payablePaise) ? payablePaise : 0,
      bonusAmountPaise: Number.isFinite(bonusPaise) ? bonusPaise : 0,
      totalCreditPaise: Number.isFinite(creditPaise) ? creditPaise : 0,
      bonusPercentage: String(recharge.bonus_percentage || ""),
      suggestedAmountId: String(recharge.suggested_amount_id || suggestedAmountId).trim(),
      payableAmount: Number.isFinite(payablePaise) ? payablePaise / 100 : 0,
      bonusAmount: Number.isFinite(bonusPaise) ? bonusPaise / 100 : 0,
      totalCredit: Number.isFinite(creditPaise) ? creditPaise / 100 : 0,
    },
    raw: data,
  };
}

/**
 * Debit wallet for store checkout / order payment.
 * @param {{
 *   userId: string,
 *   amount: number,
 *   platform?: string,
 *   reason?: string,
 *   idempotencyKey: string,
 * }} input
 */
async function debitWalletAmount(input) {
  if (!isEnabled()) {
    const err = new Error("Master auth remote is disabled");
    err.code = "master_auth_disabled";
    throw err;
  }

  const userId = String(input?.userId || "").trim();
  const amount = Number(input?.amount);
  const idempotencyKey = String(input?.idempotencyKey || "").trim();
  const platform = String(input?.platform || "STORE").trim() || "STORE";
  const reason = String(input?.reason || "Store order payment").trim() || "Store order payment";

  if (!userId) {
    const err = new Error("user_id is required for wallet debit");
    err.code = "invalid_user_id";
    throw err;
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    const err = new Error("Debit amount must be a positive number");
    err.code = "invalid_amount";
    throw err;
  }
  if (!idempotencyKey) {
    const err = new Error("idempotency_key is required");
    err.code = "invalid_idempotency_key";
    throw err;
  }

  const accessToken = await getAccessToken();
  const body = {
    user_id: userId,
    amount,
    platform,
    reason,
    idempotency_key: idempotencyKey,
  };

  let result = await requestJson("POST", `${BASE_URL}/debit_wallet_amount`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    body,
  });

  if (result.httpStatus === 401) {
    tokenCache = null;
    const fresh = await fetchAccessToken();
    result = await requestJson("POST", `${BASE_URL}/debit_wallet_amount`, {
      headers: { Authorization: `Bearer ${fresh}` },
      body,
    });
  }

  const { httpStatus, json } = result;
  const data = unwrapData(json);
  if (!data || httpStatus >= 400 || json?.success === false) {
    const message =
      String(json?.message || "").trim() ||
      `Failed to debit wallet (HTTP ${httpStatus})`;
    const err = new Error(message);
    err.code = "master_auth_debit_failed";
    err.httpStatus = httpStatus;
    throw err;
  }

  const amountNum = Number(data.amount);
  const amountPaise = Number(data.amount_paise);
  const balAfter = Number(data.available_balance_after_debit);

  return {
    entryId: String(data.entry_id || "").trim(),
    userId: String(data.user_id || userId).trim(),
    status: String(data.status || "").trim(),
    amount: Number.isFinite(amountNum) ? amountNum : amount,
    amountPaise: Number.isFinite(amountPaise) ? amountPaise : Math.round(amount * 100),
    currency: String(data.currency || "INR"),
    availableBalanceAfterDebit: Number.isFinite(balAfter) ? balAfter : null,
    reference: String(data.reference || idempotencyKey).trim(),
    platform: String(data.platform || platform).trim(),
    createdSource: String(data.created_source || "").trim(),
    createdAt: data.created_at || null,
    raw: data,
  };
}

module.exports = {
  isEnabled,
  ensureRemoteMasterUser,
  fetchSuggestedAmounts,
  fetchWalletBalance,
  fetchWalletHistory,
  createWalletCheckoutPayment,
  debitWalletAmount,
  getAccessToken,
  clearMasterAuthTokenCache,
  BASE_URL,
};
